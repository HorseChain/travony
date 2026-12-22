/**
 * Seat slicing: database layer (switch `seatSlicing`).
 *
 * Riders board vehicles that are already moving. The matching maths lives in
 * seatEngine.ts; this file loads state, re-runs the engine under a per-stream
 * advisory lock before any booking is written (the server never trusts a client
 * quote), and runs the real-time rules:
 *  - SEAT_FREED_SOON when an onboard rider is 240 s from their drop-off,
 *  - transfer recovery: a rider more than 90 s late is released and re-booked
 *    on the next vehicle with a 0.00 AED penalty,
 *  - a 120 s squad invite that credits 20% of the fare to both riders,
 *  - a simulated BLE handshake that moves a booking to ONBOARD.
 *
 * Honesty rules: `transfer_insured` is always false (no insurer is connected),
 * simulated vehicles are labelled and never pay out money, WOMEN_ONLY is only
 * offered by simulated vehicles (there is no verified gender data for drivers).
 */
import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { randomBytes, randomUUID } from "crypto";
import { db, pool } from "./db";
import { seatNodes, seatStreams, seatIntents, seatBookings, seatEvents, driverPermits, users, drivers, rides, cardPayments, type SeatStream, type SeatBooking } from "@shared/schema";
import { buildPath, densify, corridorCells, nodeCell, pointAt, projectOnPath, haversineM, type Path, type LL } from "./seatGeo";
import {
  matchIntent, secondsToReach, DEFAULT_SPEED_KMH, WALK_SPEED_MS, SCOOTER_SPEED_MS, SCOOTER_UNLOCK_SEC, STREET_FACTOR,
  type IntentInput, type NodeLite, type StreamCtx, type SeatOption, type Weather, type Mode,
} from "./seatEngine";
import { recycleSimulatedStream } from "./seatSim";
import { creditUserWallet, recordPlatformLedger } from "./walletService";
import { notifyUser } from "./notificationService";
import { settleRide } from "./settlement";
import { CardError, getSavedCard, placeHold, releaseSeatHolds } from "./riderCard";
import { detectRegionFromCoordinates, getRegionByCode } from "./regionService";

export const SEAT_FREED_SOON_SEC = 240;
export const RELEASE_LATE_SEC = 90;
export const SQUAD_TOKEN_TTL_SEC = 120;
export const SQUAD_CREDIT_RATE = 0.2;
/** Anti-farming limits on the platform-funded squad credit. */
export const SQUAD_CREDIT_MAX_AED = 10;
export const SQUAD_CREDITS_PER_DAY = 2;
export type SeatPayment = "wallet" | "cash" | "card";
export const BLE_BOARD_METERS = 3;
export const BOARD_VEHICLE_RADIUS_M = 120;
export const REAL_STREAM_FRESH_MS = 60_000;
const MAX_REBOOKS = 3;
const PALETTE = ["#00F5D4", "#FF006E", "#FFBE0B", "#8338EC", "#FB5607", "#3A86FF", "#80ED99", "#F15BB5"];

export class SeatError extends Error {
  constructor(public status: number, message: string, public extra?: Record<string, unknown>) { super(message); }
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => Number(v);

// ---------------------------------------------------------------------------
// Ambient context (server-derived so a rider cannot loosen the heat/rain guardrail)
// ---------------------------------------------------------------------------
const ambientCache = new Map<string, { at: number; v: { tempCelsius: number; weather: Weather; source: string } }>();

export function weatherFromOpenMeteo(code: number | null, visibilityM: number | null): Weather {
  if (code === 45 || code === 48) return "DUST";
  if (visibilityM != null && visibilityM < 3000) return "DUST";
  if (code != null && code >= 51) return "RAIN";
  return "CLEAR";
}

export async function getAmbient(lat: number, lng: number): Promise<{ tempCelsius: number; weather: Weather; source: string }> {
  const key = `${lat.toFixed(1)},${lng.toFixed(1)}`;
  const hit = ambientCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.v;
  try {
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lng.toFixed(3)}&current=temperature_2m,weather_code,visibility`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) throw new Error(`open-meteo ${r.status}`);
    const j: any = await r.json();
    const t = Number(j?.current?.temperature_2m);
    if (!Number.isFinite(t)) throw new Error("no temperature");
    const v = { tempCelsius: t, weather: weatherFromOpenMeteo(j.current.weather_code ?? null, j.current.visibility ?? null), source: "open-meteo" };
    ambientCache.set(key, { at: Date.now(), v });
    return v;
  } catch {
    // Unknown conditions: take the cautious side (no scooters, short walks) and say so.
    return { tempCelsius: 35, weather: "CLEAR", source: "unavailable" };
  }
}

// ---------------------------------------------------------------------------
// Loading state
// ---------------------------------------------------------------------------
type Ex = any; // db or a transaction

const pathCache = new Map<string, { path: Path; corridor: Set<string>; len: number }>();
function pathFor(s: SeatStream) {
  const poly = s.polyline as LL[];
  const hit = pathCache.get(s.id);
  if (hit && hit.len === poly.length) return hit;
  const v = { path: buildPath(poly), corridor: new Set(s.h3Corridor as string[]), len: poly.length };
  pathCache.set(s.id, v);
  return v;
}

export const speedMsOf = (s: Pick<SeatStream, "speedKmh">) => Math.max(s.speedKmh || DEFAULT_SPEED_KMH, 15) / 3.6;

export function liveProgressM(s: SeatStream, now: Date): number {
  const { path } = pathFor(s);
  if (s.isSimulated) return Math.max(0, Math.min(path.total, ((now.getTime() - s.startedAt.getTime()) / 1000) * speedMsOf(s)));
  const extra = Math.min(10, Math.max(0, (now.getTime() - s.progressAt.getTime()) / 1000)) * speedMsOf(s);
  return Math.min(path.total, s.progressM + extra);
}

export async function loadNodes(ex: Ex = db): Promise<NodeLite[]> {
  const rows = await ex.select().from(seatNodes);
  return rows.map((n: any) => ({ id: n.id, name: n.name, lat: num(n.lat), lng: num(n.lng), h3Cell: n.h3Cell, hasScooterDock: n.hasScooterDock, shadedWaiting: n.shadedWaiting, maxDwellSec: n.maxDwellSec, simulated: n.isSimulated }));
}

export async function loadContexts(now: Date, ex: Ex = db, onlyStreamId?: string): Promise<StreamCtx[]> {
  const fresh = new Date(now.getTime() - REAL_STREAM_FRESH_MS);
  const rows: SeatStream[] = await ex.select().from(seatStreams).where(and(
    sql`${seatStreams.status} <> 'COMPLETED'`,
    sql`(${seatStreams.isSimulated} = true OR ${seatStreams.updatedAt} > ${fresh})`,
    onlyStreamId ? eq(seatStreams.id, onlyStreamId) : undefined,
  ));
  if (!rows.length) return [];
  const bookings: SeatBooking[] = await ex.select().from(seatBookings).where(and(
    inArray(seatBookings.streamId, rows.map((r) => r.id)),
    inArray(seatBookings.status, ["CONFIRMED", "ONBOARD"]),
  ));
  return rows.map((s) => {
    const { path, corridor } = pathFor(s);
    return {
      id: s.id, simulated: s.isSimulated, totalSeats: s.totalSeats, genderFilter: s.genderFilter as any, fleetLicenseVerified: s.fleetLicenseVerified,
      status: s.status, speedMs: speedMsOf(s), maxDetourBudgetSec: s.maxDetourBudgetSec, detourUsedSec: s.detourUsedSec,
      path, corridor, progressM: liveProgressM(s, now),
      intervals: bookings.filter((b) => b.streamId === s.id).map((b) => ({ fromM: b.pickupAlongM, toM: b.dropoffAlongM, seatIndexes: b.seatIndexes as number[] })),
    };
  });
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------
export interface MatchRequest {
  origin: { lat: number; lng: number };
  destination: { lat: number; lng: number };
  seatsNeeded?: number;
  constraints?: { genderPreference?: string; hasLuggage?: boolean; maxWalkMeters?: number; allowMicromobility?: boolean };
}

function inRange(v: unknown, lo: number, hi: number): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n >= lo && n <= hi ? n : null;
}

export async function parseIntent(b: MatchRequest, ambientOverride?: { tempCelsius: number; weather: Weather }): Promise<{ intent: IntentInput; ambientSource: string }> {
  const oLat = inRange(b?.origin?.lat, -90, 90), oLng = inRange(b?.origin?.lng, -180, 180);
  const dLat = inRange(b?.destination?.lat, -90, 90), dLng = inRange(b?.destination?.lng, -180, 180);
  if (oLat == null || oLng == null || dLat == null || dLng == null) throw new SeatError(400, "Origin and destination need valid coordinates");
  const seats = b.seatsNeeded == null ? 1 : Number(b.seatsNeeded);
  if (!Number.isInteger(seats) || seats < 1 || seats > 4) throw new SeatError(400, "seatsNeeded must be 1 to 4");
  const c = b.constraints || {};
  const gender = c.genderPreference === "WOMEN_ONLY" ? "WOMEN_ONLY" : "ANY";
  const maxWalk = c.maxWalkMeters == null ? 350 : Number(c.maxWalkMeters);
  if (!Number.isFinite(maxWalk) || maxWalk < 50 || maxWalk > 350) throw new SeatError(400, "maxWalkMeters must be 50 to 350");
  const ambient = ambientOverride
    ? { ...ambientOverride, source: "supplied" }
    : await getAmbient(oLat, oLng);
  return {
    ambientSource: ambient.source,
    intent: {
      origin: { lat: oLat, lng: oLng }, destination: { lat: dLat, lng: dLng }, seatsNeeded: seats,
      constraints: { genderPreference: gender, hasLuggage: c.hasLuggage === true, maxWalkMeters: maxWalk, allowMicromobility: c.allowMicromobility !== false },
      ambient: { tempCelsius: ambient.tempCelsius, weather: ambient.weather },
    },
  };
}

export function optionView(o: SeatOption, simulated: boolean) {
  return {
    stream_id: o.streamId,
    simulated,
    leg_1_feeder: { mode: o.leg1.mode, start_coords: o.leg1.startCoords, target_node_id: o.leg1.targetNodeId, eta_sec: o.leg1.etaSec, distance_m: o.leg1.distanceM },
    leg_2_trunk: {
      pickup_node_id: o.pickupNode.id, pickup_node_name: o.pickupNode.name,
      pickup_coords: { lat: o.pickupNode.lat, lng: o.pickupNode.lng },
      dropoff_node_id: o.dropoffNode.id, dropoff_node_name: o.dropoffNode.name,
      dropoff_coords: { lat: o.dropoffNode.lat, lng: o.dropoffNode.lng },
      estimated_pickup_timestamp: o.pickupAt.toISOString(), estimated_dropoff_timestamp: o.dropoffAt.toISOString(),
      seat_index: o.seatIndexes[0], trunk_km: o.trunkKm, projected_occupancy: o.projectedOccupancy,
    },
    leg_3_last_mile: { mode: o.leg3.mode, start_node_id: o.leg3.startNodeId, end_coords: o.leg3.endCoords, eta_sec: o.leg3.etaSec, distance_m: o.leg3.distanceM },
    fare_aed: o.fareAed,
    door_to_door_sec: o.doorToDoorSec,
    wait_at_node_sec: Math.max(0, o.tDriverArriveSec - o.tRiderArriveSec),
    added_detour_sec: o.addedDetourSec,
    transfer_insured: false,
  };
}

export async function findOptions(req: MatchRequest, now = new Date(), ambientOverride?: { tempCelsius: number; weather: Weather }) {
  const { intent, ambientSource } = await parseIntent(req, ambientOverride);
  const [nodes, ctxs] = await Promise.all([loadNodes(), loadContexts(now)]);
  const m = matchIntent(intent, nodes, ctxs, now);
  const sim = new Map((await db.select({ id: seatStreams.id, s: seatStreams.isSimulated }).from(seatStreams).where(inArray(seatStreams.id, m.options.map((o) => o.streamId).concat(["-"])))).map((r) => [r.id, r.s]));
  return {
    intent, ambientSource, effective: m.effective,
    recommended: m.options[0] ? optionView(m.options[0], !!sim.get(m.options[0].streamId)) : null,
    alternatives: m.options.slice(1).map((o) => optionView(o, !!sim.get(o.streamId))),
    candidates: { pickup_nodes: m.candidatePickupNodes, dropoff_nodes: m.candidateDropoffNodes },
    raw: m.options,
  };
}

// ---------------------------------------------------------------------------
// Bookings
// ---------------------------------------------------------------------------
async function logEvent(ex: Ex, streamId: string | null, bookingId: string | null, kind: string, detail?: Record<string, unknown>) {
  await ex.insert(seatEvents).values({ streamId, bookingId, kind, detail: detail ?? null });
}

export async function refreshStreamSeats(ex: Ex, streamId: string) {
  const [s] = await ex.select().from(seatStreams).where(eq(seatStreams.id, streamId));
  if (!s || s.status === "COMPLETED") return;
  const bs: SeatBooking[] = await ex.select().from(seatBookings).where(and(eq(seatBookings.streamId, streamId), eq(seatBookings.status, "ONBOARD")));
  const onboard = bs.reduce((n, b) => n + b.seatsCount, 0);
  const virtual = bs.filter((b) => b.seatFreedSoonAt).reduce((n, b) => n + b.seatsCount, 0);
  await ex.update(seatStreams).set({
    availableSeats: Math.max(0, s.totalSeats - onboard), virtualFreeSeats: virtual,
    status: onboard >= s.totalSeats ? "FULL" : "STREAMING", updatedAt: s.isSimulated ? s.updatedAt : new Date(),
  }).where(eq(seatStreams.id, streamId));
}

function pickColor(used: string[]): string {
  return PALETTE.find((c) => !used.includes(c)) ?? PALETTE[used.length % PALETTE.length];
}

export interface BookArgs {
  riderId: string;
  intent: IntentInput;
  pickupNodeId: string;
  dropoffNodeId: string;
  streamId: string;
  quotedFareAed?: number;
  intentRowId?: string;
  rebookedFromId?: string;
  squadParentId?: string;
  paymentMethod?: SeatPayment;
  now?: Date;
}

export function parsePayment(v: unknown): SeatPayment {
  if (v == null || v === "") return "cash";
  if (v === "wallet" || v === "cash" || v === "card") return v;
  throw new SeatError(400, "paymentMethod must be wallet, card or cash");
}

async function walletBalanceOf(userId: string, ex: Ex = db): Promise<number> {
  const [u] = await ex.select({ b: users.walletBalance }).from(users).where(eq(users.id, userId));
  return Number.parseFloat(u?.b || "0") || 0;
}

function needTopUp(fare: number, balance: number) {
  return new SeatError(402, "Your wallet is below the fare. Top up, or pay cash to the driver.", { code: "insufficient_wallet", fare_aed: fare, balance_aed: round2(balance) });
}

/** Card seats on real vehicles: hold the seat fare on the rider's saved card (taken when the seat completes). */
async function holdSeatFare(b: SeatBooking) {
  try {
    await placeHold({
      userId: b.riderId, purpose: "seat_hold", seatBookingId: b.id, amountMinor: Math.round(num(b.fareAed) * 100), currency: "AED",
      idempotencyKey: `travony-seat-hold:${b.id}:${randomUUID()}`, description: `Seat ${b.id.slice(0, 8)}`,
    });
  } catch (e) {
    if (e instanceof CardError) throw new SeatError(e.status, e.message, { code: e.code });
    throw e;
  }
}

/** Re-runs the engine for one exact (stream, pickup, drop-off) under a lock and writes the booking. */
export async function bookSeat(a: BookArgs): Promise<SeatBooking> {
  const now = a.now ?? new Date();
  if (a.paymentMethod === "card" && !(await getSavedCard(a.riderId))) throw new SeatError(402, "Add a card first.", { code: "no_card" });
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"seat:" + a.streamId}))`);
    const active = await tx.select({ id: seatBookings.id }).from(seatBookings).where(and(eq(seatBookings.riderId, a.riderId), inArray(seatBookings.status, ["CONFIRMED", "ONBOARD"])));
    if (active.length) throw new SeatError(409, "You already have a seat on a moving vehicle", { code: "already_booked" });
    const payment = parsePayment(a.paymentMethod);
    const [stream] = await tx.select().from(seatStreams).where(eq(seatStreams.id, a.streamId));
    if (!stream) throw new SeatError(409, "That vehicle is not available", { code: "no_longer_available" });
    if (!stream.isSimulated && stream.driverId) {
      const [d] = await tx.select({ userId: drivers.userId }).from(drivers).where(eq(drivers.id, stream.driverId));
      if (d?.userId === a.riderId) throw new SeatError(403, "You cannot book a seat on your own vehicle");
    }
    const [nodes, ctxs] = await Promise.all([loadNodes(tx), loadContexts(now, tx, a.streamId)]);
    const m = matchIntent(a.intent, nodes, ctxs, now, { onlyStreamId: a.streamId, pair: { pickupNodeId: a.pickupNodeId, dropoffNodeId: a.dropoffNodeId } });
    const opt = m.options[0];
    if (!opt) {
      const fresh = matchIntent(a.intent, nodes, await loadContexts(now, tx), now);
      throw new SeatError(409, "That seat is no longer available", { code: "no_longer_available", recommended: fresh.options[0] ? optionView(fresh.options[0], false) : null });
    }
    if (a.quotedFareAed != null && Math.abs(opt.fareAed - a.quotedFareAed) > 0.01) {
      throw new SeatError(409, "The fare changed", { code: "fare_changed", option: optionView(opt, false) });
    }
    // Real money only: a wallet seat needs the balance now (it is charged when the seat completes).
    if (payment === "wallet" && !stream.isSimulated) {
      const bal = await walletBalanceOf(a.riderId, tx);
      if (bal + 0.0001 < opt.fareAed) throw needTopUp(opt.fareAed, bal);
    }
    let intentId = a.intentRowId;
    if (!intentId) {
      const [row] = await tx.insert(seatIntents).values({
        riderId: a.riderId, originLat: a.intent.origin.lat.toFixed(7), originLng: a.intent.origin.lng.toFixed(7),
        destLat: a.intent.destination.lat.toFixed(7), destLng: a.intent.destination.lng.toFixed(7),
        seatsNeeded: a.intent.seatsNeeded, constraints: a.intent.constraints, ambientContext: a.intent.ambient,
      }).returning({ id: seatIntents.id });
      intentId = row.id;
    }
    const used = (await tx.select({ c: seatBookings.handshakeColorHex }).from(seatBookings).where(and(eq(seatBookings.streamId, a.streamId), inArray(seatBookings.status, ["CONFIRMED", "ONBOARD"])))).map((r) => r.c);
    const [b] = await tx.insert(seatBookings).values({
      streamId: a.streamId, riderId: a.riderId, intentId, seatsCount: a.intent.seatsNeeded,
      leg1: { mode: opt.leg1.mode, start_coords: opt.leg1.startCoords, target_node_id: opt.leg1.targetNodeId, eta_sec: opt.leg1.etaSec, fee_aed: opt.leg1.feeAed },
      pickupNodeId: opt.pickupNode.id, dropoffNodeId: opt.dropoffNode.id, pickupAlongM: opt.pickupAlongM, dropoffAlongM: opt.dropoffAlongM,
      estimatedPickupAt: opt.pickupAt, estimatedDropoffAt: opt.dropoffAt, riderArriveAt: opt.riderArriveAt,
      seatIndexes: opt.seatIndexes,
      leg3: { mode: opt.leg3.mode, start_node_id: opt.leg3.startNodeId, end_coords: opt.leg3.endCoords, eta_sec: opt.leg3.etaSec, fee_aed: opt.leg3.feeAed },
      addedDetourSec: opt.addedDetourSec, fareAed: opt.fareAed.toFixed(2), penaltyFeeAed: "0.00",
      handshakeColorHex: pickColor(used), bleBeaconUuid: randomUUID(), transferInsured: false, status: "CONFIRMED", paymentMethod: payment,
      rebookedFromId: a.rebookedFromId ?? null, squadParentId: a.squadParentId ?? null,
      squadToken: randomBytes(18).toString("base64url"), squadExpiresAt: new Date(now.getTime() + SQUAD_TOKEN_TTL_SEC * 1000),
    }).returning();
    await tx.update(seatStreams).set({ detourUsedSec: sql`${seatStreams.detourUsedSec} + ${opt.addedDetourSec}` }).where(eq(seatStreams.id, a.streamId));
    await logEvent(tx, a.streamId, b.id, a.rebookedFromId ? "AUTO_REBOOKED" : "BOOKED", { fare_aed: opt.fareAed, from: a.rebookedFromId ?? null });
    return b;
  }).then(async (b) => {
    const [st] = await db.select().from(seatStreams).where(eq(seatStreams.id, b.streamId));
    // Card on a real vehicle: hold the fare now. If the card is refused, the seat is given back.
    if (b.paymentMethod === "card" && st && !st.isSimulated) {
      try {
        await holdSeatFare(b);
      } catch (e) {
        await db.update(seatBookings).set({ status: "CANCELLED" }).where(and(eq(seatBookings.id, b.id), eq(seatBookings.status, "CONFIRMED")));
        await db.update(seatStreams).set({ detourUsedSec: sql`GREATEST(0, ${seatStreams.detourUsedSec} - ${b.addedDetourSec})` }).where(eq(seatStreams.id, b.streamId));
        await refreshStreamSeats(db, b.streamId).catch(() => undefined);
        await logEvent(db, b.streamId, b.id, "CANCELLED", { reason: "card_hold_failed" });
        throw e;
      }
    }
    // Tell the driver a rider is coming (real vehicles only), outside the booking transaction.
    if (st && !st.isSimulated && st.driverId) {
      const [d] = await db.select({ userId: drivers.userId }).from(drivers).where(eq(drivers.id, st.driverId));
      const [pn] = await db.select({ name: seatNodes.name }).from(seatNodes).where(eq(seatNodes.id, b.pickupNodeId));
      if (d?.userId) notifyUser({ userId: d.userId, kind: "seat_rider_booked", title: "A rider will join you", body: `Pickup at ${pn?.name ?? "the next bay"}. Open Heading Mode to see the stop and colour.`, urgency: "normal", dedupeKey: `seat:${b.id}:driver_booked`, dedupeWindowHours: 1, data: { bookingId: b.id } }).catch(() => undefined);
    }
    return b;
  });
}

/** The rider changes how they pay while the seat is still open. Wallet needs the balance on real vehicles. */
export async function setSeatPayment(riderId: string, bookingId: string, method: SeatPayment) {
  const [b] = await db.select().from(seatBookings).where(and(eq(seatBookings.id, bookingId), eq(seatBookings.riderId, riderId)));
  if (!b) throw new SeatError(404, "Booking not found");
  if (b.status !== "CONFIRMED" && b.status !== "ONBOARD") throw new SeatError(409, "This seat is closed");
  const [st] = await db.select().from(seatStreams).where(eq(seatStreams.id, b.streamId));
  if (method === "wallet" && !st?.isSimulated) {
    const bal = await walletBalanceOf(riderId);
    if (bal + 0.0001 < num(b.fareAed)) throw needTopUp(num(b.fareAed), bal);
  }
  if (method === b.paymentMethod) return { paymentMethod: method };
  if (method === "card") {
    if (!(await getSavedCard(riderId))) throw new SeatError(402, "Add a card first.", { code: "no_card" });
    if (!st?.isSimulated) await holdSeatFare(b);
  }
  await db.update(seatBookings).set({ paymentMethod: method }).where(eq(seatBookings.id, b.id));
  if (b.paymentMethod === "card" && method !== "card") await releaseSeatHolds(b.id, "method_changed").catch(() => undefined);
  return { paymentMethod: method };
}

async function loadInvite(riderId: string, token: string, now: Date): Promise<SeatBooking> {
  const [host] = await db.select().from(seatBookings).where(eq(seatBookings.squadToken, token));
  if (!host || host.status === "RELEASED" || host.status === "CANCELLED") throw new SeatError(404, "This invite is not valid");
  if (!host.squadExpiresAt || host.squadExpiresAt.getTime() < now.getTime()) throw new SeatError(410, "This invite has expired");
  if (host.riderId === riderId) throw new SeatError(400, "You cannot join your own invite");
  if (host.squadJoinedBookingId) throw new SeatError(409, "Someone already joined this invite");
  return host;
}

/** What a friend would get on the host's vehicle: heading to the host's drop-off, starting where the friend is. */
export async function previewSquadJoin(riderId: string, token: string, origin: { lat: number; lng: number }, now = new Date()) {
  const host = await loadInvite(riderId, token, now);
  const [dn] = await db.select().from(seatNodes).where(eq(seatNodes.id, host.dropoffNodeId));
  if (!dn) throw new SeatError(404, "This invite is not valid");
  const request: MatchRequest = { origin, destination: { lat: num(dn.lat), lng: num(dn.lng) }, seatsNeeded: 1, constraints: { genderPreference: "ANY", maxWalkMeters: 350, allowMicromobility: true } };
  const { intent } = await parseIntent(request);
  const [nodes, ctxs] = await Promise.all([loadNodes(), loadContexts(now, db, host.streamId)]);
  const opt = matchIntent(intent, nodes, ctxs, now, { onlyStreamId: host.streamId }).options[0];
  if (!opt) throw new SeatError(409, "That vehicle has no seat that works from where you are", { code: "no_match_on_stream" });
  const [st] = await db.select({ sim: seatStreams.isSimulated }).from(seatStreams).where(eq(seatStreams.id, host.streamId));
  return { request, option: optionView(opt, !!st?.sim), dropoff: { address: dn.name, lat: num(dn.lat), lng: num(dn.lng) } };
}

/** The seat a rider is waiting for, riding, or has just finished (so the chat can pin it). */
export async function findActiveSeat(userId: string, now = new Date()): Promise<SeatBooking | undefined> {
  const [b] = await db.select().from(seatBookings).where(and(
    eq(seatBookings.riderId, userId),
    sql`(${seatBookings.status} IN ('CONFIRMED','ONBOARD')
      OR (${seatBookings.status} = 'RELEASED' AND ${seatBookings.rebookedToId} IS NULL AND ${seatBookings.releasedAt} > ${new Date(now.getTime() - 10 * 60_000)})
      OR (${seatBookings.status} = 'COMPLETED' AND ${seatBookings.completedAt} > ${new Date(now.getTime() - 2 * 60_000)}))`,
  )).orderBy(desc(seatBookings.createdAt)).limit(1);
  return b;
}

export async function joinSquad(riderId: string, token: string, req: MatchRequest, now = new Date(), paymentMethod?: SeatPayment): Promise<SeatBooking> {
  const host = await loadInvite(riderId, token, now);
  const { intent } = await parseIntent(req);
  // Best option on the host's vehicle only.
  const [nodes, ctxs] = await Promise.all([loadNodes(), loadContexts(now, db, host.streamId)]);
  const m = matchIntent(intent, nodes, ctxs, now, { onlyStreamId: host.streamId });
  const opt = m.options[0];
  if (!opt) throw new SeatError(409, "That vehicle has no seat that works for your trip", { code: "no_match_on_stream" });
  const b = await bookSeat({ riderId, intent, streamId: host.streamId, pickupNodeId: opt.pickupNode.id, dropoffNodeId: opt.dropoffNode.id, squadParentId: host.id, paymentMethod, now });
  // Atomic single-use claim of the invite; undo the seat if someone else won the race.
  const claim = await db.update(seatBookings).set({ squadJoinedBookingId: b.id })
    .where(and(eq(seatBookings.id, host.id), isNull(seatBookings.squadJoinedBookingId), gt(seatBookings.squadExpiresAt, now), inArray(seatBookings.status, ["CONFIRMED", "ONBOARD", "COMPLETED"]))).returning({ id: seatBookings.id });
  if (!claim.length) {
    await db.update(seatBookings).set({ status: "CANCELLED" }).where(and(eq(seatBookings.id, b.id), eq(seatBookings.status, "CONFIRMED")));
    await refreshStreamSeats(db, host.streamId);
    throw new SeatError(409, "Someone already joined this invite");
  }
  await logEvent(db, host.streamId, b.id, "SQUAD_JOINED", { host_booking_id: host.id });
  return b;
}

export async function cancelBooking(riderId: string, bookingId: string) {
  const [b] = await db.update(seatBookings).set({ status: "CANCELLED" })
    .where(and(eq(seatBookings.id, bookingId), eq(seatBookings.riderId, riderId), eq(seatBookings.status, "CONFIRMED"))).returning();
  if (!b) throw new SeatError(409, "Only a seat you have not boarded can be cancelled");
  if (b.paymentMethod === "card") releaseSeatHolds(b.id, "seat_cancelled").catch(() => undefined);
  await db.update(seatStreams).set({ detourUsedSec: sql`GREATEST(0, ${seatStreams.detourUsedSec} - ${b.addedDetourSec})` }).where(eq(seatStreams.id, b.streamId));
  await logEvent(db, b.streamId, b.id, "CANCELLED");
  return b;
}

// ---------------------------------------------------------------------------
// Rider position, BLE handshake
// ---------------------------------------------------------------------------
export function riderEtaSec(mode: Mode, from: LL, to: LL): number {
  const street = haversineM(from, to) * STREET_FACTOR;
  return mode === "E_SCOOTER" ? SCOOTER_UNLOCK_SEC + street / SCOOTER_SPEED_MS : street / WALK_SPEED_MS;
}

export async function updateRiderPosition(riderId: string, bookingId: string, lat: number, lng: number, now = new Date()) {
  const [b] = await db.update(seatBookings).set({ riderLat: lat.toFixed(7), riderLng: lng.toFixed(7), riderPositionAt: now })
    .where(and(eq(seatBookings.id, bookingId), eq(seatBookings.riderId, riderId), eq(seatBookings.status, "CONFIRMED"))).returning();
  if (!b) throw new SeatError(404, "No waiting seat found");
  return b;
}

export function rssiToMeters(rssi: number, txPower = -59, pathLoss = 2): number {
  return Math.pow(10, (txPower - rssi) / (10 * pathLoss));
}

export async function bleHandshake(riderId: string, bookingId: string, rssi: number, now = new Date()) {
  if (!Number.isFinite(rssi) || rssi > 0 || rssi < -120) throw new SeatError(400, "rssi must be a negative dBm value");
  const [b] = await db.select().from(seatBookings).where(and(eq(seatBookings.id, bookingId), eq(seatBookings.riderId, riderId)));
  if (!b) throw new SeatError(404, "Booking not found");
  if (b.status === "ONBOARD") return { onboard: true, colorHex: b.handshakeColorHex, alreadyOnboard: true };
  if (b.status !== "CONFIRMED") throw new SeatError(409, "This seat is not waiting for a handshake");
  const meters = rssiToMeters(rssi);
  if (meters >= BLE_BOARD_METERS) throw new SeatError(409, "Too far from the vehicle", { code: "too_far", distance_m: round2(meters) });
  const [s] = await db.select().from(seatStreams).where(eq(seatStreams.id, b.streamId));
  // The server knows where the vehicle is, so a rider cannot board a car that is not at the node.
  if (!s || Math.abs(liveProgressM(s, now) - b.pickupAlongM) > BOARD_VEHICLE_RADIUS_M) {
    throw new SeatError(409, "The vehicle is not at your pickup node yet", { code: "vehicle_not_here" });
  }
  const [up] = await db.update(seatBookings).set({ status: "ONBOARD", onboardAt: now })
    .where(and(eq(seatBookings.id, b.id), eq(seatBookings.status, "CONFIRMED"))).returning();
  if (!up) return { onboard: true, colorHex: b.handshakeColorHex, alreadyOnboard: true };
  await logEvent(db, b.streamId, b.id, "HANDSHAKE", { color: b.handshakeColorHex, distance_m: round2(meters) });
  await refreshStreamSeats(db, b.streamId);
  return { onboard: true, colorHex: b.handshakeColorHex, distanceM: round2(meters) };
}

// ---------------------------------------------------------------------------
// Transfer recovery: release a late rider and re-book on the next vehicle
// ---------------------------------------------------------------------------
async function chainDepth(b: SeatBooking): Promise<number> {
  let d = 0;
  let cur: SeatBooking | undefined = b;
  while (cur?.rebookedFromId && d < MAX_REBOOKS + 1) {
    [cur] = await db.select().from(seatBookings).where(eq(seatBookings.id, cur.rebookedFromId));
    d++;
  }
  return d;
}

export async function releaseAndRebook(bookingId: string, reason: string, now = new Date()): Promise<{ released: boolean; rebookedTo?: string }> {
  const [b] = await db.update(seatBookings).set({ status: "RELEASED", releasedAt: now })
    .where(and(eq(seatBookings.id, bookingId), eq(seatBookings.status, "CONFIRMED"))).returning();
  if (!b) return { released: false };
  await db.update(seatStreams).set({ detourUsedSec: sql`GREATEST(0, ${seatStreams.detourUsedSec} - ${b.addedDetourSec})` }).where(eq(seatStreams.id, b.streamId));
  await logEvent(db, b.streamId, b.id, "TRANSFER_RELEASED", { reason, penalty_fee_aed: 0 });
  if (b.paymentMethod === "card") await releaseSeatHolds(b.id, "seat_released").catch(() => undefined);

  const notify = (title: string, body: string) => notifyUser({ userId: b.riderId, kind: "seat_transfer", title, body, urgency: "high", dedupeKey: `seat:${b.id}:${title}`, dedupeWindowHours: 1, data: { bookingId: b.id } }).catch(() => undefined);
  if ((await chainDepth(b)) >= MAX_REBOOKS) {
    await logEvent(db, b.streamId, b.id, "NO_ALTERNATIVE", { reason: "rebook_limit" });
    await notify("Your seat was released", "We could not find another vehicle. You were not charged.");
    return { released: true };
  }
  const [intentRow] = await db.select().from(seatIntents).where(eq(seatIntents.id, b.intentId));
  const fromPos = b.riderLat != null && b.riderPositionAt && now.getTime() - b.riderPositionAt.getTime() < 120_000
    ? { lat: num(b.riderLat), lng: num(b.riderLng) } : { lat: num(intentRow.originLat), lng: num(intentRow.originLng) };
  const intent: IntentInput = {
    origin: fromPos, destination: { lat: num(intentRow.destLat), lng: num(intentRow.destLng) }, seatsNeeded: intentRow.seatsNeeded,
    constraints: intentRow.constraints as any, ambient: intentRow.ambientContext as any,
  };
  const [nodes, ctxs] = await Promise.all([loadNodes(), loadContexts(now)]);
  const m = matchIntent(intent, nodes, ctxs, now, { excludeStreamIds: [b.streamId] });
  const opt = m.options[0];
  if (!opt) {
    await logEvent(db, b.streamId, b.id, "NO_ALTERNATIVE", { reason: "no_vehicle_found" });
    await notify("Your seat was released", "No other vehicle fits your trip right now. You were not charged.");
    return { released: true };
  }
  try {
    const nb = await bookSeat({ riderId: b.riderId, intent, streamId: opt.streamId, pickupNodeId: opt.pickupNode.id, dropoffNodeId: opt.dropoffNode.id, intentRowId: b.intentId, rebookedFromId: b.id, paymentMethod: parsePayment(b.paymentMethod), now });
    await db.update(seatBookings).set({ rebookedToId: nb.id }).where(eq(seatBookings.id, b.id));
    await notify("New vehicle found", `You were moved to the next vehicle at ${opt.pickupNode.name}. No penalty fee.`);
    return { released: true, rebookedTo: nb.id };
  } catch (e) {
    await logEvent(db, b.streamId, b.id, "NO_ALTERNATIVE", { reason: e instanceof SeatError ? e.message : "rebook_failed" });
    return { released: true };
  }
}

// ---------------------------------------------------------------------------
// Squad credit (20% of the fare to both riders once both have completed)
// ---------------------------------------------------------------------------
export async function maybeCreditSquad(booking: SeatBooking) {
  const hostId = booking.squadParentId ?? booking.id;
  const [host] = await db.select().from(seatBookings).where(eq(seatBookings.id, hostId));
  if (!host?.squadJoinedBookingId) return;
  const [joiner] = await db.select().from(seatBookings).where(eq(seatBookings.id, host.squadJoinedBookingId));
  if (!joiner || host.status !== "COMPLETED" || joiner.status !== "COMPLETED") return;
  const [stream] = await db.select({ sim: seatStreams.isSimulated }).from(seatStreams).where(eq(seatStreams.id, host.streamId));
  for (const row of [host, joiner]) {
    const credit = Math.min(SQUAD_CREDIT_MAX_AED, round2(num(row.fareAed) * SQUAD_CREDIT_RATE));
    // Per-row claim: a crash after the claim can only miss a credit, never double-pay one.
    const claim = await db.update(seatBookings).set({ squadCreditClaimedAt: new Date(), squadCreditAed: stream?.sim ? "0.00" : credit.toFixed(2) })
      .where(and(eq(seatBookings.id, row.id), isNull(seatBookings.squadCreditClaimedAt))).returning({ id: seatBookings.id });
    if (!claim.length) continue;
    if (stream?.sim) { await logEvent(db, row.streamId, row.id, "SQUAD_CREDIT_SIMULATED", { would_credit_aed: credit }); continue; }
    if (credit <= 0) continue;
    // Platform-funded, so capped per rider per day (stops two accounts farming each other).
    const dayAgo = new Date(Date.now() - 24 * 3600_000);
    const [{ n: today }] = await db.select({ n: sql<number>`count(*)::int` }).from(seatBookings).where(and(eq(seatBookings.riderId, row.riderId), gt(seatBookings.squadCreditClaimedAt, dayAgo), sql`${seatBookings.squadCreditAed}::numeric > 0`));
    if (today > SQUAD_CREDITS_PER_DAY) { await logEvent(db, row.streamId, row.id, "SQUAD_CREDIT_CAPPED", { credit_aed: credit }); await db.update(seatBookings).set({ squadCreditAed: "0.00" }).where(eq(seatBookings.id, row.id)); continue; }
    const r = await creditUserWallet(row.riderId, credit, "squad_credit", { description: "Squad ride credit (20% back)" });
    if (r.success) {
      await recordPlatformLedger({ type: "operational_expense", amount: credit, userId: row.riderId, description: "Seat squad credit" });
      await logEvent(db, row.streamId, row.id, "SQUAD_CREDIT", { credit_aed: credit });
    }
  }
}

// ---------------------------------------------------------------------------
// Money: a completed seat on a REAL vehicle becomes a completed `rides` row and is
// settled by the one settlement engine (wallet charge or cash fee, driver/vehicle
// wallet, 90/10 split, ledger, receipts). Demo vehicles never move money.
// ---------------------------------------------------------------------------
export type SeatSettleResult = "settled" | "pending" | "skipped";
const retryAfter = new Map<string, number>();
let settleHooks = true;
/** Tests switch the receipt emails and invoices off; production always runs them. */
export function setSeatSettleHooks(on: boolean) { settleHooks = on; }

export async function settleSeatBooking(bookingId: string): Promise<SeatSettleResult> {
  const [b] = await db.select().from(seatBookings).where(eq(seatBookings.id, bookingId));
  if (!b || b.status !== "COMPLETED" || b.settledAt) return "skipped";
  const [st] = await db.select().from(seatStreams).where(eq(seatStreams.id, b.streamId));
  if (!st || st.isSimulated || !st.driverId) return "skipped";
  const fare = num(b.fareAed);
  if (!(fare > 0)) return "skipped";

  // Claim the ride id first so a crash or a second worker can never create two rides for one seat.
  let rideId = b.rideId;
  if (!rideId) {
    const id = randomUUID();
    const [c] = await db.update(seatBookings).set({ rideId: id }).where(and(eq(seatBookings.id, b.id), isNull(seatBookings.rideId))).returning({ rideId: seatBookings.rideId });
    rideId = c?.rideId ?? (await db.select({ r: seatBookings.rideId }).from(seatBookings).where(eq(seatBookings.id, b.id)))[0]?.r ?? null;
  }
  if (!rideId) return "skipped";
  const [[pn], [dn]] = await Promise.all([
    db.select().from(seatNodes).where(eq(seatNodes.id, b.pickupNodeId)),
    db.select().from(seatNodes).where(eq(seatNodes.id, b.dropoffNodeId)),
  ]);
  if (!pn || !dn) return "skipped";
  const completedAt = b.completedAt ?? new Date();
  const minutes = Math.max(1, Math.round((b.estimatedDropoffAt.getTime() - b.estimatedPickupAt.getTime()) / 60_000));
  await db.insert(rides).values({
    id: rideId, customerId: b.riderId, driverId: st.driverId, vehicleId: st.vehicleId ?? null,
    pickupAddress: pn.name, pickupLat: pn.lat, pickupLng: pn.lng, dropoffAddress: dn.name, dropoffLat: dn.lat, dropoffLng: dn.lng,
    status: "completed", estimatedFare: fare.toFixed(2), actualFare: fare.toFixed(2),
    distance: (Math.max(0, b.dropoffAlongM - b.pickupAlongM) / 1000).toFixed(2), duration: minutes,
    paymentMethod: b.paymentMethod === "wallet" || b.paymentMethod === "card" ? b.paymentMethod : "cash", paymentStatus: "pending",
    // The server decides the region from where the seat starts; the fare itself is always AED.
    regionCode: detectRegionFromCoordinates(num(pn.lat), num(pn.lng)), currency: "AED",
    matchType: "seat_relay", acceptedAt: b.createdAt, startedAt: b.onboardAt ?? b.createdAt, completedAt,
  }).onConflictDoNothing();
  // The seat's card hold now belongs to that ride, so the settlement engine can capture it.
  if (b.paymentMethod === "card") {
    await db.update(cardPayments).set({ rideId }).where(and(eq(cardPayments.seatBookingId, b.id), isNull(cardPayments.rideId)));
  }

  const r = await settleRide(rideId, { source: "seat_relay", runHooks: settleHooks });
  if (r.status === "payment_pending") {
    // A card that failed already sent its own message from the settlement engine.
    if (b.paymentMethod !== "card") notifyUser({ userId: b.riderId, kind: "seat_payment", title: "Top up to finish paying", body: `Your wallet is short for this seat fare (AED ${fare.toFixed(2)}). Top up and we will take it automatically.`, urgency: "high", dedupeKey: `seat:${b.id}:pay_pending`, dedupeWindowHours: 24, data: { bookingId: b.id } }).catch(() => undefined);
    return "pending";
  }
  if (r.status === "skipped") {
    console.error(`[seat] settlement skipped for booking ${b.id}: ${r.reason}`);
    return "skipped";
  }
  const [mark] = await db.update(seatBookings).set({ settledAt: new Date() }).where(and(eq(seatBookings.id, b.id), isNull(seatBookings.settledAt))).returning({ id: seatBookings.id });
  if (mark) {
    // Whoever marks the seat settled sends the messages (the settlement reconciler may have settled the ride first).
    const [rd] = await db.select({ e: rides.driverEarnings }).from(rides).where(eq(rides.id, rideId));
    const driverAed = Number.parseFloat(rd?.e || "0") || 0;
    await logEvent(db, b.streamId, b.id, "SETTLED", { ride_id: rideId, driver_aed: driverAed, payment: b.paymentMethod });
    const [paidRide] = await db.select({ m: rides.paymentMethod }).from(rides).where(eq(rides.id, rideId));
    const how = paidRide?.m === "wallet" ? "from your wallet" : paidRide?.m === "card" ? "by card" : "in cash to the driver";
    notifyUser({ userId: b.riderId, kind: "seat_completed", title: "You have arrived", body: `${dn.name}. Fare AED ${fare.toFixed(2)}, paid ${how}. Your receipt is in My trips.`, urgency: "normal", dedupeKey: `seat:${b.id}:done`, dedupeWindowHours: 24, data: { bookingId: b.id, rideId } }).catch(() => undefined);
    const [d] = await db.select({ userId: drivers.userId }).from(drivers).where(eq(drivers.id, st.driverId));
    if (d?.userId) notifyUser({ userId: d.userId, kind: "seat_driver_paid", title: "Seat trip complete", body: `You earned AED ${driverAed.toFixed(2)} for ${pn.name} to ${dn.name}.`, urgency: "normal", dedupeKey: `seat:${b.id}:driver_paid`, dedupeWindowHours: 24, data: { bookingId: b.id, rideId } }).catch(() => undefined);
  }
  return "settled";
}

/** Retries completed-but-unsettled seats (a crash, or a wallet that was short, is picked up here). */
export async function settleCompletedSeats(now = new Date(), limit = 20) {
  const rows = await db.select({ id: seatBookings.id }).from(seatBookings)
    .where(and(eq(seatBookings.status, "COMPLETED"), isNull(seatBookings.settledAt), gt(seatBookings.completedAt, new Date(now.getTime() - 7 * 86_400_000))))
    .orderBy(seatBookings.completedAt).limit(limit);
  let settled = 0;
  for (const r of rows) {
    if ((retryAfter.get(r.id) ?? 0) > now.getTime()) continue;
    try {
      const res = await settleSeatBooking(r.id);
      if (res === "settled") { settled++; retryAfter.delete(r.id); }
      else retryAfter.set(r.id, now.getTime() + 60_000);
    } catch (e: any) {
      retryAfter.set(r.id, now.getTime() + 60_000);
      console.error("[seat] settlement failed:", e?.message || e);
    }
  }
  if (retryAfter.size > 2000) for (const [k, t] of retryAfter) if (t < now.getTime()) retryAfter.delete(k);
  return settled;
}

// "Vehicle is close" nudges: once each per booking (the notification table dedupes across restarts).
const nudged = new Set<string>();
function nudge(b: SeatBooking, kind: "near" | "here", title: string, body: string) {
  const key = `${b.id}:${kind}`;
  if (nudged.has(key)) return;
  nudged.add(key);
  if (nudged.size > 5000) nudged.clear();
  notifyUser({ userId: b.riderId, kind: "seat_vehicle", title, body, urgency: kind === "here" ? "high" : "normal", dedupeKey: `seat:${key}`, dedupeWindowHours: 2, data: { bookingId: b.id } }).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// The worker tick (every 5 s)
// ---------------------------------------------------------------------------
export async function seatTick(now = new Date()) {
  const stats = { positions: 0, freedSoon: 0, completed: 0, released: 0, streamsCompleted: 0, settled: 0 };
  stats.settled = await settleCompletedSeats(now).catch((e) => { console.error("[seat] settle sweep failed:", e?.message || e); return 0; });
  const streams: SeatStream[] = await db.select().from(seatStreams).where(sql`${seatStreams.status} <> 'COMPLETED'`);
  if (!streams.length) return stats;
  const byId = new Map(streams.map((s) => [s.id, s]));
  const bookings: SeatBooking[] = await db.select().from(seatBookings).where(and(inArray(seatBookings.streamId, streams.map((s) => s.id)), inArray(seatBookings.status, ["CONFIRMED", "ONBOARD"])));
  const touched = new Set<string>();

  for (const b of bookings) {
    const s = byId.get(b.streamId)!;
    const prog = liveProgressM(s, now);
    const ctx = { progressM: prog, speedMs: speedMsOf(s), intervals: [] as any[] } as StreamCtx;
    if (b.status === "ONBOARD") {
      const secToDrop = (b.dropoffAlongM - prog) / ctx.speedMs;
      if (!b.seatFreedSoonAt && secToDrop <= SEAT_FREED_SOON_SEC) {
        const [c] = await db.update(seatBookings).set({ seatFreedSoonAt: now }).where(and(eq(seatBookings.id, b.id), isNull(seatBookings.seatFreedSoonAt), eq(seatBookings.status, "ONBOARD"))).returning({ id: seatBookings.id });
        if (c) {
          await logEvent(db, b.streamId, b.id, "SEAT_FREED_SOON", { seats: b.seatsCount, at_node_id: b.dropoffNodeId, seconds_to_dropoff: Math.round(secToDrop) });
          stats.freedSoon++; touched.add(b.streamId);
        }
      }
      if (prog >= b.dropoffAlongM - 20) {
        const [c] = await db.update(seatBookings).set({ status: "COMPLETED", completedAt: now }).where(and(eq(seatBookings.id, b.id), eq(seatBookings.status, "ONBOARD"))).returning();
        if (c) {
          await logEvent(db, b.streamId, b.id, "COMPLETED");
          stats.completed++; touched.add(b.streamId);
          await maybeCreditSquad(c).catch((e) => console.error("[seat] squad credit failed:", e?.message || e));
        }
      }
      continue;
    }
    // CONFIRMED: compare rider and vehicle arrival at the pickup node every tick
    const node = await db.select().from(seatNodes).where(eq(seatNodes.id, b.pickupNodeId)).then((r) => r[0]);
    const tDriver = Math.max(0, (b.pickupAlongM - prog) / ctx.speedMs);
    if (!s.isSimulated) {
      if (Math.abs(prog - b.pickupAlongM) <= BOARD_VEHICLE_RADIUS_M) nudge(b, "here", "Your vehicle is here", `Match the colour at ${node?.name ?? "the bay"} and tap to board.`);
      else if (prog < b.pickupAlongM && tDriver <= 90) nudge(b, "near", "Your vehicle is about a minute away", `Be at ${node?.name ?? "the bay"} now. It waits at most ${node?.maxDwellSec ?? 90} seconds.`);
    }
    let tRiderAbs = b.riderArriveAt.getTime();
    if (b.riderLat != null && b.riderPositionAt && now.getTime() - b.riderPositionAt.getTime() < 60_000 && node) {
      const mode = (b.leg1 as any).mode as Mode;
      tRiderAbs = b.riderPositionAt.getTime() + riderEtaSec(mode, [num(b.riderLat), num(b.riderLng)], [num(node.lat), num(node.lng)]) * 1000;
    }
    const tDriverAbs = now.getTime() + tDriver * 1000;
    const missed = prog > b.pickupAlongM + 150;
    if (missed || tRiderAbs > tDriverAbs + RELEASE_LATE_SEC * 1000) {
      const r = await releaseAndRebook(b.id, missed ? "vehicle_passed_pickup" : "rider_late", now);
      if (r.released) { stats.released++; touched.add(b.streamId); }
    }
  }

  // Move vehicles. Simulated ones are derived from their start time; real ones report their own position.
  for (const s of streams) {
    const { path } = pathFor(s);
    const prog = liveProgressM(s, now);
    const done = prog >= path.total - 30;
    const stale = !s.isSimulated && now.getTime() - s.updatedAt.getTime() > 5 * 60_000;
    if (done || stale) {
      const live = await db.select({ id: seatBookings.id }).from(seatBookings).where(and(eq(seatBookings.streamId, s.id), eq(seatBookings.status, "ONBOARD")));
      if (done || !live.length) {
        for (const w of await db.select({ id: seatBookings.id }).from(seatBookings).where(and(eq(seatBookings.streamId, s.id), eq(seatBookings.status, "CONFIRMED")))) {
          await releaseAndRebook(w.id, "vehicle_finished", now);
        }
        const finished = await db.update(seatBookings).set({ status: "COMPLETED", completedAt: now }).where(and(eq(seatBookings.streamId, s.id), eq(seatBookings.status, "ONBOARD"))).returning();
        for (const c of finished) {
          await logEvent(db, c.streamId, c.id, "COMPLETED");
          stats.completed++;
          await maybeCreditSquad(c).catch((e) => console.error("[seat] squad credit failed:", e?.message || e));
        }
        await db.update(seatStreams).set({ status: "COMPLETED", availableSeats: s.totalSeats, virtualFreeSeats: 0, updatedAt: now }).where(eq(seatStreams.id, s.id));
        stats.streamsCompleted++;
        if (s.isSimulated) await recycleSimulatedStream(s.id);
        continue;
      }
    }
    if (s.isSimulated) {
      const p = pointAt(path, prog);
      await db.update(seatStreams).set({ currentLat: p.lat.toFixed(7), currentLng: p.lng.toFixed(7), headingDeg: p.headingDeg, progressM: Math.round(prog), progressAt: now }).where(eq(seatStreams.id, s.id));
      stats.positions++;
    }
  }
  for (const id of touched) await refreshStreamSeats(db, id);
  return stats;
}

let timer: NodeJS.Timeout | null = null;
let running = false;
export function startSeatWorker() {
  if (timer) return;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      // one worker across instances (session lock on a dedicated connection)
      const client = await pool.connect();
      try {
        const got = await client.query("SELECT pg_try_advisory_lock(894217311) AS ok");
        if (!got.rows[0]?.ok) return;
        try { await seatTick(); } finally { await client.query("SELECT pg_advisory_unlock(894217311)"); }
      } finally { client.release(); }
    } catch (e: any) {
      console.error("[seat] tick failed:", e?.message || e);
    } finally { running = false; }
  }, 5000);
  timer.unref?.();
}
