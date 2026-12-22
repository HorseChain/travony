/**
 * Server-side feature switches.
 *
 * The apps already hide these long-tail features (client/constants/features.ts).
 * Here the matching server routes (coffee, EV, name-your-fare) and the background
 * dispatch engines (prayer rides, on-time arrivals) stay OFF by default so there
 * is less to run, secure and maintain. The prayer/on-time read endpoints stay
 * mounted because the landing page calls them. Nothing is deleted: set the
 * ENABLE_FEATURES environment variable to a comma-separated list (for example
 * ENABLE_FEATURES=coffee,ev) and restart to turn any of them back on.
 *
 * "hrs" turns on the in-app HRS economy (balances, live earnings, ride rewards,
 * deposits into the wallet, withdrawals). It is separate from "crypto" (USDT).
 *
 * "seatSlicing" turns on the real-time seat-slicing engine (riders board vehicles
 * that are already moving), its simulator, worker and /api/seat routes.
 *
 * "crypto" covers every token / on-chain behavior: Polygon ride recording, USDT
 * and HRS payment choices, USDT withdrawals. Off by default — Travony settles
 * only in fiat / local currency against real completed rides.
 */
export const SWITCHABLE_FEATURES = [
  "coffee",
  "ev",
  "prayerRides",
  "onTimeArrivals",
  "nameYourFare",
  "crypto",
  "hrs",
  "seatSlicing",
] as const;

export type ServerFeature = (typeof SWITCHABLE_FEATURES)[number];

const enabled = new Set(
  (process.env.ENABLE_FEATURES || "")
    .split(",")
    .map((s: string) => s.trim())
    .filter(Boolean),
);

export function serverFeatureEnabled(feature: ServerFeature): boolean {
  return enabled.has(feature);
}

/** True only when crypto/on-chain behavior has been explicitly switched back on. */
export function cryptoEnabled(): boolean {
  return enabled.has("crypto");
}

/** True when the in-app HRS economy has been switched on (ENABLE_FEATURES=hrs). */
export function hrsEnabled(): boolean {
  return enabled.has("hrs");
}
