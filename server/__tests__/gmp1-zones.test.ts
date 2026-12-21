/**
 * GMP-1 Stage 3 tests: zone rules, unenforced zones, insurer gate, Fare Guardian (15% rule, idempotency).
 *   npx tsx --test server/__tests__/gmp1-zones.test.ts
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { eq, inArray, sql } from "drizzle-orm";
import { latLngToCell, gridDisk } from "h3-js";
import { db } from "../db";
import {
  users, drivers, vehicles, rides, rideSettlements, ledgerEntries, payments, walletTransactions, platformLedger,
  tripEvents, tripRejectedTransitions, complianceAttestations, complianceZones, driverPermits, insuranceBindings,
  roadClosures, fareGuardianDecisions, rideCheckpoints,
} from "@shared/schema";
import {
  evaluateZoneRules, effectivelyEnforced, insurerStatus, permitHash, evaluateZoneCompliance, driverMayTakeRide, validateCells,
} from "../zoneCompliance";
import { decideFareGuardian, runFareGuardian, traceLengthKm, DEVIATION_LIMIT } from "../fareGuardian";
import { syncTripState, verifyTripChain } from "../tripKernel";
import { settleRide, initSettlement } from "../settlement";
import { initPqc } from "../pqcSigner";
import { verifyPlatformSignature, haversineKm } from "../gmpCommon";

const tag = `g3${Date.now()}`;
let n = 0;
const made = { users: [] as string[], drivers: [] as string[], vehicles: [] as string[], rides: [] as string[], zones: [] as string[], closures: [] as string[] };

async function mkUser(label: string) {
  const [u] = await db.insert(users).values({ email: `${tag}-${label}-${++n}@gmp3.test`, name: `${tag} ${label}`, phone: `+9715${String(Date.now()).slice(-7)}${n}` } as any).returning();
  made.users.push(u.id);
  return u;
}
async function mkRide(status: string, fare = "100.00") {
  const rider = await mkUser("rider");
  const du = await mkUser("driver");
  const [d] = await db.insert(drivers).values({ userId: du.id, status: "approved" } as any).returning();
  made.drivers.push(d.id);
  const [v] = await db.insert(vehicles).values({ driverId: d.id, make: "T", model: "T", plateNumber: `${tag}-${n}`, type: "economy" } as any).returning();
  made.vehicles.push(v.id);
  const [r] = await db.insert(rides).values({
    customerId: rider.id, driverId: d.id, vehicleId: v.id, pickupAddress: "a", pickupLat: "25.1", pickupLng: "55.1",
    dropoffAddress: "b", dropoffLat: "25.2", dropoffLng: "55.2", status, estimatedFare: fare, actualFare: status === "completed" ? fare : null,
    distance: "10.00", paymentMethod: "cash", regionCode: "AE", currency: "AED", completedAt: status === "completed" ? new Date() : null,
  } as any).returning();
  made.rides.push(r.id);
  return { ride: r, driver: d, vehicle: v, rider };
}
async function mkZone(over: Partial<typeof complianceZones.$inferInsert> = {}) {
  const cell = latLngToCell(25.1, 55.1, 7);
  const [z] = await db.insert(complianceZones).values({ name: `${tag} zone`, h3Resolution: 7, h3Cells: gridDisk(cell, 1), currency: "AED", ...over } as any).returning();
  made.zones.push(z.id);
  return z;
}
async function dropZones() {
  if (made.zones.length) await db.delete(complianceZones).where(inArray(complianceZones.id, made.zones));
  made.zones.length = 0;
}
async function cp(rideId: string, driverId: string, seq: number, kind: string, lat: number, lng: number, verified = true) {
  await db.insert(rideCheckpoints).values({ rideId, driverId, seq, kind, lat: lat.toFixed(6), lng: lng.toFixed(6), deviceTs: new Date(), signatureHex: "00", publicKeyHex: "0".repeat(64), verified } as any);
}

before(async () => { await initPqc(); await initSettlement(); });

after(async () => {
  const ids = made.rides;
  if (ids.length) {
    await db.delete(fareGuardianDecisions).where(inArray(fareGuardianDecisions.tripId, ids));
    await db.delete(rideCheckpoints).where(inArray(rideCheckpoints.rideId, ids));
    await db.delete(insuranceBindings).where(inArray(insuranceBindings.tripId, ids));
    await db.delete(tripEvents).where(inArray(tripEvents.tripId, ids));
    await db.delete(tripRejectedTransitions).where(inArray(tripRejectedTransitions.tripId, ids));
    await db.delete(complianceAttestations).where(inArray(complianceAttestations.tripId, ids));
    await db.delete(ledgerEntries).where(inArray(ledgerEntries.rideId, ids));
    await db.delete(rideSettlements).where(inArray(rideSettlements.rideId, ids));
    await db.delete(platformLedger).where(inArray(platformLedger.rideId, ids));
    await db.delete(walletTransactions).where(inArray(walletTransactions.rideId, ids));
    await db.delete(payments).where(inArray(payments.rideId, ids));
    await db.delete(rides).where(inArray(rides.id, ids));
  }
  if (made.drivers.length) await db.delete(driverPermits).where(inArray(driverPermits.driverId, made.drivers));
  if (made.zones.length) await db.delete(complianceZones).where(inArray(complianceZones.id, made.zones));
  if (made.closures.length) await db.delete(roadClosures).where(inArray(roadClosures.id, made.closures));
  if (made.vehicles.length) await db.delete(vehicles).where(inArray(vehicles.id, made.vehicles));
  if (made.drivers.length) await db.delete(drivers).where(inArray(drivers.id, made.drivers));
  if (made.users.length) await db.delete(users).where(inArray(users.id, made.users));
});

// ---------------------------------------------------------------------------
const zoneRules = { id: "z1", name: "Test", permitRequired: true, minFarePerKm: "2.00", maxFarePerKm: "5.00", currency: "AED", insuranceRequired: false };
const facts = { fareMinor: 3000, currency: "AED", distanceKm: 10, driverId: "d1", hasPermit: true, insurance: null };

test("zone rules: tariff inside, below and above the limits", () => {
  assert.ok(evaluateZoneRules(zoneRules, facts).pass); // 3.00 per km
  const low = evaluateZoneRules(zoneRules, { ...facts, fareMinor: 1500 });
  assert.ok(!low.pass); assert.match(low.reasons.join(" "), /below the zone minimum/);
  const high = evaluateZoneRules(zoneRules, { ...facts, fareMinor: 6000 });
  assert.ok(!high.pass); assert.match(high.reasons.join(" "), /above the zone maximum/);
  assert.ok(evaluateZoneRules(zoneRules, { ...facts, fareMinor: 2000 }).pass, "exactly the minimum is allowed");
  assert.ok(evaluateZoneRules(zoneRules, { ...facts, fareMinor: 5000 }).pass, "exactly the maximum is allowed");
  assert.ok(!evaluateZoneRules(zoneRules, { ...facts, currency: "SAR" }).pass, "currency mismatch cannot be checked, so it fails");
});

test("zone rules: permit and insurance", () => {
  assert.ok(!evaluateZoneRules(zoneRules, { ...facts, hasPermit: false }).pass);
  assert.ok(evaluateZoneRules(zoneRules, { ...facts, driverId: null, hasPermit: false }).pass, "permit is only checked once a driver is matched");
  const ins = { ...zoneRules, permitRequired: false, minFarePerKm: null, maxFarePerKm: null, insuranceRequired: true };
  assert.ok(!evaluateZoneRules(ins, { ...facts, insurance: { status: "refused" } }).pass);
  assert.ok(!evaluateZoneRules(ins, { ...facts, insurance: { status: "error", detail: "timeout" } }).pass);
  const ok = evaluateZoneRules(ins, { ...facts, insurance: { status: "bound", reference: "POL-1" } });
  assert.ok(ok.pass); assert.equal(ok.inputs.insurance_reference, "POL-1");
});

test("without an insurer endpoint, a zone that requires insurance is not enforced", () => {
  const prev = process.env.INSURER_BIND_URL;
  delete process.env.INSURER_BIND_URL;
  try {
    assert.equal(insurerStatus().configured, false);
    assert.match(insurerStatus().message, /cannot be enforced/);
    assert.equal(effectivelyEnforced({ enforced: true, insuranceRequired: true }), false);
    assert.equal(effectivelyEnforced({ enforced: true, insuranceRequired: false }), true);
    assert.equal(effectivelyEnforced({ enforced: false, insuranceRequired: false }), false);
    process.env.INSURER_BIND_URL = "https://insurer.example/bind";
    assert.equal(effectivelyEnforced({ enforced: true, insuranceRequired: true }), true);
  } finally { if (prev === undefined) delete process.env.INSURER_BIND_URL; else process.env.INSURER_BIND_URL = prev; }
});

test("H3 cell validation and permit hashing", () => {
  const cell = latLngToCell(25.1, 55.1, 7);
  assert.ok(validateCells([cell]).ok);
  assert.ok(!validateCells([]).ok);
  assert.ok(!validateCells(["nope"]).ok);
  assert.ok(!validateCells([cell, latLngToCell(25.1, 55.1, 8)]).ok, "mixed resolutions rejected");
  assert.equal(permitHash(" ab-123 "), permitHash("AB-123"));
  assert.equal(permitHash("AB-123").length, 64);
});

// ---------------------------------------------------------------------------
test("a zone that is not enforced changes nothing", async () => {
  const { ride, driver } = await mkRide("pending");
  const zone = await mkZone({ permitRequired: true, enforced: false });
  assert.equal(await evaluateZoneCompliance(ride, driver.id), null);
  assert.deepEqual(await driverMayTakeRide(ride, driver.id), { allowed: true });
  const att = (await syncTripState(ride.id)).state;
  assert.equal(att, "ESCROW_FUNDED");
  await db.update(rides).set({ status: "accepted" }).where(eq(rides.id, ride.id));
  assert.equal((await syncTripState(ride.id)).state, "MATCHED");
  const [a] = await db.select().from(complianceAttestations).where(eq(complianceAttestations.tripId, ride.id));
  assert.equal(a.adapter, "default");
  assert.ok(zone.id);
});

test("an enforced zone blocks a driver with no permit, then lets them through once a permit is on file", async () => {
  const { ride, driver } = await mkRide("pending");
  await mkZone({ permitRequired: true, enforced: true });
  const no = await driverMayTakeRide(ride, driver.id);
  assert.equal(no.allowed, false);
  assert.match((no as any).message, /No valid permit/);

  // kernel refuses MATCHED while the signed attestation says fail
  await db.update(rides).set({ status: "accepted" }).where(eq(rides.id, ride.id));
  const blocked = await syncTripState(ride.id);
  assert.equal(blocked.state, "ESCROW_FUNDED");
  assert.match(blocked.blocked || "", /Driver-level compliance failed/);

  await db.insert(driverPermits).values({ driverId: driver.id, permitHash: permitHash("PERMIT-77") });
  const yes = await driverMayTakeRide(ride, driver.id);
  assert.equal(yes.allowed, true);
  const [att] = await db.select().from(complianceAttestations).where(eq(complianceAttestations.driverId, driver.id));
  assert.equal(att.adapter, "zone");
  assert.equal(att.result, "pass");
  assert.ok(verifyPlatformSignature(att.canonical, att.signature), "result is signed");

  const ok = await syncTripState(ride.id);
  assert.equal(ok.state, "MATCHED", ok.blocked);
  assert.ok((await verifyTripChain(ride.id)).ok);
  await dropZones();
});

test("an enforced zone rejects a fare outside the tariff, and an expired permit does not count", async () => {
  const { ride, driver } = await mkRide("pending", "500.00"); // 10 km => 50 per km
  await mkZone({ permitRequired: true, minFarePerKm: "1.00", maxFarePerKm: "4.00", enforced: true });
  await db.insert(driverPermits).values({ driverId: driver.id, permitHash: permitHash("OLD"), expiresAt: new Date(Date.now() - 86400_000) });
  const r = await evaluateZoneCompliance(ride, driver.id);
  assert.equal(r!.result, "fail");
  const text = r!.reasons.join(" ");
  assert.match(text, /above the zone maximum/);
  assert.match(text, /No valid permit/);
  await dropZones();
});

// ---------------------------------------------------------------------------
test("Fare Guardian 15% rule: both sides of the line", () => {
  const base = { lockedKm: 10, closureCovers: false, grossMinor: 10000, driverMinor: 9000 };
  const at = (pct: number) => decideFareGuardian({ ...base, traceKm: 10 * (1 + pct) });
  assert.equal(DEVIATION_LIMIT, 0.15);
  assert.equal(at(0).decision, "release_to_driver");
  assert.equal(at(0.149).decision, "release_to_driver");
  assert.equal(at(0.15).decision, "release_to_driver", "exactly 15% is not over the limit");
  const over = at(0.151);
  assert.equal(over.decision, "refund_delta");
  assert.ok(over.refundMinor > 0);
  assert.equal(at(-0.3).decision, "release_to_driver", "a shorter route never refunds");
});

test("Fare Guardian refund arithmetic and who bears it", () => {
  const v = decideFareGuardian({ lockedKm: 10, traceKm: 15, closureCovers: false, grossMinor: 10000, driverMinor: 9000 });
  assert.equal(v.refundMinor, Math.round((10000 * 5) / 15)); // 3333
  assert.equal(v.refundMinor, 3333);
  assert.equal(v.driverBearsMinor, 3000);
  assert.equal(v.platformBearsMinor, 333);
  assert.equal(v.driverBearsMinor + v.platformBearsMinor, v.refundMinor);
  assert.ok(v.reasons[0].includes("50%"));
  // a verified closure turns it into a release
  const c = decideFareGuardian({ lockedKm: 10, traceKm: 15, closureCovers: true, grossMinor: 10000, driverMinor: 9000 });
  assert.equal(c.decision, "release_to_driver"); assert.equal(c.refundMinor, 0);
  assert.match(c.reasons[0], /verified road closure/);
  // missing data
  assert.equal(decideFareGuardian({ lockedKm: 0, traceKm: 5, closureCovers: false, grossMinor: 100, driverMinor: 90 }).decision, "manual_review");
  assert.ok(traceLengthKm([{ lat: 25, lng: 55 }, { lat: 25.1, lng: 55 }]) > 11);
});

async function settled(fare = "100.00") {
  await dropZones(); // other tests' enforced zones must not leak into these rides
  const x = await mkRide("completed", fare);
  // the locked distance is the straight pickup -> dropoff distance, as in real pricing
  await db.update(rides).set({ distance: haversineKm(25.1, 55.1, 25.2, 55.2).toFixed(2) }).where(eq(rides.id, x.ride.id));
  const res = await settleRide(x.ride.id, { source: "test", runHooks: false });
  assert.equal(res.status, "settled");
  return x;
}
const bal = async (table: "users" | "vehicles", id: string) =>
  Number(((await db.execute(sql`SELECT wallet_balance AS b FROM ${sql.raw(table)} WHERE id = ${id}`)).rows[0] as any).b);

test("Fare Guardian: a detour is refunded once and a replay changes nothing", async () => {
  const x = await settled("100.00");
  // start -> far detour -> end: trace is much longer than the 10 km locked route
  await cp(x.ride.id, x.driver.id, 1, "start", 25.1, 55.1);
  await cp(x.ride.id, x.driver.id, 2, "point", 25.35, 55.15);
  await cp(x.ride.id, x.driver.id, 3, "end", 25.2, 55.2);
  const riderBefore = await bal("users", x.rider.id);
  const vehicleBefore = await bal("vehicles", x.vehicle.id);

  const first = await runFareGuardian(x.ride.id);
  assert.equal(first.status, "decided");
  assert.equal((first as any).decision, "refund_delta");
  assert.equal((first as any).replayed, false);
  const refund = (first as any).refundMinor / 100;
  assert.ok(refund > 0 && refund < 100);

  const [d] = await db.select().from(fareGuardianDecisions).where(eq(fareGuardianDecisions.tripId, x.ride.id));
  assert.ok((d.inputs as any).deviation_pct > 15);
  assert.ok(Array.isArray((d.reasons as any).text));
  assert.ok(Math.abs((await bal("users", x.rider.id)) - (riderBefore + refund)) < 0.001, "rider credited");
  const driverPart = (d.reasons as any).driver_bears_minor / 100;
  assert.ok(Math.abs((await bal("vehicles", x.vehicle.id)) - (vehicleBefore - driverPart)) < 0.001, "driver share clawed back");

  // trip history records the dispute and its resolution
  const states = (await db.select().from(tripEvents).where(eq(tripEvents.tripId, x.ride.id)).orderBy(tripEvents.seq)).map((e) => e.newState);
  assert.deepEqual(states.slice(-3), ["SETTLED_FINAL", "DISPUTED_ARBITRATION", "SETTLED_FINAL"]);
  assert.ok((await verifyTripChain(x.ride.id)).ok);

  // idempotent: replay and a concurrent pair change no balances
  const [again, again2] = await Promise.all([runFareGuardian(x.ride.id), runFareGuardian(x.ride.id)]);
  assert.equal((again as any).replayed, true); assert.equal((again2 as any).replayed, true);
  assert.ok(Math.abs((await bal("users", x.rider.id)) - (riderBefore + refund)) < 0.001);
  assert.equal((await db.select().from(fareGuardianDecisions).where(eq(fareGuardianDecisions.tripId, x.ride.id))).length, 1);
});

test("Fare Guardian: a direct route is released to the driver and no money moves", async () => {
  const x = await settled("100.00");
  await cp(x.ride.id, x.driver.id, 1, "start", 25.1, 55.1);
  await cp(x.ride.id, x.driver.id, 2, "point", 25.15, 55.15);
  await cp(x.ride.id, x.driver.id, 3, "end", 25.2, 55.2);
  const riderBefore = await bal("users", x.rider.id);
  const r = await runFareGuardian(x.ride.id);
  assert.equal((r as any).decision, "release_to_driver");
  assert.equal((r as any).refundMinor, 0);
  assert.equal(await bal("users", x.rider.id), riderBefore);
});

test("Fare Guardian: a verified road closure on the route turns a detour into a release", async () => {
  const x = await settled("100.00");
  await cp(x.ride.id, x.driver.id, 1, "start", 25.1, 55.1);
  await cp(x.ride.id, x.driver.id, 2, "point", 25.35, 55.15);
  await cp(x.ride.id, x.driver.id, 3, "end", 25.2, 55.2);
  const [c] = await db.insert(roadClosures).values({
    h3Cells: gridDisk(latLngToCell(25.15, 55.15, 7), 2), h3Resolution: 7,
    startsAt: new Date(Date.now() - 3600_000), endsAt: new Date(Date.now() + 3600_000), note: "test closure", verifiedBy: made.users[0],
  } as any).returning();
  made.closures.push(c.id);
  const riderBefore = await bal("users", x.rider.id);
  const r = await runFareGuardian(x.ride.id);
  assert.equal((r as any).decision, "release_to_driver");
  assert.equal(await bal("users", x.rider.id), riderBefore);
  const [d] = await db.select().from(fareGuardianDecisions).where(eq(fareGuardianDecisions.tripId, x.ride.id));
  assert.deepEqual((d.inputs as any).closure_ids, [c.id]);
});

test("Fare Guardian: no signed trace, no decision", async () => {
  const x = await settled("100.00");
  assert.deepEqual(await runFareGuardian(x.ride.id), { status: "skipped", reason: "no_signed_trace" });
  await cp(x.ride.id, x.driver.id, 1, "start", 25.1, 55.1, false);
  await cp(x.ride.id, x.driver.id, 2, "end", 25.2, 55.2, false);
  assert.deepEqual(await runFareGuardian(x.ride.id), { status: "skipped", reason: "no_signed_trace" }, "unverified checkpoints do not count");
  assert.equal((await db.select().from(fareGuardianDecisions).where(eq(fareGuardianDecisions.tripId, x.ride.id))).length, 0);
});
