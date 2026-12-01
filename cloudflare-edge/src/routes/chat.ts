import {
  RouteContext,
  broadcastStomp,
  emptyResponse,
  errorResponse,
  getPageParams,
  jsonResponse,
  mapAttachment,
  mapChannel,
  mapChannelMember,
  parseJsonBody,
  sliceResponse,
} from "../shared";

async function enrichMessage(
  m: Record<string, unknown>,
  env: RouteContext["env"],
  url: URL
): Promise<Record<string, unknown>> {
  const atts = await env.DB.prepare(`SELECT * FROM attachments WHERE message_id = ?`)
    .bind(Number(m.id))
    .all<Record<string, unknown>>();
  return {
    id: Number(m.id),
    content: String(m.content),
    senderName: String(m.sender_name),
    channelId: Number(m.channel_id),
    attachments: (atts.results || []).map((a) => mapAttachment(a, env, url)),
    parentContent: m.parent_content != null ? String(m.parent_content) : null,
    createdAt: String(m.created_at),
    updatedAt: String(m.updated_at || m.created_at),
  };
}

export async function handleChatRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, env, url, path, method, now, authUser } = ctx;

  if (!path.startsWith("/api/v1/channels")) return null;

  // POST /api/v1/channels
  if (path === "/api/v1/channels" && method === "POST") {
    const body = await parseJsonBody<{ groupId?: string | null; name?: string | null; type?: string }>(req);
    const id = Date.now();
    const chType = (body.type || "GROUP_TEXT").toUpperCase();
    await env.DB.prepare(
      `INSERT INTO channels (id, name, type, group_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(id, body.name ?? null, chType, body.groupId ?? null, now, now)
      .run();
    await env.DB.prepare(
      `INSERT OR IGNORE INTO channel_members (id, channel_id, user_id, username, created_at, updated_at, last_read_message_id)
       VALUES (?, ?, ?, ?, ?, ?, 0)`
    )
      .bind(Date.now() + 1, id, authUser.sub, authUser.username, now, now)
      .run();
    const created = await env.DB.prepare(`SELECT * FROM channels WHERE id = ?`)
      .bind(id)
      .first<Record<string, unknown>>();
    return jsonResponse(mapChannel(created!), 201);
  }

  // GET /api/v1/channels/me
  if (path === "/api/v1/channels/me" && method === "GET") {
    const { page, size, offset } = getPageParams(url, 30, 100);
    const rows = await env.DB.prepare(
      `SELECT c.* FROM channels c
       LEFT JOIN channel_members cm ON c.id = cm.channel_id AND cm.user_id = ?
       WHERE cm.user_id IS NOT NULL OR c.type = 'GROUP_TEXT'
       ORDER BY COALESCE(c.last_activity_at, c.updated_at, c.created_at) DESC
       LIMIT ? OFFSET ?`
    )
      .bind(authUser.sub, size + 1, offset)
      .all<Record<string, unknown>>();
    const all = rows.results || [];
    const hasMore = all.length > size;
    return jsonResponse(sliceResponse(all.slice(0, size).map(mapChannel), page, size, hasMore));
  }

  // GET /api/v1/channels/my-channels (DirectChannelResponse slice)
  if (path === "/api/v1/channels/my-channels" && method === "GET") {
    const { page, size, offset } = getPageParams(url, 20, 100);
    const rows = await env.DB.prepare(
      `SELECT c.*, cm.last_read_message_id FROM channels c
       JOIN channel_members cm ON c.id = cm.channel_id AND cm.user_id = ?
       WHERE c.type = 'DIRECT'
       ORDER BY COALESCE(c.last_activity_at, c.updated_at, c.created_at) DESC
       LIMIT ? OFFSET ?`
    )
      .bind(authUser.sub, size + 1, offset)
      .all<Record<string, unknown>>();

    const all = rows.results || [];
    const hasMore = all.length > size;
    const items = await Promise.all(
      all.slice(0, size).map(async (c) => {
        const channelId = Number(c.id);
        const counterpart = await env.DB.prepare(
          `SELECT cm.user_id, cm.username, u.first_name, u.last_name
           FROM channel_members cm
           LEFT JOIN users u ON cm.user_id = u.id
           WHERE cm.channel_id = ? AND cm.user_id != ?
           LIMIT 1`
        )
          .bind(channelId, authUser.sub)
          .first<Record<string, unknown>>();

        const lastRead = Number(c.last_read_message_id ?? 0);
        const unreadRow = await env.DB.prepare(
          `SELECT COUNT(*) as cnt FROM messages WHERE channel_id = ? AND id > ? AND sender_id != ?`
        )
          .bind(channelId, lastRead, authUser.sub)
          .first<{ cnt: number }>();

        const fullName = counterpart
          ? [counterpart.first_name, counterpart.last_name].filter(Boolean).join(" ").trim() ||
            String(counterpart.username || "Student")
          : String(c.name || "Direct Chat");

        return {
          id: channelId,
          userId: counterpart ? String(counterpart.user_id) : authUser.sub,
          name: fullName,
          lastMessage: c.last_message_content != null ? String(c.last_message_content) : null,
          isMine: c.last_sender_id != null && String(c.last_sender_id) === authUser.sub,
          lastActivityAt: String(c.last_activity_at || c.updated_at || c.created_at),
          unreadCount: Number(unreadRow?.cnt ?? 0),
        };
      })
    );
    return jsonResponse(sliceResponse(items, page, size, hasMore));
  }

  // POST /api/v1/channels/direct?userId=...
  if (path === "/api/v1/channels/direct" && method === "POST") {
    const targetUserId = (url.searchParams.get("userId") || "").trim();
    if (!targetUserId) {
      return errorResponse(400, "BAD_REQUEST", "userId query parameter is required");
    }

    // Reuse existing direct channel between these two users if one exists
    const existing = await env.DB.prepare(
      `SELECT c.* FROM channels c
       JOIN channel_members cm1 ON c.id = cm1.channel_id AND cm1.user_id = ?
       JOIN channel_members cm2 ON c.id = cm2.channel_id AND cm2.user_id = ?
       WHERE c.type = 'DIRECT'
       LIMIT 1`
    )
      .bind(authUser.sub, targetUserId)
      .first<Record<string, unknown>>();

    if (existing) {
      return jsonResponse(mapChannel(existing));
    }

    const targetUser = await env.DB.prepare(`SELECT id, username FROM users WHERE id = ?`)
      .bind(targetUserId)
      .first<{ id: string; username: string }>();
    const targetName = targetUser?.username || `user_${targetUserId.slice(0, 6)}`;

    const id = Date.now();
    await env.DB.prepare(
      `INSERT INTO channels (id, name, type, group_id, created_at, updated_at, last_activity_at)
       VALUES (?, ?, 'DIRECT', NULL, ?, ?, ?)`
    )
      .bind(id, `${authUser.username} & ${targetName}`, now, now, now)
      .run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO channel_members (id, channel_id, user_id, username, created_at, updated_at, last_read_message_id)
       VALUES (?, ?, ?, ?, ?, ?, 0)`
    )
      .bind(id + 1, id, authUser.sub, authUser.username, now, now)
      .run();

    if (targetUserId !== authUser.sub) {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO channel_members (id, channel_id, user_id, username, created_at, updated_at, last_read_message_id)
         VALUES (?, ?, ?, ?, ?, ?, 0)`
      )
        .bind(id + 2, id, targetUserId, targetName, now, now)
        .run();
    }

    const created = await env.DB.prepare(`SELECT * FROM channels WHERE id = ?`)
      .bind(id)
      .first<Record<string, unknown>>();
    return jsonResponse(mapChannel(created!));
  }

  // GET /api/v1/channels/group/{groupId}
  const groupChannelsMatch = path.match(/^\/api\/v1\/channels\/group\/([^/]+)$/);
  if (groupChannelsMatch && method === "GET") {
    const { page, size, offset } = getPageParams(url, 50, 100);
    const rows = await env.DB.prepare(
      `SELECT * FROM channels WHERE group_id = ? ORDER BY created_at ASC LIMIT ? OFFSET ?`
    )
      .bind(groupChannelsMatch[1], size + 1, offset)
      .all<Record<string, unknown>>();
    const all = rows.results || [];
    const hasMore = all.length > size;
    return jsonResponse(sliceResponse(all.slice(0, size).map(mapChannel), page, size, hasMore));
  }

  // GET /api/v1/channels/{channelId}/messages/last
  const lastMsgMatch = path.match(/^\/api\/v1\/channels\/(\d+)\/messages\/last$/);
  if (lastMsgMatch && method === "GET") {
    const channelId = Number(lastMsgMatch[1]);
    const m = await env.DB.prepare(`SELECT * FROM messages WHERE channel_id = ? ORDER BY id DESC LIMIT 1`)
      .bind(channelId)
      .first<Record<string, unknown>>();
    if (!m) return errorResponse(404, "NOT_FOUND", "Message not found");
    return jsonResponse({
      id: Number(m.id),
      content: String(m.content),
      senderName: String(m.sender_name),
      createdAt: String(m.created_at),
    });
  }

  // GET / PUT / DELETE /api/v1/channels/{channelId}/messages/{messageId}
  const singleMsgMatch = path.match(/^\/api\/v1\/channels\/(\d+)\/messages\/(\d+)$/);
  if (singleMsgMatch) {
    const channelId = Number(singleMsgMatch[1]);
    const messageId = Number(singleMsgMatch[2]);
    const existing = await env.DB.prepare(`SELECT * FROM messages WHERE id = ? AND channel_id = ?`)
      .bind(messageId, channelId)
      .first<Record<string, unknown>>();
    if (!existing) return errorResponse(404, "NOT_FOUND", "Message not found");

    if (method === "GET") {
      return jsonResponse(await enrichMessage(existing, env, url));
    }
    if (method === "PUT") {
      if (String(existing.sender_id) !== authUser.sub) {
        return errorResponse(403, "ACCESS_DENIED", "Only the sender can edit this message");
      }
      const body = await parseJsonBody<{ content?: string }>(req);
      const content = String(body.content || "").trim();
      if (!content) {
        return errorResponse(400, "VALIDATION_ERROR", "Validation failed", { content: "Content cannot be blank" });
      }
      await env.DB.prepare(`UPDATE messages SET content = ?, updated_at = ? WHERE id = ?`)
        .bind(content, now, messageId)
        .run();
      await env.DB.prepare(
        `UPDATE channels SET last_message_content = CASE WHEN last_message_id = ? THEN ? ELSE last_message_content END, updated_at = ? WHERE id = ?`
      )
        .bind(messageId, content, now, channelId)
        .run();
      const updated = await env.DB.prepare(`SELECT * FROM messages WHERE id = ?`)
        .bind(messageId)
        .first<Record<string, unknown>>();
      const msgResp = await enrichMessage(updated!, env, url);
      broadcastStomp(`/topic/channels/${channelId}/messages`, "UPDATED", messageId, msgResp);
      return jsonResponse(msgResp);
    }
    if (method === "DELETE") {
      if (String(existing.sender_id) !== authUser.sub) {
        return errorResponse(403, "ACCESS_DENIED", "Only the sender can delete this message");
      }
      await env.DB.prepare(`DELETE FROM attachments WHERE message_id = ?`).bind(messageId).run();
      await env.DB.prepare(`DELETE FROM messages WHERE id = ?`).bind(messageId).run();
      broadcastStomp(`/topic/channels/${channelId}/messages`, "DELETED", messageId, null);
      return emptyResponse(204);
    }
  }

  // GET / POST /api/v1/channels/{channelId}/messages
  const msgListMatch = path.match(/^\/api\/v1\/channels\/(\d+)\/messages$/);
  if (msgListMatch) {
    const channelId = Number(msgListMatch[1]);
    if (method === "GET") {
      const { page, size, offset } = getPageParams(url, 40, 100);
      const cursorRaw = url.searchParams.get("cursorId");
      const cursorId = cursorRaw ? Number(cursorRaw) : null;
      const direction = (url.searchParams.get("direction") || "BEFORE").toUpperCase();

      const rows =
        cursorId && Number.isFinite(cursorId)
          ? direction === "AFTER"
            ? await env.DB.prepare(
                `SELECT * FROM messages WHERE channel_id = ? AND id > ? ORDER BY id ASC LIMIT ?`
              )
                .bind(channelId, cursorId, size + 1)
                .all<Record<string, unknown>>()
            : await env.DB.prepare(
                `SELECT * FROM messages WHERE channel_id = ? AND id < ? ORDER BY id DESC LIMIT ?`
              )
                .bind(channelId, cursorId, size + 1)
                .all<Record<string, unknown>>()
          : await env.DB.prepare(
              `SELECT * FROM messages WHERE channel_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`
            )
              .bind(channelId, size + 1, offset)
              .all<Record<string, unknown>>();

      const all = rows.results || [];
      const hasMore = all.length > size;
      const enriched = await Promise.all(all.slice(0, size).map((m) => enrichMessage(m, env, url)));
      return jsonResponse(sliceResponse(enriched, page, size, hasMore));
    }

    if (method === "POST") {
      const body = await parseJsonBody<{
        content: string;
        parentMessageId?: number | null;
        attachments?: Array<{
          fileSize: number;
          originalName: string;
          fileType: string;
          fileKey: string;
          mimeType: string;
        }>;
      }>(req);

      const id = Date.now();
      let parentContent: string | null = null;
      if (body.parentMessageId) {
        const parent = await env.DB.prepare(`SELECT content FROM messages WHERE id = ?`)
          .bind(body.parentMessageId)
          .first<{ content: string }>();
        parentContent = parent?.content ?? null;
      }

      const content = String(body.content || "");
      await env.DB.prepare(
        `INSERT INTO messages (id, channel_id, sender_id, sender_name, content, parent_message_id, parent_content, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(id, channelId, authUser.sub, authUser.username, content, body.parentMessageId ?? null, parentContent, now, now)
        .run();

      await env.DB.prepare(
        `UPDATE channels SET last_message_id = ?, last_message_content = ?, last_sender_id = ?, last_activity_at = ?, updated_at = ? WHERE id = ?`
      )
        .bind(id, content, authUser.sub, now, now, channelId)
        .run();

      if (body.attachments && Array.isArray(body.attachments)) {
        for (const att of body.attachments) {
          const attId = crypto.randomUUID();
          await env.DB.prepare(
            `INSERT INTO attachments (id, file_size, original_name, file_key, file_type, mime_type, message_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(attId, att.fileSize, att.originalName, att.fileKey, att.fileType, att.mimeType, id, now)
            .run();
        }
      }

      const created = await env.DB.prepare(`SELECT * FROM messages WHERE id = ?`)
        .bind(id)
        .first<Record<string, unknown>>();
      const msgResp = await enrichMessage(created!, env, url);
      broadcastStomp(`/topic/channels/${channelId}/messages`, "CREATED", id, msgResp);
      return jsonResponse(msgResp, 201);
    }
  }

  // POST / PATCH /api/v1/channels/{channelId}/read?messageId=...
  const readMatch = path.match(/^\/api\/v1\/channels\/(\d+)\/read$/);
  if (readMatch && (method === "POST" || method === "PATCH")) {
    const channelId = Number(readMatch[1]);
    const messageId = Number(url.searchParams.get("messageId") || 0);
    await env.DB.prepare(
      `UPDATE channel_members SET last_read_message_id = MAX(last_read_message_id, ?), updated_at = ? WHERE channel_id = ? AND user_id = ?`
    )
      .bind(messageId, now, channelId, authUser.sub)
      .run();
    return emptyResponse(204);
  }

  // DELETE /api/v1/channels/{channelId}/members/{memberId}
  const removeMemberMatch = path.match(/^\/api\/v1\/channels\/(\d+)\/members\/(\d+)$/);
  if (removeMemberMatch && method === "DELETE") {
    const channelId = Number(removeMemberMatch[1]);
    const memberId = Number(removeMemberMatch[2]);
    await env.DB.prepare(`DELETE FROM channel_members WHERE channel_id = ? AND id = ?`)
      .bind(channelId, memberId)
      .run();
    return emptyResponse(204);
  }

  // GET / POST /api/v1/channels/{channelId}/members
  const channelMembersMatch = path.match(/^\/api\/v1\/channels\/(\d+)\/members$/);
  if (channelMembersMatch) {
    const channelId = Number(channelMembersMatch[1]);
    if (method === "GET") {
      const { page, size, offset } = getPageParams(url, 50, 100);
      const rows = await env.DB.prepare(
        `SELECT * FROM channel_members WHERE channel_id = ? ORDER BY created_at ASC LIMIT ? OFFSET ?`
      )
        .bind(channelId, size + 1, offset)
        .all<Record<string, unknown>>();
      const all = rows.results || [];
      const hasMore = all.length > size;
      return jsonResponse(sliceResponse(all.slice(0, size).map(mapChannelMember), page, size, hasMore));
    }
    if (method === "POST") {
      const targetUserId = (url.searchParams.get("userId") || "").trim();
      if (!targetUserId) {
        return errorResponse(400, "BAD_REQUEST", "userId query parameter is required");
      }
      const user = await env.DB.prepare(`SELECT id, username FROM users WHERE id = ?`)
        .bind(targetUserId)
        .first<{ id: string; username: string }>();
      const username = user?.username || `user_${targetUserId.slice(0, 6)}`;
      const memberId = Date.now();
      await env.DB.prepare(
        `INSERT OR IGNORE INTO channel_members (id, channel_id, user_id, username, created_at, updated_at, last_read_message_id)
         VALUES (?, ?, ?, ?, ?, ?, 0)`
      )
        .bind(memberId, channelId, targetUserId, username, now, now)
        .run();
      const row = await env.DB.prepare(
        `SELECT * FROM channel_members WHERE channel_id = ? AND user_id = ?`
      )
        .bind(channelId, targetUserId)
        .first<Record<string, unknown>>();
      return jsonResponse(mapChannelMember(row!), 201);
    }
  }

  // GET / PUT / DELETE /api/v1/channels/{channelId}
  const singleChannelMatch = path.match(/^\/api\/v1\/channels\/(\d+)$/);
  if (singleChannelMatch) {
    const channelId = Number(singleChannelMatch[1]);
    const existing = await env.DB.prepare(`SELECT * FROM channels WHERE id = ?`)
      .bind(channelId)
      .first<Record<string, unknown>>();
    if (!existing) return errorResponse(404, "NOT_FOUND", "Channel not found");

    if (method === "GET") return jsonResponse(mapChannel(existing));

    if (method === "PUT") {
      const body = await parseJsonBody<{ name?: string }>(req);
      const name = String(body.name || "").trim();
      if (!name) {
        return errorResponse(400, "VALIDATION_ERROR", "Validation failed", { name: "Channel name is required" });
      }
      await env.DB.prepare(`UPDATE channels SET name = ?, updated_at = ? WHERE id = ?`)
        .bind(name, now, channelId)
        .run();
      const updated = await env.DB.prepare(`SELECT * FROM channels WHERE id = ?`)
        .bind(channelId)
        .first<Record<string, unknown>>();
      return jsonResponse(mapChannel(updated!));
    }

    if (method === "DELETE") {
      await env.DB.prepare(`DELETE FROM messages WHERE channel_id = ?`).bind(channelId).run();
      await env.DB.prepare(`DELETE FROM channel_members WHERE channel_id = ?`).bind(channelId).run();
      await env.DB.prepare(`DELETE FROM channels WHERE id = ?`).bind(channelId).run();
      return emptyResponse(204);
    }
  }

  return null;
}
