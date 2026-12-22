/**
 * Every price add-on needs a real reason. No network: fetch is stubbed.
 * Run: npx tsx --test server/__tests__/price-add-ons.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { clockAddOns, demandAddOn, trafficAddOn } from "../priceAddOns";
import { readTraffic } from "../liveTraffic";

after(() => { setTimeout(() => process.exit(0), 100); });
const labels = (region: string, utc: string) => clockAddOns(region, new Date(utc)).map((a) => `${a.label} ${a.multiplier}`);

test("rush hour follows the clock where the pickup is, not the server's", () => {
  // Tuesday 07:00 UTC is 11:00 in Dubai.
  assert.deepEqual(labels("AE", "2026-12-22T07:00:00Z"), []);
  assert.deepEqual(labels("AE", "2026-12-22T04:00:00Z"), ["Morning rush hour (7–10 am) 1.15"]);
});

test("weekends have no rush hour, and follow the country's weekend", () => {
  // Saturday 08:00 in Dubai.
  assert.deepEqual(labels("AE", "2026-12-26T04:00:00Z"), ["Weekend discount 0.95"]);
  // Friday 08:00 is a weekend in Riyadh and a working day in Dubai.
  assert.deepEqual(labels("SA", "2026-12-25T05:00:00Z"), ["Weekend discount 0.95"]);
  assert.deepEqual(labels("AE", "2026-12-25T04:00:00Z"), ["Morning rush hour (7–10 am) 1.15"]);
  assert.deepEqual(labels("US", "2026-12-22T13:00:00Z"), []);
});

test("demand raises the price only when real riders outnumber real free drivers", () => {
  assert.equal(demandAddOn(0, 0), null);
  assert.equal(demandAddOn(9, 0), null);
  assert.equal(demandAddOn(0, 4)?.multiplier, 0.9);
  assert.equal(demandAddOn(2, 1), null);
  assert.equal(demandAddOn(3, 3), null);
  assert.equal(demandAddOn(4, 2)?.multiplier, 1.2);
  assert.equal(demandAddOn(9, 1)?.multiplier, 1.3);
});

test("traffic is charged only for a measured delay", () => {
  assert.equal(trafficAddOn(null), null);
  assert.equal(trafficAddOn({ minutesNow: 21, minutesClear: 20 }), null);
  assert.equal(trafficAddOn({ minutesNow: 6, minutesClear: 4 }), null);
  assert.equal(trafficAddOn({ minutesNow: 26, minutesClear: 20 })?.multiplier, 1.15);
  assert.equal(trafficAddOn({ minutesNow: 40, minutesClear: 20 })?.multiplier, 1.25);
});

test("one traffic check is shared per route, and a failed check adds nothing", async () => {
  const realFetch = globalThis.fetch, realKey = process.env.GOOGLE_API_KEY;
  process.env.GOOGLE_API_KEY = "test-key";
  let calls = 0;
  try {
    globalThis.fetch = (async () => { calls += 1; return new Response(JSON.stringify({ routes: [{ duration: "1800s", staticDuration: "1200s" }] })); }) as typeof fetch;
    const [a, b] = await Promise.all([readTraffic(1, 1, 2, 2), readTraffic(1, 1, 2, 2)]);
    assert.deepEqual(a, { minutesNow: 30, minutesClear: 20 });
    assert.equal(a, b);
    assert.equal(calls, 1);
    globalThis.fetch = (async () => new Response("no", { status: 403 })) as typeof fetch;
    assert.equal(await readTraffic(3, 3, 4, 4), null);
  } finally {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.GOOGLE_API_KEY; else process.env.GOOGLE_API_KEY = realKey;
  }
});
