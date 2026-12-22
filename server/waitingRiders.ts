/**
 * The driver side of /try: real ride requests waiting near the driver right now.
 * Before a driver proves their number they see no name, phone or address: only how far
 * the pickup is (from a point rounded to about 1 km), the trip length and their pay.
 * Taking one goes through the normal signed accept page, so the usual checks apply.
 */
import { createHmac, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";
import { calculateDistanceKm } from "./bookingBrain";
import { buildRideAcceptToken } from "./onboardingAgent";

const RADIUS_KM = 25;
const REF_SECRET = process.env.SESSION_SECRET || randomBytes(32).toString("hex");
const rideRef = (rideId: string) => createHmac("sha256", REF_SECRET).update(`try-ride:${rideId}`).digest("hex").slice(0, 24);

/** Every request a driver could take right now (same 20 minute life as stale-ride expiry). */
async function openRequests() {
  const r = await db.execute(sql`
    SELECT r.id, r.customer_id, r.pickup_lat, r.pickup_lng, r.distance, r.currency,
           COALESCE(r.locked_driver_payout, r.driver_earnings) AS pay,
           GREATEST(0, EXTRACT(EPOCH FROM (now() - r.created_at)) / 60)::int AS waited
    FROM rides r JOIN users c ON c.id = r.customer_id
    WHERE r.status = 'pending'
      AND r.created_at > now() - interval '20 minutes'
      AND r.scheduled_at IS NULL
      AND r.payment_status IS DISTINCT FROM 'awaiting_payment'
      AND COALESCE(r.is_safe_driver, false) = false
      AND COALESCE(r.estimated_fare, 0) > 0
      AND (r.target_driver_id IS NULL OR r.target_expires_at < now())
      AND (r.offer_expires_at IS NULL OR r.offer_expires_at > now())
      AND r.id NOT LIKE 'test-%'
      AND c.email IS DISTINCT FROM 'review-rider@travony.com'
      AND COALESCE(c.name, '') NOT ILIKE '%test%'
      AND COALESCE(c.name, '') NOT ILIKE 'demo%'
    ORDER BY r.created_at`);
  return r.rows as any[];
}

const toOneKm = (v: unknown) => Math.round(Number(v) * 100) / 100;

export async function waitingRiders(at: { lat: number; lng: number }) {
  return (await openRequests())
    .map((r) => ({ r, awayKm: calculateDistanceKm(at.lat, at.lng, toOneKm(r.pickup_lat), toOneKm(r.pickup_lng)) }))
    .filter((x) => x.awayKm <= RADIUS_KM)
    .sort((a, b) => a.awayKm - b.awayKm)
    .slice(0, 20)
    .map(({ r, awayKm }) => ({
      ref: rideRef(r.id),
      awayKm: Math.max(1, Math.round(awayKm)),
      tripKm: r.distance == null ? null : Math.round(Number(r.distance) * 10) / 10,
      driverReceives: r.pay == null ? null : Number(r.pay),
      currency: r.currency || "AED",
      waitedMin: Number(r.waited),
    }));
}

export type TakeResult = { url: string } | { code: "DRIVER_SIGNUP" | "GONE"; message: string };

/** Turns a listed request into the signed accept page for this signed-in driver. */
export async function takeRequest(userId: string, ref: string): Promise<TakeResult> {
  const driver = await storage.getDriverByUserId(userId);
  const hasCar = driver ? (await storage.getDriverVehicles(driver.id)).some((v: any) => v.isActive) : false;
  if (!driver || driver.status !== "approved" || !hasCar) {
    return { code: "DRIVER_SIGNUP", message: "This number has no driver account with a car yet. Finish driver sign-up, then take the pickup." };
  }
  const ride = (await openRequests()).find((r) => rideRef(r.id) === ref && r.customer_id !== userId);
  if (!ride) return { code: "GONE", message: "That request is no longer waiting." };
  return { url: `/go/a/${buildRideAcceptToken(ride.id, driver.id)}` };
}
