// Funnel telemetry: append-only events for the live-journey loop.
import { Router } from "express";
import { db } from "./db";
import { funnelEvents, ridePosts } from "@shared/schema";
import { and, eq } from "drizzle-orm";
import { getWriteUser } from "./agoraStreaming";

export const FUNNEL_EVENT_NAMES = [
  "tv_page_opened",
  "host_go_live_attempted",
  "host_first_frame_published",
  "viewer_first_frame_rendered",
  "viewer_watch_30s",
  "viewer_watch_120s",
  "stream_reconnect",
  "stream_failed",
  "ride_booking_started",
  "ride_completed",
] as const;
export const FUNNEL_ROLES = ["viewer", "driver", "rider"] as const;

export interface FunnelInput {
  userId?: string | null;
  anonymousId?: string | null;
  role: string;
  streamId?: string | null;
  eventName: string;
  metadata?: unknown;
}

/** Returns an error string, or null when valid. Pure — unit-testable. */
export function validateFunnelInput(i: FunnelInput): string | null {
  if (!(FUNNEL_EVENT_NAMES as readonly string[]).includes(i.eventName)) return "unknown event_name";
  if (!(FUNNEL_ROLES as readonly string[]).includes(i.role)) return "invalid role";
  if (!i.userId && !i.anonymousId) return "anonymous_id required";
  if (i.metadata !== undefined && i.metadata !== null) {
    if (typeof i.metadata !== "object" || Array.isArray(i.metadata)) return "metadata must be an object";
    if (JSON.stringify(i.metadata).length > 2000) return "metadata too large";
  }
  return null;
}

/** Server-side logging. Never throws — telemetry must not break a request. */
export async function logFunnelEvent(i: FunnelInput): Promise<void> {
  try {
    const err = validateFunnelInput(i);
    if (err) { console.warn("[funnel] rejected:", err, i.eventName); return; }
    await db.insert(funnelEvents).values({
      userId: i.userId ?? null,
      anonymousId: i.anonymousId ? String(i.anonymousId).slice(0, 64) : null,
      role: i.role,
      streamId: i.streamId ? String(i.streamId).slice(0, 64) : null,
      eventName: i.eventName,
      metadata: (i.metadata as object) ?? {},
    });
  } catch (e: any) {
    console.error("[funnel] insert failed:", e?.message || e);
  }
}

export const funnelRouter = Router();
const hits = new Map<string, { n: number; t: number }>();

funnelRouter.post("/api/funnel/event", async (req, res) => {
  try {
    const ip = req.ip || "?";
    const now = Date.now();
    const h = hits.get(ip);
    if (!h || now - h.t > 60_000) hits.set(ip, { n: 1, t: now });
    else if (++h.n > 120) return res.status(429).json({ error: "slow down" });

    const user = await getWriteUser(req).catch(() => null);
    const b = req.body || {};
    const input: FunnelInput = {
      userId: user?.id ?? null,
      anonymousId: typeof b.anonymous_id === "string" ? b.anonymous_id : null,
      role: String(b.role || ""),
      streamId: typeof b.stream_id === "string" ? b.stream_id : null,
      eventName: String(b.event_name || ""),
      metadata: b.metadata,
    };
    const err = validateFunnelInput(input);
    if (err) return res.status(400).json({ error: err });
    await logFunnelEvent(input);
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: "failed" });
  }
});

/** ride_completed — records whether the ride had a live stream attached. */
export async function logRideCompletedEvent(ride: { id: string; customerId: string }): Promise<void> {
  try {
    const [post] = await db
      .select({ id: ridePosts.id })
      .from(ridePosts)
      .where(and(eq(ridePosts.rideId, ride.id), eq(ridePosts.type, "stream")))
      .limit(1);
    await logFunnelEvent({
      userId: ride.customerId,
      role: "rider",
      streamId: post?.id ?? null,
      eventName: "ride_completed",
      metadata: { from_live_stream: !!post, ride_id: ride.id },
    });
  } catch (e: any) {
    console.error("[funnel] ride_completed failed:", e?.message || e);
  }
}
