/**
 * GMP-1 web layer tests: public trip check, whole-trip tariff in minor units, variance_source,
 * the chat's arrival-moment endpoints, rider receipts, and the zero-jargon rule for rider-facing text.
 *   ENABLE_FEATURES=onTimeArrivals npx tsx --test server/__tests__/gmp1-web.test.ts
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import express from "express";
import type { AddressInfo } from "net";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db";
import {
  users, drivers, vehicles, rides, rideSettlements, ledgerEntries, payments, walletTransactions, platformLedger, sessions,
  tripEvents, tripRejectedTransitions, complianceAttestations, fareGuardianDecisions, scheduledArrivals, hubs,
} from "@shared/schema";
import { evaluateZoneRules } from "../zoneCompliance";
import { varianceBuffer, MIN_VARIANCE_SAMPLES } from "../arrivalMoment";
import {
  detectRegionFromCoordinates,
  detectRegionFromCoordinatesWithFallback,
  getTimezoneOffsetMinutesForRegion,
} from "../regionService";
import { getRideReceipt, getVerifiedTrips } from "../riderReceipts";
import { syncTripState } from "../tripKernel";
import { settleRide, initSettlement } from "../settlement";
import { initPqc } from "../pqcSigner";
import { haversineKm } from "../gmpCommon";

const tag = `gw${Date.now()}`;
let n = 0;
const made = { users: [] as string[], drivers: [] as string[], vehicles: [] as string[], rides: [] as string[], sessions: [] as string[] };
let server: any, base = "";

async function mkUser(label: string) {
  const [u] = await db.insert(users).values({ email: `${tag}-${label}-${++n}@gmp1.test`, name: `${tag} ${label}`, phone: `+9715${String(Date.now()).slice(-7)}${n}` } as any).returning();
  made.users.push(u.id);
  return u;
}
async function settledRide() {
  const rider = await mkUser("rider"), du = await mkUser("driver");
  const [d] = await db.insert(drivers).values({ userId: du.id, status: "approved" } as any).returning();
  made.drivers.push(d.id);
  const [v] = await db.insert(vehicles).values({ driverId: d.id, make: "T", model: "T", plateNumber: `${tag}-${n}`, type: "economy" } as any).returning();
  made.vehicles.push(v.id);
  const [r] = await db.insert(rides).values({
    customerId: rider.id, driverId: d.id, vehicleId: v.id, pickupAddress: "a", pickupLat: "25.1", pickupLng: "55.1",
    dropoffAddress: "Dubai Marina, Dubai", dropoffLat: "25.2", dropoffLng: "55.2", status: "completed", estimatedFare: "100.00", actualFare: "100.00",
    distance: haversineKm(25.1, 55.1, 25.2, 55.2).toFixed(2), paymentMethod: "cash", regionCode: "AE", currency: "AED", completedAt: new Date(),
  } as any).returning();
  made.rides.push(r.id);
  const res = await settleRide(r.id, { source: "test", runHooks: false });
  assert.equal(res.status, "settled");
  for (let i = 0; i < 8; i++) { const st = await syncTripState(r.id); if (st.state === "SETTLED_FINAL") break; await new Promise((x) => setTimeout(x, 400)); }
  return { ride: r, rider };
}

before(async () => {
  await initPqc(); await initSettlement();
  const { merkleRouter } = await import("../merkleBatches");
  const { momentRouter } = await import("../momentPlanner");
  const app = express();
  app.set("trust proxy", true);
  app.use(express.json());
  app.use(merkleRouter); app.use(momentRouter);
  await new Promise<void>((r) => { server = app.listen(0, () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.close();
  const ids = made.rides;
  if (ids.length) {
    await db.delete(fareGuardianDecisions).where(inArray(fareGuardianDecisions.tripId, ids));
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
  for (const t of made.sessions) await db.delete(sessions).where(eq(sessions.token, t));
  if (made.users.length) await db.delete(scheduledArrivals).where(inArray(scheduledArrivals.userId, made.users));
  if (made.vehicles.length) await db.delete(vehicles).where(inArray(vehicles.id, made.vehicles));
  if (made.drivers.length) await db.delete(drivers).where(inArray(drivers.id, made.drivers));
  if (made.users.length) await db.delete(users).where(inArray(users.id, made.users));
});

// ---------------------------------------------------------------------------
test("zone tariff in minor units: min_tariff <= fare <= max_tariff", () => {
  const zone = { id: "z", name: "Z", permitRequired: false, minFarePerKm: null, maxFarePerKm: null, currency: "AED", insuranceRequired: false, minTariffMinor: 2000, maxTariffMinor: 8000 };
  const f = { fareMinor: 5000, currency: "AED", distanceKm: 10, driverId: "d", hasPermit: true, insurance: null };
  assert.ok(evaluateZoneRules(zone, f).pass);
  assert.ok(evaluateZoneRules(zone, { ...f, fareMinor: 2000 }).pass, "exactly the minimum passes");
  assert.ok(evaluateZoneRules(zone, { ...f, fareMinor: 8000 }).pass, "exactly the maximum passes");
  const low = evaluateZoneRules(zone, { ...f, fareMinor: 1999 });
  assert.ok(!low.pass); assert.match(low.reasons.join(" "), /below the zone minimum tariff/);
  const high = evaluateZoneRules(zone, { ...f, fareMinor: 8001 });
  assert.ok(!high.pass); assert.match(high.reasons.join(" "), /above the zone maximum tariff/);
  assert.ok(!evaluateZoneRules(zone, { ...f, currency: "SAR" }).pass, "currency mismatch cannot be checked");
  assert.ok(evaluateZoneRules({ ...zone, minTariffMinor: null, maxTariffMinor: null }, { ...f, fareMinor: 1 }).pass, "no tariff, nothing to check");
});

test("variance buffer says where it came from", () => {
  const few = varianceBuffer({ durationsMin: [10, 12, 15], transitMin: 20 });
  assert.equal(few.source, "default_fallback");
  const many = varianceBuffer({ durationsMin: Array.from({ length: MIN_VARIANCE_SAMPLES }, (_, i) => 20 + i), transitMin: 20 });
  assert.equal(many.source, "empirical_p95");
  assert.equal(many.method, "p95_minus_median");
});

// ---------------------------------------------------------------------------
test("public trip check: chain, ledger entry and Merkle status, with no money or identity", async () => {
  const { ride } = await settledRide();
  const r = await fetch(`${base}/api/v1/verify/trip/${ride.id}`);
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.equal(body.chain.valid, true, JSON.stringify(body.chain));
  assert.equal(body.chain.head_state, "SETTLED_FINAL");
  assert.ok(body.ledger.seq > 0 && /^[0-9a-f]{64}$/.test(body.ledger.entry_hash));
  assert.equal(typeof body.merkle.batched, "boolean");
  const text = JSON.stringify(body);
  assert.ok(!/gross|driver_minor|customer|email|phone/i.test(text), "nothing private in the public answer");
  assert.equal((await fetch(`${base}/v1/verify/trip/${ride.id}`)).status, 200, "also served at /v1");
  assert.equal((await fetch(`${base}/api/v1/verify/trip/not-a-uuid`)).status, 400);
  assert.equal((await fetch(`${base}/api/v1/verify/trip/00000000-0000-4000-8000-000000000000`)).status, 404);
});

test("rider receipt: exact split from the settlement row, and the verified-trips list", async () => {
  const { ride, rider } = await settledRide();
  const rc = await getRideReceipt(ride.id);
  assert.deepEqual(rc, { currency: "AED", grossAmount: "100.00", driverAmount: "90.00", driverPercent: 90, refundAmount: null, paidWith: "Cash" });
  const trips = await getVerifiedTrips(rider.id);
  assert.equal(trips.length, 1);
  assert.equal(trips[0].record.intact, true);
  assert.equal(trips[0].receipt.driverPercent, 90);
  // a Fare Guardian refund shows up on the receipt
  await db.insert(fareGuardianDecisions).values({ tripId: ride.id, decision: "refund_delta", refundMinor: 3333, currency: "AED", inputs: {}, reasons: {} } as any);
  assert.equal((await getRideReceipt(ride.id))!.refundAmount, "33.33");
  assert.equal(await getRideReceipt("00000000-0000-4000-8000-000000000000"), null);
});

// ---------------------------------------------------------------------------
async function anyHub(type: string) {
  const rows = await db.select().from(hubs).where(eq(hubs.type, type as any));
  return rows.find((h) => h.status === "active");
}

test("chat arrival endpoints: places, plan with all four parts, sign-in needed to lock, quote mismatch, lock", async () => {
  const places: any = await (await fetch(`${base}/api/moment/places?type=airport`)).json();
  assert.ok(places.places.length > 0, "airport hubs exist");
  assert.ok(places.places.every((p: any) => p.type === "airport" && p.id && p.name));
  const hub = await anyHub("airport");
  assert.ok(hub);
  const body = {
    destinationId: hub!.id, deadline: new Date(Date.now() + 8 * 3600_000).toISOString(),
    origin: { lat: Number(hub!.lat) + 0.12, lng: Number(hub!.lng) + 0.05, address: "Current location" },
    profile: { flight_type: "international", baggage: true },
  };
  const post = (p: string, b: any, token?: string) => fetch(base + p, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.9", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(b),
  });
  const pr = await post("/api/moment/arrival-plan", body);
  assert.equal(pr.status, 200, await pr.clone().text());
  const plan: any = await pr.json();
  for (const k of ["transit", "venue_buffer", "walking_buffer", "variance_buffer"]) assert.equal(typeof plan.parts[k].minutes, "number", k);
  assert.ok(["empirical_p95", "default_fallback"].includes(plan.variance_source));
  assert.ok(Date.parse(plan.recommended_pickup) < Date.parse(plan.latest_safe_pickup));
  assert.ok(plan.locked_fare.amount > 0 && plan.locked_fare.currency);
  assert.equal(plan._internal, undefined, "internal fields are not exposed");

  assert.equal((await post("/api/moment/arrival-book", { ...body, quotedFare: plan.locked_fare.amount })).status, 401, "guests must sign in to lock");

  const rider = await mkUser("web");
  const token = `${tag}-tok`;
  const { storage } = await import("../storage");
  await storage.createSession(token, rider.id, "customer", new Date(Date.now() + 3600_000)); made.sessions.push(token);
  const stale = await post("/api/moment/arrival-book", { ...body, quotedFare: plan.locked_fare.amount + 5 }, token);
  assert.equal(stale.status, 409);
  const staleBody: any = await stale.json();
  assert.equal(staleBody.code, "quote_changed");
  assert.equal(staleBody.plan.locked_fare.amount, plan.locked_fare.amount, "the 409 carries the current price so the card can update itself");

  const ok = await post("/api/moment/arrival-book", { ...body, quotedFare: plan.locked_fare.amount }, token);
  assert.equal(ok.status, 201, await ok.clone().text());
  const rows = await db.select().from(scheduledArrivals).where(eq(scheduledArrivals.userId, rider.id));
  assert.equal(rows.length, 1);
  assert.equal(parseFloat(rows[0].lockedFare!), plan.locked_fare.amount);
  assert.equal(rows[0].hubId, hub!.id);
});

// ---------------------------------------------------------------------------
// Zero-jargon rule for what riders see on the web chat (compile-time/test-time check)
// ---------------------------------------------------------------------------
const FORBIDDEN = /\b(blockchain|polygon|crypto|usdt|hash|merkle|zk-proof|smart contract|gas fee|wallet address|web3|token|depin|ledger node|api|latency|h3)\b/i;
const html = fs.readFileSync(path.resolve(process.cwd(), "server/templates/chat-home.html"), "utf-8");

test("chat page: no forbidden words in anything a rider can read", () => {
  const script = (html.match(/<script>([\s\S]*?)<\/script>/) || [])[1] || "";
  const style = (html.match(/<style>([\s\S]*?)<\/style>/) || [])[1] || "";
  const markup = html.replace(/<script>[\s\S]*?<\/script>/g, "").replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<!--[\s\S]*?-->/g, "");
  const visible = markup.replace(/<[^>]+>/g, " ");
  const attrs = Array.from(markup.matchAll(/\b(?:placeholder|aria-label|title|alt|content)="([^"]*)"/g)).map((m) => m[1]);
  const hits: string[] = [];
  for (const t of [visible, ...attrs]) { const m = t.match(FORBIDDEN); if (m) hits.push(m[0]); }
  // text in script: sentences and labels (a space, or a capital first letter), not identifiers or paths
  const literals = Array.from(script.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)).map((m) => m[1]).filter((t) => t.length > 2 && (/\s/.test(t) || /^[A-Z]/.test(t)) && !/^(Bearer|Content-Type|Authorization|Escape|Delete chat)/.test(t));
  for (const t of literals) { const m = t.match(FORBIDDEN); if (m) hits.push(`${m[0]} in "${t}"`); }
  assert.deepEqual(hits, [], `forbidden words found: ${hits.join("; ")}`);
  assert.ok(style.length > 0 && literals.length > 50, "the check really read the page text");
});

test("chat page: the first screen has the heading, the placeholder, the Book a ride card, the explore deck and calm motion", () => {
  assert.match(html, /<h1 id="greet">Where to\?<\/h1>/);
  assert.ok(html.includes('placeholder="Where to, or when do you need to arrive?"'));
  assert.match(html, /<button class="bookcard" id="bookCard"[\s\S]*?<b>Book a ride<\/b>/);
  assert.ok(html.includes('id="xcards"'), "explore cards container");
  const chips = Array.from(html.matchAll(/<button type="button" data-act="[a-z]+">([^<]+)<\/button>/g)).map((m) => m[1]);
  assert.deepEqual(chips, ["Airport run", "Prayer ride", "Arrive on time"]);
  assert.ok(!html.includes('class="pill"'), "the four starter boxes are gone");
  for (const label of ["+ New chat", "Recent", ">Live<", "Drive with us", "Verified trips"]) assert.ok(html.replace("＋", "+").includes(label), label);
  assert.ok(html.includes("cubic-bezier(0.22, 1, 0.36, 1)"));
  assert.ok(!/@keyframes\s+(?:pulse|pulse2|micpulse)/.test(html), "no pulsing alerts");
  assert.ok(!/@keyframes bob \{[^}]*translate/.test(html), "no bouncing dots");
  assert.ok(!/setInterval\([^)]*countdown|ticking/i.test(html), "no ticking countdown");
});

test("chat page: card wording from the spec", () => {
  for (const s of ["Lock This Pickup & Price", "See timing breakdown", "Confirm Ride", "Licensed & Insured Trip", "View Trip Verification", "Verified Receipt • "]) assert.ok(html.includes(s), s);
  assert.ok(html.includes("we automatically refunded"));
});

test("worldwide coordinate detection covers all configured countries and falls back to USD (US), not AED", () => {
  const cases: Array<[string, number, number, string, boolean]> = [
    ["Dubai", 25.2048, 55.2708, "AE", true],
    ["London", 51.5074, -0.1278, "GB", true],
    ["New York", 40.7128, -74.006, "US", true],
    ["Paris", 48.8566, 2.3522, "FR", true],
    ["Berlin", 52.52, 13.405, "DE", true],
    ["Tokyo", 35.6762, 139.6503, "JP", true],
    ["Cairo", 30.0444, 31.2357, "EG", true],
    ["Istanbul", 41.0082, 28.9784, "TR", true],
    ["Lagos", 6.5244, 3.3792, "NG", true],
    ["Nairobi", -1.2921, 36.8219, "KE", true],
    ["Johannesburg", -26.2041, 28.0473, "ZA", true],
    ["Mumbai", 19.076, 72.8777, "IN", true],
    ["Lahore", 31.5204, 74.3587, "PK", true],
    ["Dhaka", 23.8103, 90.4125, "BD", true],
    ["Jakarta", -6.2088, 106.8456, "ID", true],
    ["Bangkok", 13.7563, 100.5018, "TH", true],
    ["Ho Chi Minh City", 10.8231, 106.6297, "VN", true],
    ["Manila", 14.5995, 120.9842, "PH", true],
    ["Beijing", 39.9042, 116.4074, "CN", true],
    ["Moscow", 55.7558, 37.6173, "RU", true],
    ["Mexico City", 19.4326, -99.1332, "MX", true],
    ["Sao Paulo", -23.5505, -46.6333, "BR", true],
    ["Damascus", 33.5138, 36.2765, "SY", true],
    ["Sydney (unconfigured)", -33.8688, 151.2093, "US", false],
    ["Auckland (unconfigured)", -36.8485, 174.7633, "US", false],
    ["Lima (unconfigured)", -12.0464, -77.0428, "US", false],
  ];
  for (const [city, lat, lng, expectedCode, expectedConfigured] of cases) {
    const got = detectRegionFromCoordinatesWithFallback(lat, lng);
    assert.equal(got.regionCode, expectedCode, `${city}: expected ${expectedCode}, got ${got.regionCode}`);
    assert.equal(got.isConfiguredRegion, expectedConfigured, `${city}: configured flag`);
    assert.equal(detectRegionFromCoordinates(lat, lng), expectedCode);
  }
  assert.equal(getTimezoneOffsetMinutesForRegion("AE", new Date("2026-12-21T12:00:00Z")), 240);
  assert.equal(getTimezoneOffsetMinutesForRegion("IN", new Date("2026-12-21T12:00:00Z")), 330);
  assert.equal(getTimezoneOffsetMinutesForRegion("JP", new Date("2026-12-21T12:00:00Z")), 540);
  assert.equal(getTimezoneOffsetMinutesForRegion("GB", new Date("2026-12-21T12:00:00Z")), 0);
  assert.equal(getTimezoneOffsetMinutesForRegion("GB", new Date("2026-07-01T12:00:00Z")), 60);
});

test("worldwide arrival plan and booking: London Heathrow (GBP) and Sydney (international USD fallback)", async () => {
  const post = (p: string, b: any, token?: string) => fetch(base + p, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.44", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(b),
  });
  const deadline = new Date(Date.now() + 8 * 3600_000).toISOString();

  // 1) Configured international country: London -> Heathrow (GBP, no hub UUID needed)
  const londonBody = {
    destination: { name: "London Heathrow Airport", lat: 51.47, lng: -0.4543, venue_type: "airport" },
    deadline,
    origin: { lat: 51.5074, lng: -0.1278, address: "Westminster, London" },
    tzOffsetMinutes: 0,
    profile: { flight_type: "international", baggage: true },
  };
  const lr = await post("/api/moment/arrival-plan", londonBody);
  assert.equal(lr.status, 200, await lr.clone().text());
  const lPlan: any = await lr.json();
  assert.equal(lPlan.region_code, "GB");
  assert.equal(lPlan.is_configured_region, true);
  assert.equal(lPlan.locked_fare.currency, "GBP");
  assert.equal(lPlan.destination.entity_id, null);
  assert.equal(lPlan.destination.source, "worldwide");
  assert.ok(["drivers_active", "no_local_drivers_yet"].includes(lPlan.availability.status));

  // Book the worldwide London destination for a signed-in rider
  const rider = await mkUser("intl");
  const token = `${tag}-intl-tok`;
  const { storage } = await import("../storage");
  await storage.createSession(token, rider.id, "customer", new Date(Date.now() + 3600_000)); made.sessions.push(token);
  const bad = await post("/api/moment/arrival-book", { ...londonBody, quotedFare: lPlan.locked_fare.amount + 2 }, token);
  assert.equal(bad.status, 409);
  const booked = await post("/api/moment/arrival-book", { ...londonBody, quotedFare: lPlan.locked_fare.amount }, token);
  assert.equal(booked.status, 201, await booked.clone().text());
  const rows = await db.select().from(scheduledArrivals).where(eq(scheduledArrivals.userId, rider.id));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].hubId, null);
  assert.equal(rows[0].lockedCurrency, "GBP");

  // 2) Unconfigured country: Sydney -> Sydney Airport (USD fallback, solar/caller timezone offset != 0)
  const sydneyBody = {
    destination: { name: "Sydney Kingsford Smith Airport", lat: -33.9399, lng: 151.1753, venue_type: "airport" },
    deadline,
    origin: { lat: -33.8568, lng: 151.2153, address: "Circular Quay, Sydney" },
    profile: { flight_type: "international", baggage: false },
  };
  const sr = await post("/api/moment/arrival-plan", sydneyBody);
  assert.equal(sr.status, 200, await sr.clone().text());
  const sPlan: any = await sr.json();
  assert.equal(sPlan.region_code, "US");
  assert.equal(sPlan.is_configured_region, false);
  assert.equal(sPlan.locked_fare.currency, "USD");
  assert.equal(sPlan.tz_offset_minutes, 600, "uses longitude timezone approximation when browser offset is omitted outside configured countries");
});

test("chat page: auto-location boot, conversational dynamic arrival_plan card (no multi-field form), and mobile composer wrap", () => {
  assert.ok(html.includes("autoLocate();"), "runs auto-location on page load");
  assert.ok(html.includes("/api/moment/reverse-geocode"), "reverse-geocodes auto-detected GPS");
  assert.ok(html.includes('case "arrival_plan"'), "renders dynamic arrival_plan interactive card right in chat");
  assert.ok(!html.includes("function momentForm("), "does not dump a multi-field form into the chat");
  assert.ok(html.includes("@media (max-width: 520px)"), "stacks composer buttons on narrow phones so placeholder is not clipped");
});

// ---------------------------------------------------------------------------
// CW-1 design system on the web chat
// ---------------------------------------------------------------------------
test("CW-1: 48px targets, one 52px primary, 14px radius, stacked actions", () => {
  const style = (html.match(/<style>([\s\S]*?)<\/style>/) || [])[1] || "";
  assert.match(style, /\.btn\.p \{[^}]*min-height:52px/);
  assert.match(style, /\.btn \{[^}]*min-height:48px[^}]*border-radius:14px/);
  assert.match(style, /\.actions \{[^}]*flex-direction:column;[^}]*gap:12px/);
  assert.match(style, /\.send \{ width:48px; height:48px/);
  assert.match(style, /\.icon \{ width:48px; height:48px/);
  assert.match(style, /\.bookcard \{[^}]*min-height:72px/);
  assert.match(style, /\.xc \{[^}]*min-height:60px/);
  assert.match(style, /\.moments button \{[^}]*min-height:48px/);
  assert.match(style, /--cw-fill:#111111/);
  assert.match(style, /--cw-fill:#ffffff/);
});

test("CW-1: six button states", () => {
  const style = (html.match(/<style>([\s\S]*?)<\/style>/) || [])[1] || "";
  assert.match(style, /@media \(hover:hover\) and \(pointer:fine\)/, "hover only on pointer devices");
  assert.ok(style.includes("scale(.985)"), "pressed");
  assert.ok(style.includes(":focus-visible"), "focus ring");
  assert.match(style, /\.btn\.loading/);
  assert.match(style, /\.btn:disabled \{ opacity:\.38/);
  assert.ok(html.includes("Securing your ride...") && html.includes("Updating fare..."));
  assert.ok(html.includes('setAttribute("aria-busy", "true")'));
});

test("CW-1: logical properties only, so right-to-left pages mirror", () => {
  const style = (html.match(/<style>([\s\S]*?)<\/style>/) || [])[1] || "";
  const physical = style.match(/(?:^|[;{\s])(?:margin|padding|border)-(?:left|right)\s*:|text-align:\s*(?:left|right)|(?:^|[;{\s])(?:left|right)\s*:/gm);
  assert.deepEqual(physical, null, `physical side properties found: ${physical}`);
  assert.ok(html.includes('document.documentElement.dir = "rtl"'));
});

test("CW-1: money uses Intl.NumberFormat", () => {
  assert.ok(html.includes("Intl.NumberFormat"));
  assert.ok(!html.includes('(c || "") + " " + Number(n).toFixed(2)'));
});
