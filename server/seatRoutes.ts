/**
 * Seat slicing HTTP routes (mounted only when ENABLE_FEATURES includes seatSlicing).
 *   rider:  /api/seat/match, /bookings, /bookings/active, /bookings/:id/{position,ble,cancel}, /squad/join
 *   driver: /api/seat/heading/{start,location,stop,status}
 *   admin:  /api/admin/seat/simulation/{status,start,stop}
 */
import { Router, type Request, type Response, type NextFunction } from "express";
import { and, desc, eq, gt, inArray, or, isNull, sql } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";
import { requireAdminSession } from "./gmpCommon";
import { seatNodes, seatStreams, seatBookings, seatEvents, driverPermits, users, type SeatStream, type SeatBooking } from "@shared/schema";
import { buildPath, densify, corridorCells, projectOnPath, haversineM, nodeCell, type LL } from "./seatGeo";
import { startSimulation, stopSimulation, simulationStatus } from "./seatSim";
import {
  SeatError, findOptions, parseIntent, bookSeat, joinSquad, cancelBooking, updateRiderPosition, bleHandshake,
  liveProgressM, speedMsOf, releaseAndRebook, loadNodes, setSeatPayment, parsePayment, findActiveSeat,
} from "./seatSlicing";

export const seatRouter = Router();

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
type Authed = Request & { seatUser: { userId: string; role: string } };

async function requireUser(req: Request, res: Response, next: NextFunction) {
  try {
    const h = req.headers.authorization;
    if (!h?.startsWith("Bearer ")) return res.status(401).json({ message: "Sign in to use seat sharing" });
    const token = h.slice(7);
    const s = await storage.getSession(token);
    if (!s || new Date() > s.expiresAt) return res.status(401).json({ message: "Sign in to use seat sharing" });
    (req as Authed).seatUser = { userId: s.userId, role: s.role };
    next();
  } catch { res.status(500).json({ message: "Auth check failed" }); }
}

const hits = new Map<string, number[]>();
function limited(key: string, max: number, windowMs = 60_000): boolean {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(key, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > windowMs) hits.delete(k);
  return arr.length > max;
}

function fail(res: Response, e: any, fallback: string) {
  if (e instanceof SeatError) return res.status(e.status).json({ message: e.message, ...(e.extra || {}) });
  console.error(`[seat] ${fallback}:`, e?.message || e);
  return res.status(500).json({ message: fallback });
}

const decimate = (pts: LL[], max = 140): LL[] => {
  if (pts.length <= max) return pts;
  const step = Math.ceil(pts.length / max);
  const out = pts.filter((_, i) => i % step === 0);
  if (out[out.length - 1] !== pts[pts.length - 1]) out.push(pts[pts.length - 1]);
  return out;
};

const num = (v: unknown) => Number(v);

// ---------------------------------------------------------------------------
// public
// ---------------------------------------------------------------------------
seatRouter.get("/api/seat/status", async (_req, res) => {
  try { res.json({ enabled: true, simulation: await simulationStatus() }); } catch (e) { fail(res, e, "Could not load status"); }
});

seatRouter.get("/api/seat/nodes", async (_req, res) => {
  try {
    const rows = await db.select().from(seatNodes);
    res.json(rows.map((n) => ({ node_id: n.id, name: n.name, coords: { lat: num(n.lat), lng: num(n.lng) }, h3_cell: n.h3Cell, has_scooter_dock: n.hasScooterDock, shaded_waiting: n.shadedWaiting, max_dwell_sec: n.maxDwellSec, simulated: n.isSimulated })));
  } catch (e) { fail(res, e, "Could not load nodes"); }
});

// ---------------------------------------------------------------------------
// rider
// ---------------------------------------------------------------------------
seatRouter.post("/api/seat/match", requireUser, async (req, res) => {
  try {
    const u = (req as Authed).seatUser;
    if (limited(`match:${u.userId}`, 30)) return res.status(429).json({ message: "Too many searches, wait a moment" });
    const r = await findOptions(req.body || {});
    const { raw, ...rest } = r;
    res.json({
      ...rest,
      ambient: { temp_celsius: r.intent.ambient.tempCelsius, weather: r.intent.ambient.weather, source: r.ambientSource },
      guardrail: r.effective.guardrailApplied ? { applied: true, reason: r.effective.reason, max_walk_meters: r.effective.maxWalkMeters, micromobility_allowed: false } : { applied: false },
    });
  } catch (e) { fail(res, e, "Could not search for seats"); }
});

seatRouter.post("/api/seat/bookings", requireUser, async (req, res) => {
  try {
    const u = (req as Authed).seatUser;
    if (limited(`book:${u.userId}`, 10)) return res.status(429).json({ message: "Too many attempts, wait a moment" });
    const c = req.body?.choice || {};
    if (!c.streamId || !c.pickupNodeId || !c.dropoffNodeId) return res.status(400).json({ message: "choice needs streamId, pickupNodeId and dropoffNodeId" });
    const { intent } = await parseIntent(req.body?.intent || {});
    const quoted = req.body?.quotedFareAed == null ? undefined : Number(req.body.quotedFareAed);
    if (quoted == null || !Number.isFinite(quoted)) return res.status(400).json({ message: "quotedFareAed is required" });
    const b = await bookSeat({ riderId: u.userId, intent, streamId: String(c.streamId), pickupNodeId: String(c.pickupNodeId), dropoffNodeId: String(c.dropoffNodeId), quotedFareAed: quoted, paymentMethod: parsePayment(req.body?.paymentMethod) });
    res.status(201).json(await bookingView(b));
  } catch (e) { fail(res, e, "Could not book the seat"); }
});

seatRouter.post("/api/seat/squad/join", requireUser, async (req, res) => {
  try {
    const u = (req as Authed).seatUser;
    if (limited(`squad:${u.userId}`, 10)) return res.status(429).json({ message: "Too many attempts, wait a moment" });
    const token = String(req.body?.token || "");
    if (token.length < 10 || token.length > 64) return res.status(400).json({ message: "Enter the invite code" });
    const b = await joinSquad(u.userId, token, req.body?.intent || {}, new Date(), parsePayment(req.body?.paymentMethod));
    res.status(201).json(await bookingView(b));
  } catch (e) { fail(res, e, "Could not join the squad"); }
});

seatRouter.get("/api/seat/bookings/active", requireUser, async (req, res) => {
  try {
    const b = await findActiveSeat((req as Authed).seatUser.userId);
    res.json({ booking: b ? await bookingView(b) : null });
  } catch (e) { fail(res, e, "Could not load your seat"); }
});

async function ownBooking(req: Request): Promise<SeatBooking> {
  const u = (req as Authed).seatUser;
  const [b] = await db.select().from(seatBookings).where(and(eq(seatBookings.id, req.params.id), eq(seatBookings.riderId, u.userId)));
  if (!b) throw new SeatError(404, "Booking not found");
  return b;
}

seatRouter.post("/api/seat/bookings/:id/position", requireUser, async (req, res) => {
  try {
    const u = (req as Authed).seatUser;
    if (limited(`pos:${u.userId}`, 40)) return res.status(429).json({ message: "Too many updates" });
    const lat = Number(req.body?.lat), lng = Number(req.body?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return res.status(400).json({ message: "lat and lng are required" });
    await updateRiderPosition(u.userId, req.params.id, lat, lng);
    res.json({ ok: true });
  } catch (e) { fail(res, e, "Could not save position"); }
});

seatRouter.post("/api/seat/bookings/:id/ble", requireUser, async (req, res) => {
  try {
    const u = (req as Authed).seatUser;
    res.json(await bleHandshake(u.userId, req.params.id, Number(req.body?.rssi)));
  } catch (e) { fail(res, e, "Handshake failed"); }
});

seatRouter.post("/api/seat/bookings/:id/payment", requireUser, async (req, res) => {
  try {
    const u = (req as Authed).seatUser;
    res.json(await setSeatPayment(u.userId, req.params.id, parsePayment(req.body?.paymentMethod)));
  } catch (e) { fail(res, e, "Could not change the payment method"); }
});

seatRouter.get("/api/seat/bookings/:id", requireUser, async (req, res) => {
  try { res.json(await bookingView(await ownBooking(req))); } catch (e) { fail(res, e, "Could not load your seat"); }
});

seatRouter.post("/api/seat/bookings/:id/cancel", requireUser, async (req, res) => {
  try {
    const u = (req as Authed).seatUser;
    await cancelBooking(u.userId, req.params.id);
    res.json({ ok: true });
  } catch (e) { fail(res, e, "Could not cancel"); }
});

export async function bookingView(b: SeatBooking, now = new Date()) {
  const [[s], [pn], [dn], evs] = await Promise.all([
    db.select().from(seatStreams).where(eq(seatStreams.id, b.streamId)),
    db.select().from(seatNodes).where(eq(seatNodes.id, b.pickupNodeId)),
    db.select().from(seatNodes).where(eq(seatNodes.id, b.dropoffNodeId)),
    db.select().from(seatEvents).where(eq(seatEvents.bookingId, b.id)).orderBy(desc(seatEvents.createdAt)).limit(6),
  ]);
  const path = buildPath(s.polyline as LL[]);
  const prog = liveProgressM(s, now);
  const speed = speedMsOf(s);
  const nearM = Math.abs(prog - b.pickupAlongM);
  const handshakeEv = evs.find((e) => e.kind === "HANDSHAKE");
  const slice = (s.polyline as LL[]).filter((_, i) => path.cum[i] >= Math.max(0, prog - 200));
  const tRider = Math.max(0, Math.round((b.riderArriveAt.getTime() - now.getTime()) / 1000));
  const [rider] = await db.select({ w: users.walletBalance, brand: users.cardBrand, last4: users.cardLast4, pm: users.cardPaymentMethodId }).from(users).where(eq(users.id, b.riderId));
  return {
    booking_id: b.id, stream_id: b.streamId, rider_id: b.riderId, status: b.status, simulated: s.isSimulated,
    leg_1_feeder: { ...(b.leg1 as object), target_node_id: b.pickupNodeId, target_node_name: pn?.name, target_coords: { lat: num(pn?.lat), lng: num(pn?.lng) } },
    leg_2_trunk: {
      pickup_node_id: b.pickupNodeId, pickup_node_name: pn?.name, dropoff_node_id: b.dropoffNodeId, dropoff_node_name: dn?.name,
      dropoff_coords: { lat: num(dn?.lat), lng: num(dn?.lng) },
      estimated_pickup_timestamp: b.estimatedPickupAt.toISOString(), estimated_dropoff_timestamp: b.estimatedDropoffAt.toISOString(),
      seat_index: (b.seatIndexes as number[])[0],
    },
    leg_3_last_mile: { ...(b.leg3 as object), start_node_id: b.dropoffNodeId },
    fare_aed: num(b.fareAed), penalty_fee_aed: num(b.penaltyFeeAed),
    payment: {
      method: b.paymentMethod, wallet_balance_aed: Math.round((Number.parseFloat(rider?.w || "0") || 0) * 100) / 100,
      // Demo vehicles never charge. A real seat is paid once, when the ride completes.
      charged: !s.isSimulated && !!b.settledAt, pending: !s.isSimulated && b.status === "COMPLETED" && !b.settledAt, receipt_ride_id: b.settledAt ? b.rideId : null,
      // While unpaid, the rider can settle this ride by wallet or card (POST /api/rides/:id/pay).
      unpaid_ride_id: !s.isSimulated && b.status === "COMPLETED" && !b.settledAt ? b.rideId : null,
      saved_card: rider?.pm && rider.last4 ? { brand: rider.brand || "card", last4: rider.last4 } : null,
    },
    handshake_color_hex: b.handshakeColorHex, ble_beacon_uuid: b.bleBeaconUuid, transfer_insured: false,
    vehicle: { lat: num(s.currentLat), lng: num(s.currentLng), heading_deg: s.headingDeg, speed_kmh: s.speedKmh, vehicle_type: s.vehicleType, seats_free_now: s.availableSeats, route_name: s.routeName },
    live: {
      driver_to_pickup_sec: b.status === "CONFIRMED" ? Math.max(0, Math.round((b.pickupAlongM - prog) / speed)) : null,
      driver_to_dropoff_sec: b.status === "ONBOARD" ? Math.max(0, Math.round((b.dropoffAlongM - prog) / speed)) : null,
      rider_to_pickup_sec: b.status === "CONFIRMED" ? tRider : null,
      max_dwell_sec: pn?.maxDwellSec ?? 90,
    },
    handshake: {
      near: b.status === "CONFIRMED" && nearM <= 150,
      can_board: b.status === "CONFIRMED" && nearM <= 120,
      flash: !!handshakeEv && now.getTime() - handshakeEv.createdAt.getTime() < 15_000,
    },
    squad: b.squadToken ? {
      invite_token: b.squadToken, expires_in_sec: Math.max(0, Math.round(((b.squadExpiresAt?.getTime() ?? 0) - now.getTime()) / 1000)),
      joined: !!b.squadJoinedBookingId, is_joiner: !!b.squadParentId, credit_aed: b.squadCreditAed == null ? null : num(b.squadCreditAed),
    } : null,
    rebooked_from: b.rebookedFromId, no_alternative: b.status === "RELEASED" && !b.rebookedToId,
    route: decimate(slice.length > 1 ? slice : (s.polyline as LL[])),
    events: evs.map((e) => ({ kind: e.kind, at: e.createdAt.toISOString(), detail: e.detail })),
  };
}

// ---------------------------------------------------------------------------
// driver: one-tap heading mode
// ---------------------------------------------------------------------------
async function buildRoute(o: LL, d: LL): Promise<{ pts: LL[]; source: string }> {
  try {
    const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${o[1]},${o[0]};${d[1]},${d[0]}?overview=full&geometries=geojson`, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error(`osrm ${r.status}`);
    const j: any = await r.json();
    const coords: Array<[number, number]> | undefined = j?.routes?.[0]?.geometry?.coordinates;
    if (!coords || coords.length < 2) throw new Error("no route");
    return { pts: densify(coords.map(([lng, lat]) => [lat, lng] as LL), 100), source: "osrm" };
  } catch {
    return { pts: densify([o, d], 100), source: "straight_line" };
  }
}

async function driverOf(req: Request) {
  const u = (req as Authed).seatUser;
  const d = await storage.getDriverByUserId(u.userId);
  if (!d) throw new SeatError(403, "Drivers only");
  if (d.status !== "approved") throw new SeatError(403, "Your driver account is not approved yet");
  return d;
}

async function liveStreamOf(driverId: string): Promise<SeatStream | undefined> {
  const [s] = await db.select().from(seatStreams).where(and(eq(seatStreams.driverId, driverId), sql`${seatStreams.status} <> 'COMPLETED'`));
  return s;
}

seatRouter.post("/api/seat/heading/start", requireUser, async (req, res) => {
  try {
    const d = await driverOf(req);
    const now = new Date();
    const permits = await db.select({ id: driverPermits.id }).from(driverPermits).where(and(eq(driverPermits.driverId, d.id), or(isNull(driverPermits.expiresAt), gt(driverPermits.expiresAt, now))));
    if (!permits.length) throw new SeatError(403, "Seat sharing is for fleet drivers with a verified licence. Ask the Travony team to verify yours.", { code: "fleet_license_required" });
    if (req.body?.genderFilter === "WOMEN_ONLY") throw new SeatError(400, "Women-only vehicles need a verified profile, which is not available yet.");
    const lat = Number(req.body?.origin?.lat), lng = Number(req.body?.origin?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new SeatError(400, "Your current location is required");
    let dest: { lat: number; lng: number; name: string } | null = null;
    if (req.body?.destNodeId) {
      const [n] = await db.select().from(seatNodes).where(eq(seatNodes.id, String(req.body.destNodeId)));
      if (n) dest = { lat: num(n.lat), lng: num(n.lng), name: n.name };
    } else if (req.body?.destination) {
      const dl = Number(req.body.destination.lat), dg = Number(req.body.destination.lng);
      if (Number.isFinite(dl) && Number.isFinite(dg) && Math.abs(dl) <= 90 && Math.abs(dg) <= 180) dest = { lat: dl, lng: dg, name: String(req.body.destination.name || "Destination").slice(0, 80) };
    }
    if (!dest) throw new SeatError(400, "Pick where you are heading");
    const km = haversineM([lat, lng], [dest.lat, dest.lng]) / 1000;
    if (km < 1) throw new SeatError(400, "Pick a destination at least 1 km away");
    if (km > 200) throw new SeatError(400, "Seat sharing routes are limited to 200 km");

    const existing = await liveStreamOf(d.id);
    if (existing) {
      const onboard = await db.select({ id: seatBookings.id }).from(seatBookings).where(and(eq(seatBookings.streamId, existing.id), eq(seatBookings.status, "ONBOARD")));
      if (onboard.length) throw new SeatError(409, "Finish dropping off your riders first");
      await endStream(existing, now);
    }
    const route = await buildRoute([lat, lng], [dest.lat, dest.lng]);
    const path = buildPath(route.pts);
    const seats = Math.min(6, Math.max(1, Number(req.body?.totalSeats) || 4));
    // The car that earns the fares (its wallet is the source of truth); none falls back to the driver wallet.
    const [car] = await storage.getDriverVehicles(d.id);
    const [s] = await db.insert(seatStreams).values({
      driverId: d.id, vehicleId: car?.id ?? null, isSimulated: false, fleetLicenseVerified: true, vehicleType: "EV_SEDAN", totalSeats: seats, availableSeats: seats,
      currentLat: lat.toFixed(7), currentLng: lng.toFixed(7), headingDeg: 0, speedKmh: 40,
      destLat: dest.lat.toFixed(7), destLng: dest.lng.toFixed(7), destName: dest.name, routeName: `to ${dest.name}`, routeSource: route.source,
      polyline: path.pts, h3Corridor: corridorCells(path), genderFilter: "ANY", maxDetourBudgetSec: 180, progressM: 0, progressAt: now, startedAt: now, updatedAt: now,
    }).returning();
    res.status(201).json(await headingStatus(s));
  } catch (e) { fail(res, e, "Could not start heading mode"); }
});

async function endStream(s: SeatStream, now: Date) {
  for (const w of await db.select({ id: seatBookings.id }).from(seatBookings).where(and(eq(seatBookings.streamId, s.id), eq(seatBookings.status, "CONFIRMED")))) {
    await releaseAndRebook(w.id, "driver_stopped", now);
  }
  await db.update(seatStreams).set({ status: "COMPLETED", availableSeats: s.totalSeats, virtualFreeSeats: 0, updatedAt: now }).where(eq(seatStreams.id, s.id));
}

seatRouter.post("/api/seat/heading/location", requireUser, async (req, res) => {
  try {
    const d = await driverOf(req);
    if (limited(`hloc:${d.id}`, 30)) return res.status(429).json({ message: "Too many updates" });
    const s = await liveStreamOf(d.id);
    if (!s) throw new SeatError(404, "Heading mode is off");
    const lat = Number(req.body?.lat), lng = Number(req.body?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new SeatError(400, "lat and lng are required");
    const speed = Number(req.body?.speedKmh);
    const path = buildPath(s.polyline as LL[]);
    const proj = projectOnPath(path, [lat, lng]);
    const offRoute = proj.distM > 300;
    const now = new Date();
    await db.update(seatStreams).set({
      currentLat: lat.toFixed(7), currentLng: lng.toFixed(7),
      headingDeg: Number.isFinite(Number(req.body?.headingDeg)) ? Math.round(((Number(req.body.headingDeg) % 360) + 360) % 360) : s.headingDeg,
      speedKmh: Number.isFinite(speed) ? Math.min(130, Math.max(0, Math.round(speed))) : s.speedKmh,
      progressM: offRoute ? s.progressM : Math.max(s.progressM, Math.round(proj.alongM)),
      progressAt: now, updatedAt: now,
    }).where(eq(seatStreams.id, s.id));
    res.json({ ok: true, offRoute });
  } catch (e) { fail(res, e, "Could not save location"); }
});

seatRouter.post("/api/seat/heading/stop", requireUser, async (req, res) => {
  try {
    const d = await driverOf(req);
    const s = await liveStreamOf(d.id);
    if (!s) return res.json({ active: false });
    const onboard = await db.select({ id: seatBookings.id }).from(seatBookings).where(and(eq(seatBookings.streamId, s.id), eq(seatBookings.status, "ONBOARD")));
    if (onboard.length) throw new SeatError(409, "Finish dropping off your riders first");
    await endStream(s, new Date());
    res.json({ active: false });
  } catch (e) { fail(res, e, "Could not stop heading mode"); }
});

seatRouter.get("/api/seat/heading/status", requireUser, async (req, res) => {
  try {
    const d = await driverOf(req);
    const s = await liveStreamOf(d.id);
    const permits = await db.select({ id: driverPermits.id }).from(driverPermits).where(and(eq(driverPermits.driverId, d.id), or(isNull(driverPermits.expiresAt), gt(driverPermits.expiresAt, new Date()))));
    res.json({ licensed: permits.length > 0, ...(s ? await headingStatus(s) : { active: false }) });
  } catch (e) { fail(res, e, "Could not load heading mode"); }
});

async function headingStatus(s: SeatStream, now = new Date()) {
  const prog = liveProgressM(s, now);
  const speed = speedMsOf(s);
  const bs = await db.select().from(seatBookings).where(and(eq(seatBookings.streamId, s.id), inArray(seatBookings.status, ["CONFIRMED", "ONBOARD"])));
  const nodes = new Map((await loadNodes()).map((n) => [n.id, n]));
  const evs = await db.select().from(seatEvents).where(eq(seatEvents.streamId, s.id)).orderBy(desc(seatEvents.createdAt)).limit(10);
  const stops = bs.flatMap((b) => b.status === "CONFIRMED"
    ? [{ type: "PICKUP", booking_id: b.id, node_name: nodes.get(b.pickupNodeId)?.name, coords: nodes.get(b.pickupNodeId), color_hex: b.handshakeColorHex, seats: b.seatsCount, seat_index: (b.seatIndexes as number[])[0], eta_sec: Math.max(0, Math.round((b.pickupAlongM - prog) / speed)), wait_limit_sec: nodes.get(b.pickupNodeId)?.maxDwellSec ?? 90, along_m: b.pickupAlongM }]
    : [{ type: "DROPOFF", booking_id: b.id, node_name: nodes.get(b.dropoffNodeId)?.name, coords: nodes.get(b.dropoffNodeId), color_hex: b.handshakeColorHex, seats: b.seatsCount, seat_index: (b.seatIndexes as number[])[0], eta_sec: Math.max(0, Math.round((b.dropoffAlongM - prog) / speed)), wait_limit_sec: 90, along_m: b.dropoffAlongM }])
    .sort((a, b) => a.along_m - b.along_m)
    .map(({ coords, ...r }) => ({ ...r, lat: coords?.lat, lng: coords?.lng }));
  const flashEv = evs.find((e) => e.kind === "HANDSHAKE" && now.getTime() - e.createdAt.getTime() < 15_000);
  const flashBooking = flashEv ? bs.find((b) => b.id === flashEv.bookingId) : undefined;
  return {
    active: true, stream_id: s.id, route_source: s.routeSource, dest_name: s.destName,
    vehicle: { lat: num(s.currentLat), lng: num(s.currentLng), heading_deg: s.headingDeg, speed_kmh: s.speedKmh },
    seats: { total: s.totalSeats, free_now: s.availableSeats, freeing_soon: s.virtualFreeSeats },
    detour: { used_sec: s.detourUsedSec, budget_sec: s.maxDetourBudgetSec },
    stops, flash: flashBooking ? { color_hex: flashBooking.handshakeColorHex, booking_id: flashBooking.id } : null,
    route: decimate(s.polyline as LL[]),
    events: evs.slice(0, 5).map((e) => ({ kind: e.kind, at: e.createdAt.toISOString() })),
  };
}

// ---------------------------------------------------------------------------
// admin: simulation
// ---------------------------------------------------------------------------
seatRouter.get("/api/admin/seat/simulation/status", requireAdminSession, async (_req, res) => {
  try { res.json(await simulationStatus()); } catch (e) { fail(res, e, "Could not load simulation"); }
});
seatRouter.post("/api/admin/seat/simulation/start", requireAdminSession, async (_req, res) => {
  try { res.json(await startSimulation()); } catch (e) { fail(res, e, "Could not start simulation"); }
});
seatRouter.post("/api/admin/seat/simulation/stop", requireAdminSession, async (_req, res) => {
  try { res.json(await stopSimulation()); } catch (e) { fail(res, e, "Could not stop simulation"); }
});

// Real pickup bays. Real riders are only ever sent to bays an admin entered here
// (the simulation's bays are approximate and are used by demo vehicles only).
seatRouter.get("/api/admin/seat/overview", requireAdminSession, async (_req, res) => {
  try {
    const since = new Date(Date.now() - 24 * 3600_000);
    const [streams] = (await db.execute(sql`SELECT
      count(*) FILTER (WHERE is_simulated = false AND status <> 'COMPLETED' AND updated_at > now() - interval '60 seconds')::int AS real_live,
      count(*) FILTER (WHERE is_simulated = true AND status <> 'COMPLETED')::int AS demo_live
      FROM seat_streams`)).rows as any[];
    const rows = (await db.execute(sql`SELECT s.is_simulated AS sim, b.status AS status, count(*)::int AS n, COALESCE(sum(b.fare_aed),0)::float AS fare,
      count(*) FILTER (WHERE b.settled_at IS NOT NULL)::int AS settled
      FROM seat_bookings b JOIN seat_streams s ON s.id = b.stream_id WHERE b.created_at > ${since} GROUP BY 1,2`)).rows as any[];
    const nodes = (await db.execute(sql`SELECT count(*) FILTER (WHERE is_simulated = false)::int AS real, count(*) FILTER (WHERE is_simulated = true)::int AS demo FROM seat_nodes`)).rows[0] as any;
    const unsettled = (await db.execute(sql`SELECT count(*)::int AS n FROM seat_bookings b JOIN seat_streams s ON s.id = b.stream_id WHERE b.status = 'COMPLETED' AND b.settled_at IS NULL AND s.is_simulated = false AND s.driver_id IS NOT NULL`)).rows[0] as any;
    res.json({
      streams, nodes, unsettled_real_seats: unsettled?.n ?? 0,
      last_24h: rows.map((r) => ({ vehicle_kind: r.sim ? "demo" : "real", status: r.status, seats: r.n, fare_aed: r.fare, settled: r.settled })),
      simulation: await simulationStatus(),
    });
  } catch (e) { fail(res, e, "Could not load overview"); }
});

seatRouter.get("/api/admin/seat/nodes", requireAdminSession, async (_req, res) => {
  try {
    const rows = await db.select().from(seatNodes).where(eq(seatNodes.isSimulated, false)).orderBy(desc(seatNodes.createdAt));
    res.json(rows.map((n) => ({ node_id: n.id, name: n.name, lat: num(n.lat), lng: num(n.lng), has_scooter_dock: n.hasScooterDock, shaded_waiting: n.shadedWaiting, max_dwell_sec: n.maxDwellSec })));
  } catch (e) { fail(res, e, "Could not load bays"); }
});

seatRouter.post("/api/admin/seat/nodes", requireAdminSession, async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim().slice(0, 80);
    const lat = Number(req.body?.lat), lng = Number(req.body?.lng);
    if (name.length < 3) throw new SeatError(400, "Give the bay a name (at least 3 letters)");
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new SeatError(400, "lat and lng must be valid coordinates");
    const dwell = Math.min(180, Math.max(30, Math.round(Number(req.body?.maxDwellSec) || 90)));
    const [n] = await db.insert(seatNodes).values({
      name, lat: lat.toFixed(7), lng: lng.toFixed(7), h3Cell: nodeCell(lat, lng),
      hasScooterDock: req.body?.hasScooterDock === true, shadedWaiting: req.body?.shadedWaiting === true, maxDwellSec: dwell, isSimulated: false,
    }).returning();
    res.status(201).json({ node_id: n.id, name: n.name });
  } catch (e) { fail(res, e, "Could not add the bay"); }
});

seatRouter.delete("/api/admin/seat/nodes/:id", requireAdminSession, async (req, res) => {
  try {
    const open = await db.select({ id: seatBookings.id }).from(seatBookings)
      .where(and(inArray(seatBookings.status, ["CONFIRMED", "ONBOARD"]), or(eq(seatBookings.pickupNodeId, req.params.id), eq(seatBookings.dropoffNodeId, req.params.id)))).limit(1);
    if (open.length) throw new SeatError(409, "A rider has an open seat at this bay");
    const used = await db.select({ id: seatBookings.id }).from(seatBookings).where(or(eq(seatBookings.pickupNodeId, req.params.id), eq(seatBookings.dropoffNodeId, req.params.id))).limit(1);
    if (used.length) throw new SeatError(409, "This bay has trip history, so it cannot be deleted");
    await db.delete(seatNodes).where(and(eq(seatNodes.id, req.params.id), eq(seatNodes.isSimulated, false)));
    res.json({ ok: true });
  } catch (e) { fail(res, e, "Could not delete the bay"); }
});
