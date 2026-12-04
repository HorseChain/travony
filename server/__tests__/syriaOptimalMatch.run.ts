/**
 * Regression coverage for regional pricing in the AI matching quote.
 *
 * Run with: npx tsx server/__tests__/syriaOptimalMatch.run.ts
 */

import { getOptimalRideMatch } from "../aiEngine";
import { detectRegionFromCoordinates, getRegionByCode } from "../regionService";

let failed = 0;

function expect(label: string, actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) {
    console.log(`  \u2713 ${label}`);
  } else {
    failed++;
    console.error(`  \u2717 ${label}`);
    console.error(`      expected: ${JSON.stringify(expected)}`);
    console.error(`      actual: ${JSON.stringify(actual)}`);
  }
}

async function run() {
  console.log("\nSyria optimal match — regional fare-card regression\n");
  const pickupLat = 36.2021;
  const pickupLng = 37.1343;
  const regionCode = detectRegionFromCoordinates(pickupLat, pickupLng);
  const region = await getRegionByCode(regionCode);
  const economy = region?.vehicleTypes.find((vehicle) => vehicle.type === "economy");
  const match = await getOptimalRideMatch(
    pickupLat,
    pickupLng,
    36.211,
    37.16,
    "economy",
    false,
    regionCode,
  );

  expect("Aleppo pickup resolves to Syria", regionCode, "SY");
  expect("matching quote returns SYP", match.pricing.currency, "SYP");
  expect("matching quote exposes the resolved region", match.regionCode, "SY");
  expect("matching quote uses the active economy base fare", match.pricing.baseFare, economy?.baseFare);

  console.log(`\n${failed === 0 ? "4 passed, 0 failed" : `${failed} failed`}\n`);
  if (failed > 0) process.exit(1);
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});