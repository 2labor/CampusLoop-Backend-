import {
  RouteContext,
  broadcastStomp,
  emptyResponse,
  errorResponse,
  getPageParams,
  haversineMeters,
  jsonResponse,
  parseJsonBody,
  sliceResponse,
} from "../shared";

function mapStoryResponse(s: Record<string, unknown>, env: RouteContext["env"], url: URL): Record<string, unknown> {
  return {
    id: String(s.id),
    mediaUrl: `${env.PUBLIC_URL || url.origin}/api/v1/storage/object/${encodeURIComponent(String(s.media_file_key))}`,
    caption: s.caption ? String(s.caption) : null,
    authorId: String(s.user_id),
    authorName: String(s.author_name || "Student"),
    privacySetting: String(s.privacy_settings || "EVERYONE"),
    createdAt: String(s.created_at),
  };
}

export async function handleStoryRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, env, url, path, method, now, authUser } = ctx;

  if (!path.startsWith("/api/v1/stories")) return null;

  // POST /api/v1/stories
  if (path === "/api/v1/stories" && method === "POST") {
    const body = await parseJsonBody<{
      mediaFileKey: string;
      latitude: number;
      longitude: number;
      caption?: string;
      privacy?: string;
    }>(req);
    if (!body.mediaFileKey) {
      return errorResponse(400, "VALIDATION_ERROR", "Validation failed", {
        mediaFileKey: "mediaFileKey is required",
      });
    }
    const storyId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 86400000).toISOString();
    const privacy = (body.privacy || "EVERYONE").toUpperCase();
    await env.DB.prepare(
      `INSERT INTO stories (id, media_file_key, caption, user_id, privacy_settings, latitude, longitude, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        storyId,
        body.mediaFileKey,
        body.caption || null,
        authUser.sub,
        privacy,
        Number(body.latitude ?? 53.3549),
        Number(body.longitude ?? -6.2797),
        expiresAt,
        now,
        now
      )
      .run();

    const mediaUrl = `${env.PUBLIC_URL || url.origin}/api/v1/storage/object/${encodeURIComponent(body.mediaFileKey)}`;
    const resp = {
      id: storyId,
      mediaUrl,
      caption: body.caption || null,
      authorId: authUser.sub,
      authorName: authUser.username,
      privacySetting: privacy,
      createdAt: now,
    };
    broadcastStomp("/topic/stories", "CREATED", storyId, resp);
    return jsonResponse(resp, 201);
  }

  // GET /api/v1/stories/feed
  if (path === "/api/v1/stories/feed" && method === "GET") {
    const stories = await env.DB.prepare(
      `SELECT s.*, u.username as author_name FROM stories s
       JOIN users u ON s.user_id = u.id
       WHERE s.expires_at > ?
         AND (
           s.user_id = ?
           OR s.privacy_settings = 'EVERYONE'
           OR (
             s.privacy_settings = 'FRIENDS'
             AND EXISTS (
               SELECT 1 FROM friendships f
               WHERE f.status = 'ACCEPTED'
                 AND ((f.initializer_id = ? AND f.target_id = s.user_id)
                   OR (f.target_id = ? AND f.initializer_id = s.user_id))
             )
           )
         )
       ORDER BY s.created_at DESC`
    )
      .bind(now, authUser.sub, authUser.sub, authUser.sub)
      .all<Record<string, unknown>>();

    const cursors = await env.DB.prepare(
      `SELECT author_id, last_viewed_at FROM story_author_cursors WHERE viewer_id = ?`
    )
      .bind(authUser.sub)
      .all<{ author_id: string; last_viewed_at: string }>();

    const cursorMap = new Map<string, string>();
    for (const c of cursors.results || []) {
      cursorMap.set(c.author_id, c.last_viewed_at);
    }

    const grouped = new Map<
      string,
      { userId: string; name: string; stories: Array<Record<string, unknown>>; hasUnseen: boolean }
    >();

    for (const s of stories.results || []) {
      const authorId = String(s.user_id);
      const lastViewedAt = cursorMap.get(authorId);
      const createdAt = String(s.created_at);
      const isViewed = Boolean(lastViewedAt && createdAt <= lastViewedAt);

      const item = {
        id: String(s.id),
        mediaFileKey: `${env.PUBLIC_URL || url.origin}/api/v1/storage/object/${encodeURIComponent(String(s.media_file_key))}`,
        caption: s.caption ? String(s.caption) : null,
        privacy: String(s.privacy_settings || "EVERYONE"),
        createdAt,
        isViewed,
      };

      const existing = grouped.get(authorId);
      if (existing) {
        existing.stories.push(item);
        if (!isViewed) existing.hasUnseen = true;
      } else {
        grouped.set(authorId, {
          userId: authorId,
          name: String(s.author_name || "Student"),
          hasUnseen: !isViewed,
          stories: [item],
        });
      }
    }

    return jsonResponse(Array.from(grouped.values()));
  }

  // GET /api/v1/stories/nearby
  if (path === "/api/v1/stories/nearby" && method === "GET") {
    const lat = Number(url.searchParams.get("latitude") || 53.3559);
    const lon = Number(url.searchParams.get("longitude") || -6.2792);
    const radius = Number(
      url.searchParams.get("radiusMeters") || url.searchParams.get("radiusInMeters") || 5000
    );

    const stories = await env.DB.prepare(
      `SELECT s.*, u.username as author_name FROM stories s JOIN users u ON s.user_id = u.id WHERE s.expires_at > ?`
    )
      .bind(now)
      .all<Record<string, unknown>>();

    const filtered = (stories.results || [])
      .filter((s) => haversineMeters(lat, lon, Number(s.latitude), Number(s.longitude)) <= radius)
      .map((s) => ({
        storyId: String(s.id),
        authorId: String(s.user_id),
        authorName: String(s.author_name || "Student"),
        latitude: Number(s.latitude),
        longitude: Number(s.longitude),
        mediaUrl: `${env.PUBLIC_URL || url.origin}/api/v1/storage/object/${encodeURIComponent(String(s.media_file_key))}`,
        caption: s.caption ? String(s.caption) : null,
        createdAt: String(s.created_at),
      }));

    return jsonResponse(filtered);
  }

  // GET /api/v1/stories/user/{targetUserId}
  const userStoriesMatch = path.match(/^\/api\/v1\/stories\/user\/([^/]+)$/);
  if (userStoriesMatch && method === "GET") {
    const targetUserId = userStoriesMatch[1];
    const { page, size, offset } = getPageParams(url, 20, 100);
    const rows = await env.DB.prepare(
      `SELECT s.*, u.username as author_name FROM stories s JOIN users u ON s.user_id = u.id
       WHERE s.user_id = ? AND s.expires_at > ? ORDER BY s.created_at DESC LIMIT ? OFFSET ?`
    )
      .bind(targetUserId, now, size + 1, offset)
      .all<Record<string, unknown>>();
    const all = rows.results || [];
    const hasMore = all.length > size;
    return jsonResponse(
      sliceResponse(
        all.slice(0, size).map((s) => mapStoryResponse(s, env, url)),
        page,
        size,
        hasMore
      )
    );
  }

  // POST /api/v1/stories/{storyId}/view
  const viewMatch = path.match(/^\/api\/v1\/stories\/([^/]+)\/view$/);
  if (viewMatch && method === "POST") {
    const storyId = viewMatch[1];
    const story = await env.DB.prepare(`SELECT user_id, created_at FROM stories WHERE id = ?`)
      .bind(storyId)
      .first<{ user_id: string; created_at: string }>();
    if (!story) return errorResponse(404, "NOT_FOUND", "Story not found");

    const existing = await env.DB.prepare(
      `SELECT last_viewed_at FROM story_author_cursors WHERE viewer_id = ? AND author_id = ?`
    )
      .bind(authUser.sub, story.user_id)
      .first<{ last_viewed_at: string }>();

    const nextCursor =
      existing && existing.last_viewed_at > story.created_at ? existing.last_viewed_at : story.created_at;

    await env.DB.prepare(
      `INSERT OR REPLACE INTO story_author_cursors (viewer_id, author_id, last_viewed_at, updated_at)
       VALUES (?, ?, ?, ?)`
    )
      .bind(authUser.sub, story.user_id, nextCursor, now)
      .run();

    return emptyResponse(204);
  }

  // GET / DELETE /api/v1/stories/{storyId}
  const singleStoryMatch = path.match(/^\/api\/v1\/stories\/([^/]+)$/);
  if (singleStoryMatch) {
    const storyId = singleStoryMatch[1];
    if (method === "GET") {
      const s = await env.DB.prepare(
        `SELECT s.*, u.username as author_name FROM stories s JOIN users u ON s.user_id = u.id WHERE s.id = ?`
      )
        .bind(storyId)
        .first<Record<string, unknown>>();
      if (!s) return errorResponse(404, "NOT_FOUND", "Story not found");
      return jsonResponse(mapStoryResponse(s, env, url));
    }
    if (method === "DELETE") {
      await env.DB.prepare(`DELETE FROM stories WHERE id = ? AND user_id = ?`)
        .bind(storyId, authUser.sub)
        .run();
      return emptyResponse(204);
    }
  }

  return null;
}
