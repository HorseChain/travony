/**
 * The add-ons and discounts on an on-demand fare. Each has a real reason and a plain name:
 * riders actually waiting nearby, the local time at the pickup, or measured traffic delay.
 */
import { sql } from "drizzle-orm";
import { db } from "./db";
import { getTimezoneOffsetMinutesForRegion } from "./regionService";
import type { TrafficReading } from "./liveTraffic";

export interface AddOn { label: string; multiplier: number }

export const DEMAND_RADIUS_KM = 10;
/** Fewer waiting riders than this never raises a price. */
const MIN_WAITING_RIDERS = 3;
const FRI_SAT_WEEKEND = new Set(["SA", "KW", "BH", "QA", "OM", "EG", "BD", "SY"]);
/** The country alone does not say what time it is at the pickup. */
const SEVERAL_TIMEZONES = new Set(["US", "RU", "BR", "MX", "ID", "CA", "AU"]);

/** Riders (not requests, so one person cannot push the price up) still waiting from the last 10 minutes. */
export async function waitingRidersNear(lat: number, lng: number): Promise<number> {
  const dLat = DEMAND_RADIUS_KM / 111;
  const dLng = DEMAND_RADIUS_KM / (111 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
  const r = await db.execute(sql`
    SELECT count(DISTINCT customer_id)::int AS n FROM rides
    WHERE status = 'pending' AND created_at > now() - interval '10 minutes'
      AND estimated_fare > 0 AND id NOT LIKE 'test-%'
      AND customer_id NOT IN (SELECT id FROM users WHERE email = 'review-rider@travony.com')
      AND pickup_lat BETWEEN ${lat - dLat} AND ${lat + dLat}
      AND pickup_lng BETWEEN ${lng - dLng} AND ${lng + dLng}`);
  return Number((r.rows[0] as any)?.n ?? 0);
}

export function demandAddOn(waitingRiders: number, freeDrivers: number): AddOn | null {
  // With no free driver there is nothing to compare with, and a higher price cannot create one.
  if (freeDrivers <= 0) return null;
  const ratio = waitingRiders / freeDrivers;
  if (ratio <= 0.5) return { label: "Drivers are free nearby", multiplier: 0.9 };
  if (waitingRiders < MIN_WAITING_RIDERS || ratio <= 1) return null;
  return { label: "More riders waiting than free drivers", multiplier: ratio <= 1.5 ? 1.1 : ratio <= 2 ? 1.2 : 1.3 };
}

export function clockAddOns(regionCode: string, at: Date = new Date()): AddOn[] {
  const country = regionCode.split("-")[0].toUpperCase();
  const offset = SEVERAL_TIMEZONES.has(country) ? null : getTimezoneOffsetMinutesForRegion(country, at);
  if (offset === null) return [];
  const local = new Date(at.getTime() + offset * 60_000);
  const hour = local.getUTCHours(), weekday = local.getUTCDay();
  const weekend = weekday === 6 || weekday === (FRI_SAT_WEEKEND.has(country) ? 5 : 0);

  const out: AddOn[] = [];
  if (!weekend && hour >= 7 && hour <= 9) out.push({ label: "Morning rush hour (7–10 am)", multiplier: 1.15 });
  else if (!weekend && hour >= 17 && hour <= 19) out.push({ label: "Evening rush hour (5–8 pm)", multiplier: 1.2 });
  else if (hour >= 22 || hour <= 5) out.push({ label: "Late night (10 pm–6 am)", multiplier: 1.1 });
  else if (hour >= 13 && hour <= 15) out.push({ label: "Early afternoon discount (1–4 pm)", multiplier: 0.95 });
  if (weekend) out.push({ label: "Weekend discount", multiplier: 0.95 });
  return out;
}

export function trafficAddOn(traffic: TrafficReading | null): AddOn | null {
  if (!traffic) return null;
  const delay = traffic.minutesNow - traffic.minutesClear;
  const ratio = traffic.minutesNow / traffic.minutesClear;
  if (delay < 3 || ratio < 1.25) return null;
  return { label: `Live traffic delay, about ${Math.round(delay)} min`, multiplier: ratio >= 1.5 ? 1.25 : 1.15 };
}
