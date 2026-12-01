export interface Env {
  DB: D1Database;
  AUTH_KV: KVNamespace;
  JWT_SECRET: string;
  PUBLIC_URL: string;
}

export interface AuthUser {
  sub: string;
  username: string;
  email: string;
  role?: string;
}

export interface RouteContext {
  req: Request;
  env: Env;
  url: URL;
  path: string;
  method: string;
  now: string;
  authUser: AuthUser;
}

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
    },
  });
}

export function emptyResponse(status = 204): Response {
  return new Response(null, { status, headers: CORS_HEADERS });
}

export type ApiErrorCode =
  | "BAD_REQUEST"
  | "INVALID_STATE"
  | "NOT_FOUND"
  | "ACCESS_DENIED"
  | "VALIDATION_ERROR"
  | "INVALID_REQUEST"
  | "UNAUTHORIZED"
  | "INTERNAL_ERROR";

export interface ErrorResponsePayload {
  status: number;
  code: ApiErrorCode;
  message: string;
  timestamp: string;
  fieldErrors: Record<string, string> | null;
}

export class HttpError extends Error {
  status: number;
  code: ApiErrorCode;
  fieldErrors: Record<string, string> | null;

  constructor(
    status: number,
    code: ApiErrorCode,
    message: string,
    fieldErrors: Record<string, string> | null = null
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.fieldErrors = fieldErrors;
  }
}

export function errorResponse(
  status: number,
  code: ApiErrorCode,
  message: string,
  fieldErrors: Record<string, string> | null = null
): Response {
  const payload: ErrorResponsePayload = {
    status,
    code,
    message,
    timestamp: new Date().toISOString(),
    fieldErrors,
  };
  return jsonResponse(payload, status);
}

export async function parseJsonBody<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new HttpError(400, "INVALID_REQUEST", "Malformed JSON or invalid parameter type");
  }
}

export function getPageParams(url: URL, defaultSize = 20, maxSize = 100): { page: number; size: number; offset: number } {
  const rawPage = Number(url.searchParams.get("page") ?? 0);
  const rawSize = Number(url.searchParams.get("size") ?? defaultSize);
  const page = Number.isFinite(rawPage) ? Math.max(0, Math.floor(rawPage)) : 0;
  const size = Number.isFinite(rawSize) ? Math.min(maxSize, Math.max(1, Math.floor(rawSize))) : defaultSize;
  return { page, size, offset: page * size };
}

export function sliceResponse<T>(
  content: T[],
  page = 0,
  size = 20,
  hasMore?: boolean
): Record<string, unknown> {
  const last = hasMore !== undefined ? !hasMore : content.length < size;
  return {
    content,
    pageable: {
      pageNumber: page,
      pageSize: size,
    },
    size,
    number: page,
    first: page === 0,
    last,
    numberOfElements: content.length,
    empty: content.length === 0,
  };
}

export function resolveMediaUrl(env: Env, url: URL, rawKeyOrUrl: unknown): string | null {
  if (!rawKeyOrUrl) return null;
  const str = String(rawKeyOrUrl).trim();
  if (!str) return null;
  if (/^https?:\/\//i.test(str)) return str;
  const origin = env.PUBLIC_URL || url.origin;
  return `${origin}/api/v1/storage/object/${encodeURIComponent(str)}`;
}

// Active WebSocket STOMP connections in isolate
export const activeSockets = new Set<WebSocket>();

export function broadcastStomp(
  destination: string,
  action: "CREATED" | "UPDATED" | "DELETED",
  entityId: unknown,
  payload: unknown
): void {
  const body = JSON.stringify({
    action,
    entityId,
    payload,
    timestamp: new Date().toISOString(),
  });
  const frame = `MESSAGE\ndestination:${destination}\ncontent-type:application/json\nsubscription:sub-0\nmessage-id:${Date.now()}\n\n${body}\0`;
  for (const ws of activeSockets) {
    try {
      ws.send(frame);
    } catch {
      activeSockets.delete(ws);
    }
  }
}

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const VALID_INTERESTS = new Set([
  "PROGRAMMING",
  "AI_ML",
  "CYBERSECURITY",
  "WEB_DEV",
  "MOBILE_DEV",
  "GAMING",
  "SPORTS",
  "MUSIC",
  "READING",
  "STARTUPS",
  "DESIGN",
  "HACKATHONS",
  "LANGUAGES",
  "PHOTOGRAPHY",
]);

function normalizeInterest(raw: string): string | null {
  const u = raw.trim().toUpperCase();
  if (VALID_INTERESTS.has(u)) return u;
  switch (u) {
    case "CODING":
    case "TECH":
      return "PROGRAMMING";
    case "COFFEE":
      return "STARTUPS";
    default:
      return null;
  }
}

export function mapUserProfile(u: Record<string, unknown>, env: Env, url: URL): Record<string, unknown> {
  let rawInterests: string[] = [];
  try {
    const parsed = JSON.parse(String(u.interests || "[]"));
    if (Array.isArray(parsed)) rawInterests = parsed.map(String);
  } catch {
    rawInterests = [];
  }
  const interests = Array.from(
    new Set(rawInterests.map(normalizeInterest).filter((v): v is string => v !== null))
  );

  const first = String(u.first_name || "").trim();
  const last = String(u.last_name || "").trim();
  const fullName = [first, last].filter(Boolean).join(" ") || String(u.username || "Student");

  return {
    id: String(u.id),
    userId: String(u.id),
    username: String(u.username),
    email: u.email ? String(u.email) : undefined,
    fullName,
    firstName: first,
    lastName: last,
    avatarUrl: resolveMediaUrl(env, url, u.avatar_key),
    bio: u.bio != null ? String(u.bio) : null,
    course: u.course != null ? String(u.course) : null,
    academicYear: u.academic_year != null ? Number(u.academic_year) : null,
    campus: u.campus_zone != null ? String(u.campus_zone) : null,
    campusZone: u.campus_zone != null ? String(u.campus_zone) : null,
    activityStatus: u.activity_status != null ? String(u.activity_status) : null,
    interests,
  };
}

export function normalizeEventCategory(raw: unknown): string {
  const upper = String(raw || "STUDY").trim().toUpperCase();
  switch (upper) {
    case "STUDY":
    case "SPORT":
    case "ENTERTAINMENT":
    case "IT":
    case "COMPETITION":
    case "EDUCATION":
      return upper;
    case "SPORTS":
    case "FITNESS":
      return "SPORT";
    case "TECH":
    case "CODING":
      return "IT";
    case "COFFEE":
    case "SOCIAL":
    case "MUSIC":
    case "GAMING":
      return "ENTERTAINMENT";
    default:
      return "STUDY";
  }
}

export function normalizeEventStatus(raw: unknown): string {
  const upper = String(raw || "UPCOMING").trim().toUpperCase();
  switch (upper) {
    case "OPEN":
    case "UPCOMING":
      return "UPCOMING";
    case "PENDING":
    case "COMPLETED":
    case "CANCELLED":
      return upper;
    default:
      return "UPCOMING";
  }
}

export function normalizeEventType(rawType: unknown, rawVisibility: unknown): string {
  const t = String(rawType || "").trim().toUpperCase();
  if (t === "OPEN" || t === "CLOSED") return t;
  const v = String(rawVisibility || "PUBLIC").trim().toUpperCase();
  return v === "PRIVATE" || v === "CLOSED" ? "CLOSED" : "OPEN";
}

export function mapEvent(e: Record<string, unknown>): Record<string, unknown> {
  const category = normalizeEventCategory(e.category);
  const eventType = normalizeEventType(e.event_type, e.visibility);
  const eventStatus = normalizeEventStatus(e.status);
  const locationName = String(e.campus_zone || "Central Quad");
  return {
    id: String(e.id),
    title: String(e.title),
    description: e.description != null ? String(e.description) : null,
    category,
    eventType,
    eventStatus,
    visibility: e.visibility ? String(e.visibility) : eventType === "CLOSED" ? "PRIVATE" : "PUBLIC",
    status: eventStatus,
    campusZone: locationName,
    locationName,
    latitude: e.latitude != null ? Number(e.latitude) : 53.3549,
    longitude: e.longitude != null ? Number(e.longitude) : -6.2797,
    startTime: String(e.start_time),
    endTime: e.end_time ? String(e.end_time) : String(e.start_time),
    maxParticipants: e.max_participants != null ? Number(e.max_participants) : null,
    creatorId: String(e.organizer_id),
    organizerId: String(e.organizer_id),
    organizerName: e.organizer_name ? String(e.organizer_name) : null,
    createdAt: String(e.created_at),
    updatedAt: String(e.updated_at || e.created_at),
  };
}

export function mapParticipant(p: Record<string, unknown>): Record<string, unknown> {
  return {
    id: String(p.id),
    eventId: String(p.event_id),
    userId: String(p.user_id),
    username: String(p.username),
    status: String(p.status || "APPROVED"),
    joinedAt: String(p.created_at),
  };
}

export function mapGroup(g: Record<string, unknown>, memberCount: number, env: Env, url: URL): Record<string, unknown> {
  const visibility = String(g.visibility || "PUBLIC").toUpperCase();
  const isPrivate = visibility === "PRIVATE";
  return {
    id: String(g.id),
    name: String(g.name),
    description: g.description != null ? String(g.description) : null,
    avatarUrl: resolveMediaUrl(env, url, g.avatar_url),
    isPrivate,
    visibility,
    isVerified: Boolean(g.is_verified),
    creatorId: String(g.creator_id),
    memberCount,
    joinToken: g.join_token ? String(g.join_token) : undefined,
    createdAt: String(g.created_at),
  };
}

export function mapGroupMember(gm: Record<string, unknown>): Record<string, unknown> {
  return {
    id: String(gm.id),
    userId: String(gm.user_id),
    username: String(gm.username || "Student"),
    role: String(gm.role || "MEMBER").toUpperCase(),
    status: String(gm.status || "ACTIVE").toUpperCase(),
    joinedAt: String(gm.created_at),
  };
}

export function mapAttachment(a: Record<string, unknown>, env: Env, url: URL): Record<string, unknown> {
  return {
    id: String(a.id),
    fileSize: Number(a.file_size),
    originalName: String(a.original_name),
    mediaUrl: `${env.PUBLIC_URL || url.origin}/api/v1/storage/object/${encodeURIComponent(String(a.file_key))}`,
    mimeType: String(a.mime_type),
    type: String(a.file_type),
    createdAt: String(a.created_at),
  };
}

export function mapChannel(c: Record<string, unknown>): Record<string, unknown> {
  return {
    id: Number(c.id),
    name: c.name != null ? String(c.name) : null,
    type: String(c.type || "GROUP_TEXT"),
    groupId: c.group_id != null ? String(c.group_id) : null,
    createdAt: String(c.created_at),
    updatedAt: String(c.updated_at || c.created_at),
  };
}

export function mapChannelMember(cm: Record<string, unknown>): Record<string, unknown> {
  return {
    id: Number(cm.id),
    userId: String(cm.user_id),
    username: String(cm.username),
    channelId: Number(cm.channel_id),
    createdAt: String(cm.created_at),
    updatedAt: String(cm.updated_at || cm.created_at),
  };
}

export function mapNotification(n: Record<string, unknown>): Record<string, unknown> {
  const updated = String(n.updated_at || n.created_at);
  return {
    id: String(n.id),
    title: String(n.title),
    message: String(n.message),
    type: String(n.type || "SYSTEM_ANNOUNCEMENT"),
    referenceId: n.reference_id != null ? String(n.reference_id) : null,
    isRead: Boolean(n.is_read),
    createdAt: String(n.created_at),
    updateAt: updated,
    updatedAt: updated,
  };
}
