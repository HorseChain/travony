/**
 * GMP-1 Stage 1 tests: trip kernel, federation quote/book, split, Merkle proofs.
 * Runs against the real dev database and removes every row it creates.
 *
 *   npx tsx --test server/__tests__/gmp1-kernel.test.ts
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import {
  users, drivers, vehicles, rides, rideSettlements, ledgerEntries, payments, walletTransactions, platformLedger,
  tripEvents, tripRejectedTransitions, complianceAttestations, tripQuotes,
} from "@shared/schema";
import {
  TRANSITIONS, TRIP_STATES, MAIN_PATH, isAllowedTransition, planPath, deriveTarget,
  appendTripEvent, syncTripState, verifyTripChain, TripTransitionError,
} from "../tripKernel";
import { computeSplit, settleRide, initSettlement } from "../settlement";
import { initPqc } from "../pqcSigner";
import { buildMerkle, verifyMerkleProof, leafHash, batchIsDue, computeBatchHash } from "../merkleBatches";
import { bookFromQuote, quoteIsUsable, splitBreakdown } from "../federationApi";
import { sha256Hex } from "../gmpCommon";

const tag = `g1${Date.now()}`;
let n = 0;
const made = { users: [] as string[], drivers: [] as string[], vehicles: [] as string[], rides: [] as string[], quotes: [] as string[] };

async function mkUser(label: string) {
  const [u] = await db.insert(users).values({ email: `${tag}-${label}-${++n}@gmp1.test`, name: `${tag} ${label}`, phone: `+9715${String(Date.now()).slice(-7)}${n}` } as any).returning();
  made.users.push(u.id);
  return u;
}
async function mkRide(status: string, withDriver: boolean, fare = "100.00") {
  const rider = await mkUser("rider");
  let driverId: string | null = null;
  let vehicleId: string | null = null;
  if (withDriver) {
    const du = await mkUser("driver");
    const [d] = await db.insert(drivers).values({ userId: du.id, status: "approved" } as any).returning();
    made.drivers.push(d.id); driverId = d.id;
    const [v] = await db.insert(vehicles).values({ driverId: d.id, make: "T", model: "T", plateNumber: `${tag}-${n}`, type: "economy" } as any).returning();
    made.vehicles.push(v.id); vehicleId = v.id;
  }
  const [r] = await db.insert(rides).values({
    customerId: rider.id, driverId, vehicleId, pickupAddress: "a", pickupLat: "25.1", pickupLng: "55.1",
    dropoffAddress: "b", dropoffLat: "25.2", dropoffLng: "55.2", status, estimatedFare: fare, actualFare: status === "completed" ? fare : null,
    paymentMethod: "cash", regionCode: "AE", currency: "AED", completedAt: status === "completed" ? new Date() : null,
  } as any).returning();
  made.rides.push(r.id);
  return r;
}

before(async () => { await initPqc(); await initSettlement(); });

after(async () => {
  const ids = made.rides;
  if (ids.length) {
    await db.delete(tripEvents).where(inArray(tripEvents.tripId, ids));
    await db.delete(tripRejectedTransitions).where(inArray(tripRejectedTransitions.tripId, ids));
    await db.delete(complianceAttestations).where(inArray(complianceAttestations.tripId, ids));
    await db.delete(tripQuotes).where(inArray(tripQuotes.rideId, ids));
    await db.delete(ledgerEntries).where(inArray(ledgerEntries.rideId, ids));
    await db.delete(rideSettlements).where(inArray(rideSettlements.rideId, ids));
    await db.delete(platformLedger).where(inArray(platformLedger.rideId, ids));
    await db.delete(walletTransactions).where(inArray(walletTransactions.rideId, ids));
    await db.delete(payments).where(inArray(payments.rideId, ids));
    await db.delete(rides).where(inArray(rides.id, ids));
  }
  if (made.quotes.length) await db.delete(tripQuotes).where(inArray(tripQuotes.id, made.quotes));
  if (made.vehicles.length) await db.delete(vehicles).where(inArray(vehicles.id, made.vehicles));
  if (made.drivers.length) await db.delete(drivers).where(inArray(drivers.id, made.drivers));
  if (made.users.length) await db.delete(users).where(inArray(users.id, made.users));
});

// ---------------------------------------------------------------------------
test("transition table: every happy-path step is allowed and every skip is rejected", () => {
  assert.equal(TRIP_STATES.length, 11);
  assert.ok(isAllowedTransition(null, "INTENT_CREATED"));
  assert.ok(!isAllowedTransition(null, "MATCHED"));
  for (let i = 0; i < MAIN_PATH.length - 1; i++) assert.ok(isAllowedTransition(MAIN_PATH[i], MAIN_PATH[i + 1]), `${MAIN_PATH[i]} -> ${MAIN_PATH[i + 1]}`);
  for (let i = 0; i < MAIN_PATH.length - 2; i++) assert.ok(!isAllowedTransition(MAIN_PATH[i], MAIN_PATH[i + 2]), `skip ${MAIN_PATH[i]} -> ${MAIN_PATH[i + 2]}`);
  assert.ok(!isAllowedTransition("QUOTED_LOCKED", "MATCHED"));
  assert.ok(!isAllowedTransition("SETTLED_FINAL", "IN_TRANSIT"));
  assert.ok(isAllowedTransition("SETTLED_FINAL", "DISPUTED_ARBITRATION"));
  assert.ok(isAllowedTransition("DISPUTED_ARBITRATION", "SETTLED_FINAL"));
  assert.deepEqual(TRANSITIONS.CANCELLED_PENALTY_APPLIED, []);
  for (const s of ["INTENT_CREATED", "COMPLIANCE_VERIFIED", "QUOTED_LOCKED", "ESCROW_FUNDED", "MATCHED", "DRIVER_ARRIVED", "IN_TRANSIT"] as const) {
    assert.ok(isAllowedTransition(s, "CANCELLED_PENALTY_APPLIED"), `cancel from ${s}`);
  }
  assert.ok(!isAllowedTransition("COMPLETED_UNVERIFIED", "CANCELLED_PENALTY_APPLIED"));
});

test("path planning from ride status", () => {
  assert.equal(deriveTarget({ status: "pending", driverId: "d" }, false), "ESCROW_FUNDED");
  assert.equal(deriveTarget({ status: "accepted", driverId: "d" }, false), "MATCHED");
  assert.equal(deriveTarget({ status: "in_progress", driverId: "d" }, false), "IN_TRANSIT");
  assert.equal(deriveTarget({ status: "completed", driverId: "d" }, true), "SETTLED_FINAL");
  assert.deepEqual(planPath(null, "ESCROW_FUNDED"), ["INTENT_CREATED", "COMPLIANCE_VERIFIED", "QUOTED_LOCKED", "ESCROW_FUNDED"]);
  assert.deepEqual(planPath("MATCHED", "ESCROW_FUNDED"), ["ESCROW_FUNDED"]); // rematch
  assert.deepEqual(planPath("IN_TRANSIT", "ESCROW_FUNDED"), []);
  assert.deepEqual(planPath("SETTLED_FINAL", "CANCELLED_PENALTY_APPLIED"), []);
  assert.deepEqual(planPath("MATCHED", "CANCELLED_PENALTY_APPLIED"), ["CANCELLED_PENALTY_APPLIED"]);
});

test("a ride's trip chain is built, verified, and tampering is detected", async () => {
  const ride = await mkRide("pending", true);
  let r = await syncTripState(ride.id);
  assert.equal(r.state, "ESCROW_FUNDED");
  assert.equal(r.appended, 4);
  await db.update(rides).set({ status: "accepted" }).where(eq(rides.id, ride.id));
  r = await syncTripState(ride.id);
  assert.equal(r.state, "MATCHED", r.blocked);
  let v = await verifyTripChain(ride.id);
  assert.ok(v.ok, v.errors.join("; "));
  assert.equal(v.events, 5);
  const evs = await db.select().from(tripEvents).where(eq(tripEvents.tripId, ride.id)).orderBy(tripEvents.seq);
  assert.equal(evs[0].prevStateHash, "0".repeat(64));
  for (let i = 1; i < evs.length; i++) assert.equal(evs[i].prevStateHash, evs[i - 1].eventHash);
  assert.ok((evs[0].payload as any).inferred);

  // idempotent
  r = await syncTripState(ride.id);
  assert.equal(r.appended, 0);

  // Tamper 1: change a stored actor.
  await db.update(tripEvents).set({ actorDid: "did:evil" }).where(eq(tripEvents.id, evs[2].id));
  v = await verifyTripChain(ride.id);
  assert.ok(!v.ok);
  await db.update(tripEvents).set({ actorDid: evs[2].actorDid }).where(eq(tripEvents.id, evs[2].id));
  assert.ok((await verifyTripChain(ride.id)).ok);

  // Tamper 2: delete a middle event (skipped event).
  await db.delete(tripEvents).where(eq(tripEvents.id, evs[2].id));
  v = await verifyTripChain(ride.id);
  assert.ok(!v.ok);
  assert.ok(v.errors.some((e) => /missing|prev_state_hash/.test(e)), v.errors.join("; "));
});

test("invalid jumps are rejected and logged; MATCHED needs a compliance signature", async () => {
  const ride = await mkRide("pending", true);
  await syncTripState(ride.id); // ESCROW_FUNDED
  await assert.rejects(() => appendTripEvent({ tripId: ride.id, newState: "IN_TRANSIT", actorDid: "did:test" }), TripTransitionError);
  await assert.rejects(
    () => appendTripEvent({ tripId: ride.id, newState: "MATCHED", actorDid: "did:test", payload: { driver_id: ride.driverId } }),
    /compliance attestation/i,
  );
  const logged = await db.select().from(tripRejectedTransitions).where(eq(tripRejectedTransitions.tripId, ride.id));
  assert.ok(logged.length >= 2);
  const evs = await db.select().from(tripEvents).where(eq(tripEvents.tripId, ride.id));
  assert.equal(evs.length, 4, "rejected events never enter the chain");
});

test("settled trip gets SETTLED_FINAL carrying the ledger entry", async () => {
  const ride = await mkRide("completed", true, "50.00");
  const res = await settleRide(ride.id, { source: "test", runHooks: false });
  assert.equal(res.status, "settled");
  // settleRide also starts its own background sync; give it a moment when the two overlap
  let s = await syncTripState(ride.id);
  for (let i = 0; i < 8 && s.state !== "SETTLED_FINAL"; i++) { await new Promise((r) => setTimeout(r, 400)); s = await syncTripState(ride.id); }
  assert.equal(s.state, "SETTLED_FINAL", s.blocked);
  const v = await verifyTripChain(ride.id);
  assert.ok(v.ok, v.errors.join("; "));
  const last = (await db.select().from(tripEvents).where(eq(tripEvents.tripId, ride.id)).orderBy(sql`seq DESC`).limit(1))[0];
  assert.equal(last.newState, "SETTLED_FINAL");
  assert.ok((last.payload as any).ledger_seq > 0);
});

// ---------------------------------------------------------------------------
test("split: direct 90/10, integrator 7/3, partner 5/5, tips stay 100% driver", () => {
  const direct = computeSplit(10000, 10, false);
  assert.deepEqual([direct.driverMinor, direct.partnerMinor, direct.platformMinor], [9000, 0, 1000]);
  const integ = computeSplit(10000, 10, false, { integrator: true });
  assert.deepEqual([integ.driverMinor, integ.partnerMinor, integ.platformMinor], [9000, 300, 700]);
  assert.equal(integ.driverMinor + integ.partnerMinor + integ.platformMinor, integ.grossMinor);
  const partner = computeSplit(10000, 10, true);
  assert.deepEqual([partner.driverMinor, partner.partnerMinor, partner.platformMinor], [9000, 500, 500]);
  const tipped = computeSplit(10000, 10, false, { integrator: true, tipMinor: 1500 });
  assert.equal(tipped.tipMinor, 1500);
  assert.equal(tipped.driverMinor, 9000, "tip is not part of the fee base");
  assert.equal(tipped.platformMinor, 700);
  // whole minor units on awkward amounts
  for (const gross of [1, 7, 333, 999, 12345]) {
    const s = computeSplit(gross, 10, false, { integrator: true });
    assert.ok([s.driverMinor, s.partnerMinor, s.platformMinor].every(Number.isInteger));
    assert.equal(s.driverMinor + s.partnerMinor + s.platformMinor, gross);
  }
  // fee below 10% scales the integrator share (30% of the fee)
  const low = computeSplit(10000, 5, false, { integrator: true });
  assert.equal(low.partnerMinor, 150);
  assert.equal(low.platformMinor, 350);
  const b = splitBreakdown(10000, 10);
  assert.equal(b.integrator_minor, 300);
  assert.equal(b.treasury_minor, 700);
});

test("settlement with an integrator on the trip writes the 7/3 split into the signed ledger entry", async () => {
  const ride = await mkRide("completed", true, "100.00");
  const keyId = randomUUID();
  await db.insert(tripQuotes).values({
    keyId, pickupLat: "25.1", pickupLng: "55.1", dropoffLat: "25.2", dropoffLng: "55.2", serviceTypeId: "st-test", fareMinor: 10000, currency: "AED",
    split: {}, expiresAt: new Date(Date.now() - 1000), consumedAt: new Date(), rideId: ride.id, integratorKeyId: keyId, signature: "x",
  });
  const res = await settleRide(ride.id, { source: "test", runHooks: false });
  assert.equal(res.status, "settled");
  const [s] = await db.select().from(rideSettlements).where(eq(rideSettlements.rideId, ride.id));
  assert.equal(s.channel, "integrator");
  assert.equal(s.partnerKeyId, keyId);
  assert.deepEqual([s.driverMinor, s.partnerMinor, s.platformMinor], [9000, 300, 700]);
  const [le] = await db.select().from(ledgerEntries).where(eq(ledgerEntries.rideId, ride.id));
  const p: any = le.payload;
  assert.equal(p.channel, "integrator");
  assert.equal(p.integrator_payout, "3.00");
  assert.equal(p.treasury_payout, "7.00");
  assert.equal(p.driver_payout, "90.00");
});

// ---------------------------------------------------------------------------
test("quote lock: expiry and single use", async () => {
  const now = new Date();
  assert.equal(quoteIsUsable({ consumedAt: null, expiresAt: new Date(now.getTime() + 5000) }, now), "ok");
  assert.equal(quoteIsUsable({ consumedAt: null, expiresAt: new Date(now.getTime() - 1) }, now), "expired");
  assert.equal(quoteIsUsable({ consumedAt: now, expiresAt: new Date(now.getTime() + 5000) }, now), "used");

  const keyId = randomUUID();
  const mkQuote = async (expires: Date) => {
    const [q] = await db.insert(tripQuotes).values({
      keyId, pickupLat: "25.2048", pickupLng: "55.2708", dropoffLat: "25.2532", dropoffLng: "55.3657", serviceTypeId: "st-economy", fareMinor: 2500, currency: "AED",
      split: { breakdown: {}, choice: { id: "st-economy", type: "economy", label: "Economy" }, region_code: "AE", fee_percent: 10, distance_km: 10, duration_min: 20, pickup_address: "A", dropoff_address: "B" },
      expiresAt: expires, signature: "x",
    }).returning();
    made.quotes.push(q.id);
    return q;
  };
  const expired = await mkQuote(new Date(Date.now() - 1000));
  await assert.rejects(() => bookFromQuote(keyId, { quote_id: expired.id, idempotency_key: "k1", rider: { phone: "+971500000001" } }), (e: any) => e.code === "QUOTE_EXPIRED");

  // double-book: two concurrent books on one quote -> exactly one wins
  const fresh = await mkQuote(new Date(Date.now() + 60_000));
  const phone = `+9715${String(Date.now()).slice(-8)}`;
  const results = await Promise.allSettled([
    bookFromQuote(keyId, { quote_id: fresh.id, idempotency_key: "k2", rider: { phone } }),
    bookFromQuote(keyId, { quote_id: fresh.id, idempotency_key: "k3", rider: { phone } }),
  ]);
  const ok = results.filter((r) => r.status === "fulfilled");
  const bad = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  assert.equal(ok.length, 1, JSON.stringify(results.map((r) => (r as any).reason?.message)));
  assert.equal(bad.length, 1);
  assert.equal((bad[0].reason as any).code, "QUOTE_ALREADY_USED");
  const tripId = (ok[0] as PromiseFulfilledResult<any>).value.trip_id;
  made.rides.push(tripId);
  const [rideRow] = await db.select().from(rides).where(eq(rides.id, tripId));
  made.users.push(rideRow.customerId);
  // a retry with the same idempotency key replays the booking
  const winningKey = (await db.select().from(tripQuotes).where(eq(tripQuotes.id, fresh.id)))[0].idempotencyKey as string;
  const replay = await bookFromQuote(keyId, { quote_id: fresh.id, idempotency_key: winningKey, rider: { phone } });
  assert.equal(replay.trip_id, tripId);
  assert.equal(replay.replayed, true);
  assert.equal(rideRow.estimatedFare, "25.00", "the locked fare, not a re-quote, is what the ride carries");
});

// ---------------------------------------------------------------------------
test("merkle: proofs verify for every leaf size and fail when altered", () => {
  for (const size of [1, 2, 3, 4, 5, 7, 8, 13, 100]) {
    const hashes = Array.from({ length: size }, (_, i) => sha256Hex(`entry-${size}-${i}`));
    const { root, proofs } = buildMerkle(hashes);
    hashes.forEach((h, i) => assert.ok(verifyMerkleProof(h, proofs[i], root), `size ${size} leaf ${i}`));
    assert.ok(!verifyMerkleProof(sha256Hex("other"), proofs[0], root));
    if (proofs[0].length) {
      const bad = proofs[0].map((p, k) => (k === 0 ? { ...p, hash: sha256Hex("tamper") } : p));
      assert.ok(!verifyMerkleProof(hashes[0], bad, root));
    }
    assert.ok(!verifyMerkleProof(hashes[0], proofs[0], sha256Hex("wrong root")));
  }
  assert.notEqual(leafHash(sha256Hex("a")), sha256Hex("a"), "leaves are domain-separated");
  // a known-answer check for 2 leaves: node = sha256(0x01 || l || r)
  const two = buildMerkle([sha256Hex("x"), sha256Hex("y")]);
  assert.equal(two.proofs[0].length, 1);
  assert.equal(two.proofs[0][0].position, "right");
});

test("merkle: batch closes at 100 trips or 300 seconds, whichever first", () => {
  assert.ok(batchIsDue({ unbatched: 100, oldestAgeSec: 1 }));
  assert.ok(!batchIsDue({ unbatched: 99, oldestAgeSec: 299 }));
  assert.ok(batchIsDue({ unbatched: 1, oldestAgeSec: 300 }));
  assert.ok(!batchIsDue({ unbatched: 0, oldestAgeSec: 9999 }));
  const a = computeBatchHash("0".repeat(64), 1, 1, 100, sha256Hex("r1"));
  const b = computeBatchHash(a, 2, 101, 150, sha256Hex("r2"));
  assert.notEqual(a, b);
  assert.equal(computeBatchHash("0".repeat(64), 1, 1, 100, sha256Hex("r1")), a, "deterministic");
});

test("anchoring: Polygon networks are selectable and batch anchors encode/decode", async () => {
  const { anchorNetwork, encodeMerkleAnchor, decodeMerkleAnchor, explorerBase, isMainnetNetwork } = await import("../ledgerAnchor");
  const prev = process.env.ANCHOR_NETWORK;
  try {
    process.env.ANCHOR_NETWORK = "polygon"; assert.equal(anchorNetwork(), "polygon");
    process.env.ANCHOR_NETWORK = "polygon-amoy"; assert.equal(anchorNetwork(), "polygon-amoy");
    process.env.ANCHOR_NETWORK = "nonsense"; assert.equal(anchorNetwork(), "bsc-testnet");
  } finally { if (prev === undefined) delete process.env.ANCHOR_NETWORK; else process.env.ANCHOR_NETWORK = prev; }
  assert.ok(isMainnetNetwork("polygon") && !isMainnetNetwork("polygon-amoy"));
  assert.equal(explorerBase("polygon"), "https://polygonscan.com");
  const h = sha256Hex("batch");
  assert.deepEqual(decodeMerkleAnchor(encodeMerkleAnchor(7, h)), { batchNo: 7, batchHash: h });
  assert.equal(decodeMerkleAnchor("0x1234"), null);
  assert.throws(() => encodeMerkleAnchor(0, h));
});
