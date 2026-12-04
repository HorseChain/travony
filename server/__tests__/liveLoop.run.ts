/**
 * Tests for the live-loop fixes: heartbeat expiry, /api/tv/now state rules,
 * dispatch session matching, and funnel event validation.
 * Run: npx tsx server/__tests__/liveLoop.run.ts
 * The DB section runs real SQL against the dev database and cleans up after itself.
 */
import { isHeartbeatFresh, isDispatchable, sessionFingerprint, PRESENCE_FRESH_MS, dispatchableDriverSql, cleanupStaleOnlineFlags } from "../driverPresence";
import { isPublishingConfirmed, nextScheduledSession } from "../tvState";
import { validateFunnelInput } from "../funnelEvents";

let passed = 0, failed = 0;
function expect(label: string, actual: any, expected: any) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}\n    expected ${JSON.stringify(expected)}\n    actual   ${JSON.stringify(actual)}`); }
}
const NOW = Date.parse("2026-12-04T10:00:00Z");
const ago = (ms: number) => new Date(NOW - ms);

console.log("\nHeartbeat expiry");
expect("no heartbeat → offline", isHeartbeatFresh(null, NOW), false);
expect("10s old → fresh", isHeartbeatFresh(ago(10_000), NOW), true);
expect("exactly 30s → fresh", isHeartbeatFresh(ago(PRESENCE_FRESH_MS), NOW), true);
expect("31s old → offline", isHeartbeatFresh(ago(31_000), NOW), false);

console.log("\n/api/tv/now state");
const post = (o: any = {}) => ({ isLive: true, endedAt: null, hostLastSeenAt: ago(5_000), ...o });
expect("live + fresh publish → live", isPublishingConfirmed(post(), NOW), true);
expect("never confirmed → not live", isPublishingConfirmed(post({ hostLastSeenAt: null }), NOW), false);
expect("stale 31s → not live", isPublishingConfirmed(post({ hostLastSeenAt: ago(31_000) }), NOW), false);
expect("ended → not live", isPublishingConfirmed(post({ endedAt: ago(1000) }), NOW), false);
expect("isLive=false → not live", isPublishingConfirmed(post({ isLive: false }), NOW), false);
expect("next session from env", nextScheduledSession({ NEXT_LIVE_SESSION_ISO: "2026-12-05T18:00:00Z", NEXT_LIVE_TITLE: "Dubai night drive" }, NOW),
  { starts_at: "2026-12-05T18:00:00.000Z", title: "Dubai night drive" });
expect("unset env → null", nextScheduledSession({}, NOW), null);
expect("invalid date → null", nextScheduledSession({ NEXT_LIVE_SESSION_ISO: "soon" }, NOW), null);
expect("past date → null", nextScheduledSession({ NEXT_LIVE_SESSION_ISO: "2026-01-01T00:00:00Z" }, NOW), null);

console.log("\nDispatch session matching (pure)");
const fp = sessionFingerprint("tok-A");
const base = { status: "approved", isOnline: true, lastHeartbeatAt: ago(5_000), activeSessionId: fp };
expect("approved+online+fresh+session match → dispatch", isDispatchable(base, [fp], NOW), true);
expect("session not among live sessions → no", isDispatchable(base, [sessionFingerprint("tok-B")], NOW), false);
expect("no active session → no", isDispatchable({ ...base, activeSessionId: null }, [fp], NOW), false);
expect("pending driver → no", isDispatchable({ ...base, status: "pending" }, [fp], NOW), false);
expect("stale heartbeat → no", isDispatchable({ ...base, lastHeartbeatAt: ago(60_000) }, [fp], NOW), false);
expect("offline flag → no", isDispatchable({ ...base, isOnline: false }, [fp], NOW), false);

console.log("\nFunnel validation");
expect("valid", validateFunnelInput({ anonymousId: "a1", role: "viewer", eventName: "tv_page_opened", metadata: { is_live_at_open: true } }), null);
expect("unknown event", validateFunnelInput({ anonymousId: "a1", role: "viewer", eventName: "nope" }), "unknown event_name");
expect("bad role", validateFunnelInput({ anonymousId: "a1", role: "admin", eventName: "tv_page_opened" }), "invalid role");
expect("needs an id", validateFunnelInput({ role: "viewer", eventName: "tv_page_opened" }), "anonymous_id required");

async function dbSection() {
  console.log("\nDispatch + cleanup against the real database (SQL)");
  const { db } = await import("../db");
  const { sql } = await import("drizzle-orm");
  const { randomBytes } = await import("crypto");
  const tag = randomBytes(4).toString("hex");
  const uid = `t-${tag}`, did = `d-${tag}`, tokenGood = `tok-${tag}`;
  const uid2 = `t2-${tag}`, did2 = `d2-${tag}`;
  try {
    for (const [u, e] of [[uid, "a"], [uid2, "b"]])
      await db.execute(sql`INSERT INTO users (id,email,name,phone,role) VALUES (${u}, ${e + tag + "@t.test"}, 'T', ${"+9" + tag + e}, 'driver')`);
    await db.execute(sql`INSERT INTO drivers (id,user_id,status,is_online,last_heartbeat_at,active_session_id) VALUES (${did}, ${uid}, 'approved', true, now(), ${sessionFingerprint(tokenGood)})`);
    await db.execute(sql`INSERT INTO drivers (id,user_id,status,is_online,last_heartbeat_at,active_session_id) VALUES (${did2}, ${uid2}, 'approved', true, now(), ${sessionFingerprint("other")})`);
    await db.execute(sql`INSERT INTO sessions (token,user_id,role,expires_at) VALUES (${tokenGood}, ${uid}, 'driver', now() + interval '1 day')`);
    // uid2 has NO live session matching its active_session_id
    const { drivers } = await import("@shared/schema");
    const rows = await db.select({ id: drivers.id }).from(drivers).where(dispatchableDriverSql());
    const ids = rows.map((r: any) => r.id);
    expect("driver with matching live session is dispatchable", ids.includes(did), true);
    expect("driver whose session doesn't match is NOT dispatchable", ids.includes(did2), false);

    await db.execute(sql`UPDATE drivers SET last_heartbeat_at = now() - interval '40 seconds' WHERE id = ${did}`);
    const rows2 = await db.select({ id: drivers.id }).from(drivers).where(dispatchableDriverSql());
    expect("40s-stale heartbeat drops out of dispatch", rows2.map((r: any) => r.id).includes(did), false);

    await cleanupStaleOnlineFlags();
    const [after] = (await db.execute(sql`SELECT is_online FROM drivers WHERE id = ${did}`) as any).rows;
    const [fresh] = (await db.execute(sql`SELECT is_online FROM drivers WHERE id = ${did2}`) as any).rows;
    expect("startup cleanup resets stale is_online", after.is_online, false);
    expect("startup cleanup leaves fresh-heartbeat driver", fresh.is_online, true);
  } finally {
    await db.execute(sql`DELETE FROM sessions WHERE token = ${tokenGood}`).catch(() => {});
    await db.execute(sql`DELETE FROM drivers WHERE id IN (${did}, ${did2})`).catch(() => {});
    await db.execute(sql`DELETE FROM users WHERE id IN (${uid}, ${uid2})`).catch(() => {});
  }
}

dbSection()
  .catch((e) => { failed++; console.error("DB section error:", e?.message || e); })
  .finally(() => {
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
