/**
 * Multi-stop rides: stop validation, server-side route pricing, and the
 * booking card carrying the stops. Runs against the dev database.
 *
 *   npx tsx --test server/__tests__/multi-stop.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { users } from "@shared/schema";
import { parseStops, priceRoute, MAX_EXTRA_STOPS } from "../multiStop";
import { buildBookingCard } from "../assistantRoutes";

const A = { address: "Dubai Marina", lat: 25.0805, lng: 55.1403 };
const B = { address: "Mall of the Emirates", lat: 25.1181, lng: 55.2004 };
const C = { address: "Dubai Mall", lat: 25.1972, lng: 55.2744 };
const D = { address: "DXB Airport", lat: 25.2532, lng: 55.3657 };

const madeUsers: string[] = [];
after(async () => {
  for (const id of madeUsers) await db.delete(users).where(eq(users.id, id));
});

test("parseStops keeps valid points, drops junk, caps the count", () => {
  assert.deepEqual(parseStops(undefined), []);
  assert.deepEqual(parseStops("not json"), []);
  assert.deepEqual(parseStops([{ address: "", lat: 1, lng: 1 }, { address: "x", lat: "a", lng: 1 }, { address: "y", lat: 99, lng: 1 }]), []);
  const many = Array.from({ length: 8 }, (_, i) => ({ address: `Stop ${i}`, lat: 25 + i / 100, lng: 55 }));
  assert.equal(parseStops(many).length, MAX_EXTRA_STOPS);
  assert.equal(parseStops(JSON.stringify([B]))[0].address, B.address);
});

test("a trip with stops costs more than the direct trip but less than separate rides", async () => {
  const direct = await priceRoute([A, D], "economy", "AE");
  const withStops = await priceRoute([A, B, C, D], "economy", "AE");
  const separate =
    (await priceRoute([A, B], "economy", "AE")).fare +
    (await priceRoute([B, C], "economy", "AE")).fare +
    (await priceRoute([C, D], "economy", "AE")).fare;
  assert.equal(withStops.legs, 3);
  assert.ok(withStops.fare >= direct.fare, "stops never make the trip cheaper than direct");
  assert.ok(withStops.fare < separate, "one base fare per trip, not per leg");
  assert.ok(Math.abs(withStops.platformFee + withStops.driverEarnings - withStops.fare) < 0.02);
});

test("booking card carries ordered stops and the server-priced fare", async () => {
  const [u] = await db.insert(users).values({ email: `ms${Date.now()}@stops.test`, name: "Stops Test" } as any).returning();
  madeUsers.push(u.id);
  const card = await buildBookingCard(u.id, A, D, [B, C]);
  assert.equal(card.stops.length, 2);
  assert.equal(card.dropoff.address, D.address);
  assert.equal((card.confirmPayload as any).stops.length, 2);
  const plain = await buildBookingCard(u.id, A, D);
  assert.equal(plain.stops.length, 0);
  assert.equal((plain.confirmPayload as any).stops, undefined);
  assert.ok(card.fare >= plain.fare);
});
