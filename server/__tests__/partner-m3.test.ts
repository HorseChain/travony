/**
 * Milestone 3 tests: voucher pools, partner commission, hubs + receipts, agent tools.
 * Runs against the dev database, cleans up every row, and never calls createBrainRide /
 * notifyOnlineDriversOfNewRide (those message real drivers).
 *
 *   ENABLE_FEATURES=onTimeArrivals npx tsx --test server/__tests__/partner-m3.test.ts
 *
 * (The arrival-moment test needs the on-time arrivals switch; without it the tool refuses
 * with FEATURE_OFF, which the first assertion in that test also accepts.)
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, verify as edVerify, createPublicKey } from "crypto";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db";
import {
  users, drivers, vehicles, rides, rideSettlements, ledgerEntries, payments, walletTransactions, platformLedger,
  apiKeys, agentBookings, agentArrivalMoments, scheduledArrivals, voucherPools, voucherFundings, voucherRedemptions,
  partnerHubs, partnerHubRides, partnerAccounts, partnerPayouts,
} from "@shared/schema";
import { settleRide, initSettlement } from "../settlement";
import { initPqc } from "../pqcSigner";
import { createPool, fundPool, reserveVoucherForRide, releaseCancelledVoucherHolds, poolSummary } from "../vouchers";
import { commissionBalances, requestPayout } from "../partnerPortal";
import { attachRideToHub, buildHubReceipts, receiptsToCsv, slugify } from "../partnerHubs";
import { AGENT_TOOLS, callAgentTool, attributeScheduledRideToPartner, canonicalJson, PLATFORM_PUBLIC_KEY_PEM } from "../agentGateway";
import { PARTNER_SCOPES, isValidScope } from "../partnerApi";

const tag = `m3${Date.now()}`;
let counter = 0;
const c = { users: [] as string[], drivers: [] as string[], vehicles: [] as string[], rides: [] as string[], keys: [] as string[], pools: [] as string[], hubs: [] as string[], phones: [] as string[] };

async function mkUser(label: string) {
  const [u] = await db.insert(users).values({ email: `${tag}-${label}-${++counter}@m3.test`, name: `${tag} ${label}`, walletBalance: "0.00" } as any).returning();
  c.users.push(u.id);
  return u;
}

async function mkRide(opts: { fare: string; status?: string; rider?: any }) {
  const rider = opts.rider || await mkUser("rider");
  const du = await mkUser("driver");
  const [d] = await db.insert(drivers).values({ userId: du.id, status: "approved" } as any).returning();
  c.drivers.push(d.id);
  const [v] = await db.insert(vehicles).values({ driverId: d.id, make: "T", model: "T", plateNumber: `${tag}-${c.vehicles.length}`, type: "economy" } as any).returning();
  c.vehicles.push(v.id);
  const [r] = await db.insert(rides).values({
    customerId: rider.id, driverId: d.id, vehicleId: v.id, pickupAddress: "Hub Place, Dubai", pickupLat: "25.1", pickupLng: "55.1",
    dropoffAddress: "Mall Road, Dubai", dropoffLat: "25.2", dropoffLng: "55.2", status: opts.status || "completed",
    estimatedFare: opts.fare, actualFare: opts.fare, paymentMethod: "cash" as any, regionCode: "AE", currency: "AED" as any, completedAt: new Date(),
  } as any).returning();
  c.rides.push(r.id);
  return { ride: r, rider, vehicle: v, driver: d };
}

async function mkPool(discountMinor: number, fundMinor: number, hubId?: string) {
  const sponsor = await mkUser("sponsor");
  const corridorId = hubId ? null : randomUUID();
  const p = await createPool({ sponsorUserId: sponsor.id, name: `${tag} pool`, currency: "AED", discountMinor, corridorId, hubId: hubId || null });
  c.pools.push(p.id);
  if (fundMinor > 0) await fundPool(p.id, fundMinor, `${tag}-fund-${p.id}`, "admin");
  return { pool: p, sponsor };
}

before(async () => { await initPqc(); await initSettlement(); });

after(async () => {
  if (c.phones.length) {
    const rows = await db.select({ id: users.id }).from(users).where(inArray(users.phone, c.phones));
    c.users.push(...rows.map((r) => r.id));
  }
  const rideIds = c.rides;
  if (rideIds.length) {
    await db.delete(ledgerEntries).where(inArray(ledgerEntries.rideId, rideIds));
    await db.delete(rideSettlements).where(inArray(rideSettlements.rideId, rideIds));
    await db.delete(platformLedger).where(inArray(platformLedger.rideId, rideIds));
    await db.delete(walletTransactions).where(inArray(walletTransactions.rideId, rideIds));
    await db.delete(payments).where(inArray(payments.rideId, rideIds));
    await db.delete(agentBookings).where(inArray(agentBookings.rideId, rideIds));
    await db.delete(voucherRedemptions).where(inArray(voucherRedemptions.rideId, rideIds));
    await db.delete(partnerHubRides).where(inArray(partnerHubRides.rideId, rideIds));
  }
  if (c.keys.length) {
    await db.delete(agentBookings).where(inArray(agentBookings.keyId, c.keys));
    await db.delete(agentArrivalMoments).where(inArray(agentArrivalMoments.keyId, c.keys));
  }
  if (rideIds.length) await db.delete(rides).where(inArray(rides.id, rideIds));
  if (c.pools.length) {
    await db.delete(voucherRedemptions).where(inArray(voucherRedemptions.poolId, c.pools));
    await db.delete(voucherFundings).where(inArray(voucherFundings.poolId, c.pools));
  }
  if (c.hubs.length) {
    await db.delete(partnerHubRides).where(inArray(partnerHubRides.hubId, c.hubs));
    await db.delete(partnerHubs).where(inArray(partnerHubs.id, c.hubs));
  }
  if (c.pools.length) await db.delete(voucherPools).where(inArray(voucherPools.id, c.pools));
  if (c.users.length) {
    await db.delete(scheduledArrivals).where(inArray(scheduledArrivals.userId, c.users));
    await db.delete(partnerPayouts).where(inArray(partnerPayouts.userId, c.users));
    await db.delete(partnerAccounts).where(inArray(partnerAccounts.userId, c.users));
  }
  if (c.keys.length) await db.delete(apiKeys).where(inArray(apiKeys.id, c.keys));
  if (c.vehicles.length) await db.delete(vehicles).where(inArray(vehicles.id, c.vehicles));
  if (c.drivers.length) await db.delete(drivers).where(inArray(drivers.id, c.drivers));
  if (c.users.length) await db.delete(users).where(inArray(users.id, c.users));
});

test("new partner scopes are explicit and the five new tools are registered", () => {
  for (const s of ["corridors:book", "arrivals:write", "receipts:verify"]) assert.ok(isValidScope(s), s);
  assert.ok(PARTNER_SCOPES.some((x) => x.scope === "receipts:verify"));
  const names = AGENT_TOOLS.map((t) => t.name);
  for (const n of ["quote_verified_ride", "schedule_arrival_moment", "book_corridor_seat", "track_live_ride", "verify_pqc_receipt", "get_quote", "book_ride", "get_ride_status", "cancel_ride"]) {
    assert.ok(names.includes(n), n);
  }
  // No tool accepts a money field.
  for (const t of AGENT_TOOLS) {
    const props = Object.keys(((t.inputSchema as any).properties) || {});
    assert.ok(!props.some((p) => /fare|price|amount|fee|commission/i.test(p)), `${t.name} exposes a money field`);
  }
});

test("voucher: pool pays the discount + 5% ONLY when the ride completes; driver stays whole", async () => {
  const { pool } = await mkPool(500, 10000); // 5.00 off, 100.00 funded
  const { ride, vehicle } = await mkRide({ fare: "40.00" });
  const res = await reserveVoucherForRide({ rideId: ride.id, fareMinor: 4000, currency: "AED", corridorId: pool.corridorId });
  assert.equal(res?.discountMinor, 500);
  let s = await poolSummary(pool.id);
  assert.equal(s!.reservedMinor, 525); assert.equal(s!.spentMinor, 0); // held, not charged

  const before = (await db.select().from(vehicles).where(eq(vehicles.id, vehicle.id)))[0];
  const out = await settleRide(ride.id, { runHooks: false });
  assert.equal(out.status, "settled");
  s = await poolSummary(pool.id);
  assert.equal(s!.reservedMinor, 0); assert.equal(s!.spentMinor, 525);
  assert.equal(s!.availableMinor, 10000 - 525);

  // Cash: fee on the FULL 40.00 is 4.00; the driver collected 35.00 so the pool returns 5.00 → net +1.00.
  const after = (await db.select().from(vehicles).where(eq(vehicles.id, vehicle.id)))[0];
  assert.equal((parseFloat(after.walletBalance || "0") - parseFloat(before.walletBalance || "0")).toFixed(2), "1.00");
  assert.equal(parseFloat(after.totalEarnings || "0").toFixed(2), "36.00");
  const [entry] = await db.select().from(ledgerEntries).where(eq(ledgerEntries.rideId, ride.id));
  assert.equal((entry.payload as any).sponsor_discount, "5.00");
  assert.equal((entry.payload as any).gross_fare, "40.00");
  const [pay] = await db.select().from(payments).where(eq(payments.rideId, ride.id));
  assert.equal(pay.amount, "35.00");

  // Settling again charges nothing more.
  assert.equal((await settleRide(ride.id, { runHooks: false })).status, "already_settled");
  assert.equal((await poolSummary(pool.id))!.spentMinor, 525);
});

test("voucher: cancelled ride releases its hold and costs the sponsor nothing", async () => {
  const { pool } = await mkPool(500, 2000);
  const { ride } = await mkRide({ fare: "40.00", status: "cancelled" });
  await reserveVoucherForRide({ rideId: ride.id, fareMinor: 4000, currency: "AED", corridorId: pool.corridorId });
  assert.equal((await poolSummary(pool.id))!.reservedMinor, 525);
  await releaseCancelledVoucherHolds();
  const s = await poolSummary(pool.id);
  assert.equal(s!.reservedMinor, 0); assert.equal(s!.spentMinor, 0); assert.equal(s!.availableMinor, 2000);
  assert.equal(s!.ridesReleased, 1);
});

test("voucher: never oversubscribed under parallel bookings, one voucher per ride, funding is idempotent", async () => {
  const { pool } = await mkPool(500, 1100); // room for exactly two reservations (525 each)
  const rs = await Promise.all(Array.from({ length: 5 }, () => mkRide({ fare: "40.00", status: "pending" })));
  const got = await Promise.all(rs.map((r) => reserveVoucherForRide({ rideId: r.ride.id, fareMinor: 4000, currency: "AED", corridorId: pool.corridorId })));
  assert.equal(got.filter(Boolean).length, 2);
  const s = await poolSummary(pool.id);
  assert.ok(s!.availableMinor >= 0);
  assert.equal(s!.reservedMinor, 1050);
  // same ride again → no second voucher
  const first = rs.find((_, i) => got[i])!;
  assert.equal(await reserveVoucherForRide({ rideId: first.ride.id, fareMinor: 4000, currency: "AED", corridorId: pool.corridorId }), null);
  assert.equal((await poolSummary(pool.id))!.reservedMinor, 1050);
  // funding twice with one reference adds once
  assert.equal((await fundPool(pool.id, 700, `${tag}-ref-1`, "admin")).funded, true);
  assert.equal((await fundPool(pool.id, 700, `${tag}-ref-1`, "admin")).funded, false);
  assert.equal((await poolSummary(pool.id))!.fundedMinor, 1800);
  // a pool earns nothing while it sits
  assert.equal((await poolSummary(pool.id))!.spentMinor, 0);
});

test("partner commission: 5% credited only for completed rides, visible balance, payouts blocked until Stripe is confirmed", async () => {
  const owner = await mkUser("partner");
  const [key] = await db.insert(apiKeys).values({ ownerId: owner.id, name: `${tag}-k`, keyHash: `${tag}-h`, keyPrefix: `m3${Date.now() % 1e8}` } as any).returning();
  c.keys.push(key.id);
  const done = await mkRide({ fare: "100.00" });
  const cancelled = await mkRide({ fare: "100.00", status: "cancelled" });
  for (const r of [done, cancelled]) {
    await db.insert(agentBookings).values({ keyId: key.id, ownerId: owner.id, idempotencyKey: `${tag}-${r.ride.id}`, status: "booked", rideId: r.ride.id, riderUserId: r.rider.id, fare: "100.00", currency: "AED", spendUsd: "27.00" } as any);
  }
  assert.equal((await settleRide(done.ride.id, { runHooks: false })).status, "settled");
  assert.equal((await settleRide(cancelled.ride.id, { runHooks: false })).status, "skipped");
  const bal = (await commissionBalances(owner.id)).find((b) => b.currency === "AED")!;
  assert.equal(bal.earnedMinor, 500);
  assert.equal(bal.availableMinor, 500);
  assert.equal(bal.ridesCredited, 1);
  await db.insert(partnerAccounts).values({ userId: owner.id, displayName: `${tag} partner` });
  await assert.rejects(() => requestPayout(owner.id, "AED"), /Stripe payout account is confirmed/);
  assert.equal((await db.select().from(partnerPayouts).where(eq(partnerPayouts.userId, owner.id))).length, 0);
});

test("arrival moment: idempotent, spend-capped record; engine hook credits the partner key", async () => {
  const owner = await mkUser("agentowner");
  const [key] = await db.insert(apiKeys).values({ ownerId: owner.id, name: `${tag}-ak`, keyHash: `${tag}-ah`, keyPrefix: `a3${Date.now() % 1e8}`, scopes: ["arrivals:write"] } as any).returning();
  c.keys.push(key.id);
  const phone = `+9715${String(Date.now()).slice(-8)}`;
  c.phones.push(phone);
  const ctx = { keyId: key.id, ownerId: owner.id, planTier: "free" };
  const args = {
    pickup: { lat: 25.2048, lng: 55.2708, address: "Downtown Dubai" }, destination: { lat: 25.2532, lng: 55.3657, address: "DXB Terminal 3" },
    arriveAtUtc: new Date(Date.now() + 3 * 3600_000).toISOString(), riderPhone: phone, category: "airport", idempotencyKey: `${tag}-idem`,
  };
  const { serverFeatureEnabled } = await import("../featureFlags");
  if (!serverFeatureEnabled("onTimeArrivals")) {
    await assert.rejects(() => callAgentTool(ctx, "t", "schedule_arrival_moment", args), /switched off/);
    return;
  }
  await assert.rejects(() => callAgentTool(ctx, "t", "schedule_arrival_moment", { ...args, arriveAtUtc: new Date(Date.now() + 60_000).toISOString() }), /20 minutes/);
  const a = await callAgentTool(ctx, "t", "schedule_arrival_moment", args);
  const b = await callAgentTool(ctx, "t", "schedule_arrival_moment", args);
  assert.equal(a.replayed, false); assert.equal(b.replayed, true); assert.equal(a.arrivalId, b.arrivalId);
  assert.equal((await db.select().from(agentArrivalMoments).where(eq(agentArrivalMoments.keyId, key.id))).length, 1);

  // Engine dispatch (simulated ride row — no real dispatch): attribution credits the key at settlement.
  const [moment] = await db.select().from(agentArrivalMoments).where(eq(agentArrivalMoments.keyId, key.id));
  const { ride } = await mkRide({ fare: "60.00", rider: { id: moment.riderUserId } });
  await attributeScheduledRideToPartner(moment.arrivalId, ride.id);
  await attributeScheduledRideToPartner(moment.arrivalId, ride.id); // idempotent
  assert.equal((await db.select().from(agentBookings).where(eq(agentBookings.rideId, ride.id))).length, 1);
  assert.equal((await settleRide(ride.id, { runHooks: false })).status, "settled");
  const [st] = await db.select().from(rideSettlements).where(eq(rideSettlements.rideId, ride.id));
  assert.equal(st.partnerKeyId, key.id); assert.equal(st.partnerMinor, 300);
});

test("book_corridor_seat rejects unknown corridors without creating anything", async () => {
  const owner = await mkUser("corrowner");
  const [key] = await db.insert(apiKeys).values({ ownerId: owner.id, name: `${tag}-ck`, keyHash: `${tag}-ch`, keyPrefix: `c3${Date.now() % 1e8}` } as any).returning();
  c.keys.push(key.id);
  const phone = `+9715${String(Date.now() + 7).slice(-8)}`;
  c.phones.push(phone);
  const ctx = { keyId: key.id, ownerId: owner.id, planTier: "free" };
  await assert.rejects(() => callAgentTool(ctx, "t", "book_corridor_seat", { corridorId: randomUUID(), direction: "ab", riderPhone: phone, idempotencyKey: `${tag}-x` }), /Corridor not found/);
  await assert.rejects(() => callAgentTool(ctx, "t", "book_corridor_seat", { corridorId: "nope", direction: "ab", riderPhone: phone, idempotencyKey: `${tag}-x` }), /corridorId/);
  assert.equal((await db.select().from(agentBookings).where(eq(agentBookings.keyId, key.id))).length, 0);
});

test("hub: subsidy rules, signed Proof-of-Trip receipts, CSV hardening, verify_pqc_receipt", async () => {
  const owner = await mkUser("hubowner");
  const [hub] = await db.insert(partnerHubs).values({ ownerUserId: owner.id, slug: `${tag}-clinic`, name: "=Palm Clinic", address: "Hub Place, Dubai", lat: "25.1", lng: "55.1" }).returning();
  c.hubs.push(hub.id);
  const { pool } = await mkPool(500, 5000, hub.id);
  await db.update(partnerHubs).set({ subsidyPoolId: pool.id }).where(eq(partnerHubs.id, hub.id));
  const [h] = await db.select().from(partnerHubs).where(eq(partnerHubs.id, hub.id));
  assert.equal(slugify("Palm Clinic & Spa!"), "palm-clinic-spa");

  const guest = await mkUser("guest");
  const r1 = await mkRide({ fare: "30.00", rider: guest });
  const r2 = await mkRide({ fare: "30.00", rider: guest });
  assert.equal(await attachRideToHub(h, r1.ride, guest.id), 500);
  assert.equal(await attachRideToHub(h, r2.ride, guest.id), 0, "one subsidised ride per guest per 24h");
  assert.equal((await settleRide(r1.ride.id, { runHooks: false })).status, "settled");
  assert.equal((await settleRide(r2.ride.id, { runHooks: false })).status, "settled");

  const receipts = await buildHubReceipts(h);
  assert.equal(receipts.length, 2);
  const withDiscount = receipts.find((x) => x.payload.rideId === r1.ride.id)!;
  assert.equal(withDiscount.payload.sponsorDiscount, "5.00");
  assert.equal(withDiscount.payload.riderPaid, "25.00");
  assert.ok(withDiscount.payload.ledger?.hash);
  assert.ok(!JSON.stringify(withDiscount.payload).includes(guest.id), "no guest identity in receipts");
  for (const r of receipts) {
    assert.ok(edVerify(null, Buffer.from(canonicalJson(r.payload), "utf8"), createPublicKey(PLATFORM_PUBLIC_KEY_PEM), Buffer.from(r.signature, "base64")));
  }
  const tampered = { ...withDiscount.payload, fare: "3000.00" };
  assert.ok(!edVerify(null, Buffer.from(canonicalJson(tampered), "utf8"), createPublicKey(PLATFORM_PUBLIC_KEY_PEM), Buffer.from(withDiscount.signature, "base64")));
  const csv = receiptsToCsv(receipts);
  assert.ok(csv.includes("'=Palm Clinic"), "spreadsheet formulas are neutralised");

  // verify_pqc_receipt over the tool, for a ride booked with a key.
  const [key] = await db.insert(apiKeys).values({ ownerId: owner.id, name: `${tag}-vk`, keyHash: `${tag}-vh`, keyPrefix: `v3${Date.now() % 1e8}` } as any).returning();
  c.keys.push(key.id);
  await db.insert(agentBookings).values({ keyId: key.id, ownerId: owner.id, idempotencyKey: `${tag}-v`, status: "booked", rideId: r1.ride.id, riderUserId: guest.id, fare: "30.00", currency: "AED", spendUsd: "8.00" } as any);
  const ctx = { keyId: key.id, ownerId: owner.id, planTier: "free" };
  const v = await callAgentTool(ctx, "t", "verify_pqc_receipt", { rideId: r1.ride.id });
  assert.equal(v.valid, true);
  await assert.rejects(() => callAgentTool(ctx, "t", "verify_pqc_receipt", { rideId: r2.ride.id }), /No booking/);
});

test("quote_verified_ride returns an Ed25519-signed quote that fails when edited", async () => {
  const ctx = { keyId: randomUUID(), ownerId: randomUUID(), planTier: "free" };
  const q = await callAgentTool(ctx, "t", "quote_verified_ride", {
    pickup: { lat: 25.2048, lng: 55.2708 }, dropoff: { lat: 25.2532, lng: 55.3657 },
  });
  const sq = q.signedQuote;
  assert.ok(edVerify(null, Buffer.from(canonicalJson(sq.payload), "utf8"), createPublicKey(sq.publicKey), Buffer.from(sq.signature, "base64")));
  const edited = JSON.parse(JSON.stringify(sq.payload));
  edited.options[0].fare = 1;
  assert.ok(!edVerify(null, Buffer.from(canonicalJson(edited), "utf8"), createPublicKey(sq.publicKey), Buffer.from(sq.signature, "base64")));
  assert.ok(new Date(sq.payload.expiresAt).getTime() > Date.now());
});
