/** City Circle: city pick, presence counting, summary wording, place variety. No network, no writes. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { pickCity, touchPresence, resetPresenceForTests, circleSummary, pickPlaces } from "../cityCircle";

const dubai = { centerLat: "25.2048", centerLng: "55.2708", radiusKm: "60", name: "Dubai" };
const sharjah = { centerLat: "25.3463", centerLng: "55.4209", radiusKm: "25", name: "Sharjah" };

test("a point is placed in the nearest city whose circle covers it, or none", () => {
  assert.equal(pickCity(25.2, 55.27, [sharjah, dubai])?.name, "Dubai");
  assert.equal(pickCity(25.35, 55.42, [dubai, sharjah])?.name, "Sharjah");
  assert.equal(pickCity(51.5, -0.12, [dubai, sharjah]), null);
});

test("presence counts each visitor once and forgets them after 90 seconds", () => {
  resetPresenceForTests();
  const t0 = 1_000_000;
  assert.equal(touchPresence("dubai", "u:a", t0), 1);
  assert.equal(touchPresence("dubai", "u:a", t0 + 5000), 1, "same visitor is not counted twice");
  assert.equal(touchPresence("dubai", "g:b", t0 + 6000), 2);
  assert.equal(touchPresence("sharjah", "g:b", t0 + 6000), 1, "circles are separate");
  assert.equal(touchPresence("dubai", "g:c", t0 + 100_000), 1, "earlier visitors expired");
});

test("the summary only states real numbers and hides the small rider count", () => {
  assert.equal(circleSummary({ hereNow: 1, driversNear: 0, liveCount: 0, riders24h: null }), "You are the first one here right now");
  assert.equal(circleSummary({ hereNow: 3, driversNear: 1, liveCount: 2, riders24h: 12 }), "3 people here right now · 1 driver near you · 2 live · 12 riders booked today");
});

test("suggested places are varied and nearest first", () => {
  const mk = (id: string, type: string, lat: number) => ({ id, name: id, type, typeLabel: type, lat, lng: 55.27 });
  const out = pickPlaces([mk("far-mall", "mall", 25.4), mk("near-mall", "mall", 25.21), mk("mosque", "mosque", 25.3), mk("airport", "airport", 25.25)], 25.2, 55.27, 3);
  assert.deepEqual(out.map((p) => p.id), ["near-mall", "airport", "mosque"]);
  assert.equal(out[0].message, "Take me to near-mall");
});
