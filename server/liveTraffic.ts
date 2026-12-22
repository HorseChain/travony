/**
 * Live traffic for the traffic add-on, from Google's Routes API. When it cannot be read
 * (no key, an error, or over the daily limit) the answer is null and no traffic charge is added.
 */
export interface TrafficReading { minutesNow: number; minutesClear: number }

const CACHE_MS = 5 * 60_000;
const FAILURE_CACHE_MS = 60_000;
const TIMEOUT_MS = 2_500;
// 160 a day stays inside Google's 5,000 free traffic-aware routes a month.
const DEFAULT_DAILY_LIMIT = 160;

const cache = new Map<string, { until: number; reading: Promise<TrafficReading | null> }>();
let day = "";
let used = 0;

async function ask(fromLat: number, fromLng: number, toLat: number, toLng: number): Promise<TrafficReading | null> {
  const key = process.env.GOOGLE_API_KEY;
  if (!key) return null;
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day) { day = today; used = 0; }
  if (used >= Number(process.env.TRAFFIC_CHECKS_PER_DAY || DEFAULT_DAILY_LIMIT)) return null;
  used += 1;

  const point = (latitude: number, longitude: number) => ({ location: { latLng: { latitude, longitude } } });
  try {
    const res = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": "routes.duration,routes.staticDuration" },
      body: JSON.stringify({ origin: point(fromLat, fromLng), destination: point(toLat, toLng), travelMode: "DRIVE", routingPreference: "TRAFFIC_AWARE" }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Routes API answered ${res.status}`);
    const route = ((await res.json()) as any)?.routes?.[0];
    const now = parseFloat(route?.duration), clear = parseFloat(route?.staticDuration); // "1277s"
    return now > 0 && clear > 0 ? { minutesNow: now / 60, minutesClear: clear / 60 } : null;
  } catch (e: any) {
    console.warn("[traffic] live traffic unavailable:", e?.message || e);
    return null;
  }
}

/** Shared for 5 minutes per route, so a quote and the booking that follows see the same traffic. */
export function readTraffic(fromLat: number, fromLng: number, toLat: number, toLng: number): Promise<TrafficReading | null> {
  const id = [fromLat, fromLng, toLat, toLng].map((n) => n.toFixed(3)).join(",");
  const hit = cache.get(id);
  if (hit && hit.until > Date.now()) return hit.reading;
  if (cache.size >= 500) cache.clear();
  const entry = { until: Date.now() + CACHE_MS, reading: ask(fromLat, fromLng, toLat, toLng) };
  cache.set(id, entry);
  void entry.reading.then((r) => { if (!r) entry.until = Date.now() + FAILURE_CACHE_MS; });
  return entry.reading;
}
