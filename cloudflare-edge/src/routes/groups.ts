import {
  RouteContext,
  emptyResponse,
  errorResponse,
  getPageParams,
  jsonResponse,
  mapAttachment,
  mapGroup,
  mapGroupMember,
  parseJsonBody,
  sliceResponse,
} from "../shared";

async function getGroupMemberCount(env: RouteContext["env"], groupId: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) as cnt FROM group_members WHERE group_id = ? AND status = 'ACTIVE'`
  )
    .bind(groupId)
    .first<{ cnt: number }>();
  return Number(row?.cnt ?? 0);
}

async function enrichPost(
  p: Record<string, unknown>,
  env: RouteContext["env"],
  url: URL
): Promise<Record<string, unknown>> {
  const atts = await env.DB.prepare(`SELECT * FROM attachments WHERE post_id = ?`)
    .bind(String(p.id))
    .all<Record<string, unknown>>();
  const isAnonymous = Boolean(p.is_anonymous);
  return {
    id: String(p.id),
    title: p.title != null ? String(p.title) : null,
    content: String(p.content),
    groupId: String(p.group_id),
    isAnonymous,
    attachments: (atts.results || []).map((a) => mapAttachment(a, env, url)),
    author: isAnonymous
      ? null
      : {
          id: String(p.author_id),
          username: String(p.author_name),
        },
    createdAt: String(p.created_at),
    updatedAt: String(p.updated_at || p.created_at),
  };
}

function mapCommentRow(c: Record<string, unknown>): Record<string, unknown> {
  return {
    id: String(c.id),
    postId: String(c.post_id),
    groupId: String(c.group_id),
    author: {
      id: String(c.author_id),
      username: String(c.author_name),
    },
    content: String(c.content),
    parentId: c.parent_id != null ? String(c.parent_id) : null,
    createdAt: String(c.created_at),
    updatedAt: String(c.updated_at || c.created_at),
  };
}

export async function handleGroupAndPostRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, env, url, path, method, now, authUser } = ctx;

  // PostFeedController: GET /api/v1/posts/feed
  if (path === "/api/v1/posts/feed" && method === "GET") {
    const { page, size, offset } = getPageParams(url, 20, 50);
    const rows = await env.DB.prepare(
      `SELECT p.*, g.name as group_name FROM posts p
       JOIN groups_table g ON p.group_id = g.id
       WHERE p.group_id IN (SELECT group_id FROM group_members WHERE user_id = ?)
          OR g.visibility = 'PUBLIC'
       ORDER BY p.created_at DESC LIMIT ? OFFSET ?`
    )
      .bind(authUser.sub, size + 1, offset)
      .all<Record<string, unknown>>();

    const all = rows.results || [];
    const hasMore = all.length > size;
    const items = await Promise.all(
      all.slice(0, size).map(async (p) => {
        const atts = await env.DB.prepare(`SELECT * FROM attachments WHERE post_id = ?`)
          .bind(String(p.id))
          .all<Record<string, unknown>>();
        const isAnonymous = Boolean(p.is_anonymous);
        return {
          id: String(p.id),
          title: p.title != null ? String(p.title) : null,
          content: String(p.content),
          attachmentResponse: (atts.results || []).map((a) => mapAttachment(a, env, url)),
          groupName: String(p.group_name || "Group"),
          groupId: String(p.group_id),
          isAnonymous,
          authorId: isAnonymous ? null : String(p.author_id),
          authorName: isAnonymous ? null : String(p.author_name),
          createdAt: String(p.created_at),
          updatedAt: String(p.updated_at || p.created_at),
        };
      })
    );
    return jsonResponse(sliceResponse(items, page, size, hasMore));
  }

  if (!path.startsWith("/api/v1/groups")) return null;

  // GET /api/v1/groups
  if (path === "/api/v1/groups" && method === "GET") {
    const { page, size, offset } = getPageParams(url, 50, 100);
    const rows = await env.DB.prepare(`SELECT * FROM groups_table ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .bind(size + 1, offset)
      .all<Record<string, unknown>>();
    const all = rows.results || [];
    const hasMore = all.length > size;
    const items = await Promise.all(
      all.slice(0, size).map(async (g) => mapGroup(g, await getGroupMemberCount(env, String(g.id)), env, url))
    );
    return jsonResponse(sliceResponse(items, page, size, hasMore));
  }

  // GET /api/v1/groups/search?query=...
  if (path === "/api/v1/groups/search" && method === "GET") {
    const q = (url.searchParams.get("query") || "").trim();
    const { page, size, offset } = getPageParams(url, 30, 100);
    const rows = await env.DB.prepare(
      `SELECT * FROM groups_table WHERE lower(name) LIKE lower(?) OR lower(description) LIKE lower(?) ORDER BY created_at DESC LIMIT ? OFFSET ?`
    )
      .bind(`%${q}%`, `%${q}%`, size + 1, offset)
      .all<Record<string, unknown>>();
    const all = rows.results || [];
    const hasMore = all.length > size;
    const items = await Promise.all(
      all.slice(0, size).map(async (g) => mapGroup(g, await getGroupMemberCount(env, String(g.id)), env, url))
    );
    return jsonResponse(sliceResponse(items, page, size, hasMore));
  }

  // POST /api/v1/groups
  if (path === "/api/v1/groups" && method === "POST") {
    const body = await parseJsonBody<Record<string, unknown>>(req);
    const name = String(body.name || "").trim();
    if (!name) {
      return errorResponse(400, "VALIDATION_ERROR", "Validation failed", { name: "Group name is required" });
    }
    const id = crypto.randomUUID();
    const token = `JOIN-${id.slice(0, 8).toUpperCase()}`;
    const isPrivate = body.isPrivate === true || String(body.visibility || "").toUpperCase() === "PRIVATE";
    const visibility = isPrivate ? "PRIVATE" : "PUBLIC";
    await env.DB.prepare(
      `INSERT INTO groups_table (id, name, description, avatar_url, visibility, is_verified, join_token, creator_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
    )
      .bind(id, name, String(body.description || ""), null, visibility, token, authUser.sub, now, now)
      .run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO group_members (id, group_id, user_id, role, status, created_at)
       VALUES (?, ?, ?, 'ADMIN', 'ACTIVE', ?)`
    )
      .bind(crypto.randomUUID(), id, authUser.sub, now)
      .run();

    const created = await env.DB.prepare(`SELECT * FROM groups_table WHERE id = ?`)
      .bind(id)
      .first<Record<string, unknown>>();
    return jsonResponse(mapGroup(created!, 1, env, url), 201);
  }

  // CommentController: /api/v1/groups/{groupId}/posts/{postId}/comments/{commentId}
  const singleCommentMatch = path.match(/^\/api\/v1\/groups\/([^/]+)\/posts\/([^/]+)\/comments\/([^/]+)$/);
  if (singleCommentMatch) {
    const [, , postId, commentId] = singleCommentMatch;
    const existing = await env.DB.prepare(`SELECT * FROM comments WHERE id = ? AND post_id = ?`)
      .bind(commentId, postId)
      .first<Record<string, unknown>>();
    if (!existing) return errorResponse(404, "NOT_FOUND", "Comment not found");

    if (method === "GET") return jsonResponse(mapCommentRow(existing));

    if (method === "PUT") {
      if (String(existing.author_id) !== authUser.sub) {
        return errorResponse(403, "ACCESS_DENIED", "Only the author can edit this comment");
      }
      const body = await parseJsonBody<{ content?: string }>(req);
      const content = String(body.content || "").trim();
      if (!content) {
        return errorResponse(400, "VALIDATION_ERROR", "Validation failed", { content: "Content is required" });
      }
      await env.DB.prepare(`UPDATE comments SET content = ?, updated_at = ? WHERE id = ?`)
        .bind(content, now, commentId)
        .run();
      const updated = await env.DB.prepare(`SELECT * FROM comments WHERE id = ?`)
        .bind(commentId)
        .first<Record<string, unknown>>();
      return jsonResponse(mapCommentRow(updated!));
    }

    if (method === "DELETE") {
      if (String(existing.author_id) !== authUser.sub) {
        return errorResponse(403, "ACCESS_DENIED", "Only the author can delete this comment");
      }
      await env.DB.prepare(`DELETE FROM comments WHERE id = ?`).bind(commentId).run();
      return emptyResponse(204);
    }
  }

  // CommentController: /api/v1/groups/{groupId}/posts/{postId}/comments
  const commentsMatch = path.match(/^\/api\/v1\/groups\/([^/]+)\/posts\/([^/]+)\/comments$/);
  if (commentsMatch) {
    const [, groupId, postId] = commentsMatch;
    if (method === "GET") {
      const { page, size, offset } = getPageParams(url, 50, 100);
      const rows = await env.DB.prepare(
        `SELECT * FROM comments WHERE post_id = ? ORDER BY created_at ASC LIMIT ? OFFSET ?`
      )
        .bind(postId, size + 1, offset)
        .all<Record<string, unknown>>();
      const all = rows.results || [];
      const hasMore = all.length > size;
      return jsonResponse(sliceResponse(all.slice(0, size).map(mapCommentRow), page, size, hasMore));
    }
    if (method === "POST") {
      const body = await parseJsonBody<{ content: string; parentId?: string | null }>(req);
      const content = String(body.content || "").trim();
      if (!content) {
        return errorResponse(400, "VALIDATION_ERROR", "Validation failed", { content: "Content is required" });
      }
      const id = crypto.randomUUID();
      await env.DB.prepare(
        `INSERT INTO comments (id, post_id, group_id, author_id, author_name, content, parent_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(id, postId, groupId, authUser.sub, authUser.username, content, body.parentId ?? null, now, now)
        .run();
      const created = await env.DB.prepare(`SELECT * FROM comments WHERE id = ?`)
        .bind(id)
        .first<Record<string, unknown>>();
      return jsonResponse(mapCommentRow(created!), 201);
    }
  }

  // PostController: /api/v1/groups/{groupId}/posts/{postId}
  const singlePostMatch = path.match(/^\/api\/v1\/groups\/([^/]+)\/posts\/([^/]+)$/);
  if (singlePostMatch) {
    const [, groupId, postId] = singlePostMatch;
    const existing = await env.DB.prepare(`SELECT * FROM posts WHERE id = ? AND group_id = ?`)
      .bind(postId, groupId)
      .first<Record<string, unknown>>();
    if (!existing) return errorResponse(404, "NOT_FOUND", "Post not found");

    if (method === "GET") {
      return jsonResponse(await enrichPost(existing, env, url));
    }
    if (method === "PUT") {
      if (String(existing.author_id) !== authUser.sub) {
        return errorResponse(403, "ACCESS_DENIED", "Only the post author can edit this post");
      }
      const body = await parseJsonBody<{ title?: string | null; content?: string; isAnonymous?: boolean }>(req);
      const nextContent = body.content !== undefined ? String(body.content).trim() : String(existing.content);
      if (!nextContent) {
        return errorResponse(400, "VALIDATION_ERROR", "Validation failed", { content: "Content cannot be blank" });
      }
      const nextTitle = body.title !== undefined ? body.title : existing.title;
      const nextAnon = body.isAnonymous !== undefined ? (body.isAnonymous ? 1 : 0) : Number(existing.is_anonymous);
      await env.DB.prepare(
        `UPDATE posts SET title = ?, content = ?, is_anonymous = ?, updated_at = ? WHERE id = ?`
      )
        .bind(nextTitle ?? "", nextContent, nextAnon, now, postId)
        .run();
      const updated = await env.DB.prepare(`SELECT * FROM posts WHERE id = ?`)
        .bind(postId)
        .first<Record<string, unknown>>();
      return jsonResponse(await enrichPost(updated!, env, url));
    }
    if (method === "DELETE") {
      if (String(existing.author_id) !== authUser.sub) {
        return errorResponse(403, "ACCESS_DENIED", "Only the post author can delete this post");
      }
      await env.DB.prepare(`DELETE FROM comments WHERE post_id = ?`).bind(postId).run();
      await env.DB.prepare(`DELETE FROM attachments WHERE post_id = ?`).bind(postId).run();
      await env.DB.prepare(`DELETE FROM posts WHERE id = ?`).bind(postId).run();
      return emptyResponse(204);
    }
  }

  // PostController: /api/v1/groups/{groupId}/posts
  const postsMatch = path.match(/^\/api\/v1\/groups\/([^/]+)\/posts$/);
  if (postsMatch) {
    const groupId = postsMatch[1];
    if (method === "GET") {
      const { page, size, offset } = getPageParams(url, 20, 100);
      const rows = await env.DB.prepare(
        `SELECT * FROM posts WHERE group_id = ? OR ? = 'all' ORDER BY created_at DESC LIMIT ? OFFSET ?`
      )
        .bind(groupId, groupId, size + 1, offset)
        .all<Record<string, unknown>>();
      const all = rows.results || [];
      const hasMore = all.length > size;
      const enriched = await Promise.all(all.slice(0, size).map((p) => enrichPost(p, env, url)));
      return jsonResponse(sliceResponse(enriched, page, size, hasMore));
    }
    if (method === "POST") {
      const body = await parseJsonBody<{
        title?: string;
        content: string;
        isAnonymous?: boolean;
        attachments?: Array<{
          fileSize: number;
          originalName: string;
          fileType: string;
          fileKey: string;
          mimeType: string;
        }>;
      }>(req);
      const id = crypto.randomUUID();
      const isAnon = body.isAnonymous ? 1 : 0;
      const authorName = isAnon ? "Anonymous Student" : authUser.username;
      await env.DB.prepare(
        `INSERT INTO posts (id, group_id, author_id, author_name, title, content, is_anonymous, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(id, groupId, authUser.sub, authorName, body.title || "Campus Discussion", body.content, isAnon, now, now)
        .run();

      if (body.attachments && Array.isArray(body.attachments)) {
        for (const att of body.attachments) {
          const attId = crypto.randomUUID();
          await env.DB.prepare(
            `INSERT INTO attachments (id, file_size, original_name, file_key, file_type, mime_type, post_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(attId, att.fileSize, att.originalName, att.fileKey, att.fileType, att.mimeType, id, now)
            .run();
        }
      }

      const created = await env.DB.prepare(`SELECT * FROM posts WHERE id = ?`)
        .bind(id)
        .first<Record<string, unknown>>();
      return jsonResponse(await enrichPost(created!, env, url), 201);
    }
  }

  // GroupMembersController: POST /api/v1/groups/{groupId}/members/{targetId}/role
  const roleMatch = path.match(/^\/api\/v1\/groups\/([^/]+)\/members\/([^/]+)\/role$/);
  if (roleMatch && method === "POST") {
    const [, groupId, targetId] = roleMatch;
    const rawBody = await parseJsonBody<unknown>(req);
    const role = (typeof rawBody === "string" ? rawBody : String((rawBody as Record<string, unknown>)?.role || ""))
      .trim()
      .toUpperCase();
    if (!["ADMIN", "MODERATOR", "MEMBER"].includes(role)) {
      return errorResponse(400, "BAD_REQUEST", "Invalid group member role");
    }
    await env.DB.prepare(`UPDATE group_members SET role = ? WHERE group_id = ? AND user_id = ?`)
      .bind(role, groupId, targetId)
      .run();
    const updated = await env.DB.prepare(
      `SELECT gm.*, u.username FROM group_members gm LEFT JOIN users u ON gm.user_id = u.id WHERE gm.group_id = ? AND gm.user_id = ?`
    )
      .bind(groupId, targetId)
      .first<Record<string, unknown>>();
    if (!updated) return errorResponse(404, "NOT_FOUND", "Group member not found");
    return jsonResponse(mapGroupMember(updated));
  }

  // GroupMembersController: POST /api/v1/groups/{groupId}/members/{targetId}/status
  const statusMatch = path.match(/^\/api\/v1\/groups\/([^/]+)\/members\/([^/]+)\/status$/);
  if (statusMatch && method === "POST") {
    const [, groupId, targetId] = statusMatch;
    const rawBody = await parseJsonBody<unknown>(req);
    const status = (typeof rawBody === "string" ? rawBody : String((rawBody as Record<string, unknown>)?.status || ""))
      .trim()
      .toUpperCase();
    if (!["ACTIVE", "BANNED", "PENDING"].includes(status)) {
      return errorResponse(400, "BAD_REQUEST", "Invalid group member status");
    }
    await env.DB.prepare(`UPDATE group_members SET status = ? WHERE group_id = ? AND user_id = ?`)
      .bind(status, groupId, targetId)
      .run();
    const updated = await env.DB.prepare(
      `SELECT gm.*, u.username FROM group_members gm LEFT JOIN users u ON gm.user_id = u.id WHERE gm.group_id = ? AND gm.user_id = ?`
    )
      .bind(groupId, targetId)
      .first<Record<string, unknown>>();
    if (!updated) return errorResponse(404, "NOT_FOUND", "Group member not found");
    return jsonResponse(mapGroupMember(updated));
  }

  // GroupMembersController: GET /api/v1/groups/{groupId}/members
  const membersMatch = path.match(/^\/api\/v1\/groups\/([^/]+)\/members$/);
  if (membersMatch && method === "GET") {
    const groupId = membersMatch[1];
    const { page, size, offset } = getPageParams(url, 50, 100);
    const rows = await env.DB.prepare(
      `SELECT gm.*, u.username FROM group_members gm LEFT JOIN users u ON gm.user_id = u.id WHERE gm.group_id = ? ORDER BY gm.created_at ASC LIMIT ? OFFSET ?`
    )
      .bind(groupId, size + 1, offset)
      .all<Record<string, unknown>>();
    const all = rows.results || [];
    const hasMore = all.length > size;
    return jsonResponse(sliceResponse(all.slice(0, size).map(mapGroupMember), page, size, hasMore));
  }

  // GroupMembersController: POST /api/v1/groups/{groupId}/join
  const joinMatch = path.match(/^\/api\/v1\/groups\/([^/]+)\/join$/);
  if (joinMatch && method === "POST") {
    const groupId = joinMatch[1];
    const grp = await env.DB.prepare(`SELECT * FROM groups_table WHERE id = ?`)
      .bind(groupId)
      .first<Record<string, unknown>>();
    if (!grp) return errorResponse(404, "NOT_FOUND", "Group not found");
    const status = String(grp.visibility || "PUBLIC").toUpperCase() === "PRIVATE" ? "PENDING" : "ACTIVE";
    await env.DB.prepare(
      `INSERT OR IGNORE INTO group_members (id, group_id, user_id, role, status, created_at)
       VALUES (?, ?, ?, 'MEMBER', ?, ?)`
    )
      .bind(crypto.randomUUID(), groupId, authUser.sub, status, now)
      .run();
    const member = await env.DB.prepare(
      `SELECT gm.*, u.username FROM group_members gm LEFT JOIN users u ON gm.user_id = u.id WHERE gm.group_id = ? AND gm.user_id = ?`
    )
      .bind(groupId, authUser.sub)
      .first<Record<string, unknown>>();
    return jsonResponse(mapGroupMember(member!), 201);
  }

  // GroupMembersController: DELETE /api/v1/groups/{groupId}/leave
  const leaveMatch = path.match(/^\/api\/v1\/groups\/([^/]+)\/leave$/);
  if (leaveMatch && method === "DELETE") {
    const groupId = leaveMatch[1];
    await env.DB.prepare(`DELETE FROM group_members WHERE group_id = ? AND user_id = ?`)
      .bind(groupId, authUser.sub)
      .run();
    return emptyResponse(204);
  }

  // GroupController: GET / PUT / DELETE /api/v1/groups/{groupId}
  const singleGroupMatch = path.match(/^\/api\/v1\/groups\/([^/]+)$/);
  if (singleGroupMatch) {
    const groupId = singleGroupMatch[1];
    const existing = await env.DB.prepare(`SELECT * FROM groups_table WHERE id = ?`)
      .bind(groupId)
      .first<Record<string, unknown>>();
    if (!existing) return errorResponse(404, "NOT_FOUND", "Group not found");

    if (method === "GET") {
      return jsonResponse(mapGroup(existing, await getGroupMemberCount(env, groupId), env, url));
    }
    if (method === "PUT") {
      if (String(existing.creator_id) !== authUser.sub) {
        return errorResponse(403, "ACCESS_DENIED", "Only the group creator can update this group");
      }
      const body = await parseJsonBody<Record<string, unknown>>(req);
      const nextName = body.name != null ? String(body.name).trim() : String(existing.name);
      if (!nextName) {
        return errorResponse(400, "VALIDATION_ERROR", "Validation failed", { name: "Group name cannot be blank" });
      }
      const nextDesc = body.description !== undefined ? String(body.description || "") : String(existing.description || "");
      const nextVis =
        body.isPrivate === undefined
          ? String(existing.visibility || "PUBLIC")
          : body.isPrivate
          ? "PRIVATE"
          : "PUBLIC";
      await env.DB.prepare(
        `UPDATE groups_table SET name = ?, description = ?, visibility = ?, updated_at = ? WHERE id = ?`
      )
        .bind(nextName, nextDesc, nextVis, now, groupId)
        .run();
      const updated = await env.DB.prepare(`SELECT * FROM groups_table WHERE id = ?`)
        .bind(groupId)
        .first<Record<string, unknown>>();
      return jsonResponse(mapGroup(updated!, await getGroupMemberCount(env, groupId), env, url));
    }
    if (method === "DELETE") {
      if (String(existing.creator_id) !== authUser.sub) {
        return errorResponse(403, "ACCESS_DENIED", "Only the group creator can delete this group");
      }
      await env.DB.prepare(`DELETE FROM comments WHERE group_id = ?`).bind(groupId).run();
      await env.DB.prepare(`DELETE FROM posts WHERE group_id = ?`).bind(groupId).run();
      await env.DB.prepare(`DELETE FROM group_members WHERE group_id = ?`).bind(groupId).run();
      await env.DB.prepare(`DELETE FROM groups_table WHERE id = ?`).bind(groupId).run();
      return emptyResponse(204);
    }
  }

  return null;
}
