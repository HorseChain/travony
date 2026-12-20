/**
 * "Name the Moment" planner tests: backward planning, locked flat fare,
 * quote-must-match booking, and the forwarded-text parser.
 * Runs against the dev database, cleans up every row, and never calls
 * createBrainRide / notifyOnlineDriversOfNewRide.
 *
 *   npx tsx --test server/__tests__/moment-planner.test.ts
 */
process.env.ENABLE_FEATURES = "onTimeArrivals";

import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "net";
import { eq, like } from "drizzle-orm";
import { db } from "../db";
import { users, scheduledArrivals, sessions } from "@shared/schema";

let server: any;
let base = "";
const phone = `+97150${String(Date.now()).slice(-7)}`;
const digits = phone.replace(/\D/g, "");

before(async () => {
  const { momentRouter } = await import("../momentPlanner");
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  app.use(momentRouter);
  await new Promise<void>((r) => { server = app.listen(0, () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  const email = `ontime_${digits}@web.travony`;
  const [u] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
  if (u) {
    await db.delete(scheduledArrivals).where(eq(scheduledArrivals.userId, u.id));
    await db.delete(users).where(eq(users.id, u.id));
  }
  await new Promise<void>((r) => server.close(() => r()));
  process.exit(0);
});

const post = (p: string, body: any) =>
  fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

const PICKUP = { lat: 25.2048, lng: 55.2708, address: "Downtown Dubai" };
const DEST = { lat: 25.1972, lng: 55.2744, address: "The Dubai Mall, Dubai" };
const inHours = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();

test("planTimes works backwards: flight lead by airport, then drive + traffic + safety", async () => {
  const { planTimes, trafficFactor, AIRPORTS } = await import("../momentPlanner");
  const departure = new Date("2027-03-10T10:00:00Z"); // Wednesday 14:00 in UTC+4 (off-peak)
  const t = planTimes({ kind: "flight", momentAt: departure, airportCode: "DXB", distanceKm: 20, tzOffsetMinutes: 240 });
  assert.equal(t.leadMin, AIRPORTS.DXB.minutes);
  assert.equal(t.doorAt.getTime(), departure.getTime() - 180 * 60_000);
  assert.equal(t.trafficFactor, 1);
  assert.equal(t.bufferMinutes, t.trafficExtraMin + t.safetyMin);
  assert.equal(t.pickupAt.getTime(), t.doorAt.getTime() - (t.etaMin + t.bufferMinutes) * 60_000);
  assert.ok(t.safetyMin >= 10, "flights get a bigger safety floor");

  // Rush hour on a weekday adds time; weekend does not.
  const rush = new Date("2027-03-10T03:30:00Z"); // Wednesday 07:30 local
  assert.equal(trafficFactor(rush, 240, 5), 1.15);
  assert.equal(trafficFactor(rush, 240, 15), 1.25);
  const sat = new Date("2027-03-13T03:30:00Z"); // Saturday 07:30 local
  assert.equal(trafficFactor(sat, 240, 15), 1);
});

test("planTimes: prayer keeps the wudu buffer, lecture and hotel their own leads", async () => {
  const { planTimes, LEAD_MINUTES } = await import("../momentPlanner");
  const at = new Date("2027-03-10T10:00:00Z");
  assert.equal(planTimes({ kind: "prayer", momentAt: at, distanceKm: 3, tzOffsetMinutes: 240 }).leadMin, LEAD_MINUTES.prayer);
  assert.equal(planTimes({ kind: "lecture", momentAt: at, distanceKm: 3, tzOffsetMinutes: 240 }).leadMin, LEAD_MINUTES.lecture);
  assert.equal(planTimes({ kind: "hotel", momentAt: at, distanceKm: 3, tzOffsetMinutes: 240 }).leadMin, LEAD_MINUTES.hotel);
});

test("plan returns a locked flat fare that does not vary with the call", async () => {
  const body = { kind: "mall", momentAt: inHours(5), pickup: PICKUP, dest: DEST, tzOffsetMinutes: 240 };
  const a = await (await post("/api/moment/plan", body)).json();
  const b = await (await post("/api/moment/plan", body)).json();
  assert.ok(a.fare > 0, JSON.stringify(a));
  assert.equal(a.fare, b.fare);
  assert.equal(a.currency, "AED");
  assert.ok(new Date(a.pickupAt) < new Date(a.doorAt));
  assert.ok(new Date(a.dispatchAt) < new Date(a.pickupAt));

  const { calculateOptimalPrice } = await import("../aiEngine");
  const flat = await calculateOptimalPrice(PICKUP.lat, PICKUP.lng, DEST.lat, DEST.lng, "economy", "AE", { flat: true });
  assert.equal(flat.demandMultiplier, 1);
  assert.equal(flat.timeOfDayMultiplier, 1);
  assert.equal(flat.trafficMultiplier, 1);
  assert.equal(a.fare, Math.round(flat.total * 100) / 100);
});

test("plan rejects a pickup that is already too late, and a fare typed by the client is ignored", async () => {
  const soon = await post("/api/moment/plan", { kind: "mall", momentAt: new Date(Date.now() + 5 * 60_000).toISOString(), pickup: PICKUP, dest: DEST });
  assert.equal(soon.status, 400);
  const sneaky = await (await post("/api/moment/plan", { kind: "mall", momentAt: inHours(5), pickup: PICKUP, dest: DEST, fare: 0.01, quotedFare: 0.01 })).json();
  assert.ok(sneaky.fare > 1);
});

test("book requires the quoted fare to match, then stores the locked fare", async () => {
  const body = { kind: "hotel", momentAt: inHours(6), pickup: PICKUP, dest: DEST, tzOffsetMinutes: 240, name: "Moment Tester", phone };
  const plan = await (await post("/api/moment/plan", body)).json();

  const wrong = await post("/api/moment/book", { ...body, quotedFare: plan.fare + 5 });
  assert.equal(wrong.status, 409);
  assert.equal((await wrong.json()).code, "quote_changed");

  const missing = await post("/api/moment/book", { ...body });
  assert.equal(missing.status, 409);

  const ok = await post("/api/moment/book", { ...body, quotedFare: plan.fare });
  assert.equal(ok.status, 201, await ok.clone().text());
  const j = await ok.json();
  const [row] = await db.select().from(scheduledArrivals).where(eq(scheduledArrivals.id, j.bookingId)).limit(1);
  assert.equal(parseFloat(row.lockedFare!), plan.fare);
  assert.equal(row.lockedCurrency, "AED");
  assert.equal(row.momentKind, "hotel");
  assert.equal(row.bufferMinutes, plan.bufferMinutes);
  assert.equal(row.arriveAtUtc!.toISOString(), plan.doorAt);
  assert.equal(row.mode, "once");
});

test("book needs a name and a valid phone", async () => {
  const body = { kind: "hotel", momentAt: inHours(6), pickup: PICKUP, dest: DEST, quotedFare: 10 };
  assert.equal((await post("/api/moment/book", { ...body, phone })).status, 400);
  assert.equal((await post("/api/moment/book", { ...body, name: "X", phone: "123" })).status, 400);
});

test("parser: calendar invite, flight confirmation, hotel booking, junk", async () => {
  const { parseForwardedText } = await import("../momentPlanner");

  const ics = parseForwardedText("BEGIN:VEVENT\nSUMMARY:Physics lecture\nDTSTART:20270310T090000Z\nLOCATION:Block B\\, Heriot-Watt University Dubai\nEND:VEVENT");
  assert.equal(ics.source, "calendar");
  assert.equal(ics.kind, "lecture");
  assert.equal(ics.localDate, "2027-03-10");
  assert.equal(ics.momentAtUtc, "2027-03-10T09:00:00.000Z");
  assert.match(ics.destinationText || "", /Heriot-Watt/);

  const flight = parseForwardedText("Your itinerary\nFlight EK 202\nDXB → LHR\nDeparture: 12 Mar 2027 14:35\nTotal paid AED 5,000.00");
  assert.equal(flight.kind, "flight");
  assert.equal(flight.airportCode, "DXB");
  assert.equal(flight.localTime, "14:35");
  assert.equal(flight.localDate, "2027-03-12");
  assert.ok(!("fare" in flight) && !JSON.stringify(flight).includes("5,000"), "pasted prices never reach the draft");

  const hotel = parseForwardedText("Booking confirmation\nAtlantis Hotel\nCheck-in: 2027-03-12 3:00 PM\nReservation 8841");
  assert.equal(hotel.kind, "hotel");
  assert.equal(hotel.localTime, "15:00");
  assert.equal(hotel.localDate, "2027-03-12");
  assert.match(hotel.destinationText || "", /Atlantis/);

  const junk = parseForwardedText("see you soon, thanks!");
  assert.equal(junk.source, "none");
});

test("parse endpoint always asks for confirmation and never returns a fare", async () => {
  const r = await post("/api/moment/parse", { text: "Flight EK 202\nDXB → LHR\nDeparture: 12 Mar 2027 14:35\nTotal AED 99999" });
  const j = await r.json();
  assert.equal(r.status, 200);
  assert.equal(j.needsConfirmation, true);
  assert.equal(j.fare, null);
  assert.ok(!JSON.stringify(j.draft).includes("99999"));
});

test("localToUtcIso converts wall-clock time with the rider's offset", async () => {
  const { localToUtcIso } = await import("../momentPlanner");
  assert.equal(localToUtcIso("2027-03-10", "19:00", 240), "2027-03-10T15:00:00.000Z");
  assert.equal(localToUtcIso("2027-03-10", "00:30", -300), "2027-03-10T05:30:00.000Z");
  assert.equal(localToUtcIso("bad", "19:00", 0), null);
});

test("status lists airports and only tested voice languages", async () => {
  const s = await (await fetch(base + "/api/moment/status")).json();
  assert.equal(s.schedulingEnabled, true);
  assert.ok(s.airports.some((a: any) => a.code === "DXB" && a.minutes === 180));
  assert.ok(Array.isArray(s.voice.testedLanguages));
});

test("signed-in app riders book under their own account, with no name or phone", async () => {
  const { storage } = await import("../storage");
  const email = `momenttest_${Date.now()}@app.test`;
  const [u] = await db.insert(users).values({ email, name: "App Rider", walletBalance: "0.00" } as any).returning();
  const token = `momenttest-${Date.now()}`;
  await storage.createSession(token, u.id, "customer", new Date(Date.now() + 3600_000));
  try {
    const body = { kind: "mall", momentAt: inHours(8), pickup: PICKUP, dest: DEST, tzOffsetMinutes: 240 };
    const plan = await (await post("/api/moment/plan", body)).json();
    const r = await fetch(base + "/api/moment/book", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Forwarded-For": "203.0.113.77" },
      body: JSON.stringify({ ...body, quotedFare: plan.fare }),
    });
    assert.equal(r.status, 201, await r.clone().text());
    const rows = await db.select().from(scheduledArrivals).where(eq(scheduledArrivals.userId, u.id));
    assert.equal(rows.length, 1);
    assert.equal(parseFloat(rows[0].lockedFare!), plan.fare);
    // A wrong quote is still refused for signed-in riders.
    const bad = await fetch(base + "/api/moment/book", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Forwarded-For": "203.0.113.77" },
      body: JSON.stringify({ ...body, quotedFare: plan.fare + 1 }),
    });
    assert.equal(bad.status, 409);
  } finally {
    await db.delete(scheduledArrivals).where(eq(scheduledArrivals.userId, u.id));
    await db.delete(sessions).where(eq(sessions.token, token));
    await db.delete(users).where(eq(users.id, u.id));
  }
});
