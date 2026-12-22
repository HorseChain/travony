/**
 * Smart Relay inside the chat: builds the two cards the assistant shows
 * (`seat_relay` = options to book, `seat_trip` = the live seat). Everything a
 * card shows comes from the same engine the booking endpoint re-runs, so a card
 * is a preview and never a promise; the rider's tap is what books.
 */
import { eq } from "drizzle-orm";
import { db } from "./db";
import { users } from "@shared/schema";
import { SeatError, findActiveSeat, findOptions, previewSquadJoin, type MatchRequest } from "./seatSlicing";

export interface RelayPoint { address: string; lat: number; lng: number }

type OptionView = Awaited<ReturnType<typeof findOptions>>["recommended"];

function cardOption(v: NonNullable<OptionView>, now: Date) {
  const t = v.leg_2_trunk;
  const pickupAt = new Date(t.estimated_pickup_timestamp).getTime();
  const dropAt = new Date(t.estimated_dropoff_timestamp).getTime();
  return {
    streamId: v.stream_id,
    pickupNodeId: t.pickup_node_id,
    dropoffNodeId: t.dropoff_node_id,
    pickupName: t.pickup_node_name,
    dropoffName: t.dropoff_node_name,
    fareAed: v.fare_aed,
    doorToDoorSec: v.door_to_door_sec,
    vehicleInSec: Math.max(0, Math.round((pickupAt - now.getTime()) / 1000)),
    rideSec: Math.max(0, Math.round((dropAt - pickupAt) / 1000)),
    leg1: { mode: v.leg_1_feeder.mode, sec: v.leg_1_feeder.eta_sec },
    leg3: { mode: v.leg_3_last_mile.mode, sec: v.leg_3_last_mile.eta_sec },
    simulated: v.simulated,
  };
}
export type RelayCardOption = ReturnType<typeof cardOption>;

async function walletOf(userId: string): Promise<number> {
  const [u] = await db.select({ w: users.walletBalance }).from(users).where(eq(users.id, userId));
  return Math.round((Number.parseFloat(u?.w || "0") || 0) * 100) / 100;
}

/** Options for a trip, or null when no moving vehicle fits (the chat then offers a normal ride). */
export async function buildSeatRelayCard(userId: string, pickup: RelayPoint, dropoff: RelayPoint) {
  const request: MatchRequest = {
    origin: { lat: pickup.lat, lng: pickup.lng }, destination: { lat: dropoff.lat, lng: dropoff.lng },
    seatsNeeded: 1, constraints: { genderPreference: "ANY", maxWalkMeters: 350, allowMicromobility: true },
  };
  try {
    const r = await Promise.race([
      findOptions(request),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500)),
    ]);
    if (!r || !r.recommended) return null;
    const now = new Date();
    return {
      type: "seat_relay" as const,
      pickup, dropoff, request,
      options: [r.recommended, ...r.alternatives].map((o) => cardOption(o, now)),
      guardrail: r.effective.guardrailApplied ? { reason: String(r.effective.reason), maxWalkMeters: r.effective.maxWalkMeters } : null,
      walletBalance: await walletOf(userId),
      squadToken: null as string | null,
    };
  } catch (e) {
    if (!(e instanceof SeatError)) console.error("[assistant] seat options failed:", (e as any)?.message || e);
    return null;
  }
}

/** A friend's invite code: one option on the host's vehicle, heading to the host's drop-off. */
export async function buildSquadJoinCard(userId: string, token: string, pickup: RelayPoint) {
  const p = await previewSquadJoin(userId, token, { lat: pickup.lat, lng: pickup.lng });
  return {
    type: "seat_relay" as const,
    pickup, dropoff: p.dropoff, request: p.request,
    options: [cardOption(p.option, new Date())],
    guardrail: null,
    walletBalance: await walletOf(userId),
    squadToken: token,
  };
}

export async function activeSeatCard(userId: string) {
  const b = await findActiveSeat(userId);
  return b ? { type: "seat_trip" as const, bookingId: b.id } : null;
}

/** "join ride <24-character code>" — the code is case-sensitive, so it is read from the original text. */
export function extractSquadToken(text: string): string | null {
  if (!/\bjoin\b/i.test(text)) return null;
  const m = text.match(/(?:^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{24})(?![A-Za-z0-9_-])/);
  return m ? m[1] : null;
}
