// Pure helpers for /api/tv/now (no DB imports so they are unit-testable).

/** A stream is "live" only if its host confirmed publishing this recently. */
export const PUBLISH_CONFIRM_MS = 30_000;

export function isPublishingConfirmed(
  post: { isLive: boolean; endedAt: Date | string | null; hostLastSeenAt: Date | string | null },
  now: number = Date.now(),
): boolean {
  if (!post.isLive || post.endedAt) return false;
  if (!post.hostLastSeenAt) return false;
  const seen = new Date(post.hostLastSeenAt).getTime();
  return Number.isFinite(seen) && now - seen <= PUBLISH_CONFIRM_MS;
}

export interface NextScheduledSession {
  starts_at: string;
  title: string | null;
}

/** Reads NEXT_LIVE_SESSION_ISO / NEXT_LIVE_TITLE. Null if unset, invalid, or in the past. */
export function nextScheduledSession(
  env: Record<string, string | undefined> = process.env,
  now: number = Date.now(),
): NextScheduledSession | null {
  const raw = (env.NEXT_LIVE_SESSION_ISO || "").trim();
  if (!raw) return null;
  const t = Date.parse(raw);
  if (!Number.isFinite(t) || t <= now) return null;
  const title = (env.NEXT_LIVE_TITLE || "").trim();
  return { starts_at: new Date(t).toISOString(), title: title || null };
}

export function offAirPayload(now: number = Date.now()) {
  return { live: false, featured: null, next_scheduled_session: nextScheduledSession(process.env, now) };
}
