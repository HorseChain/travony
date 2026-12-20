/**
 * Settlement engine + PQC ledger tests. Runs against the real dev database and
 * cleans up every row it creates.
 *
 *   npx tsx --test server/__tests__/settlement.test.ts
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { users, drivers, vehicles, rides, rideSettlements, ledgerEntries, payments, walletTransactions, platformLedger, apiKeys, agentBookings } from "@shared/schema";
import { computeSplit, settleRide, initSettlement, GENESIS_HASH, buildLedgerPayload, hashLedgerPayload } from "../settlement";
import { initPqc, createSigner, sha3Hex, verifyWithPublicKey, getActiveSigner } from "../pqcSigner";
import { verifyReceipt } from "../pqcLedger";

const tag = `t${Date.now()}`;
let counter = 0;
const created = { users: [] as string[], drivers: [] as string[], vehicles: [] as string[], rides: [] as string[], keys: [] as string[] };

async function mkUser(label: string, wallet = "0.00") {
  const [u] = await db.insert(users).values({ email: `${tag}-${label}-${++counter}@settle.test`, name: `${tag} ${label}`, walletBalance: wallet } as any).returning();
  created.users.push(u.id);
  return u;
}

async function mkRide(opts: { region: string; currency: string; fare: string; payment?: string; customerWallet?: string }) {
  const rider = await mkUser("rider", opts.customerWallet);
  const du = await mkUser("driver");
  const [d] = await db.insert(drivers).values({ userId: du.id, status: "approved" } as any).returning();
  created.drivers.push(d.id);
  const [v] = await db.insert(vehicles).values({ driverId: d.id, make: "T", model: "T", plateNumber: `${tag}-${created.vehicles.length}`, type: "economy" } as any).returning();
  created.vehicles.push(v.id);
  const [r] = await db.insert(rides).values({
    customerId: rider.id, driverId: d.id, vehicleId: v.id, pickupAddress: "a", pickupLat: "25.1", pickupLng: "55.1",
    dropoffAddress: "b", dropoffLat: "25.2", dropoffLng: "55.2", status: "completed", estimatedFare: opts.fare, actualFare: opts.fare,
    paymentMethod: (opts.payment || "cash") as any, regionCode: opts.region, currency: opts.currency as any, completedAt: new Date(),
  } as any).returning();
  created.rides.push(r.id);
  return { ride: r, rider, driver: d, vehicle: v };
}

before(async () => {
  await initPqc();
  await initSettlement();
});

after(async () => {
  const rideIds = created.rides;
  if (rideIds.length) {
    await db.delete(ledgerEntries).where(inArray(ledgerEntries.rideId, rideIds));
    await db.delete(rideSettlements).where(inArray(rideSettlements.rideId, rideIds));
    await db.delete(platformLedger).where(inArray(platformLedger.rideId, rideIds));
    await db.delete(walletTransactions).where(inArray(walletTransactions.rideId, rideIds));
    await db.delete(payments).where(inArray(payments.rideId, rideIds));
    await db.delete(agentBookings).where(inArray(agentBookings.rideId, rideIds));
    await db.delete(rides).where(inArray(rides.id, rideIds));
  }
  if (created.keys.length) await db.delete(apiKeys).where(inArray(apiKeys.id, created.keys));
  if (created.vehicles.length) await db.delete(vehicles).where(inArray(vehicles.id, created.vehicles));
  if (created.drivers.length) await db.delete(drivers).where(inArray(drivers.id, created.drivers));
  if (created.users.length) await db.delete(users).where(inArray(users.id, created.users));
});

test("split arithmetic is exact: direct 90/10 and partner 90/5/5", () => {
  const direct = computeSplit(10000, 10, false);
  assert.deepEqual([direct.driverMinor, direct.partnerMinor, direct.platformMinor], [9000, 0, 1000]);
  const partner = computeSplit(10000, 10, true);
  assert.deepEqual([partner.driverMinor, partner.partnerMinor, partner.platformMinor], [9000, 500, 500]);
  for (const gross of [1, 99, 101, 333, 12345, 99999]) {
    for (const hasPartner of [false, true]) {
      for (const pct of [5, 10, 25]) {
        const s = computeSplit(gross, pct, hasPartner);
        assert.equal(s.driverMinor + s.partnerMinor + s.platformMinor, gross, `sum ${gross}/${pct}/${hasPartner}`);
        assert.ok(s.feeBps <= 1000, "fee never above the 10% cap");
        assert.ok(s.driverMinor >= Math.floor(gross * 0.9) - 1, "driver keeps at least ~90%");
      }
    }
  }
  const bd = computeSplit(33333, 5, true);
  assert.deepEqual([bd.driverMinor, bd.partnerMinor, bd.platformMinor], [31666, 833, 834]);
});

test("8 parallel completions settle exactly once (one wallet credit, one ledger entry)", async () => {
  const { ride, vehicle, driver } = await mkRide({ region: "AE", currency: "AED", fare: "100.00", payment: "cash" });
  const before = (await db.select().from(vehicles).where(eq(vehicles.id, vehicle.id)))[0];
  const results = await Promise.all(Array.from({ length: 8 }, () => settleRide(ride.id, { source: "test", runHooks: false })));
  const settled = results.filter((r) => r.status === "settled");
  assert.equal(settled.length, 1, JSON.stringify(results.map((r) => r.status)));
  assert.equal(results.filter((r) => r.status === "already_settled").length, 7);

  assert.equal((await db.select().from(rideSettlements).where(eq(rideSettlements.rideId, ride.id))).length, 1);
  assert.equal((await db.select().from(ledgerEntries).where(eq(ledgerEntries.rideId, ride.id))).length, 1);
  assert.equal((await db.select().from(payments).where(eq(payments.rideId, ride.id))).length, 1);

  // Cash ride: driver collected 100, owes the 10.00 fee exactly once.
  const after = (await db.select().from(vehicles).where(eq(vehicles.id, vehicle.id)))[0];
  assert.equal((parseFloat(after.walletBalance || "0") - parseFloat(before.walletBalance || "0")).toFixed(2), "-10.00");
  assert.equal(parseFloat(after.totalEarnings || "0").toFixed(2), "90.00");
  assert.equal(after.totalTrips, 1);
  const [d] = await db.select().from(drivers).where(eq(drivers.id, driver.id));
  assert.equal(d.totalTrips, 1);

  const [stored] = await db.select().from(rides).where(eq(rides.id, ride.id));
  assert.equal(stored.platformFee, "10.00");
  assert.equal(stored.driverEarnings, "90.00");
  assert.equal(stored.partnerPayout, "0.00");

  // A later duplicate is still a no-op.
  assert.equal((await settleRide(ride.id, { runHooks: false })).status, "already_settled");
  assert.equal((await db.select().from(ledgerEntries).where(eq(ledgerEntries.rideId, ride.id))).length, 1);
});

test("partner booking in BD settles 31,666 / 833 / 834 minor units and verifies", async () => {
  const { ride, rider } = await mkRide({ region: "BD", currency: "BDT", fare: "333.33", payment: "cash" });
  const [key] = await db.insert(apiKeys).values({ ownerId: rider.id, name: `${tag}-key`, keyHash: `${tag}-hash`, keyPrefix: "trv_test" } as any).returning();
  created.keys.push(key.id);
  await db.insert(agentBookings).values({
    keyId: key.id, ownerId: rider.id, idempotencyKey: `${tag}-idem`, status: "booked", rideId: ride.id,
    riderUserId: rider.id, fare: "333.33", currency: "BDT", spendUsd: "3.00",
  } as any);

  const res = await settleRide(ride.id, { source: "test", runHooks: false });
  assert.equal(res.status, "settled");
  const [s] = await db.select().from(rideSettlements).where(eq(rideSettlements.rideId, ride.id));
  assert.equal(s.channel, "partner");
  assert.equal(s.partnerKeyId, key.id);
  assert.deepEqual([s.driverMinor, s.partnerMinor, s.platformMinor], [31666, 833, 834]);
  const [stored] = await db.select().from(rides).where(eq(rides.id, ride.id));
  assert.equal(stored.partnerPayout, "8.33");
  assert.equal(stored.partnerKeyId, key.id);

  const [entry] = await db.select().from(ledgerEntries).where(eq(ledgerEntries.rideId, ride.id));
  const p = entry.payload as any;
  assert.equal(p.country_code, "BD");
  assert.equal(p.gross_fare, "333.33");
  assert.equal(p.driver_payout, "316.66");
  assert.equal(p.partner_payout, "8.33");
  assert.equal(p.platform_fee, "8.34");
  assert.equal(entry.hash, sha3Hex(entry.canonical));
  assert.equal(entry.signingKeyId, getActiveSigner().keyId);

  const ok = await verifyReceipt({ payload: entry.payload, signature: entry.signature, signing_key_id: entry.signingKeyId, hash: entry.hash });
  assert.equal(ok.valid, true, JSON.stringify(ok));
  assert.equal(ok.checks.onLedger, true);
  assert.equal(ok.checks.chainLinked, true);
});

test("a tampered receipt is rejected", async () => {
  const { ride } = await mkRide({ region: "AE", currency: "AED", fare: "50.00" });
  await settleRide(ride.id, { source: "test", runHooks: false });
  const [entry] = await db.select().from(ledgerEntries).where(eq(ledgerEntries.rideId, ride.id));
  const forged = { ...(entry.payload as any), driver_payout: "49.00", platform_fee: "1.00" };
  const bad = await verifyReceipt({ payload: forged, signature: entry.signature, signing_key_id: entry.signingKeyId, hash: entry.hash });
  assert.equal(bad.valid, false);
  assert.equal(bad.checks.hashMatches, false);
  const wrongKey = await verifyReceipt({ payload: entry.payload, signature: entry.signature, signing_key_id: "no-such-key-id", hash: entry.hash });
  assert.equal(wrongKey.valid, false);
  assert.equal(wrongKey.checks.keyKnown, false);
});

test("chain links each entry to the previous hash", async () => {
  const a = await mkRide({ region: "AE", currency: "AED", fare: "20.00" });
  const b = await mkRide({ region: "AE", currency: "AED", fare: "30.00" });
  await settleRide(a.ride.id, { runHooks: false });
  await settleRide(b.ride.id, { runHooks: false });
  const [ea] = await db.select().from(ledgerEntries).where(eq(ledgerEntries.rideId, a.ride.id));
  const [eb] = await db.select().from(ledgerEntries).where(eq(ledgerEntries.rideId, b.ride.id));
  assert.equal(eb.seq, ea.seq + 1);
  assert.equal(eb.prevHash, ea.hash);
  if (ea.seq === 1) assert.equal(ea.prevHash, GENESIS_HASH);
});

test("insufficient wallet balance leaves payment pending and moves no money", async () => {
  const { ride, rider } = await mkRide({ region: "AE", currency: "AED", fare: "40.00", payment: "wallet", customerWallet: "5.00" });
  const res = await settleRide(ride.id, { runHooks: false });
  assert.equal(res.status, "payment_pending");
  const [u] = await db.select().from(users).where(eq(users.id, rider.id));
  assert.equal(parseFloat(u.walletBalance || "0").toFixed(2), "5.00");
  assert.equal((await db.select().from(ledgerEntries).where(eq(ledgerEntries.rideId, ride.id))).length, 0);
  assert.equal((await db.select().from(rideSettlements).where(eq(rideSettlements.rideId, ride.id))).length, 0);
});

test("free (prayer) rides never settle", async () => {
  const { ride } = await mkRide({ region: "AE", currency: "AED", fare: "0.00" });
  const res = await settleRide(ride.id, { runHooks: false });
  assert.deepEqual(res, { status: "skipped", reason: "free_ride" });
});

test("key rotation: receipts signed with an older key id still verify", () => {
  const oldKey = createSigner("travony-pqc-test-old", "master-one");
  const newKey = createSigner("travony-pqc-test-new", "master-one");
  assert.notEqual(oldKey.publicKeyB64, newKey.publicKeyB64);
  const payload = buildLedgerPayload({
    seq: 1, rideId: randomUUID(), regionCode: "AE", currency: "AED",
    split: computeSplit(10000, 10, false), completedAt: new Date("2026-01-01T00:00:00Z"), prevHash: GENESIS_HASH,
  });
  const { hash } = hashLedgerPayload(payload);
  const sig = oldKey.sign(hash);
  assert.equal(verifyWithPublicKey(oldKey.publicKeyB64, hash, sig), true);
  assert.equal(verifyWithPublicKey(newKey.publicKeyB64, hash, sig), false);
  assert.equal(verifyWithPublicKey(oldKey.publicKeyB64, sha3Hex("other"), sig), false);
});
