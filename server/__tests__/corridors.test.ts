/**
 * Corridor matcher, rebates, Founding Driver Guarantee and checkpoint tests.
 * Runs against the real dev database and cleans up every row it creates. Rides
 * are inserted directly (never through the booking brain) so no driver is ever
 * messaged by a test.
 *
 *   npx tsx --test server/__tests__/corridors.test.ts
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as edSign } from "crypto";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db";
import {
  users, drivers, vehicles, rides, corridors, corridorGroups, corridorBudgetEntries,
  rideSettlements, ledgerEntries, payments, walletTransactions, platformLedger,
} from "@shared/schema";
import { initPqc } from "../pqcSigner";
import { initSettlement, settleRide } from "../settlement";
import {
  joinCorridorGroup, acceptCorridorGroup, bookCorridorRide, corridorPayouts, groupDriverPayMinor,
  checkpointMessage, verifyCheckpointSignature, CorridorBookingError,
} from "../corridors";

const tag = `c${Date.now()}`;
let counter = 0;
const made = {
  users: [] as string[], drivers: [] as string[], vehicles: [] as string[],
  rides: [] as string[], corridors: [] as string[],
};

async function mkUser(label: string) {
  const [u] = await db.insert(users).values({ email: `${tag}-${label}-${++counter}@corridor.test`, name: `${tag} ${label}` } as any).returning();
  made.users.push(u.id);
  return u;
}

async function mkDriver() {
  const du = await mkUser("driver");
  const [d] = await db.insert(drivers).values({ userId: du.id, status: "approved" } as any).returning();
  made.drivers.push(d.id);
  const [v] = await db.insert(vehicles).values({ driverId: d.id, make: "T", model: "T", plateNumber: `${tag}-${made.vehicles.length}`, type: "economy", isActive: true } as any).returning();
  made.vehicles.push(v.id);
  return { driver: d, vehicle: v };
}

async function mkCorridor(opts: { guarantee?: boolean; fare?: string; status?: string } = {}) {
  const [c] = await db.insert(corridors).values({
    name: `${tag} Airport Run ${++counter}`, hubType: "airport",
    endpointAName: "Terminal 1", endpointALat: "25.25300000", endpointALng: "55.36400000",
    endpointBName: "Downtown", endpointBLat: "25.19700000", endpointBLng: "55.27400000",
    fixedFare: opts.fare || "100.00", currency: "AED", regionCode: "AE",
    foundingDriverGuarantee: !!opts.guarantee, status: opts.status || "active",
  } as any).returning();
  made.corridors.push(c.id);
  return c;
}

async function mkPendingRide(c: typeof corridors.$inferSelect, extra: Record<string, any> = {}) {
  const rider = await mkUser("rider");
  const p = payoutsFor(c);
  const [r] = await db.insert(rides).values({
    customerId: rider.id, pickupAddress: c.endpointAName, pickupLat: c.endpointALat, pickupLng: c.endpointALng,
    dropoffAddress: c.endpointBName, dropoffLat: c.endpointBLat, dropoffLng: c.endpointBLng,
    status: "pending", estimatedFare: c.fixedFare, paymentMethod: "cash", regionCode: "AE", currency: "AED",
    corridorId: c.id, corridorName: c.name, hubType: c.hubType, matchType: "corridor_ab",
    lockedDriverPayout: (p.lockedSoloMinor / 100).toFixed(2), corridorRebate: "0.00", ...extra,
  } as any).returning();
  made.rides.push(r.id);
  return r;
}

function payoutsFor(c: typeof corridors.$inferSelect) {
  return corridorPayouts(Math.round(parseFloat(c.fixedFare) * 100), 10, c.foundingDriverGuarantee);
}

async function complete(rideId: string, driverId: string, vehicleId: string) {
  await db.update(rides).set({ status: "completed", driverId, vehicleId, completedAt: new Date() } as any).where(eq(rides.id, rideId));
}

before(async () => {
  await initPqc();
  await initSettlement();
});

after(async () => {
  const rideIds = made.rides;
  if (rideIds.length) {
    await db.delete(ledgerEntries).where(inArray(ledgerEntries.rideId, rideIds));
    await db.delete(rideSettlements).where(inArray(rideSettlements.rideId, rideIds));
    await db.delete(corridorBudgetEntries).where(inArray(corridorBudgetEntries.rideId, rideIds));
    await db.delete(platformLedger).where(inArray(platformLedger.rideId, rideIds));
    await db.delete(walletTransactions).where(inArray(walletTransactions.rideId, rideIds));
    await db.delete(payments).where(inArray(payments.rideId, rideIds));
    await db.delete(rides).where(inArray(rides.id, rideIds));
  }
  if (made.corridors.length) {
    await db.delete(corridorGroups).where(inArray(corridorGroups.corridorId, made.corridors));
    await db.delete(corridors).where(inArray(corridors.id, made.corridors));
  }
  if (made.vehicles.length) await db.delete(vehicles).where(inArray(vehicles.id, made.vehicles));
  if (made.drivers.length) await db.delete(drivers).where(inArray(drivers.id, made.drivers));
  if (made.users.length) await db.delete(users).where(inArray(users.id, made.users));
});

test("6 concurrent bookings form exactly two groups of 3, none over 3, no rider left out", async () => {
  const c = await mkCorridor();
  const list = await Promise.all(Array.from({ length: 6 }, () => mkPendingRide(c)));
  const results = await Promise.all(list.map((r) => joinCorridorGroup(r.id)));
  assert.ok(results.every(Boolean));

  const fresh = await db.select().from(rides).where(inArray(rides.id, list.map((r) => r.id)));
  const byGroup = new Map<string, number>();
  for (const r of fresh) {
    assert.ok(r.corridorGroupId, "every rider is in a group");
    byGroup.set(r.corridorGroupId!, (byGroup.get(r.corridorGroupId!) || 0) + 1);
  }
  assert.deepEqual([...byGroup.values()].sort(), [3, 3]);
  assert.equal((await db.select().from(corridorGroups).where(eq(corridorGroups.corridorId, c.id))).length, 2);
  // 3 riders => 40% rebate each, locked fare untouched.
  for (const r of fresh) {
    assert.equal(r.corridorRebate, "40.00");
    assert.equal(r.estimatedFare, "100.00");
  }
});

test("window and detour rules: a stale group and a far-off pickup never group", async () => {
  const c = await mkCorridor();
  const a = await mkPendingRide(c);
  const ga = await joinCorridorGroup(a.id);
  // Age the group past the 15-minute window.
  await db.update(corridorGroups).set({ windowStartedAt: new Date(Date.now() - 16 * 60 * 1000) }).where(eq(corridorGroups.id, ga!.groupId));
  const b = await mkPendingRide(c);
  const gb = await joinCorridorGroup(b.id);
  assert.notEqual(gb!.groupId, ga!.groupId, "stale window starts a new group");
  assert.equal(gb!.riders, 1);

  // Fresh group, then a rider whose pickup is ~2.4 km from the anchor (about 5 minutes of extra driving).
  const d = await mkPendingRide(c);
  const gd = await joinCorridorGroup(d.id);
  assert.equal(gd!.groupId, gb!.groupId);
  const far = await mkPendingRide(c, { pickupLat: "25.27500000", pickupLng: "55.36400000" }); // ~2.4 km north of the anchor
  const gf = await joinCorridorGroup(far.id);
  assert.notEqual(gf!.groupId, gb!.groupId, "over 4 minutes of detour does not join");
});

test("rebate totals settle once: 2 riders get 30% off, driver earns more than solo", async () => {
  const c = await mkCorridor();
  const { driver, vehicle } = await mkDriver();
  const r1 = await mkPendingRide(c), r2 = await mkPendingRide(c);
  await joinCorridorGroup(r1.id);
  await joinCorridorGroup(r2.id);
  await db.update(rides).set({ status: "accepted", driverId: driver.id, vehicleId: vehicle.id } as any).where(eq(rides.id, r1.id));
  const taken = await acceptCorridorGroup(r1.id, driver.id);
  assert.equal(taken.length, 2, "the co-rider rides with the same driver");

  await complete(r1.id, driver.id, vehicle.id);
  await complete(r2.id, driver.id, vehicle.id);
  const outcomes = await Promise.all([r1.id, r2.id, r1.id, r2.id].map((id) => settleRide(id, { source: "test", runHooks: false })));
  assert.equal(outcomes.filter((o) => o.status === "settled").length, 2);

  const sets = await db.select().from(rideSettlements).where(inArray(rideSettlements.rideId, [r1.id, r2.id]));
  assert.equal(sets.length, 2);
  for (const s of sets) {
    assert.equal(s.rebateMinor, 3000);
    assert.equal(s.grossMinor, 7000);
    assert.equal(s.driverMinor, 6300);
    assert.equal(s.platformMinor, 700);
    assert.equal(s.foundingTopupMinor, 0);
  }
  assert.ok(sets.reduce((n, s) => n + s.driverMinor, 0) > corridorPayouts(10000, 10, false).soloDriverMinor, "group pays the driver more than one solo trip");
  assert.equal(groupDriverPayMinor(10000, 10, 2), 12600);
  assert.equal(groupDriverPayMinor(10000, 10, 3), 3 * 5400);
  for (const id of [r1.id, r2.id]) {
    const [r] = await db.select().from(rides).where(eq(rides.id, id));
    assert.equal(r.estimatedFare, "100.00", "locked fare is never rewritten");
    assert.equal(r.driverEarnings, "63.00");
  }
  assert.equal((await db.select().from(ledgerEntries).where(inArray(ledgerEntries.rideId, [r1.id, r2.id]))).length, 2);
});

test("group accept closes the group, freezes rebates and takes the co-rider; later bookers start a new group", async () => {
  const c = await mkCorridor();
  const { driver } = await mkDriver();
  const r1 = await mkPendingRide(c), r2 = await mkPendingRide(c);
  await joinCorridorGroup(r1.id);
  await joinCorridorGroup(r2.id);
  // Driver claims r1 (what claimPendingRide does) then the group is accepted together.
  await db.update(rides).set({ status: "accepted", driverId: driver.id } as any).where(eq(rides.id, r1.id));
  const taken = await acceptCorridorGroup(r1.id, driver.id);
  assert.deepEqual(taken.sort(), [r1.id, r2.id].sort());
  const [a] = await db.select().from(rides).where(eq(rides.id, r1.id));
  const [b] = await db.select().from(rides).where(eq(rides.id, r2.id));
  assert.equal(b.status, "accepted");
  assert.equal(b.driverId, driver.id);
  assert.equal(a.corridorRebate, "30.00");
  assert.equal(b.corridorRebate, "30.00");
  assert.equal(a.estimatedFare, "100.00");
  assert.equal(b.estimatedFare, "100.00");

  const late = await mkPendingRide(c);
  const g = await joinCorridorGroup(late.id);
  assert.notEqual(g!.groupId, a.corridorGroupId, "closed group takes no more riders");
});

test("Founding Driver Guarantee tops up a single-rider trip once, on a visible budget line", async () => {
  const c = await mkCorridor({ guarantee: true });
  const { driver, vehicle } = await mkDriver();
  const solo = await mkPendingRide(c);
  assert.equal(solo.lockedDriverPayout, "126.00", "locked at booking: the corridor's full 2-rider pay");
  await joinCorridorGroup(solo.id);
  await complete(solo.id, driver.id, vehicle.id);

  const before = (await db.select().from(vehicles).where(eq(vehicles.id, vehicle.id)))[0];
  const res = await Promise.all(Array.from({ length: 4 }, () => settleRide(solo.id, { source: "test", runHooks: false })));
  assert.equal(res.filter((r) => r.status === "settled").length, 1);

  const [s] = await db.select().from(rideSettlements).where(eq(rideSettlements.rideId, solo.id));
  assert.equal(s.driverMinor, 9000);
  assert.equal(s.foundingTopupMinor, 3600);
  const budget = await db.select().from(corridorBudgetEntries).where(eq(corridorBudgetEntries.rideId, solo.id));
  assert.equal(budget.length, 1);
  assert.equal(budget[0].amountMinor, 3600);
  const expense = (await db.select().from(platformLedger).where(eq(platformLedger.rideId, solo.id))).filter((e) => e.type === "operational_expense");
  assert.equal(expense.length, 1);
  assert.equal(expense[0].amount, "36.00");

  const after = (await db.select().from(vehicles).where(eq(vehicles.id, vehicle.id)))[0];
  // cash ride: -10.00 fee + 36.00 top-up
  assert.equal((parseFloat(after.walletBalance || "0") - parseFloat(before.walletBalance || "0")).toFixed(2), "26.00");
  assert.equal(parseFloat(after.totalEarnings || "0").toFixed(2), "126.00");
  const txs = await db.select().from(walletTransactions).where(eq(walletTransactions.rideId, solo.id));
  const driverTxSum = txs.filter((t) => t.driverId === driver.id).reduce((n, t) => n + parseFloat(String(t.amount)), 0);
  assert.equal(driverTxSum.toFixed(2), "26.00", "driver transaction history adds up to the wallet change");
  const [r] = await db.select().from(rides).where(eq(rides.id, solo.id));
  assert.equal(r.driverEarnings, "126.00");
  assert.equal(r.estimatedFare, "100.00");
});

test("a cancelled-out group is never rejoined, so the next rider still triggers a broadcast", async () => {
  const { reconcileCorridorOnCancel } = await import("../corridors");
  const c = await mkCorridor();
  const a = await mkPendingRide(c);
  const ga = await joinCorridorGroup(a.id);
  await db.update(rides).set({ status: "cancelled" } as any).where(eq(rides.id, a.id));
  await reconcileCorridorOnCancel({ corridorGroupId: ga!.groupId });
  const b = await mkPendingRide(c);
  const gb = await joinCorridorGroup(b.id);
  assert.equal(gb!.created, true);
  assert.notEqual(gb!.groupId, ga!.groupId);
});

test("a guarantee corridor pays NO top-up when riders actually share", async () => {
  const c = await mkCorridor({ guarantee: true });
  const { driver, vehicle } = await mkDriver();
  const r1 = await mkPendingRide(c), r2 = await mkPendingRide(c);
  await joinCorridorGroup(r1.id);
  await joinCorridorGroup(r2.id);
  await complete(r1.id, driver.id, vehicle.id);
  await complete(r2.id, driver.id, vehicle.id);
  await settleRide(r1.id, { runHooks: false });
  await settleRide(r2.id, { runHooks: false });
  assert.equal((await db.select().from(corridorBudgetEntries).where(inArray(corridorBudgetEntries.rideId, [r1.id, r2.id]))).length, 0);
});

test("booking is refused for a paused corridor and for a stop far from the endpoint (no ride created)", async () => {
  const paused = await mkCorridor({ status: "paused" });
  const rider = await mkUser("rider");
  await assert.rejects(() => bookCorridorRide({ userId: rider.id, corridorId: paused.id, direction: "ab" }), (e: any) => e instanceof CorridorBookingError && e.status === 409);
  const open = await mkCorridor();
  await assert.rejects(
    () => bookCorridorRide({ userId: rider.id, corridorId: open.id, direction: "ab", pickup: { lat: 25.4, lng: 55.5 } }),
    (e: any) => e instanceof CorridorBookingError && e.status === 400,
  );
  assert.equal((await db.select({ id: rides.id }).from(rides).where(eq(rides.customerId, rider.id))).length, 0);
});

test("device checkpoint signatures verify, and tampering is rejected", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const pubHex = der.subarray(der.length - 32).toString("hex");
  const msg = checkpointMessage({ rideId: "ride-1", seq: 0, kind: "start", lat: 25.2, lng: 55.3, deviceTs: 1_700_000_000_000 });
  const sigHex = edSign(null, Buffer.from(msg), privateKey).toString("hex");
  assert.equal(verifyCheckpointSignature(pubHex, msg, sigHex), true);
  const tampered = checkpointMessage({ rideId: "ride-1", seq: 0, kind: "start", lat: 25.2, lng: 55.31, deviceTs: 1_700_000_000_000 });
  assert.equal(verifyCheckpointSignature(pubHex, tampered, sigHex), false);
  assert.equal(verifyCheckpointSignature("00".repeat(32), msg, sigHex), false);
});
