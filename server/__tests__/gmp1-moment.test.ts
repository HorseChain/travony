/**
 * GMP-1 Stage 2 tests: arrival moment formula, venue buffers, variance fallback.
 *   npx tsx --test server/__tests__/gmp1-moment.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  percentile, venueBuffer, varianceBuffer, confidenceScore, calculateMoment, planArrivalMoment, ArrivalMomentError,
  MIN_VARIANCE_SAMPLES, WALKING_BUFFER_MIN, VENUE_TYPES,
} from "../arrivalMoment";
import { AGENT_TOOLS } from "../agentGateway";

const DXB = "cc5431d5-ef92-461b-852e-9c9b0ef3d70a"; // Dubai International Airport
const MALL = "8a1ec0e8-af9e-41e2-abea-cde1979b590c"; // Dubai Mall & Downtown
const MOSQUE = "89949000-ca81-40ac-bed0-9cfcbe54d6e9"; // Jumeirah Mosque
const ORIGIN = "25.2048,55.2708";

const price = async () => ({ total: 61.456, currency: "AED" });
const lots = (n: number) => Array.from({ length: n }, (_, i) => 20 + (i % 20)); // 20..39 min

test("percentile is nearest-rank", () => {
  assert.equal(percentile([1, 2, 3, 4, 5], 50), 3);
  assert.equal(percentile([1, 2, 3, 4, 5], 95), 5);
  assert.equal(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95), 95);
  assert.throws(() => percentile([], 50));
});

test("venue buffers: every venue type returns parts that add up", () => {
  for (const v of VENUE_TYPES) {
    const b = venueBuffer({ venue: v, airportTableMinutes: 180 });
    assert.equal(b.parts.reduce((a, p) => a + p.minutes, 0), b.minutes, v);
    assert.ok(b.minutes > 0 && b.basis.length > 10);
  }
  assert.equal(venueBuffer({ venue: "mosque" }).minutes, 20); // wudu 15 + parking 5
  assert.equal(venueBuffer({ venue: "university" }).minutes, 15);
  assert.equal(venueBuffer({ venue: "mall" }).minutes, 10);
  assert.equal(venueBuffer({ venue: "office" }).minutes, 10);
});

test("airport: international vs domestic and baggage drop", () => {
  const intl = venueBuffer({ venue: "airport", flightType: "international", airportTableMinutes: 180 });
  const dom = venueBuffer({ venue: "airport", flightType: "domestic", airportTableMinutes: 180 });
  const domBag = venueBuffer({ venue: "airport", flightType: "domestic", baggage: true, airportTableMinutes: 180 });
  assert.equal(intl.minutes, 180);
  assert.equal(dom.minutes, 120);
  assert.equal(domBag.minutes, 140);
  // floor of 90
  assert.equal(venueBuffer({ venue: "airport", flightType: "domestic", airportTableMinutes: 120 }).minutes, 90);
  // not in table: labelled default
  assert.match(venueBuffer({ venue: "airport" }).basis, /not in Travony's table/);
});

test("variance buffer: real data above the minimum sample, labelled default below it", () => {
  const real = varianceBuffer({ durationsMin: lots(MIN_VARIANCE_SAMPLES), transitMin: 25 });
  assert.equal(real.method, "p95_minus_median");
  assert.equal(real.p95_min, percentile(lots(MIN_VARIANCE_SAMPLES), 95));
  assert.equal(real.minutes, (real.p95_min as number) - (real.median_min as number));

  const few = varianceBuffer({ durationsMin: lots(MIN_VARIANCE_SAMPLES - 1), transitMin: 25 });
  assert.equal(few.method, "default");
  assert.equal(few.minutes, Math.ceil(25 * 0.2));
  assert.match(few.label, /Default, not measured/);
  assert.equal(few.samples, MIN_VARIANCE_SAMPLES - 1);

  const none = varianceBuffer({ durationsMin: [], transitMin: 10 });
  assert.equal(none.method, "default");
  assert.equal(none.minutes, 5, "minimum default is 5 minutes");
});

test("formula arithmetic: pickup = deadline - (transit + venue + walking + variance)", () => {
  const now = new Date("2026-12-21T02:00:00Z");
  const deadline = new Date("2026-12-21T08:00:00Z"); // 12:00 Dubai
  const c = calculateMoment({
    deadline, venue: "mall", distanceKm: 10, tzOffsetMinutes: 240, now, durationsMin: [],
  });
  const p = c.parts;
  const total = p.transit.minutes + p.venue_buffer.minutes + p.walking_buffer.minutes + p.variance_buffer.minutes;
  assert.equal(c.total_buffer_min, total);
  assert.equal(c.recommended_pickup.getTime(), deadline.getTime() - total * 60_000);
  assert.equal(c.latest_safe_pickup.getTime(), deadline.getTime() - (total - p.variance_buffer.minutes) * 60_000);
  assert.ok(c.latest_safe_pickup > c.recommended_pickup);
  assert.equal(p.walking_buffer.minutes, WALKING_BUFFER_MIN.mall);
  assert.ok(c.formula.includes(`${total} min`));
  assert.equal(p.transit.minutes, p.transit.base_eta_min + p.transit.traffic_extra_min);
});

test("mosque: the calculated prayer time replaces the deadline", () => {
  const now = new Date("2026-12-21T01:00:00Z");
  const prayerAt = new Date("2026-12-21T08:15:00Z");
  const c = calculateMoment({
    deadline: new Date("2026-12-21T12:00:00Z"), venue: "mosque", distanceKm: 6, tzOffsetMinutes: 240, now,
    durationsMin: [], prayer: { name: "dhuhr", at: prayerAt },
  });
  assert.equal(c.effective_deadline.getTime(), prayerAt.getTime());
  assert.equal(c.recommended_pickup.getTime(), prayerAt.getTime() - c.total_buffer_min * 60_000);
  assert.equal(c.parts.venue_buffer.parts.map((x) => x.label).join(","), "Wudu,Parking");
});

test("confidence score is computed from its inputs and stays between 0 and 1", () => {
  const high = confidenceScore({ varianceSamples: 100, entityKnown: true, leadMinutes: 600, rushHour: false });
  const low = confidenceScore({ varianceSamples: 0, entityKnown: false, leadMinutes: 10, rushHour: true });
  assert.equal(high.score, 1);
  assert.ok(low.score < 0.3 && low.score >= 0);
  const w = Object.values(high.inputs).reduce((a, i) => a + i.weight, 0);
  assert.equal(Math.round(w * 100) / 100, 1);
  const sum = Object.values(low.inputs).reduce((a, i) => a + i.value * i.weight, 0);
  assert.equal(Math.round(sum * 100) / 100, low.score);
});

test("planArrivalMoment: airport plan from a real hub, local currency, no USDT", async () => {
  const now = new Date("2026-12-21T02:00:00Z");
  const plan = await planArrivalMoment({
    destination_entity_id: DXB, deadline_iso8601: "2026-12-21T14:00:00+04:00", origin_lat_lng: ORIGIN,
    buffer_profile: { venue_type: "airport", flight_type: "international", baggage: true },
  }, { now, durations: async () => [], price });
  assert.equal(plan.destination.venue_type, "airport");
  assert.equal(plan.destination.airport_code, "DXB");
  assert.equal(plan.parts.venue_buffer.minutes, 200); // 180 table + 20 baggage
  assert.equal(plan.parts.variance_buffer.method, "default");
  assert.equal(plan.locked_fare.currency, "AED");
  assert.equal(plan.locked_fare.amount, 61.46);
  assert.ok(!JSON.stringify(plan).toLowerCase().includes("usdt"));
  assert.ok(typeof plan.confidence_score === "number");
  assert.ok(plan.confidence_inputs.variance_data);
  assert.ok(new Date(plan.recommended_pickup) < new Date(plan.latest_safe_pickup));
  assert.ok(plan.not_used.length === 2);
  assert.equal((plan as any)._internal.currency, "AED");
});

test("planArrivalMoment: enough real trips switches the variance buffer to data", async () => {
  const now = new Date("2026-12-21T02:00:00Z");
  const plan = await planArrivalMoment({
    destination_entity_id: MALL, deadline_iso8601: "2026-12-21T12:00:00+04:00", origin_lat_lng: { lat: 25.2048, lng: 55.2708 }, buffer_profile: "mall",
  }, { now, durations: async () => lots(40), price });
  assert.equal(plan.parts.variance_buffer.method, "p95_minus_median");
  assert.equal(plan.parts.variance_buffer.samples, 40);
});

test("planArrivalMoment: mosque with a prayer uses the calculated time", async () => {
  const now = new Date("2026-12-21T01:00:00Z");
  const day = (d: string, h: number, m: number) => new Date(`${d}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00+04:00`);
  const times = { fajr: day("2026-12-21", 5, 40), dhuhr: day("2026-12-21", 12, 13), asr: day("2026-12-21", 15, 10), maghrib: day("2026-12-21", 17, 8), isha: day("2026-12-21", 18, 38) };
  const plan: any = await planArrivalMoment({
    destination_entity_id: MOSQUE, deadline_iso8601: "2026-12-21T13:00:00+04:00", origin_lat_lng: ORIGIN, buffer_profile: { venue_type: "mosque", prayer: "dhuhr" },
  }, { now, durations: async () => [], price, prayerTimes: async () => [{ dayKey: "2026-12-21", times, isFriday: false, tzOffsetMinutes: 240 } as any] });
  assert.equal(plan.prayer.name, "dhuhr");
  assert.equal(plan.effective_deadline_iso8601, times.dhuhr.toISOString());
  assert.equal(plan.parts.venue_buffer.minutes, 20);
  assert.equal(new Date(plan.recommended_pickup).getTime(), times.dhuhr.getTime() - plan.total_buffer_min * 60_000);
});

test("planArrivalMoment: bad input and impossible timing are rejected with clear codes", async () => {
  const now = new Date("2026-12-21T02:00:00Z");
  const base = { destination_entity_id: MALL, deadline_iso8601: "2026-12-21T12:00:00+04:00", origin_lat_lng: ORIGIN, buffer_profile: "mall" };
  const deps = { now, durations: async () => [], price };
  const code = async (r: any) => planArrivalMoment(r, deps).then(() => "ok", (e) => (e instanceof ArrivalMomentError ? e.code : "other:" + e.message));
  assert.equal(await code({ ...base, destination_entity_id: "" }), "DESTINATION_REQUIRED");
  assert.equal(await code({ ...base, destination_entity_id: "not-a-uuid" }), "UNKNOWN_ENTITY");
  assert.equal(await code({ ...base, deadline_iso8601: "soon" }), "INVALID_DEADLINE");
  assert.equal(await code({ ...base, origin_lat_lng: "abc" }), "INVALID_ORIGIN");
  assert.equal(await code({ ...base, deadline_iso8601: "2026-12-21T02:15:00Z" }), "TOO_SOON");
  assert.equal(await code({ ...base, deadline_iso8601: "2027-02-01T06:10:00Z" }), "TOO_FAR_AHEAD");
});

test("the tool is in the MCP list with the new fields and keeps the old ones", () => {
  const t = AGENT_TOOLS.find((x) => x.name === "schedule_arrival_moment") as any;
  assert.ok(t);
  for (const f of ["destination_entity_id", "deadline_iso8601", "origin_lat_lng", "buffer_profile"]) assert.ok(t.inputSchema.properties[f], f);
  for (const f of ["pickup", "destination", "arriveAtUtc", "riderPhone", "idempotencyKey"]) assert.ok(t.inputSchema.properties[f], f);
  assert.equal(t.scope, "arrivals:write");
});
