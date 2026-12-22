/**
 * /try confirm step: waiting riders for drivers, and booking at the price shown (cash or card).
 * Uses a spot in the open sea off the UAE; Stripe is a local fake. Removes every row it makes.
 * Run: npx tsx --test server/__tests__/live-demo-confirm.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { users, drivers, vehicles, rides, sessions, cardPayments, notifications } from "@shared/schema";
import { storage } from "../storage";
import { setRiderStripeForTests } from "../riderCard";
import { rideLinkRouter } from "../rideLinkRoutes";
import { waitingRiders, takeRequest } from "../waitingRiders";

const from = { lat: 25.6, lng: 54.2, address: "Sea pickup" }, to = { lat: 25.7, lng: 54.3, address: "Sea drop-off" };
const tag = `try${Date.now()}`;
const made = { users: [] as string[], drivers: [] as string[], vehicles: [] as string[] };

const holds: number[] = [];
setRiderStripeForTests({
  paymentIntents: {
    create: async (p: any) => { holds.push(p.amount); return { id: `pi_${tag}_${holds.length}`, status: "requires_capture" }; },
    cancel: async () => ({}),
    retrieve: async () => ({ status: "canceled" }),
  },
} as any);

async function person(extra: Record<string, unknown> = {}) {
  const [u] = await db.insert(users).values({ email: `${tag}-${made.users.length}@try.local`, name: "Sea Rider", ...extra } as any).returning();
  made.users.push(u.id);
  return u;
}

after(async () => {
  const mine = made.users.length ? await db.select({ id: rides.id }).from(rides).where(inArray(rides.customerId, made.users)) : [];
  for (const r of mine) {
    await db.delete(cardPayments).where(eq(cardPayments.rideId, r.id));
    await db.delete(rides).where(eq(rides.id, r.id)).catch(async () => {
      await db.update(rides).set({ status: "cancelled" }).where(eq(rides.id, r.id));
    });
  }
  for (const id of made.vehicles) await db.delete(vehicles).where(eq(vehicles.id, id));
  for (const id of made.drivers) await db.delete(drivers).where(eq(drivers.id, id));
  for (const id of made.users) {
    await db.delete(sessions).where(eq(sessions.userId, id));
    await db.delete(notifications).where(eq(notifications.userId, id));
    await db.delete(users).where(eq(users.id, id)).catch(() => undefined);
  }
  setTimeout(() => process.exit(0), 100);
});

async function book(userId: string, body: Record<string, unknown>) {
  const token = `${tag}-${userId}-${Math.random()}`;
  await storage.createSession(token, userId, "customer", new Date(Date.now() + 60_000));
  const app = express();
  app.use(express.json(), rideLinkRouter);
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}/api/ridelink/book`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ pickup: from, dropoff: to, vehicleType: "economy", ...body }),
    });
    return { status: res.status, d: (await res.json()) as any };
  } finally { server.close(); }
}

const ridesOf = (id: string) => db.select().from(rides).where(eq(rides.customerId, id));

test("a different price is never booked silently", async () => {
  const rider = await person();
  const r = await book(rider.id, { paymentMethod: "cash", expectedFare: 1 });
  assert.equal(r.status, 409);
  assert.equal(r.d.code, "FARE_CHANGED");
  assert.equal((await ridesOf(rider.id)).length, 0);
});

test("card without a saved card books nothing; with one, the fare is held first", async () => {
  const none = await person();
  const refused = await book(none.id, { paymentMethod: "card" });
  assert.equal(refused.d.code, "no_card");
  assert.equal((await ridesOf(none.id)).length, 0);

  const rider = await person({ stripeCustomerId: `cus_${tag}`, cardPaymentMethodId: `pm_${tag}`, cardBrand: "visa", cardLast4: "4242" });
  const ok = await book(rider.id, { paymentMethod: "card" });
  assert.equal(ok.status, 200);
  assert.equal(ok.d.paymentMethod, "card");
  const [hold] = await db.select().from(cardPayments).where(eq(cardPayments.rideId, ok.d.rideId));
  assert.equal(hold.status, "authorized");
  assert.equal(hold.amountMinor, Math.round(ok.d.fare * 100));
});

test("drivers see waiting riders without identity, and only a driver with a car can take one", async () => {
  const rider = await person();
  const booked = await book(rider.id, { paymentMethod: "cash" });
  const [row] = await ridesOf(rider.id);
  const before = await waitingRiders(from);
  assert.ok(before.length >= 1);
  assert.deepEqual(Object.keys(before[0]).sort(), ["awayKm", "currency", "driverReceives", "ref", "tripKm", "waitedMin"]);
  assert.ok(!JSON.stringify(before).includes(row.id));

  const stranger = await person();
  assert.equal((await takeRequest(stranger.id, before[0].ref) as any).code, "DRIVER_SIGNUP");

  const du = await person({ role: "driver" });
  const [d] = await db.insert(drivers).values({ userId: du.id, status: "approved" } as any).returning();
  made.drivers.push(d.id);
  const [v] = await db.insert(vehicles).values({ driverId: d.id, make: "T", model: "T", plateNumber: tag, type: "economy", isActive: true } as any).returning();
  made.vehicles.push(v.id);
  assert.equal((await takeRequest(du.id, "nothing") as any).code, "GONE");
  const results = await Promise.all(before.map((x) => takeRequest(du.id, x.ref)));
  assert.ok(results.every((x: any) => x.url.startsWith("/go/a/")));

  await db.update(rides).set({ createdAt: new Date(Date.now() - 30 * 60_000) }).where(eq(rides.id, booked.d.rideId));
  assert.equal((await waitingRiders(from)).length, before.length - 1);
});
