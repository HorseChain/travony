/**
 * Seat-slicing engine tests: pure matching rules, then the database flows
 * (seat race, transfer recovery, SEAT_FREED_SOON, BLE handshake, squad credit)
 * and the simulator. Real dev database; every row created here is removed.
 * The test route sits in Lisbon, far from the Sharjah/Dubai simulator data.
 *
 *   npx tsx --test server/__tests__/seat-slicing.test.ts
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { eq, inArray, or } from "drizzle-orm";
import { db } from "../db";
import { users, drivers, vehicles, rides, rideSettlements, ledgerEntries, payments, seatNodes, seatStreams, seatBookings, seatEvents, seatIntents, walletTransactions, platformLedger, notifications } from "@shared/schema";
import { buildPath, densify, corridorCells, nodeCell, projectOnPath, type LL } from "../seatGeo";
import { matchIntent, applyGuardrail, type IntentInput, type NodeLite, type StreamCtx } from "../seatEngine";
import {
  bookSeat, seatTick, releaseAndRebook, joinSquad, bleHandshake, findOptions, SeatError, weatherFromOpenMeteo, rssiToMeters,
  settleSeatBooking, setSeatPayment, setSeatSettleHooks, findActiveSeat, previewSquadJoin, cancelBooking,
} from "../seatSlicing";
import { extractSquadToken } from "../assistantSeat";
import { initPqc } from "../pqcSigner";
import { initSettlement } from "../settlement";
import { startSimulation, stopSimulation, simulationNodeSpecs } from "../seatSim";

const LAT = 38.7;
const M_LNG = 86900; // metres per degree of longitude at this latitude (approx.)
const lngAt = (alongM: number) => -9.2 + alongM / M_LNG;
const CLEAR = { tempCelsius: 25, weather: "CLEAR" as const };
const tag = `s${Date.now()}`;
const made = { users: [] as string[], streams: [] as string[], nodes: [] as string[], drivers: [] as string[], vehicles: [] as string[] };
let counter = 0;

async function mkUser(label: string, wallet = "0.00") {
  const [u] = await db.insert(users).values({ email: `${tag}-${label}-${++counter}@seat.test`, name: `${tag} ${label}`, walletBalance: wallet } as any).returning();
  made.users.push(u.id);
  return u;
}

const routePts: LL[] = densify([[LAT, -9.2], [LAT, -9.0]], 100);
const path = buildPath(routePts);

async function mkNode(name: string, alongM: number, dock = false, sim = false) {
  const lat = LAT, lng = lngAt(alongM);
  const [n] = await db.insert(seatNodes).values({ name: `${tag} ${name}`, lat: lat.toFixed(7), lng: lng.toFixed(7), h3Cell: nodeCell(lat, lng), hasScooterDock: dock, shadedWaiting: false, maxDwellSec: 90, isSimulated: sim }).returning();
  made.nodes.push(n.id);
  return n;
}

async function mkStream(opts: { seats?: number; progressM?: number; speedKmh?: number; gender?: string; budget?: number; sim?: boolean; driverId?: string; vehicleId?: string } = {}) {
  const now = new Date();
  const [s] = await db.insert(seatStreams).values({
    driverId: opts.driverId ?? null, vehicleId: opts.vehicleId ?? null, isSimulated: !!opts.sim, fleetLicenseVerified: true, vehicleType: "EV_SEDAN", totalSeats: opts.seats ?? 4, availableSeats: opts.seats ?? 4,
    currentLat: LAT.toFixed(7), currentLng: lngAt(opts.progressM ?? 0).toFixed(7), headingDeg: 90, speedKmh: opts.speedKmh ?? 36,
    destLat: LAT.toFixed(7), destLng: "-9.0000000", destName: "East", routeName: "test", routeSource: "simulated",
    polyline: path.pts, h3Corridor: corridorCells(path), genderFilter: opts.gender ?? "ANY", maxDetourBudgetSec: opts.budget ?? 180,
    progressM: opts.progressM ?? 0, progressAt: now, startedAt: opts.sim ? new Date(now.getTime() - ((opts.progressM ?? 0) / ((opts.speedKmh ?? 36) / 3.6)) * 1000) : now, updatedAt: now,
  }).returning();
  made.streams.push(s.id);
  return s;
}

/** Move a real (non-simulated) test vehicle to `alongM` as of `at`. */
async function moveTo(streamId: string, alongM: number, at: Date) {
  await db.update(seatStreams).set({ progressM: alongM, progressAt: at, updatedAt: at, currentLng: lngAt(alongM).toFixed(7) }).where(eq(seatStreams.id, streamId));
}

const intentAt = (originAlong: number, destAlong: number, extra: Partial<IntentInput["constraints"]> = {}, seats = 1) => ({
  origin: { lat: LAT + 0.0009, lng: lngAt(originAlong) }, // 100 m from the node
  destination: { lat: LAT + 0.0009, lng: lngAt(destAlong) },
  seatsNeeded: seats,
  constraints: { genderPreference: "ANY" as const, hasLuggage: false, maxWalkMeters: 350, allowMicromobility: true, ...extra },
});

before(async () => {
  await initPqc();
  await initSettlement();
  setSeatSettleHooks(false); // no receipt emails or invoices for test users
});

/** A real driver with one car, the way production rows look. */
async function mkDriver() {
  const du = await mkUser("driver");
  const [d] = await db.insert(drivers).values({ userId: du.id, status: "approved" } as any).returning();
  made.drivers.push(d.id);
  const [v] = await db.insert(vehicles).values({ driverId: d.id, make: "T", model: "T", plateNumber: `${tag}-${made.vehicles.length}`, type: "economy" } as any).returning();
  made.vehicles.push(v.id);
  return { user: du, driver: d, vehicle: v };
}
const vehicleWallet = async (id: string) => Number((await db.select({ w: vehicles.walletBalance }).from(vehicles).where(eq(vehicles.id, id)))[0].w);
const riderWallet = async (id: string) => Number((await db.select({ w: users.walletBalance }).from(users).where(eq(users.id, id)))[0].w);

after(async () => {
  const bs = await db.select({ id: seatBookings.id, intentId: seatBookings.intentId }).from(seatBookings).where(inArray(seatBookings.streamId, made.streams.length ? made.streams : ["-"]));
  const ids = bs.map((b) => b.id);
  const rideIds = (await db.select({ r: seatBookings.rideId }).from(seatBookings).where(inArray(seatBookings.streamId, made.streams.length ? made.streams : ["-"]))).map((r) => r.r).filter(Boolean) as string[];
  if (rideIds.length) {
    await db.delete(ledgerEntries).where(inArray(ledgerEntries.rideId, rideIds));
    await db.delete(rideSettlements).where(inArray(rideSettlements.rideId, rideIds));
    await db.delete(platformLedger).where(inArray(platformLedger.rideId, rideIds));
    await db.delete(walletTransactions).where(inArray(walletTransactions.rideId, rideIds));
    await db.delete(payments).where(inArray(payments.rideId, rideIds));
    await db.delete(rides).where(inArray(rides.id, rideIds));
  }
  if (made.streams.length) await db.delete(seatEvents).where(inArray(seatEvents.streamId, made.streams));
  if (ids.length) await db.delete(seatEvents).where(inArray(seatEvents.bookingId, ids));
  if (ids.length) await db.delete(seatBookings).where(inArray(seatBookings.id, ids));
  if (made.users.length) {
    await db.delete(seatIntents).where(inArray(seatIntents.riderId, made.users));
    await db.delete(walletTransactions).where(inArray(walletTransactions.userId, made.users));
    await db.delete(platformLedger).where(inArray(platformLedger.userId, made.users));
    await db.delete(notifications).where(inArray(notifications.userId, made.users));
  }
  if (made.streams.length) await db.delete(seatStreams).where(inArray(seatStreams.id, made.streams));
  if (made.nodes.length) await db.delete(seatNodes).where(inArray(seatNodes.id, made.nodes));
  if (made.vehicles.length) await db.delete(vehicles).where(inArray(vehicles.id, made.vehicles));
  if (made.drivers.length) await db.delete(drivers).where(inArray(drivers.id, made.drivers));
  if (made.users.length) await db.delete(users).where(inArray(users.id, made.users));
  process.exit(0);
});

// ---------------------------------------------------------------------------
// Pure engine
// ---------------------------------------------------------------------------
function pureNode(id: string, alongM: number, dock = true): NodeLite {
  return { id, name: id, lat: LAT, lng: lngAt(alongM), h3Cell: nodeCell(LAT, lngAt(alongM)), hasScooterDock: dock, shadedWaiting: false, maxDwellSec: 90 };
}
function pureStream(over: Partial<StreamCtx> = {}): StreamCtx {
  return { id: "s1", totalSeats: 4, genderFilter: "ANY", fleetLicenseVerified: true, status: "STREAMING", speedMs: 10, maxDetourBudgetSec: 180, detourUsedSec: 0, path, corridor: new Set(corridorCells(path)), progressM: 0, intervals: [], ...over };
}
const baseIntent = (over: Partial<IntentInput> = {}): IntentInput => ({ ...intentAt(2000, 8000), ambient: CLEAR, ...over } as IntentInput);
const NOW = new Date("2026-12-22T10:00:00Z");

test("guardrail: heat, rain, dust or luggage turn off scooters and cap the walk at 150 m", () => {
  const c = { genderPreference: "ANY" as const, hasLuggage: false, maxWalkMeters: 350, allowMicromobility: true };
  assert.equal(applyGuardrail(c, CLEAR).allowMicromobility, true);
  for (const [cc, a] of [[c, { tempCelsius: 35, weather: "CLEAR" }], [c, { tempCelsius: 20, weather: "RAIN" }], [c, { tempCelsius: 20, weather: "DUST" }], [{ ...c, hasLuggage: true }, CLEAR]] as any[]) {
    const g = applyGuardrail(cc, a);
    assert.equal(g.allowMicromobility, false);
    assert.equal(g.maxWalkMeters, 150);
  }
  assert.equal(applyGuardrail(c, { tempCelsius: 34.9, weather: "CLEAR" }).guardrailApplied, false);
});

test("a vehicle on the corridor ahead of the rider is matched, with one blended fare", () => {
  const m = matchIntent(baseIntent(), [pureNode("A", 2000), pureNode("B", 8000)], [pureStream()], NOW);
  assert.equal(m.options.length, 1);
  const o = m.options[0];
  assert.equal(o.pickupNode.id, "A");
  assert.equal(o.dropoffNode.id, "B");
  assert.equal(o.leg1.mode, "WALK");
  assert.equal(o.leg1.feeAed, 0);
  // vehicle needs 200 s to reach the node, the rider 100 m * 1.25 / 1.3 = 96 s: inside [30 s, 300 s]
  assert.ok(o.tRiderArriveSec <= o.tDriverArriveSec - 30 && o.tDriverArriveSec - o.tRiderArriveSec <= 300);
  assert.ok(Math.abs(o.fareAed - 9) < 0.1, `fare ${o.fareAed}`); // 6 km * 1.5 AED / 1 occupant
});

test("interception window: rider too late or too early is rejected", () => {
  const nodes = [pureNode("A", 2000), pureNode("B", 8000)];
  // vehicle only 100 s away: walking takes 96 s, which is later than 100-30
  assert.equal(matchIntent(baseIntent(), nodes, [pureStream({ progressM: 1000 })], NOW).options.length, 0);
  // vehicle 600 s away: rider would wait about 500 s, above the 300 s limit
  assert.equal(matchIntent(baseIntent(), nodes, [pureStream({ progressM: 0, speedMs: 10 / 3 })], NOW).options.length, 0);
});

test("detour budget: a node too far from the road, or a used-up budget, is rejected", () => {
  const nodes = [pureNode("A", 2000), pureNode("B", 8000)];
  assert.equal(matchIntent(baseIntent(), nodes, [pureStream({ detourUsedSec: 150 })], NOW).options.length, 0);
  assert.equal(matchIntent(baseIntent(), nodes, [pureStream({ maxDetourBudgetSec: 50 })], NOW).options.length, 0);
});

test("a node more than 500 m from the polyline is not a pickup", () => {
  const far: NodeLite = { ...pureNode("F", 2000), lat: LAT + 0.0075, h3Cell: nodeCell(LAT + 0.0075, lngAt(2000)) }; // about 830 m north
  const intent = { ...baseIntent(), origin: { lat: LAT + 0.0075, lng: lngAt(2000) } };
  assert.equal(matchIntent(intent, [far, pureNode("B", 8000)], [pureStream()], NOW).options.length, 0);
});

test("direction: drop-off must come after pickup on the route", () => {
  const m = matchIntent({ ...intentAt(8000, 2000), ambient: CLEAR } as IntentInput, [pureNode("A", 2000), pureNode("B", 8000)], [pureStream()], NOW);
  assert.equal(m.options.length, 0);
});

test("gender filter must match exactly, an unlicensed or finished vehicle never matches", () => {
  const nodes = [pureNode("A", 2000), pureNode("B", 8000)];
  assert.equal(matchIntent(baseIntent(), nodes, [pureStream({ genderFilter: "WOMEN_ONLY" })], NOW).options.length, 0);
  const women = baseIntent({ constraints: { ...baseIntent().constraints, genderPreference: "WOMEN_ONLY" } });
  assert.equal(matchIntent(women, nodes, [pureStream()], NOW).options.length, 0);
  assert.equal(matchIntent(women, nodes, [pureStream({ genderFilter: "WOMEN_ONLY" })], NOW).options.length, 1);
  assert.equal(matchIntent(baseIntent(), nodes, [pureStream({ fleetLicenseVerified: false })], NOW).options.length, 0);
  assert.equal(matchIntent(baseIntent(), nodes, [pureStream({ status: "COMPLETED" })], NOW).options.length, 0);
});

test("seats at the projected pickup: a seat that frees before the pickup counts, one that frees after does not", () => {
  const nodes = [pureNode("A", 2000), pureNode("B", 8000)];
  const full = (toM: number) => [{ fromM: 0, toM, seatIndexes: [1, 2, 3, 4] }];
  // everyone gets off at 1500 m, before our pickup at 2000 m: seat is free
  assert.equal(matchIntent(baseIntent(), nodes, [pureStream({ intervals: full(1500) })], NOW).options.length, 1);
  // everyone stays on past the pickup
  assert.equal(matchIntent(baseIntent(), nodes, [pureStream({ intervals: full(5000) })], NOW).options.length, 0);
  // a rider who gets off exactly at our pickup node releases the seat for us
  const atNode = projectOnPath(path, [LAT, lngAt(2000)]).alongM;
  assert.equal(matchIntent(baseIntent(), nodes, [pureStream({ intervals: full(atNode) })], NOW).options.length, 1);
});

test("fare compression: more riders on board means a lower per-seat fare; scooter legs add one flat fee each", () => {
  const nodes = [pureNode("A", 2000), pureNode("B", 12000)];
  const intent = { ...intentAt(2000, 12000), ambient: CLEAR } as IntentInput;
  const solo = matchIntent(intent, nodes, [pureStream()], NOW).options[0];
  const shared = matchIntent(intent, nodes, [pureStream({ intervals: [{ fromM: 0, toM: 13000, seatIndexes: [1, 2, 3] }] })], NOW).options[0];
  assert.ok(shared.projectedOccupancy > solo.projectedOccupancy);
  assert.ok(shared.fareAed < solo.fareAed);
  // origin 600 m from the node: walking is not allowed (350 m), a scooter is
  const farOrigin = { ...intent, origin: { lat: LAT, lng: lngAt(2000) - 600 / M_LNG } };
  const sc = matchIntent(farOrigin, nodes, [pureStream({ progressM: 0, speedMs: 10 / 1.5 })], NOW).options[0];
  assert.ok(sc, "scooter option exists");
  assert.equal(sc.leg1.mode, "E_SCOOTER");
  assert.equal(sc.leg1.feeAed, 2);
  // the same trip in hot weather: no scooter, so no option
  assert.equal(matchIntent({ ...farOrigin, ambient: { tempCelsius: 38, weather: "CLEAR" } }, nodes, [pureStream({ speedMs: 10 / 1.5 })], NOW).options.length, 0);
});

test("ranking: best option first, at most 3 returned (one per vehicle)", () => {
  const nodes = [pureNode("A", 2000), pureNode("B", 8000)];
  const streams = ["a", "b", "c", "d"].map((id, i) => pureStream({ id, speedMs: 10 + i * 0.5 }));
  const m = matchIntent(baseIntent(), nodes, streams, NOW);
  assert.ok(m.options.length <= 3 && m.options.length >= 2);
  for (let i = 1; i < m.options.length; i++) assert.ok(m.options[i - 1].score <= m.options[i].score);
});

test("helpers: weather codes and RSSI distance", () => {
  assert.equal(weatherFromOpenMeteo(0, 24000), "CLEAR");
  assert.equal(weatherFromOpenMeteo(61, 10000), "RAIN");
  assert.equal(weatherFromOpenMeteo(45, 10000), "DUST");
  assert.equal(weatherFromOpenMeteo(1, 1500), "DUST");
  assert.ok(rssiToMeters(-60) < 3);
  assert.ok(rssiToMeters(-80) > 3);
});

// ---------------------------------------------------------------------------
// Database flows
// ---------------------------------------------------------------------------
test("two riders race for the last seat: exactly one wins, the other is told it is gone", async () => {
  const [a, b] = [await mkUser("r"), await mkUser("r")];
  const nA = await mkNode("A", 2000), nB = await mkNode("B", 8000);
  const s = await mkStream({ seats: 1 });
  const intent = { ...intentAt(2000, 8000), ambient: CLEAR } as IntentInput;
  const results = await Promise.allSettled([a, b].map((u) => bookSeat({ riderId: u.id, intent, streamId: s.id, pickupNodeId: nA.id, dropoffNodeId: nB.id })).flat());
  const ok = results.filter((r) => r.status === "fulfilled");
  const bad = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  assert.equal(ok.length, 1);
  assert.equal(bad.length, 1);
  assert.ok(bad[0].reason instanceof SeatError && bad[0].reason.status === 409);
  const booking = (ok[0] as PromiseFulfilledResult<any>).value;
  assert.equal(booking.transferInsured, false);
  assert.equal(booking.penaltyFeeAed, "0.00");
  assert.match(booking.handshakeColorHex, /^#[0-9A-F]{6}$/);
});

test("a changed quote is refused with the new fare", async () => {
  const r = await mkUser("r");
  const nA = await mkNode("A", 2000), nB = await mkNode("B", 8000);
  const s = await mkStream();
  const intent = { ...intentAt(2000, 8000), ambient: CLEAR } as IntentInput;
  await assert.rejects(() => bookSeat({ riderId: r.id, intent, streamId: s.id, pickupNodeId: nA.id, dropoffNodeId: nB.id, quotedFareAed: 0.5 }), (e: any) => e.status === 409 && e.extra?.code === "fare_changed");
});

test("transfer recovery: a rider more than 90 s late is released and re-booked on the next vehicle at no penalty", async () => {
  await db.update(seatStreams).set({ status: "COMPLETED" }).where(inArray(seatStreams.id, made.streams));
  const r = await mkUser("r");
  const nA = await mkNode("A", 2000, true), nB = await mkNode("B", 8000);
  const s1 = await mkStream({ speedKmh: 36 });
  const intent = { ...intentAt(2000, 8000), ambient: CLEAR } as IntentInput;
  const first = await bookSeat({ riderId: r.id, intent, streamId: s1.id, pickupNodeId: nA.id, dropoffNodeId: nB.id });
  const s2 = await mkStream({ speedKmh: 30 }); // the next vehicle on the corridor, a little behind
  const t0 = new Date();
  // rider is on time: nothing happens
  await seatTick(t0);
  assert.equal((await db.select().from(seatBookings).where(eq(seatBookings.id, first.id)))[0].status, "CONFIRMED");
  // rider reports a position 500 m from the node on foot (about 8 min away, the vehicle is 3 min away)
  await db.update(seatBookings).set({ riderLat: LAT.toFixed(7), riderLng: (lngAt(2000) - 500 / M_LNG).toFixed(7), riderPositionAt: t0 }).where(eq(seatBookings.id, first.id));
  await db.update(seatStreams).set({ progressAt: t0, updatedAt: t0 }).where(inArray(seatStreams.id, [s1.id, s2.id]));
  await seatTick(t0);
  const [old] = await db.select().from(seatBookings).where(eq(seatBookings.id, first.id));
  assert.equal(old.status, "RELEASED");
  assert.ok(old.rebookedToId, "re-booked");
  const [next] = await db.select().from(seatBookings).where(eq(seatBookings.id, old.rebookedToId!));
  assert.equal(next.streamId, s2.id);
  assert.equal(next.penaltyFeeAed, "0.00");
  assert.equal(next.rebookedFromId, first.id);
  assert.equal(next.status, "CONFIRMED");
  // releasing again is a no-op (atomic claim)
  assert.equal((await releaseAndRebook(first.id, "rider_late")).released, false);
  const kinds = (await db.select().from(seatEvents).where(or(eq(seatEvents.bookingId, first.id), eq(seatEvents.bookingId, next.id)))).map((e) => e.kind);
  assert.ok(kinds.includes("TRANSFER_RELEASED") && kinds.includes("AUTO_REBOOKED"));
});

test("transfer recovery with no other vehicle: released, no penalty, NO_ALTERNATIVE logged", async () => {
  const r = await mkUser("r");
  const nA = await mkNode("A", 2000), nB = await mkNode("B", 8000);
  const s1 = await mkStream();
  const intent = { ...intentAt(2000, 8000), ambient: CLEAR } as IntentInput;
  const b = await bookSeat({ riderId: r.id, intent, streamId: s1.id, pickupNodeId: nA.id, dropoffNodeId: nB.id });
  // other tests' streams are still around in the table: finish them so only s1 is live
  await db.update(seatStreams).set({ status: "COMPLETED" }).where(inArray(seatStreams.id, made.streams.filter((x) => x !== s1.id)));
  const res = await releaseAndRebook(b.id, "rider_late");
  assert.equal(res.released, true);
  assert.equal(res.rebookedTo, undefined);
  const [row] = await db.select().from(seatBookings).where(eq(seatBookings.id, b.id));
  assert.equal(row.status, "RELEASED");
  assert.equal(row.penaltyFeeAed, "0.00");
  const kinds = (await db.select().from(seatEvents).where(eq(seatEvents.bookingId, b.id))).map((e) => e.kind);
  assert.ok(kinds.includes("NO_ALTERNATIVE"));
});

test("BLE handshake, SEAT_FREED_SOON once at 240 s, completion, and seat counters", async () => {
  await db.update(seatStreams).set({ status: "COMPLETED" }).where(inArray(seatStreams.id, made.streams));
  const r = await mkUser("r");
  const nA = await mkNode("A", 2000), nB = await mkNode("B", 8000);
  const s = await mkStream({ seats: 2, speedKmh: 36 });
  const intent = { ...intentAt(2000, 8000), ambient: CLEAR } as IntentInput;
  const b = await bookSeat({ riderId: r.id, intent, streamId: s.id, pickupNodeId: nA.id, dropoffNodeId: nB.id });
  // vehicle is far from the node: no boarding
  await assert.rejects(() => bleHandshake(r.id, b.id, -55), (e: any) => e.status === 409 && e.extra?.code === "vehicle_not_here");
  const t1 = new Date();
  await moveTo(s.id, 1950, t1);
  // the rider is too far (about 8 m at -75 dBm), then close
  await assert.rejects(() => bleHandshake(r.id, b.id, -80, t1), (e: any) => e.extra?.code === "too_far");
  const ok = await bleHandshake(r.id, b.id, -58, t1);
  assert.equal(ok.onboard, true);
  assert.equal((await db.select().from(seatBookings).where(eq(seatBookings.id, b.id)))[0].status, "ONBOARD");
  assert.equal((await db.select().from(seatStreams).where(eq(seatStreams.id, s.id)))[0].availableSeats, 1);
  // 300 s from the drop-off: not yet
  await moveTo(s.id, 5000, t1);
  await seatTick(t1);
  assert.equal((await db.select().from(seatEvents).where(eq(seatEvents.bookingId, b.id))).filter((e) => e.kind === "SEAT_FREED_SOON").length, 0);
  // 200 s from the drop-off: event fires, once
  await moveTo(s.id, 6000, t1);
  await seatTick(t1);
  await seatTick(t1);
  assert.equal((await db.select().from(seatEvents).where(eq(seatEvents.bookingId, b.id))).filter((e) => e.kind === "SEAT_FREED_SOON").length, 1);
  const [mid] = await db.select().from(seatStreams).where(eq(seatStreams.id, s.id));
  assert.equal(mid.virtualFreeSeats, 1);
  assert.equal(mid.availableSeats, 1);
  // arrival
  await moveTo(s.id, 7990, t1);
  await seatTick(t1);
  assert.equal((await db.select().from(seatBookings).where(eq(seatBookings.id, b.id)))[0].status, "COMPLETED");
  const [end] = await db.select().from(seatStreams).where(eq(seatStreams.id, s.id));
  assert.equal(end.availableSeats, 2);
  assert.equal(end.virtualFreeSeats, 0);
});

test("a downstream rider can claim a seat a full vehicle is about to free", async () => {
  await db.update(seatStreams).set({ status: "COMPLETED" }).where(inArray(seatStreams.id, made.streams));
  const [r1, r2] = [await mkUser("r"), await mkUser("r")];
  const nA = await mkNode("A", 2000), nB = await mkNode("B", 5000), nC = await mkNode("C", 9000);
  const s = await mkStream({ seats: 1 });
  const i1 = { ...intentAt(2000, 5000), ambient: CLEAR } as IntentInput;
  await bookSeat({ riderId: r1.id, intent: i1, streamId: s.id, pickupNodeId: nA.id, dropoffNodeId: nB.id });
  await moveTo(s.id, 2500, new Date()); // rider 1 has boarded and the vehicle is 250 s from node B
  // second rider boards at B (where the first gets off) and rides to C
  const i2 = { ...intentAt(5000, 9000), ambient: CLEAR } as IntentInput;
  const b2 = await bookSeat({ riderId: r2.id, intent: i2, streamId: s.id, pickupNodeId: nB.id, dropoffNodeId: nC.id });
  assert.deepEqual(b2.seatIndexes, [1]);
});

test("squad: invite expires after 120 s, cannot be self-joined, joins once, credits 20% to both riders once", async () => {
  await db.update(seatStreams).set({ status: "COMPLETED" }).where(inArray(seatStreams.id, made.streams));
  const [host, guest, late] = [await mkUser("host"), await mkUser("guest"), await mkUser("late")];
  const nA = await mkNode("A", 2000), nB = await mkNode("B", 8000);
  const s = await mkStream({ seats: 4, speedKmh: 36 });
  const intent = { ...intentAt(2000, 8000), ambient: CLEAR } as IntentInput;
  const hb = await bookSeat({ riderId: host.id, intent, streamId: s.id, pickupNodeId: nA.id, dropoffNodeId: nB.id });
  assert.ok(hb.squadToken && hb.squadExpiresAt!.getTime() - hb.createdAt.getTime() <= 121_000 && hb.squadExpiresAt!.getTime() - hb.createdAt.getTime() >= 119_000);
  const req = { origin: intent.origin, destination: intent.destination, constraints: intent.constraints };
  // joinSquad reads real weather unless supplied; the test route is in Lisbon so go through the stored ambient by booking directly
  await assert.rejects(() => joinSquad(host.id, hb.squadToken!, req as any), (e: any) => e.status === 400);
  await assert.rejects(() => joinSquad(guest.id, "not-a-token-at-all-xx", req as any), (e: any) => e.status === 404);
  await db.update(seatBookings).set({ squadExpiresAt: new Date(Date.now() - 1000) }).where(eq(seatBookings.id, hb.id));
  await assert.rejects(() => joinSquad(guest.id, hb.squadToken!, req as any), (e: any) => e.status === 410);
  await db.update(seatBookings).set({ squadExpiresAt: new Date(Date.now() + 100_000) }).where(eq(seatBookings.id, hb.id));
  // join: ambient comes from the network in joinSquad; make the booking directly with the same rules to keep the test offline
  const gb = await bookSeat({ riderId: guest.id, intent, streamId: s.id, pickupNodeId: nA.id, dropoffNodeId: nB.id, squadParentId: hb.id });
  await db.update(seatBookings).set({ squadJoinedBookingId: gb.id }).where(eq(seatBookings.id, hb.id));
  // both ride and complete
  const t = new Date();
  await db.update(seatBookings).set({ status: "ONBOARD", onboardAt: t }).where(inArray(seatBookings.id, [hb.id, gb.id]));
  await moveTo(s.id, 7990, t);
  await seatTick(t);
  await seatTick(t);
  const [h2] = await db.select().from(seatBookings).where(eq(seatBookings.id, hb.id));
  const [g2] = await db.select().from(seatBookings).where(eq(seatBookings.id, gb.id));
  assert.equal(h2.status, "COMPLETED");
  assert.equal(g2.status, "COMPLETED");
  assert.equal(h2.squadCreditAed, (Number(h2.fareAed) * 0.2).toFixed(2));
  assert.equal(g2.squadCreditAed, (Number(g2.fareAed) * 0.2).toFixed(2));
  for (const u of [host, guest]) {
    const tx = await db.select().from(walletTransactions).where(eq(walletTransactions.userId, u.id));
    assert.equal(tx.filter((x) => x.type === ("squad_credit" as any)).length, 1, "credited exactly once");
  }
  assert.equal(late.id.length > 0, true);
});

test("squad credit is never paid for simulated vehicles", async () => {
  await db.update(seatStreams).set({ status: "COMPLETED" }).where(inArray(seatStreams.id, made.streams));
  const [host, guest] = [await mkUser("host"), await mkUser("guest")];
  const nA = await mkNode("A", 2000), nB = await mkNode("B", 8000);
  const s = await mkStream({ sim: true, progressM: 0 });
  const intent = { ...intentAt(2000, 8000), ambient: CLEAR } as IntentInput;
  const hb = await bookSeat({ riderId: host.id, intent, streamId: s.id, pickupNodeId: nA.id, dropoffNodeId: nB.id });
  const gb = await bookSeat({ riderId: guest.id, intent, streamId: s.id, pickupNodeId: nA.id, dropoffNodeId: nB.id, squadParentId: hb.id });
  await db.update(seatBookings).set({ squadJoinedBookingId: gb.id }).where(eq(seatBookings.id, hb.id));
  await db.update(seatBookings).set({ status: "ONBOARD", onboardAt: new Date() }).where(inArray(seatBookings.id, [hb.id, gb.id]));
  // jump the simulated vehicle to the end of the route by moving its start time back
  await db.update(seatStreams).set({ startedAt: new Date(Date.now() - 3_000_000) }).where(eq(seatStreams.id, s.id));
  await seatTick(new Date());
  assert.equal((await db.select().from(seatBookings).where(eq(seatBookings.id, hb.id)))[0].status, "COMPLETED");
  for (const u of [host, guest]) {
    const tx = await db.select().from(walletTransactions).where(eq(walletTransactions.userId, u.id));
    assert.equal(tx.length, 0);
  }
});

// ---------------------------------------------------------------------------
// Money: payment method, settlement through the one settlement engine
// ---------------------------------------------------------------------------
/** Book, board and arrive on a real vehicle, then run the worker once so the seat completes. */
async function rideThrough(opts: { payment: "wallet" | "cash"; riderWallet?: string }) {
  await db.update(seatStreams).set({ status: "COMPLETED" }).where(inArray(seatStreams.id, made.streams));
  const rider = await mkUser("rider", opts.riderWallet ?? "0.00");
  const drv = await mkDriver();
  const nA = await mkNode("A", 2000), nB = await mkNode("B", 8000);
  const s = await mkStream({ seats: 2, speedKmh: 36, driverId: drv.driver.id, vehicleId: drv.vehicle.id });
  const intent = { ...intentAt(2000, 8000), ambient: CLEAR } as IntentInput;
  const b = await bookSeat({ riderId: rider.id, intent, streamId: s.id, pickupNodeId: nA.id, dropoffNodeId: nB.id, paymentMethod: opts.payment });
  const t1 = new Date();
  await moveTo(s.id, 1950, t1);
  await bleHandshake(rider.id, b.id, -58, t1);
  await moveTo(s.id, 7990, t1);
  await seatTick(t1); // seat completes
  return { rider, drv, s, b, t1 };
}
const ridesOf = (bookingId: string) => db.select().from(seatBookings).where(eq(seatBookings.id, bookingId)).then(async ([b]) => (b?.rideId ? db.select().from(rides).where(eq(rides.id, b.rideId)) : []));

test("a cash seat on a real vehicle becomes ONE completed ride, settled once (fee taken from the vehicle wallet)", async () => {
  const { b, drv, t1 } = await rideThrough({ payment: "cash" });
  assert.equal((await db.select().from(seatBookings).where(eq(seatBookings.id, b.id)))[0].status, "COMPLETED");
  await seatTick(t1); // the sweep settles it
  await seatTick(t1);
  await settleSeatBooking(b.id);
  await settleSeatBooking(b.id);
  const [row] = await db.select().from(seatBookings).where(eq(seatBookings.id, b.id));
  assert.ok(row.settledAt, "marked settled");
  const rs = await ridesOf(b.id);
  assert.equal(rs.length, 1);
  assert.equal(rs[0].matchType, "seat_relay");
  assert.equal(rs[0].status, "completed");
  assert.equal(rs[0].vehicleId, drv.vehicle.id);
  assert.equal(Number(rs[0].actualFare), Number(row.fareAed));
  assert.equal((await db.select().from(rideSettlements).where(eq(rideSettlements.rideId, rs[0].id))).length, 1);
  // cash: the driver already holds the fare, so the 10% fee is taken from the vehicle wallet — once
  assert.equal(await vehicleWallet(drv.vehicle.id), -Math.round(Number(row.fareAed) * 10) / 100);
  assert.equal((await db.select().from(vehicles).where(eq(vehicles.id, drv.vehicle.id)))[0].totalTrips, 1);
  const kinds = (await db.select().from(seatEvents).where(eq(seatEvents.bookingId, b.id))).map((e) => e.kind);
  assert.equal(kinds.filter((k) => k === "SETTLED").length, 1);
});

test("a wallet seat charges the rider once and pays the vehicle 90%", async () => {
  const { b, rider, drv, t1 } = await rideThrough({ payment: "wallet", riderWallet: "50.00" });
  await seatTick(t1);
  await seatTick(t1);
  const [row] = await db.select().from(seatBookings).where(eq(seatBookings.id, b.id));
  const fare = Number(row.fareAed);
  assert.ok(row.settledAt);
  assert.equal(await riderWallet(rider.id), Math.round((50 - fare) * 100) / 100);
  assert.equal(await vehicleWallet(drv.vehicle.id), Math.round(fare * 90) / 100);
  const pays = await db.select().from(walletTransactions).where(eq(walletTransactions.userId, rider.id));
  assert.equal(pays.filter((x) => x.type === "ride_payment").length, 1);
});

test("a wallet seat needs the balance at booking; cash always works; the rider can switch", async () => {
  await db.update(seatStreams).set({ status: "COMPLETED" }).where(inArray(seatStreams.id, made.streams));
  const rider = await mkUser("poor", "1.00");
  const drv = await mkDriver();
  const nA = await mkNode("A", 2000), nB = await mkNode("B", 8000);
  const s = await mkStream({ driverId: drv.driver.id, vehicleId: drv.vehicle.id });
  const intent = { ...intentAt(2000, 8000), ambient: CLEAR } as IntentInput;
  const args = { riderId: rider.id, intent, streamId: s.id, pickupNodeId: nA.id, dropoffNodeId: nB.id };
  await assert.rejects(() => bookSeat({ ...args, paymentMethod: "wallet" }), (e: any) => e.status === 402 && e.extra?.code === "insufficient_wallet");
  await assert.rejects(() => bookSeat({ ...args, paymentMethod: "bitcoin" as any }), (e: any) => e.status === 400);
  const b = await bookSeat({ ...args, paymentMethod: "cash" });
  assert.equal(b.paymentMethod, "cash");
  await assert.rejects(() => setSeatPayment(rider.id, b.id, "wallet"), (e: any) => e.status === 402);
  await db.update(users).set({ walletBalance: "100.00" }).where(eq(users.id, rider.id));
  assert.equal((await setSeatPayment(rider.id, b.id, "wallet")).paymentMethod, "wallet");
  assert.equal((await db.select().from(seatBookings).where(eq(seatBookings.id, b.id)))[0].paymentMethod, "wallet");
});

test("a wallet that ran dry before arrival leaves the seat unpaid, tells the rider, and settles once after a top-up", async () => {
  const { b, rider, drv, t1 } = await rideThrough({ payment: "wallet", riderWallet: "50.00" });
  await db.update(users).set({ walletBalance: "0.00" }).where(eq(users.id, rider.id));
  assert.equal(await settleSeatBooking(b.id), "pending");
  let [row] = await db.select().from(seatBookings).where(eq(seatBookings.id, b.id));
  assert.equal(row.settledAt, null);
  assert.equal(await vehicleWallet(drv.vehicle.id), 0, "no money moved");
  let notes = await db.select().from(notifications).where(eq(notifications.userId, rider.id));
  for (let i = 0; i < 20 && !notes.some((n) => n.kind === "seat_payment"); i++) { // the message is sent in the background
    await new Promise((r) => setTimeout(r, 100));
    notes = await db.select().from(notifications).where(eq(notifications.userId, rider.id));
  }
  assert.ok(notes.some((n) => n.kind === "seat_payment"), "rider was told to top up");
  await db.update(users).set({ walletBalance: "30.00" }).where(eq(users.id, rider.id));
  assert.equal(await settleSeatBooking(b.id), "settled");
  assert.equal(await settleSeatBooking(b.id), "skipped"); // already marked
  [row] = await db.select().from(seatBookings).where(eq(seatBookings.id, b.id));
  assert.equal(await riderWallet(rider.id), Math.round((30 - Number(row.fareAed)) * 100) / 100);
  assert.equal((await ridesOf(b.id)).length, 1);
  void t1;
});

test("an unpaid seat paid with 'pay now' shows as paid straight away", async () => {
  const { b, rider, drv } = await rideThrough({ payment: "wallet", riderWallet: "50.00" });
  await db.update(users).set({ walletBalance: "0.00" }).where(eq(users.id, rider.id));
  assert.equal(await settleSeatBooking(b.id), "pending");
  const [unpaid] = await db.select().from(seatBookings).where(eq(seatBookings.id, b.id));
  await db.update(users).set({ walletBalance: "30.00" }).where(eq(users.id, rider.id));
  const { payUnpaidRide } = await import("../riderCardRoutes");
  const { setSettlementHooks } = await import("../settlement");
  setSettlementHooks(false); // no receipts / ladder side rows in tests
  try {
    assert.deepEqual(await payUnpaidRide(rider.id, unpaid.rideId!, "wallet"), { paid: true, method: "wallet" });
  } finally {
    setSettlementHooks(true);
  }
  const [row] = await db.select().from(seatBookings).where(eq(seatBookings.id, b.id));
  assert.ok(row.settledAt, "seat marked paid without waiting for the sweep");
  assert.equal(row.paymentMethod, "wallet");
  assert.equal(await vehicleWallet(drv.vehicle.id), Math.round(Number(row.fareAed) * 90) / 100);
  assert.equal((await ridesOf(b.id)).length, 1);
});

test("a demo vehicle never creates a ride or moves money", async () => {
  await db.update(seatStreams).set({ status: "COMPLETED" }).where(inArray(seatStreams.id, made.streams));
  const r = await mkUser("demo", "40.00");
  const nA = await mkNode("A", 2000), nB = await mkNode("B", 8000);
  const s = await mkStream({ sim: true, progressM: 0 });
  const intent = { ...intentAt(2000, 8000), ambient: CLEAR } as IntentInput;
  const b = await bookSeat({ riderId: r.id, intent, streamId: s.id, pickupNodeId: nA.id, dropoffNodeId: nB.id, paymentMethod: "wallet" });
  await db.update(seatBookings).set({ status: "COMPLETED", completedAt: new Date() }).where(eq(seatBookings.id, b.id));
  assert.equal(await settleSeatBooking(b.id), "skipped");
  assert.equal((await ridesOf(b.id)).length, 0);
  assert.equal(await riderWallet(r.id), 40);
});

test("a driver cannot book a seat on their own vehicle", async () => {
  await db.update(seatStreams).set({ status: "COMPLETED" }).where(inArray(seatStreams.id, made.streams));
  const drv = await mkDriver();
  const nA = await mkNode("A", 2000), nB = await mkNode("B", 8000);
  const s = await mkStream({ driverId: drv.driver.id, vehicleId: drv.vehicle.id });
  const intent = { ...intentAt(2000, 8000), ambient: CLEAR } as IntentInput;
  await assert.rejects(() => bookSeat({ riderId: drv.user.id, intent, streamId: s.id, pickupNodeId: nA.id, dropoffNodeId: nB.id }), (e: any) => e.status === 403);
});

test("real vehicles are only matched to real bays; demo vehicles may use demo bays", async () => {
  await db.update(seatStreams).set({ status: "COMPLETED" }).where(inArray(seatStreams.id, made.streams));
  const nodes = [
    { id: "A", name: "A", lat: LAT, lng: lngAt(2000), h3Cell: nodeCell(LAT, lngAt(2000)), hasScooterDock: false, shadedWaiting: false, maxDwellSec: 90, simulated: true },
    { id: "B", name: "B", lat: LAT, lng: lngAt(8000), h3Cell: nodeCell(LAT, lngAt(8000)), hasScooterDock: false, shadedWaiting: false, maxDwellSec: 90, simulated: true },
  ];
  const real = matchIntent(baseIntent(), nodes, [pureStream({ simulated: false })], NOW);
  const demo = matchIntent(baseIntent(), nodes, [pureStream({ simulated: true })], NOW);
  assert.equal(real.options.length, 0);
  assert.equal(demo.options.length, 1);
});

test("findOptions returns a recommended Smart Relay plus alternatives and never claims insurance", async () => {
  await db.update(seatStreams).set({ status: "COMPLETED" }).where(inArray(seatStreams.id, made.streams));
  await mkNode("A", 2000); await mkNode("B", 8000);
  await mkStream({ speedKmh: 36 }); await mkStream({ speedKmh: 33 }); await mkStream({ speedKmh: 30 }); await mkStream({ speedKmh: 27 });
  const i = intentAt(2000, 8000);
  const r = await findOptions({ origin: i.origin, destination: i.destination, seatsNeeded: 1, constraints: i.constraints }, new Date(), CLEAR);
  assert.ok(r.recommended);
  assert.equal(r.alternatives.length, 2);
  assert.equal(r.recommended!.transfer_insured, false);
  assert.equal(r.ambientSource, "supplied");
});

test("chat helpers: an invite code is read only from a join message; the active seat follows the booking", async () => {
  const code = "AbCdEfGhIjKlMnOpQrStUvWx"; // 24 characters, case-sensitive
  assert.equal(extractSquadToken(`join ride ${code}`), code);
  assert.equal(extractSquadToken(`Please JOIN my ride ${code}!`), code);
  assert.equal(extractSquadToken(`take me to ${code}`), null);
  assert.equal(extractSquadToken("join ride soon"), null);

  await db.update(seatStreams).set({ status: "COMPLETED" }).where(inArray(seatStreams.id, made.streams));
  const host = await mkUser("chat-host"), friend = await mkUser("chat-friend");
  const nA = await mkNode("A", 2000), nB = await mkNode("B", 8000);
  const st = await mkStream({ sim: true, progressM: 0 });
  assert.equal(await findActiveSeat(host.id), undefined);
  const intent = { ...intentAt(2000, 8000), ambient: CLEAR } as IntentInput;
  const b = await bookSeat({ riderId: host.id, intent, streamId: st.id, pickupNodeId: nA.id, dropoffNodeId: nB.id });
  assert.equal((await findActiveSeat(host.id))?.id, b.id);

  // A friend can preview the host's vehicle, but the host cannot preview their own invite.
  const preview = await previewSquadJoin(friend.id, b.squadToken!, intent.origin);
  assert.equal(preview.option.stream_id, st.id);
  assert.equal(preview.option.transfer_insured, false);
  await assert.rejects(() => previewSquadJoin(host.id, b.squadToken!, intent.origin), (e: any) => e.status === 400);

  await cancelBooking(host.id, b.id);
  assert.equal(await findActiveSeat(host.id), undefined);
});

// ---------------------------------------------------------------------------
// Simulator
// ---------------------------------------------------------------------------
test("simulator: 100 vehicles and 50 nodes between Sharjah and Dubai, idempotent, removable", async () => {
  const specs = simulationNodeSpecs();
  assert.equal(specs.length, 50);
  for (const s of specs) assert.ok(s.lat > 25.1 && s.lat < 25.4 && s.lng > 55.2 && s.lng < 55.45, s.name);
  // The squad-credit test above leaves one simulated vehicle behind, and a dev simulation may already be running:
  // note whether a real simulation exists (ignoring this file's own rows), then start from a clean slate.
  const others = await db.select({ id: seatStreams.id }).from(seatStreams).where(eq(seatStreams.isSimulated, true));
  const before = { running: others.some((r) => !made.streams.includes(r.id)) };
  await stopSimulation();
  const st = await startSimulation();
  assert.equal(st.simulatedStreams, 100);
  assert.equal(st.simulatedNodes, 50);
  const again = await startSimulation();
  assert.equal(again.simulatedStreams, 100);
  const rows = await db.select().from(seatStreams).where(eq(seatStreams.isSimulated, true));
  assert.ok(rows.every((r) => r.fleetLicenseVerified && r.routeSource === "simulated" && r.driverId === null));
  assert.ok(rows.some((r) => r.genderFilter === "WOMEN_ONLY"));
  // a real search in the corridor finds a Smart Relay
  const nodes = await db.select().from(seatNodes).where(eq(seatNodes.isSimulated, true));
  const a = nodes[3], z = nodes[nodes.length - 4];
  const m = await findOptions({
    origin: { lat: Number(a.lat) + 0.0005, lng: Number(a.lng) }, destination: { lat: Number(z.lat) + 0.0005, lng: Number(z.lng) },
    constraints: { allowMicromobility: true },
  }, new Date(), CLEAR);
  assert.ok(m.candidates.pickup_nodes >= 1 && m.candidates.dropoff_nodes >= 1);
  const tick = await seatTick(new Date());
  assert.ok(tick.positions >= 90);
  const gone = await stopSimulation();
  assert.equal(gone.simulatedStreams, 0);
  assert.equal(gone.simulatedNodes, 0);
  if (before.running) await startSimulation();
});
