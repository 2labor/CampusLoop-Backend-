import {
  RouteContext,
  broadcastStomp,
  emptyResponse,
  errorResponse,
  getPageParams,
  jsonResponse,
  mapEvent,
  mapParticipant,
  normalizeEventCategory,
  normalizeEventStatus,
  normalizeEventType,
  parseJsonBody,
  sliceResponse,
} from "../shared";

export async function handleEventRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, env, url, path, method, now, authUser } = ctx;

  if (!path.startsWith("/api/v1/events")) return null;

  // GET /api/v1/events or /api/v1/events/upcoming
  if ((path === "/api/v1/events" || path === "/api/v1/events/upcoming") && method === "GET") {
    const { page, size, offset } = getPageParams(url, 50, 100);
    const categoryParam = url.searchParams.get("category");
    const rows = categoryParam
      ? await env.DB.prepare(
          `SELECT * FROM events WHERE upper(status) IN ('UPCOMING', 'OPEN') AND upper(category) = upper(?) ORDER BY start_time ASC LIMIT ? OFFSET ?`
        )
          .bind(categoryParam.trim(), size + 1, offset)
          .all<Record<string, unknown>>()
      : await env.DB.prepare(
          `SELECT * FROM events WHERE upper(status) IN ('UPCOMING', 'OPEN') ORDER BY created_at DESC LIMIT ? OFFSET ?`
        )
          .bind(size + 1, offset)
          .all<Record<string, unknown>>();

    const all = rows.results || [];
    const hasMore = all.length > size;
    const items = all.slice(0, size).map(mapEvent);
    return jsonResponse(sliceResponse(items, page, size, hasMore));
  }

  // GET /api/v1/events/my/created
  if (path === "/api/v1/events/my/created" && method === "GET") {
    const { page, size, offset } = getPageParams(url, 50, 100);
    const rows = await env.DB.prepare(
      `SELECT * FROM events WHERE organizer_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`
    )
      .bind(authUser.sub, size + 1, offset)
      .all<Record<string, unknown>>();
    const all = rows.results || [];
    const hasMore = all.length > size;
    return jsonResponse(sliceResponse(all.slice(0, size).map(mapEvent), page, size, hasMore));
  }

  // GET /api/v1/events/my-participants
  if (path === "/api/v1/events/my-participants" && method === "GET") {
    const { page, size, offset } = getPageParams(url, 50, 100);
    const rows = await env.DB.prepare(
      `SELECT * FROM event_participants WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`
    )
      .bind(authUser.sub, size + 1, offset)
      .all<Record<string, unknown>>();
    const all = rows.results || [];
    const hasMore = all.length > size;
    return jsonResponse(sliceResponse(all.slice(0, size).map(mapParticipant), page, size, hasMore));
  }

  // POST /api/v1/events
  if (path === "/api/v1/events" && method === "POST") {
    const body = await parseJsonBody<Record<string, unknown>>(req);
    const title = String(body.title || "").trim();
    const locationName = String(body.locationName || body.campusZone || "").trim();
    const fieldErrors: Record<string, string> = {};
    if (!title) fieldErrors.title = "Title is required";
    if (!locationName) fieldErrors.locationName = "Location name is required";
    if (Object.keys(fieldErrors).length > 0) {
      return errorResponse(400, "VALIDATION_ERROR", "Validation failed", fieldErrors);
    }

    const id = crypto.randomUUID();
    const category = normalizeEventCategory(body.category);
    const eventType = normalizeEventType(body.eventType, body.visibility);
    const visibility = eventType === "CLOSED" ? "PRIVATE" : "PUBLIC";
    const startTime = String(body.startTime || now);
    const endTime = String(body.endTime || startTime);
    const latitude = body.latitude != null ? Number(body.latitude) : 53.3549;
    const longitude = body.longitude != null ? Number(body.longitude) : -6.2797;
    const maxParticipants =
      body.maxParticipants === null || body.maxParticipants === undefined || body.maxParticipants === ""
        ? null
        : Number(body.maxParticipants);

    if (maxParticipants !== null && (!Number.isFinite(maxParticipants) || maxParticipants < 1)) {
      return errorResponse(400, "VALIDATION_ERROR", "Validation failed", {
        maxParticipants: "Max participants must be at least 1",
      });
    }

    await env.DB.prepare(
      `INSERT INTO events (id, title, description, category, visibility, event_type, status, campus_zone, latitude, longitude, start_time, end_time, max_participants, organizer_id, organizer_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'UPCOMING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        title,
        body.description != null ? String(body.description) : "",
        category,
        visibility,
        eventType,
        locationName,
        latitude,
        longitude,
        startTime,
        endTime,
        maxParticipants,
        authUser.sub,
        authUser.username,
        now,
        now
      )
      .run();

    // Auto-add organizer as APPROVED participant (matching Spring Boot)
    const partId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT OR IGNORE INTO event_participants (id, event_id, user_id, username, status, created_at)
       VALUES (?, ?, ?, ?, 'APPROVED', ?)`
    )
      .bind(partId, id, authUser.sub, authUser.username, now)
      .run();

    const created = await env.DB.prepare(`SELECT * FROM events WHERE id = ?`)
      .bind(id)
      .first<Record<string, unknown>>();
    const eventObj = mapEvent(created!);
    broadcastStomp("/topic/events", "CREATED", id, eventObj);
    return jsonResponse(eventObj, 201);
  }

  // DELETE /api/v1/events/{eventId}/cancel
  const cancelMatch = path.match(/^\/api\/v1\/events\/([^/]+)\/cancel$/);
  if (cancelMatch && method === "DELETE") {
    const eventId = cancelMatch[1];
    const existing = await env.DB.prepare(`SELECT * FROM events WHERE id = ?`)
      .bind(eventId)
      .first<Record<string, unknown>>();
    if (!existing) return errorResponse(404, "NOT_FOUND", "Event not found");
    if (String(existing.organizer_id) !== authUser.sub) {
      return errorResponse(403, "ACCESS_DENIED", "Only the event organizer can cancel this event");
    }
    await env.DB.prepare(`UPDATE events SET status = 'CANCELLED', updated_at = ? WHERE id = ?`)
      .bind(now, eventId)
      .run();
    const updated = await env.DB.prepare(`SELECT * FROM events WHERE id = ?`)
      .bind(eventId)
      .first<Record<string, unknown>>();
    const eventObj = mapEvent(updated!);
    broadcastStomp("/topic/events", "UPDATED", eventId, eventObj);
    return jsonResponse(eventObj);
  }

  // PUT /api/v1/events/{eventId}/complete
  const completeMatch = path.match(/^\/api\/v1\/events\/([^/]+)\/complete$/);
  if (completeMatch && method === "PUT") {
    const eventId = completeMatch[1];
    const existing = await env.DB.prepare(`SELECT * FROM events WHERE id = ?`)
      .bind(eventId)
      .first<Record<string, unknown>>();
    if (!existing) return errorResponse(404, "NOT_FOUND", "Event not found");
    if (String(existing.organizer_id) !== authUser.sub) {
      return errorResponse(403, "ACCESS_DENIED", "Only the event organizer can complete this event");
    }
    await env.DB.prepare(`UPDATE events SET status = 'COMPLETED', updated_at = ? WHERE id = ?`)
      .bind(now, eventId)
      .run();
    const updated = await env.DB.prepare(`SELECT * FROM events WHERE id = ?`)
      .bind(eventId)
      .first<Record<string, unknown>>();
    const eventObj = mapEvent(updated!);
    broadcastStomp("/topic/events", "UPDATED", eventId, eventObj);
    return jsonResponse(eventObj);
  }

  // DELETE /api/v1/events/{eventId}/participants/me
  const leaveMatch = path.match(/^\/api\/v1\/events\/([^/]+)\/participants\/me$/);
  if (leaveMatch && method === "DELETE") {
    const eventId = leaveMatch[1];
    const existing = await env.DB.prepare(`SELECT * FROM events WHERE id = ?`)
      .bind(eventId)
      .first<Record<string, unknown>>();
    if (!existing) return errorResponse(404, "NOT_FOUND", "Event not found");
    if (String(existing.organizer_id) === authUser.sub) {
      return errorResponse(400, "BAD_REQUEST", "Event organizer cannot leave their own event");
    }
    await env.DB.prepare(`DELETE FROM event_participants WHERE event_id = ? AND user_id = ?`)
      .bind(eventId, authUser.sub)
      .run();
    broadcastStomp(`/topic/events/${eventId}/participants`, "DELETED", authUser.sub, {
      eventId,
      userId: authUser.sub,
    });
    return emptyResponse(204);
  }

  // PUT /api/v1/events/{eventId}/participants/{targetUserId}?status=APPROVED|REJECTED
  const modPartMatch = path.match(/^\/api\/v1\/events\/([^/]+)\/participants\/([^/]+)$/);
  if (modPartMatch && method === "PUT") {
    const [, eventId, targetUserId] = modPartMatch;
    const statusParam = (url.searchParams.get("status") || "").trim().toUpperCase();
    if (statusParam !== "APPROVED" && statusParam !== "REJECTED") {
      return errorResponse(400, "BAD_REQUEST", "status must be APPROVED or REJECTED");
    }
    const existing = await env.DB.prepare(`SELECT * FROM events WHERE id = ?`)
      .bind(eventId)
      .first<Record<string, unknown>>();
    if (!existing) return errorResponse(404, "NOT_FOUND", "Event not found");
    if (String(existing.organizer_id) !== authUser.sub) {
      return errorResponse(403, "ACCESS_DENIED", "Only the event organizer can moderate participants");
    }
    const part = await env.DB.prepare(
      `SELECT * FROM event_participants WHERE event_id = ? AND user_id = ?`
    )
      .bind(eventId, targetUserId)
      .first<Record<string, unknown>>();
    if (!part) return errorResponse(404, "NOT_FOUND", "Participant request not found");

    if (statusParam === "APPROVED" && existing.max_participants != null) {
      const cnt = await env.DB.prepare(
        `SELECT COUNT(*) as cnt FROM event_participants WHERE event_id = ? AND status = 'APPROVED'`
      )
        .bind(eventId)
        .first<{ cnt: number }>();
      if (part.status !== "APPROVED" && (cnt?.cnt ?? 0) >= Number(existing.max_participants)) {
        return errorResponse(409, "INVALID_STATE", "Event has reached maximum participant capacity");
      }
    }

    await env.DB.prepare(
      `UPDATE event_participants SET status = ? WHERE event_id = ? AND user_id = ?`
    )
      .bind(statusParam, eventId, targetUserId)
      .run();
    const updatedPart = await env.DB.prepare(
      `SELECT * FROM event_participants WHERE event_id = ? AND user_id = ?`
    )
      .bind(eventId, targetUserId)
      .first<Record<string, unknown>>();
    const mapped = mapParticipant(updatedPart!);
    broadcastStomp(`/topic/events/${eventId}/participants`, "UPDATED", targetUserId, mapped);
    return jsonResponse(mapped);
  }

  // GET / POST /api/v1/events/{eventId}/participants
  const participantsMatch = path.match(/^\/api\/v1\/events\/([^/]+)\/participants$/);
  if (participantsMatch) {
    const eventId = participantsMatch[1];
    const existing = await env.DB.prepare(`SELECT * FROM events WHERE id = ?`)
      .bind(eventId)
      .first<Record<string, unknown>>();
    if (!existing) return errorResponse(404, "NOT_FOUND", "Event not found");

    if (method === "GET") {
      const { page, size, offset } = getPageParams(url, 50, 100);
      const rows = await env.DB.prepare(
        `SELECT * FROM event_participants WHERE event_id = ? ORDER BY created_at ASC LIMIT ? OFFSET ?`
      )
        .bind(eventId, size + 1, offset)
        .all<Record<string, unknown>>();
      const all = rows.results || [];
      const hasMore = all.length > size;
      return jsonResponse(sliceResponse(all.slice(0, size).map(mapParticipant), page, size, hasMore));
    }

    if (method === "POST") {
      const evStatus = normalizeEventStatus(existing.status);
      if (evStatus !== "UPCOMING") {
        return errorResponse(409, "INVALID_STATE", `Cannot join event with status ${evStatus}`);
      }
      const already = await env.DB.prepare(
        `SELECT * FROM event_participants WHERE event_id = ? AND user_id = ?`
      )
        .bind(eventId, authUser.sub)
        .first<Record<string, unknown>>();
      if (already) {
        return errorResponse(409, "INVALID_STATE", "You have already joined or requested to join this event");
      }

      const evType = normalizeEventType(existing.event_type, existing.visibility);
      if (evType === "OPEN" && existing.max_participants != null) {
        const cnt = await env.DB.prepare(
          `SELECT COUNT(*) as cnt FROM event_participants WHERE event_id = ? AND status = 'APPROVED'`
        )
          .bind(eventId)
          .first<{ cnt: number }>();
        if ((cnt?.cnt ?? 0) >= Number(existing.max_participants)) {
          return errorResponse(409, "INVALID_STATE", "Event is full");
        }
      }

      const partId = crypto.randomUUID();
      const partStatus = evType === "CLOSED" ? "PENDING" : "APPROVED";
      await env.DB.prepare(
        `INSERT INTO event_participants (id, event_id, user_id, username, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
        .bind(partId, eventId, authUser.sub, authUser.username, partStatus, now)
        .run();

      const partRow = await env.DB.prepare(`SELECT * FROM event_participants WHERE id = ?`)
        .bind(partId)
        .first<Record<string, unknown>>();
      broadcastStomp(
        `/topic/events/${eventId}/participants`,
        "CREATED",
        authUser.sub,
        mapParticipant(partRow!)
      );
      return emptyResponse(201);
    }
  }

  // GET / PUT /api/v1/events/{eventId}
  const singleEventMatch = path.match(/^\/api\/v1\/events\/([^/]+)$/);
  if (singleEventMatch) {
    const eventId = singleEventMatch[1];
    const existing = await env.DB.prepare(`SELECT * FROM events WHERE id = ?`)
      .bind(eventId)
      .first<Record<string, unknown>>();
    if (!existing) return errorResponse(404, "NOT_FOUND", "Event not found");

    if (method === "GET") {
      return jsonResponse(mapEvent(existing));
    }

    if (method === "PUT") {
      if (String(existing.organizer_id) !== authUser.sub) {
        return errorResponse(403, "ACCESS_DENIED", "Only the event organizer can update this event");
      }
      const body = await parseJsonBody<Record<string, unknown>>(req);
      const nextTitle = body.title != null ? String(body.title).trim() : String(existing.title);
      if (!nextTitle) {
        return errorResponse(400, "VALIDATION_ERROR", "Validation failed", { title: "Title cannot be blank" });
      }
      const nextLocation =
        body.locationName != null
          ? String(body.locationName).trim()
          : body.campusZone != null
          ? String(body.campusZone).trim()
          : String(existing.campus_zone);
      const nextCategory = body.category != null ? normalizeEventCategory(body.category) : String(existing.category);
      const nextDesc = body.description !== undefined ? String(body.description || "") : String(existing.description || "");
      const nextStart = body.startTime != null ? String(body.startTime) : String(existing.start_time);
      const nextLat = body.latitude != null ? Number(body.latitude) : Number(existing.latitude ?? 53.3549);
      const nextLng = body.longitude != null ? Number(body.longitude) : Number(existing.longitude ?? -6.2797);
      const nextMax =
        body.maxParticipants === undefined
          ? existing.max_participants
          : body.maxParticipants === null
          ? null
          : Number(body.maxParticipants);

      await env.DB.prepare(
        `UPDATE events SET title = ?, description = ?, category = ?, campus_zone = ?, latitude = ?, longitude = ?, start_time = ?, max_participants = ?, updated_at = ? WHERE id = ?`
      )
        .bind(nextTitle, nextDesc, nextCategory, nextLocation, nextLat, nextLng, nextStart, nextMax, now, eventId)
        .run();

      const updated = await env.DB.prepare(`SELECT * FROM events WHERE id = ?`)
        .bind(eventId)
        .first<Record<string, unknown>>();
      const eventObj = mapEvent(updated!);
      broadcastStomp("/topic/events", "UPDATED", eventId, eventObj);
      return jsonResponse(eventObj);
    }
  }

  return null;
}
