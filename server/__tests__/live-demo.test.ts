/**
 * /try must only report what is real. Uses a spot in the open sea off the UAE plus
 * rows made and removed by the test.
 * Run: npx tsx --test server/__tests__/live-demo.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { seatStreams } from "@shared/schema";
import { readPoint, describeFare, demoPrice, driversNow, sharedCarsNow, requestsLastWeek } from "../liveDemo";

const from = { lat: 25.6, lng: 54.2 }, to = { lat: 25.7, lng: 54.3 };
const made: string[] = [];
after(async () => {
  for (const id of made) await db.delete(seatStreams).where(eq(seatStreams.id, id));
  setTimeout(() => process.exit(0), 100);
});

async function car(isSimulated: boolean, updatedAt = new Date()) {
  const [row] = await db.insert(seatStreams).values({
    isSimulated, availableSeats: 2, currentLat: String(from.lat), currentLng: String(from.lng),
    destLat: String(to.lat), destLng: String(to.lng), polyline: [[from.lat, from.lng], [to.lat, to.lng]], h3Corridor: [], updatedAt,
  }).returning();
  made.push(row.id);
}

test("coordinates must be present and in range", () => {
  assert.deepEqual(readPoint({ fromLat: "25.1", fromLng: "55.2" }, "from"), { lat: 25.1, lng: 55.2 });
  assert.equal(readPoint({ fromLat: "", fromLng: "55.2" }, "from"), null);
  assert.equal(readPoint({ fromLat: "95", fromLng: "55.2" }, "from"), null);
});

test("each add-on is listed by name, and a minimum-fare top-up is not called an add-on", () => {
  const base = { baseFare: 10, distanceCharge: 50, timeCharge: 40, addOns: [{ label: "Evening rush hour (5–8 pm)", percent: 20 }], addOnPercent: 20 };
  const lines = describeFare({ ...base, total: 120 }, 20, "AED");
  assert.ok(lines.includes("Evening rush hour (5–8 pm): +20%"));
  assert.ok(!lines.join(" ").includes("minimum fare"));
  assert.ok(describeFare({ ...base, total: 140 }, 20, "AED").join(" ").includes("minimum fare"));
});

test("price splits add up to the fare; trips that make no sense are refused", async () => {
  const p = await demoPrice(from, to);
  assert.equal(p.available, true);
  if (!p.available) return;
  const c = p.cheapest;
  assert.equal(Math.round((c.driverReceives + c.travonyKeeps) * 100), Math.round(c.fare * 100));
  assert.equal((await demoPrice(from, from)).available, false);
  assert.equal((await demoPrice(from, { lat: 29.3, lng: 47.9 })).available, false);
});

test("nothing there is reported as zero, and demo or stale cars are never counted", async () => {
  assert.deepEqual(await driversNow(from), { online: 0, vehicleChecked: 0 });
  assert.equal(await requestsLastWeek(from), null);
  await car(true);
  await car(false, new Date(Date.now() - 10 * 60_000));
  process.env.ENABLE_FEATURES = [process.env.ENABLE_FEATURES, "seatSlicing"].filter(Boolean).join(",");
  assert.deepEqual(await sharedCarsNow(from, to), { cars: 0, seats: 0 });
  await car(false);
  assert.deepEqual(await sharedCarsNow(from, to), { cars: 1, seats: 2 });
});
