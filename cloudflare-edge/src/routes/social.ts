import {
  RouteContext,
  broadcastStomp,
  emptyResponse,
  errorResponse,
  getPageParams,
  jsonResponse,
  mapNotification,
  mapUserProfile,
  parseJsonBody,
  sliceResponse,
} from "../shared";

async function mapFriendshipRow(
  f: Record<string, unknown>,
  viewerId: string,
  env: RouteContext["env"],
  url: URL
): Promise<Record<string, unknown>> {
  const otherId =
    String(f.initializer_id) === viewerId ? String(f.target_id) : String(f.initializer_id);
  const otherUser = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`)
    .bind(otherId)
    .first<Record<string, unknown>>();
  const userObj = otherUser
    ? mapUserProfile(otherUser, env, url)
    : {
        id: otherId,
        userId: otherId,
        username: "student",
        fullName: "Campus Student",
        avatarUrl: null,
        bio: null,
        course: null,
        academicYear: null,
        campus: null,
        interests: [],
      };
  return {
    id: String(f.id),
    user: userObj,
    status: String(f.status || "PENDING"),
    createdAt: String(f.created_at),
    updatedAt: String(f.updated_at || f.created_at),
  };
}

export async function handleSocialRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, env, url, path, method, now, authUser } = ctx;

  // 4. UserProfileController (/api/v1/profiles)
  if (path === "/api/v1/profiles/me" && method === "GET") {
    const u = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`)
      .bind(authUser.sub)
      .first<Record<string, unknown>>();
    if (!u) return errorResponse(404, "NOT_FOUND", "Profile not found");
    return jsonResponse(mapUserProfile(u, env, url));
  }

  if (path === "/api/v1/profiles/me" && method === "PUT") {
    const body = await parseJsonBody<Record<string, unknown>>(req);
    let firstName = body.firstName != null ? String(body.firstName) : null;
    let lastName = body.lastName != null ? String(body.lastName) : null;
    if (body.fullName != null && firstName == null && lastName == null) {
      const parts = String(body.fullName).trim().split(/\s+/);
      firstName = parts[0] || "";
      lastName = parts.slice(1).join(" ");
    }
    const campusZone = body.campus != null ? String(body.campus) : body.campusZone != null ? String(body.campusZone) : null;
    const interestsJson = Array.isArray(body.interests) ? JSON.stringify(body.interests) : null;

    await env.DB.prepare(
      `UPDATE users SET
         first_name = COALESCE(?, first_name),
         last_name = COALESCE(?, last_name),
         avatar_key = COALESCE(?, avatar_key),
         bio = COALESCE(?, bio),
         course = COALESCE(?, course),
         academic_year = COALESCE(?, academic_year),
         campus_zone = COALESCE(?, campus_zone),
         activity_status = COALESCE(?, activity_status),
         interests = COALESCE(?, interests),
         updated_at = ?
       WHERE id = ?`
    )
      .bind(
        firstName,
        lastName,
        body.avatarUrl != null ? String(body.avatarUrl) : null,
        body.bio != null ? String(body.bio) : null,
        body.course != null ? String(body.course) : null,
        body.academicYear != null ? Number(body.academicYear) : null,
        campusZone,
        body.activityStatus != null ? String(body.activityStatus) : null,
        interestsJson,
        now,
        authUser.sub
      )
      .run();

    const updated = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`)
      .bind(authUser.sub)
      .first<Record<string, unknown>>();
    if (!updated) return errorResponse(404, "NOT_FOUND", "Profile not found");
    return jsonResponse(mapUserProfile(updated, env, url));
  }

  const profileByIdMatch = path.match(/^\/api\/v1\/profiles\/([^/]+)$/);
  if (profileByIdMatch && method === "GET") {
    const targetId = profileByIdMatch[1];
    const u = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`)
      .bind(targetId)
      .first<Record<string, unknown>>();
    if (!u) return errorResponse(404, "NOT_FOUND", "User profile not found");
    return jsonResponse(mapUserProfile(u, env, url));
  }

  // 5. UserProfileSearchController (/api/v1/users/search)
  if (path === "/api/v1/users/search" && method === "GET") {
    const q = (url.searchParams.get("query") || "").trim();
    const { page, size, offset } = getPageParams(url, 30, 100);
    const rows = await env.DB.prepare(
      `SELECT * FROM users WHERE lower(username) LIKE lower(?) OR lower(first_name) LIKE lower(?) OR lower(last_name) LIKE lower(?) OR lower(course) LIKE lower(?) LIMIT ? OFFSET ?`
    )
      .bind(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, size + 1, offset)
      .all<Record<string, unknown>>();
    const all = rows.results || [];
    const hasMore = all.length > size;
    return jsonResponse(
      sliceResponse(
        all.slice(0, size).map((u) => mapUserProfile(u, env, url)),
        page,
        size,
        hasMore
      )
    );
  }

  // 12. FriendshipController (/api/v1/friends)
  if (path === "/api/v1/friends" && method === "GET") {
    const { page, size, offset } = getPageParams(url, 50, 100);
    const rows = await env.DB.prepare(
      `SELECT * FROM friendships WHERE (initializer_id = ? OR target_id = ?) AND status = 'ACCEPTED' ORDER BY updated_at DESC LIMIT ? OFFSET ?`
    )
      .bind(authUser.sub, authUser.sub, size + 1, offset)
      .all<Record<string, unknown>>();
    const all = rows.results || [];
    const hasMore = all.length > size;
    const items = await Promise.all(
      all.slice(0, size).map((f) => mapFriendshipRow(f, authUser.sub, env, url))
    );
    return jsonResponse(sliceResponse(items, page, size, hasMore));
  }

  if (path === "/api/v1/friends/requests/incoming" && method === "GET") {
    const { page, size, offset } = getPageParams(url, 50, 100);
    const rows = await env.DB.prepare(
      `SELECT * FROM friendships WHERE target_id = ? AND status = 'PENDING' ORDER BY created_at DESC LIMIT ? OFFSET ?`
    )
      .bind(authUser.sub, size + 1, offset)
      .all<Record<string, unknown>>();
    const all = rows.results || [];
    const hasMore = all.length > size;
    const items = await Promise.all(
      all.slice(0, size).map((f) => mapFriendshipRow(f, authUser.sub, env, url))
    );
    return jsonResponse(sliceResponse(items, page, size, hasMore));
  }

  if (path === "/api/v1/friends/requests/incoming/count" && method === "GET") {
    const row = await env.DB.prepare(
      `SELECT COUNT(*) as cnt FROM friendships WHERE target_id = ? AND status = 'PENDING'`
    )
      .bind(authUser.sub)
      .first<{ cnt: number }>();
    return jsonResponse({ count: Number(row?.cnt ?? 0) });
  }

  const friendReqMatch = path.match(/^\/api\/v1\/friends\/requests\/([^/]+)$/);
  if (friendReqMatch && method === "POST") {
    const targetId = friendReqMatch[1];
    if (targetId === authUser.sub) {
      return errorResponse(400, "BAD_REQUEST", "Cannot send friend request to yourself");
    }
    const existing = await env.DB.prepare(
      `SELECT * FROM friendships WHERE (initializer_id = ? AND target_id = ?) OR (initializer_id = ? AND target_id = ?)`
    )
      .bind(authUser.sub, targetId, targetId, authUser.sub)
      .first<Record<string, unknown>>();
    if (existing) {
      if (existing.status === "BLOCKED") {
        return errorResponse(403, "ACCESS_DENIED", "Cannot send friend request to this user");
      }
      if (existing.status === "ACCEPTED") {
        return errorResponse(409, "INVALID_STATE", "You are already friends");
      }
      return errorResponse(409, "INVALID_STATE", "Friend request already pending");
    }

    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO friendships (id, initializer_id, target_id, status, created_at, updated_at)
       VALUES (?, ?, ?, 'PENDING', ?, ?)`
    )
      .bind(id, authUser.sub, targetId, now, now)
      .run();
    const created = await env.DB.prepare(`SELECT * FROM friendships WHERE id = ?`)
      .bind(id)
      .first<Record<string, unknown>>();
    const mapped = await mapFriendshipRow(created!, authUser.sub, env, url);
    broadcastStomp(`/topic/users/${targetId}/friends`, "CREATED", id, mapped);
    return jsonResponse(mapped, 201);
  }

  const acceptMatch = path.match(/^\/api\/v1\/friends\/requests\/([^/]+)\/accept$/);
  if (acceptMatch && method === "PUT") {
    const requesterId = acceptMatch[1];
    const reqRow = await env.DB.prepare(
      `SELECT * FROM friendships WHERE initializer_id = ? AND target_id = ? AND status = 'PENDING'`
    )
      .bind(requesterId, authUser.sub)
      .first<Record<string, unknown>>();
    if (!reqRow) return errorResponse(404, "NOT_FOUND", "Friend request not found");
    await env.DB.prepare(`UPDATE friendships SET status = 'ACCEPTED', updated_at = ? WHERE id = ?`)
      .bind(now, String(reqRow.id))
      .run();
    broadcastStomp(`/topic/users/${requesterId}/friends`, "UPDATED", reqRow.id, {
      id: reqRow.id,
      status: "ACCEPTED",
    });
    return emptyResponse(200);
  }

  const rejectMatch = path.match(/^\/api\/v1\/friends\/requests\/([^/]+)\/reject$/);
  if (rejectMatch && method === "DELETE") {
    const requesterId = rejectMatch[1];
    await env.DB.prepare(
      `DELETE FROM friendships WHERE initializer_id = ? AND target_id = ? AND status = 'PENDING'`
    )
      .bind(requesterId, authUser.sub)
      .run();
    return emptyResponse(204);
  }

  const blockMatch = path.match(/^\/api\/v1\/friends\/block\/([^/]+)$/);
  if (blockMatch) {
    const targetId = blockMatch[1];
    if (method === "POST") {
      await env.DB.prepare(
        `DELETE FROM friendships WHERE (initializer_id = ? AND target_id = ?) OR (initializer_id = ? AND target_id = ?)`
      )
        .bind(authUser.sub, targetId, targetId, authUser.sub)
        .run();
      await env.DB.prepare(
        `INSERT INTO friendships (id, initializer_id, target_id, status, created_at, updated_at)
         VALUES (?, ?, ?, 'BLOCKED', ?, ?)`
      )
        .bind(crypto.randomUUID(), authUser.sub, targetId, now, now)
        .run();
      return emptyResponse(201);
    }
    if (method === "DELETE") {
      await env.DB.prepare(
        `DELETE FROM friendships WHERE initializer_id = ? AND target_id = ? AND status = 'BLOCKED'`
      )
        .bind(authUser.sub, targetId)
        .run();
      return emptyResponse(204);
    }
  }

  const removeFriendMatch = path.match(/^\/api\/v1\/friends\/([^/]+)$/);
  if (removeFriendMatch && method === "DELETE") {
    const targetId = removeFriendMatch[1];
    await env.DB.prepare(
      `DELETE FROM friendships WHERE (initializer_id = ? AND target_id = ?) OR (initializer_id = ? AND target_id = ?)`
    )
      .bind(authUser.sub, targetId, targetId, authUser.sub)
      .run();
    return emptyResponse(204);
  }

  // 13. NotificationController (/api/v1/notifications)
  if (path === "/api/v1/notifications" && method === "GET") {
    const { page, size, offset } = getPageParams(url, 50, 100);
    const rows = await env.DB.prepare(
      `SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`
    )
      .bind(authUser.sub, size + 1, offset)
      .all<Record<string, unknown>>();
    const all = rows.results || [];
    const hasMore = all.length > size;
    return jsonResponse(sliceResponse(all.slice(0, size).map(mapNotification), page, size, hasMore));
  }

  if (path === "/api/v1/notifications/count-unread" && method === "GET") {
    const row = await env.DB.prepare(
      `SELECT COUNT(*) as cnt FROM notifications WHERE user_id = ? AND is_read = 0`
    )
      .bind(authUser.sub)
      .first<{ cnt: number }>();
    const counter = Number(row?.cnt ?? 0);
    return jsonResponse({ counter, unreadCount: counter });
  }

  if ((path === "/api/v1/notifications/read-all" || path === "/api/v1/notifications/raed-all") && method === "PATCH") {
    await env.DB.prepare(`UPDATE notifications SET is_read = 1, updated_at = ? WHERE user_id = ?`)
      .bind(now, authUser.sub)
      .run();
    return emptyResponse(204);
  }

  const notifReadMatch = path.match(/^\/api\/v1\/notifications\/([^/]+)\/read$/);
  if (notifReadMatch && method === "PATCH") {
    await env.DB.prepare(`UPDATE notifications SET is_read = 1, updated_at = ? WHERE id = ? AND user_id = ?`)
      .bind(now, notifReadMatch[1], authUser.sub)
      .run();
    return emptyResponse(204);
  }

  const notifDeleteMatch = path.match(/^\/api\/v1\/notifications\/([^/]+)$/);
  if (notifDeleteMatch && method === "DELETE") {
    await env.DB.prepare(`DELETE FROM notifications WHERE id = ? AND user_id = ?`)
      .bind(notifDeleteMatch[1], authUser.sub)
      .run();
    return emptyResponse(204);
  }

  return null;
}
