/**
 * Rider card payments: hold → capture → one settlement, duplicate webhook notices, failed and
 * over-hold captures, released holds, card top-ups credited once, paid tips.
 * Stripe is a local fake (no network, no real cards). Runs against the dev database and
 * removes every row it creates.
 *
 *   npx tsx --test server/__tests__/rider-card.test.ts
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import express from "express";
import { users, drivers, vehicles, rides, rideSettlements, ledgerEntries, payments, walletTransactions, platformLedger, cardPayments, notifications, sessions } from "@shared/schema";
import { settleRide, initSettlement, setSettlementHooks } from "../settlement";
import { initPqc } from "../pqcSigner";
import {
  setRiderStripeForTests, placeHold, releaseRideHolds, releaseStaleHolds, chargeNow, creditTopupIfPaid, handleRiderStripeEvent, CardError, moveRideHolds,
} from "../riderCard";
import { payUnpaidRide, riderCardRouter } from "../riderCardRoutes";
import { payTip, TipError } from "../tips";

// ---------------------------------------------------------------------------
// Fake Stripe: enough of the PaymentIntent lifecycle to exercise our code paths.
// ---------------------------------------------------------------------------
type PI = { id: string; amount: number; amount_received: number; currency: string; status: string; capture_method: string; last_payment_error?: any };
const fake = {
  pis: new Map<string, PI>(),
  byKey: new Map<string, string>(),
  captures: 0,
  declineNext: false,
  failCapture: false,
  refunds: [] as string[],
  n: 0,
  reset() { this.captures = 0; this.declineNext = false; this.failCapture = false; },
  paymentIntents: {
    create: async (p: any, o: any) => {
      const existing = o?.idempotencyKey && fake.byKey.get(o.idempotencyKey);
      if (existing) return { ...fake.pis.get(existing)! };
      if (fake.declineNext) {
        fake.declineNext = false;
        throw Object.assign(new Error("Your card was declined."), { type: "StripeCardError", raw: { message: "Your card was declined." } });
      }
      const id = `pi_fake_${++fake.n}_${Date.now()}`;
      const manual = p.capture_method === "manual";
      const pi: PI = { id, amount: p.amount, amount_received: manual ? 0 : p.amount, currency: p.currency, status: manual ? "requires_capture" : "succeeded", capture_method: p.capture_method || "automatic" };
      fake.pis.set(id, pi);
      if (o?.idempotencyKey) fake.byKey.set(o.idempotencyKey, id);
      return { ...pi };
    },
    capture: async (id: string, p: any) => {
      const pi = fake.pis.get(id)!;
      if (fake.failCapture) {
        throw Object.assign(new Error("Your card has insufficient funds."), { type: "StripeCardError", raw: { message: "Your card has insufficient funds." } });
      }
      if (pi.status !== "requires_capture") throw Object.assign(new Error("already captured"), { type: "StripeInvalidRequestError" });
      if (p.amount_to_capture > pi.amount) throw Object.assign(new Error("amount too large"), { type: "StripeInvalidRequestError" });
      fake.captures++;
      pi.status = "succeeded";
      pi.amount_received = p.amount_to_capture;
      return { ...pi };
    },
    cancel: async (id: string) => {
      const pi = fake.pis.get(id)!;
      if (pi.status === "succeeded") throw Object.assign(new Error("cannot cancel"), { type: "StripeInvalidRequestError" });
      pi.status = "canceled";
      return { ...pi };
    },
    retrieve: async (id: string) => ({ ...fake.pis.get(id)! }),
  },
} as any;
fake.refunds = { create: async (p: any) => { fake.refundsList.push(p.payment_intent); return { id: "re_1" }; } };
fake.refundsList = [] as string[];

const tag = `card${Date.now()}`;
let counter = 0;
const created = { users: [] as string[], drivers: [] as string[], vehicles: [] as string[], rides: [] as string[] };

async function mkUser(label: string, wallet = "0.00", withCard = true) {
  const [u] = await db.insert(users).values({
    email: `${tag}-${label}-${++counter}@card.test`, name: `${tag} ${label}`, walletBalance: wallet,
    ...(withCard ? { stripeCustomerId: `cus_${tag}_${counter}`, cardPaymentMethodId: `pm_${tag}_${counter}`, cardBrand: "visa", cardLast4: "4242" } : {}),
  } as any).returning();
  created.users.push(u.id);
  return u;
}

async function mkRide(opts: { fare: string; payment?: string; wallet?: string; status?: string }) {
  const rider = await mkUser("rider", opts.wallet ?? "0.00");
  const du = await mkUser("driver", "0.00", false);
  const [d] = await db.insert(drivers).values({ userId: du.id, status: "approved" } as any).returning();
  created.drivers.push(d.id);
  const [v] = await db.insert(vehicles).values({ driverId: d.id, make: "T", model: "T", plateNumber: `${tag}-${created.vehicles.length}`, type: "economy" } as any).returning();
  created.vehicles.push(v.id);
  const [r] = await db.insert(rides).values({
    customerId: rider.id, driverId: d.id, vehicleId: v.id, pickupAddress: "a", pickupLat: "25.1", pickupLng: "55.1",
    dropoffAddress: "b", dropoffLat: "25.2", dropoffLng: "55.2", status: (opts.status || "completed") as any, estimatedFare: opts.fare, actualFare: opts.fare,
    paymentMethod: (opts.payment || "card") as any, regionCode: "AE", currency: "AED" as any, completedAt: new Date(),
  } as any).returning();
  created.rides.push(r.id);
  return { ride: r, rider, driver: d, vehicle: v };
}

const vehicleWallet = async (id: string) => Number((await db.select({ w: vehicles.walletBalance }).from(vehicles).where(eq(vehicles.id, id)))[0].w);
const userWallet = async (id: string) => Number((await db.select({ w: users.walletBalance }).from(users).where(eq(users.id, id)))[0].w);
const holdFor = (rideId: string, userId: string, amountMinor: number) =>
  placeHold({ userId, purpose: "ride_hold", rideId, amountMinor, currency: "AED", idempotencyKey: `test-hold:${rideId}:${amountMinor}:${Math.random()}`, description: "test" });

before(async () => {
  await initPqc();
  await initSettlement();
  setSettlementHooks(false); // no receipt emails / invoices from tests
  setRiderStripeForTests(fake);
});
beforeEach(() => fake.reset());

after(async () => {
  setRiderStripeForTests(null);
  const rideIds = created.rides;
  if (created.users.length) await db.delete(cardPayments).where(inArray(cardPayments.userId, created.users));
  if (rideIds.length) {
    await db.delete(ledgerEntries).where(inArray(ledgerEntries.rideId, rideIds));
    await db.delete(rideSettlements).where(inArray(rideSettlements.rideId, rideIds));
    await db.delete(platformLedger).where(inArray(platformLedger.rideId, rideIds));
    await db.delete(walletTransactions).where(inArray(walletTransactions.rideId, rideIds));
    await db.delete(payments).where(inArray(payments.rideId, rideIds));
    await db.delete(rides).where(inArray(rides.id, rideIds));
  }
  if (created.users.length) await db.delete(walletTransactions).where(inArray(walletTransactions.userId, created.users));
  if (created.vehicles.length) {
    await db.delete(walletTransactions).where(inArray(walletTransactions.vehicleId, created.vehicles));
    await db.delete(vehicles).where(inArray(vehicles.id, created.vehicles));
  }
  if (created.drivers.length) {
    await db.delete(walletTransactions).where(inArray(walletTransactions.driverId, created.drivers));
    await db.delete(drivers).where(inArray(drivers.id, created.drivers));
  }
  if (created.users.length) {
    await db.delete(sessions).where(inArray(sessions.userId, created.users));
    await db.delete(notifications).where(inArray(notifications.userId, created.users));
    await db.delete(users).where(inArray(users.id, created.users));
  }
});

test("card ride: hold at booking, capture at completion, driver credited once (90%)", async () => {
  const { ride, rider, vehicle } = await mkRide({ fare: "40.00" });
  const hold = await holdFor(ride.id, rider.id, 5000);
  assert.equal(hold.status, "authorized");

  const r1 = await settleRide(ride.id, { source: "test", runHooks: false });
  assert.equal(r1.status, "settled");
  assert.equal(fake.captures, 1);
  assert.equal(fake.pis.get(hold.paymentIntentId).amount_received, 4000, "captured the final fare, not the hold");
  assert.equal(await vehicleWallet(vehicle.id), 36, "driver side gets 90% after the capture");
  assert.equal(await userWallet(rider.id), 0, "rider wallet untouched for a card ride");
  const [pay] = await db.select().from(payments).where(eq(payments.rideId, ride.id));
  assert.equal(pay.method, "card");
  assert.equal(pay.status, "completed");
  assert.equal(pay.stripePaymentId, hold.paymentIntentId);

  const r2 = await settleRide(ride.id, { source: "test-again", runHooks: false });
  assert.equal(r2.status, "already_settled");
  assert.equal(fake.captures, 1, "no second capture");
  assert.equal(await vehicleWallet(vehicle.id), 36);
});

test("duplicate Stripe notices never pay the driver twice", async () => {
  const { ride, rider, vehicle } = await mkRide({ fare: "20.00" });
  const hold = await holdFor(ride.id, rider.id, 2000);
  await settleRide(ride.id, { source: "test", runHooks: false });
  const before = await vehicleWallet(vehicle.id);
  const evt = { type: "payment_intent.succeeded", data: { object: { id: hold.paymentIntentId, amount_received: 2000, metadata: { kind: "ride_hold" } } } };
  await handleRiderStripeEvent(evt);
  await handleRiderStripeEvent(evt);
  assert.equal(await vehicleWallet(vehicle.id), before);
  const settlements = await db.select().from(rideSettlements).where(eq(rideSettlements.rideId, ride.id));
  assert.equal(settlements.length, 1);
});

test("webhook settles a ride whose capture went through but settlement did not run", async () => {
  const { ride, rider, vehicle } = await mkRide({ fare: "30.00" });
  const hold = await holdFor(ride.id, rider.id, 3000);
  // Capture happened at Stripe, then the process stopped before settling.
  await fake.paymentIntents.capture(hold.paymentIntentId, { amount_to_capture: 3000 });
  const out = await handleRiderStripeEvent({ type: "payment_intent.succeeded", data: { object: { id: hold.paymentIntentId, amount_received: 3000, metadata: { kind: "ride_hold" } } } });
  assert.equal(out, "settle:settled");
  assert.equal(await vehicleWallet(vehicle.id), 27);
});

test("declined capture leaves the ride unpaid; rider then pays by wallet", async () => {
  const { ride, rider, vehicle } = await mkRide({ fare: "25.00", wallet: "100.00" });
  const hold = await holdFor(ride.id, rider.id, 2500);
  fake.failCapture = true;
  const r = await settleRide(ride.id, { source: "test", runHooks: false });
  assert.equal(r.status, "payment_pending");
  assert.equal(await vehicleWallet(vehicle.id), 0, "driver not paid for an unpaid card ride");
  const [pend] = await db.select().from(payments).where(eq(payments.rideId, ride.id));
  assert.equal(pend.status, "pending");
  const [row] = await db.select().from(cardPayments).where(eq(cardPayments.paymentIntentId, hold.paymentIntentId));
  assert.equal(row.status, "failed");
  fake.failCapture = false;

  const paid = await payUnpaidRide(rider.id, ride.id, "wallet");
  assert.deepEqual(paid, { paid: true, method: "wallet" });
  assert.equal(await userWallet(rider.id), 75);
  assert.equal(await vehicleWallet(vehicle.id), 22.5);
  const rows = await db.select().from(payments).where(eq(payments.rideId, ride.id));
  assert.equal(rows.length, 1, "the unpaid row became the paid row");
  assert.equal(rows[0].status, "completed");
  await assert.rejects(payUnpaidRide(rider.id, ride.id, "wallet"), (e: any) => e instanceof CardError && e.code === "already_paid");
});

test("payment status: rider and driver see unpaid then paid; strangers see nothing", async () => {
  const { ride, rider, driver } = await mkRide({ fare: "25.00", wallet: "100.00" });
  await holdFor(ride.id, rider.id, 2500);
  fake.failCapture = true;
  await settleRide(ride.id, { source: "test", runHooks: false });
  fake.failCapture = false;

  const stranger = await mkUser("stranger", "0.00", false);
  const app = express();
  app.use(riderCardRouter);
  const server = app.listen(0);
  try {
    const ask = async (userId: string) => {
      const token = `${tag}-${userId}-${Math.random()}`;
      await db.insert(sessions).values({ token, userId, role: "customer", expiresAt: new Date(Date.now() + 60_000) });
      const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}/api/rides/${ride.id}/payment`, { headers: { Authorization: `Bearer ${token}` } });
      return { code: res.status, body: (await res.json()) as any };
    };
    const forRider = await ask(rider.id);
    assert.equal(forRider.body.status, "unpaid");
    assert.equal(forRider.body.amount, 25);
    assert.equal(forRider.body.walletOk, true);
    const forDriver = await ask(driver.userId);
    assert.equal(forDriver.body.status, "unpaid");
    assert.equal(forDriver.body.savedCard, undefined, "the driver never sees the rider's card or wallet");
    assert.equal((await ask(stranger.id)).code, 404);
    await payUnpaidRide(rider.id, ride.id, "wallet");
    assert.equal((await ask(rider.id)).body.status, "paid");
  } finally {
    server.close();
  }
});

test("final fare above the hold is never captured; paying with another card works", async () => {
  const { ride, rider, vehicle } = await mkRide({ fare: "60.00" });
  await holdFor(ride.id, rider.id, 5000);
  const r = await settleRide(ride.id, { source: "test", runHooks: false });
  assert.equal(r.status, "payment_pending");
  assert.equal(fake.captures, 0);
  assert.equal(await vehicleWallet(vehicle.id), 0);

  const paid = await payUnpaidRide(rider.id, ride.id, "card");
  assert.equal(paid.paid, true);
  assert.equal(fake.captures, 1);
  assert.equal(await vehicleWallet(vehicle.id), 54);
  // The old, too-small hold is released.
  const open = await db.select().from(cardPayments).where(sql`${cardPayments.rideId} = ${ride.id} AND ${cardPayments.status} = 'authorized'`);
  assert.equal(open.length, 0);
});

test("another rider cannot pay or tip someone else's ride", async () => {
  const { ride } = await mkRide({ fare: "10.00" });
  const stranger = await mkUser("stranger", "100.00");
  await assert.rejects(payUnpaidRide(stranger.id, ride.id, "wallet"), (e: any) => e instanceof CardError && e.status === 404);
  await assert.rejects(payTip({ riderId: stranger.id, rideId: ride.id, amount: 5 }), (e: any) => e instanceof TipError && e.status === 403);
});

test("cancelled ride: hold is released (directly and by the sweep)", async () => {
  const a = await mkRide({ fare: "15.00", status: "cancelled" });
  const h1 = await holdFor(a.ride.id, a.rider.id, 1500);
  assert.equal(await releaseRideHolds(a.ride.id), 1);
  assert.equal(fake.pis.get(h1.paymentIntentId).status, "canceled");

  const b = await mkRide({ fare: "15.00", status: "cancelled" });
  const h2 = await holdFor(b.ride.id, b.rider.id, 1500);
  await db.update(cardPayments).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(cardPayments.id, h2.id));
  await releaseStaleHolds(500);
  const [row] = await db.select().from(cardPayments).where(eq(cardPayments.id, h2.id));
  assert.equal(row.status, "released");
  assert.equal(fake.pis.get(h2.paymentIntentId).status, "canceled");
});

test("a declined card refuses the hold (booking must not go ahead)", async () => {
  const { ride, rider } = await mkRide({ fare: "15.00", status: "pending" });
  fake.declineNext = true;
  await assert.rejects(holdFor(ride.id, rider.id, 1500), (e: any) => e instanceof CardError && e.code === "card_declined");
  const noCard = await mkUser("nocard", "0.00", false);
  await assert.rejects(holdFor(ride.id, noCard.id, 1500), (e: any) => e instanceof CardError && e.code === "no_card");
});

test("card top-up credits the wallet once, only after Stripe confirms", async () => {
  const u = await mkUser("topper", "5.00");
  const row = await chargeNow({ userId: u.id, purpose: "topup", amountMinor: 5000, currency: "AED", idempotencyKey: `test-topup:${u.id}:1`, description: "t" });
  assert.equal(await userWallet(u.id), 5, "nothing credited before confirmation");
  assert.equal(await creditTopupIfPaid(row.paymentIntentId), "credited");
  assert.equal(await creditTopupIfPaid(row.paymentIntentId), "already");
  const evt = { type: "payment_intent.succeeded", data: { object: { id: row.paymentIntentId, metadata: { kind: "topup" } } } };
  assert.equal(await handleRiderStripeEvent(evt), "already");
  assert.equal(await userWallet(u.id), 55);

  // A payment Stripe has not finished is not credited.
  const row2 = await chargeNow({ userId: u.id, purpose: "topup", amountMinor: 2000, currency: "AED", idempotencyKey: `test-topup:${u.id}:2`, description: "t" });
  fake.pis.get(row2.paymentIntentId).status = "processing";
  assert.equal(await creditTopupIfPaid(row2.paymentIntentId), "processing");
  assert.equal(await userWallet(u.id), 55);

  fake.declineNext = true;
  await assert.rejects(chargeNow({ userId: u.id, purpose: "topup", amountMinor: 1000, currency: "AED", idempotencyKey: `test-topup:${u.id}:3`, description: "t" }));
  assert.equal(await userWallet(u.id), 55);
  // Unknown payments in a webhook are ignored.
  assert.equal(await handleRiderStripeEvent({ type: "payment_intent.succeeded", data: { object: { id: "pi_not_ours" } } }), "unknown_payment");
});

test("wallet tip: rider charged first, driver credited, one tip per ride", async () => {
  const { ride, rider, vehicle } = await mkRide({ fare: "10.00", payment: "cash", wallet: "20.00" });
  const r = await payTip({ riderId: rider.id, rideId: ride.id, amount: 7 });
  assert.equal(r.paidWith, "Wallet");
  assert.equal(await userWallet(rider.id), 13);
  assert.equal(await vehicleWallet(vehicle.id), 7);
  await assert.rejects(payTip({ riderId: rider.id, rideId: ride.id, amount: 3 }), (e: any) => e instanceof TipError && e.code === "already_tipped");
  assert.equal(await userWallet(rider.id), 13);
});

test("wallet tip with too little balance moves no money", async () => {
  const { ride, rider, vehicle } = await mkRide({ fare: "10.00", payment: "cash", wallet: "2.00" });
  await assert.rejects(payTip({ riderId: rider.id, rideId: ride.id, amount: 5 }), (e: any) => e instanceof TipError && e.status === 402);
  assert.equal(await userWallet(rider.id), 2);
  assert.equal(await vehicleWallet(vehicle.id), 0);
  const [rd] = await db.select({ t: rides.tipAmount }).from(rides).where(eq(rides.id, ride.id));
  assert.equal(Number(rd.t), 0);
});

test("card tip: charged to the saved card, then credited; declined card credits nothing", async () => {
  const a = await mkRide({ fare: "10.00", payment: "card" });
  const r = await payTip({ riderId: a.rider.id, rideId: a.ride.id, amount: 5 });
  assert.equal(r.paidWith, "Visa •••• 4242");
  assert.equal(await vehicleWallet(a.vehicle.id), 5);

  const b = await mkRide({ fare: "10.00", payment: "card" });
  fake.declineNext = true;
  await assert.rejects(payTip({ riderId: b.rider.id, rideId: b.ride.id, amount: 5, method: "card" }), (e: any) => e instanceof TipError && e.status === 402);
  assert.equal(await vehicleWallet(b.vehicle.id), 0);
});

test("two 'pay now' taps at the same time take only one card payment", async () => {
  const { ride, rider, vehicle } = await mkRide({ fare: "60.00" });
  await holdFor(ride.id, rider.id, 5000); // too small → ride left unpaid
  assert.equal((await settleRide(ride.id, { source: "test", runHooks: false })).status, "payment_pending");
  const results = await Promise.allSettled([payUnpaidRide(rider.id, ride.id, "card"), payUnpaidRide(rider.id, ride.id, "card")]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
  assert.equal(rejected.reason.code, "already_paid");
  assert.equal(fake.captures, 1, "one capture only");
  const captured = await db.select().from(cardPayments).where(sql`${cardPayments.rideId} = ${ride.id} AND ${cardPayments.status} = 'captured'`);
  assert.equal(captured.length, 1);
  assert.equal(await vehicleWallet(vehicle.id), 54);
});

test("card and wallet 'pay now' at the same time: the rider pays exactly once", async () => {
  const { ride, rider, vehicle } = await mkRide({ fare: "60.00", wallet: "100.00" });
  await holdFor(ride.id, rider.id, 5000);
  assert.equal((await settleRide(ride.id, { source: "test", runHooks: false })).status, "payment_pending");
  await Promise.allSettled([payUnpaidRide(rider.id, ride.id, "card"), payUnpaidRide(rider.id, ride.id, "wallet")]);
  const walletPaid = (await userWallet(rider.id)) === 40 ? 1 : 0;
  const captured = await db.select().from(cardPayments).where(sql`${cardPayments.rideId} = ${ride.id} AND ${cardPayments.status} = 'captured'`);
  assert.equal(walletPaid + captured.length, 1, "either the wallet or the card paid, never both");
  assert.equal(await vehicleWallet(vehicle.id), 54);
  assert.equal((await db.select().from(rideSettlements).where(eq(rideSettlements.rideId, ride.id))).length, 1);
});

test("driver-cancel rematch: the hold follows the new ride and is captured there", async () => {
  const a = await mkRide({ fare: "30.00", status: "cancelled" });
  const hold = await holdFor(a.ride.id, a.rider.id, 3000);
  const [b] = await db.insert(rides).values({
    customerId: a.rider.id, driverId: a.driver.id, vehicleId: a.vehicle.id, pickupAddress: "a", pickupLat: "25.1", pickupLng: "55.1",
    dropoffAddress: "b", dropoffLat: "25.2", dropoffLng: "55.2", status: "completed", estimatedFare: "30.00", actualFare: "30.00",
    paymentMethod: "card", regionCode: "AE", currency: "AED", completedAt: new Date(), rematchFromRideId: a.ride.id,
  } as any).returning();
  created.rides.push(b.id);
  // Settles straight away (no waiting for the sweep).
  assert.equal((await settleRide(b.id, { source: "test", runHooks: false })).status, "settled");
  const [row] = await db.select().from(cardPayments).where(eq(cardPayments.id, hold.id));
  assert.equal(row.rideId, b.id);
  assert.equal(row.status, "captured");
  assert.equal(await moveRideHolds(a.ride.id, b.id), 0, "nothing left on the cancelled ride");
});

test("double-tapped card tip charges the card once", async () => {
  const { ride, rider, vehicle } = await mkRide({ fare: "10.00", payment: "card" });
  const before = fake.n;
  const results = await Promise.allSettled([
    payTip({ riderId: rider.id, rideId: ride.id, amount: 5, method: "card" }),
    payTip({ riderId: rider.id, rideId: ride.id, amount: 5, method: "card" }),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(fake.n - before, 1, "only one card charge was created");
  assert.equal(await vehicleWallet(vehicle.id), 5);
});
