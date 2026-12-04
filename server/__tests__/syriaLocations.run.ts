/**
 * Focused regression coverage for Syria region detection and the shared
 * governorate/place catalog.
 *
 * Run with: npx tsx server/__tests__/syriaLocations.run.ts
 */

import {
  isCoordinateInSyria,
  SYRIA_GOVERNORATES,
  SYRIA_POPULAR_PLACES,
} from "../../shared/syriaLocationData";
import { detectRegionFromCoordinates } from "../regionService";

let passed = 0;
let failed = 0;

function expect(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    passed++;
    console.log(`  \u2713 ${label}`);
  } else {
    failed++;
    console.error(`  \u2717 ${label}`);
    console.error(`      expected: ${JSON.stringify(expected)}`);
    console.error(`      actual  : ${JSON.stringify(actual)}`);
  }
}

console.log("\nSyria locations — region and catalog tests\n");

expect("catalog covers all 14 governorates", SYRIA_GOVERNORATES.length, 14);
expect("Aleppo is the first Syrian rollout priority", SYRIA_GOVERNORATES[0].slug, "aleppo");
expect("governorate slugs are unique", new Set(SYRIA_GOVERNORATES.map((g) => g.slug)).size, 14);
expect("governorate region codes are unique", new Set(SYRIA_GOVERNORATES.map((g) => g.regionCode)).size, 14);

for (const governorate of SYRIA_GOVERNORATES) {
  const places = SYRIA_POPULAR_PLACES.filter((place) => place.governorateSlug === governorate.slug);
  expect(`${governorate.name}: center is inside Syria`, isCoordinateInSyria(governorate.centerLat, governorate.centerLng), true);
  expect(`${governorate.name}: has a gathering point`, places.some((place) => place.type === "custom"), true);
  expect(`${governorate.name}: has shopping or market coverage`, places.some((place) => place.type === "market" || place.type === "mall"), true);
  expect(`${governorate.name}: has a mosque`, places.some((place) => place.type === "mosque"), true);
}

const placeCounts = SYRIA_GOVERNORATES.map((governorate) => ({
  slug: governorate.slug,
  count: SYRIA_POPULAR_PLACES.filter((place) => place.governorateSlug === governorate.slug).length,
}));
const aleppoCount = placeCounts.find((entry) => entry.slug === "aleppo")!.count;
const nextHighestCount = Math.max(...placeCounts.filter((entry) => entry.slug !== "aleppo").map((entry) => entry.count));
expect("Aleppo has the deepest place catalog", aleppoCount > nextHighestCount, true);
expect("Aleppo includes a mall", SYRIA_POPULAR_PLACES.some((place) => place.governorateSlug === "aleppo" && place.type === "mall"), true);
expect("Aleppo includes an airport", SYRIA_POPULAR_PLACES.some((place) => place.governorateSlug === "aleppo" && place.type === "airport"), true);

expect("Aleppo coordinates are inside Syria", isCoordinateInSyria(36.2021, 37.1343), true);
expect("Daraa coordinates are inside Syria", isCoordinateInSyria(32.6189, 36.1021), true);
expect("Hasakah coordinates are inside Syria", isCoordinateInSyria(36.5024, 40.7477), true);
expect("Beirut is not classified as Syria", isCoordinateInSyria(33.8938, 35.5018), false);
expect("Amman is not classified as Syria", isCoordinateInSyria(31.9539, 35.9106), false);

expect("server detects Aleppo as Syria", detectRegionFromCoordinates(36.2021, 37.1343), "SY");
expect("server detects Daraa as Syria", detectRegionFromCoordinates(32.6189, 36.1021), "SY");
expect("server keeps Dubai in the UAE", detectRegionFromCoordinates(25.2048, 55.2708), "AE");

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);