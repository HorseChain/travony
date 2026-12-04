// Driver presence: a driver is "online" only with a heartbeat in the last 30s
// from an authenticated T Driver session. Dispatch uses the SQL condition below.
import { createHash } from "crypto";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { drivers } from "@shared/schema";

export const PRESENCE_FRESH_MS = 30_000;

export function sessionFingerprint(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Pure check used by tests and anywhere a row is already loaded. */
export function isHeartbeatFresh(
  lastHeartbeatAt: Date | string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!lastHeartbeatAt) return false;
  const t = new Date(lastHeartbeatAt).getTime();
  return Number.isFinite(t) && now - t <= PRESENCE_FRESH_MS;
}

/** Pure dispatch rule: approved + online + fresh heartbeat + session matches. */
export function isDispatchable(
  d: { status: string; isOnline: boolean | null; lastHeartbeatAt: Date | string | null; activeSessionId: string | null },
  liveSessionFingerprints: string[],
  now: number = Date.now(),
): boolean {
  return (
    d.status === "approved" &&
    d.isOnline === true &&
    isHeartbeatFresh(d.lastHeartbeatAt, now) &&
    !!d.activeSessionId &&
    liveSessionFingerprints.includes(d.activeSessionId)
  );
}

/** SQL equivalent of isDispatchable — add to any query on `drivers`. */
export function dispatchableDriverSql() {
  return sql`(
    ${drivers.status} = 'approved'
    AND ${drivers.isOnline} = true
    AND ${drivers.lastHeartbeatAt} IS NOT NULL
    AND ${drivers.lastHeartbeatAt} >= now() - interval '30 seconds'
    AND ${drivers.activeSessionId} IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM sessions s
      WHERE s.user_id = ${drivers.userId}
        AND s.expires_at > now()
        AND encode(sha256(convert_to(s.token, 'UTF8')), 'hex') = ${drivers.activeSessionId}
    )
  )`;
}

/** Record a heartbeat from an authenticated driver session. */
export async function recordDriverHeartbeat(userId: string, token: string): Promise<boolean> {
  const r = await db.execute(sql`
    UPDATE drivers
    SET last_heartbeat_at = now(), active_session_id = ${sessionFingerprint(token)}
    WHERE user_id = ${userId}
    RETURNING id`);
  return ((r as any).rows?.length ?? 0) > 0;
}

/**
 * One-time startup cleanup: reset is_online=true flags that have no fresh
 * heartbeat and no active ride. Idempotent; never touches other columns.
 */
export async function cleanupStaleOnlineFlags(): Promise<number> {
  const r = await db.execute(sql`
    UPDATE drivers d
    SET is_online = false
    WHERE d.is_online = true
      AND (d.last_heartbeat_at IS NULL OR d.last_heartbeat_at < now() - interval '30 seconds')
      AND NOT EXISTS (
        SELECT 1 FROM rides r
        WHERE r.driver_id = d.id AND r.status IN ('accepted','arriving','started','in_progress')
      )
    RETURNING d.id`);
  const n = (r as any).rows?.length ?? 0;
  console.log(`[presence] startup cleanup reset ${n} stale is_online flag(s)`);
  return n;
}
