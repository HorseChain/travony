/**
 * /try: a demo that runs on the visitor's own trip with real data only.
 *
 * Rules (see design-system/docs/AGENTS.md):
 *  - the price is the same calculation booking uses (bookingBrain.getQuote);
 *  - only real, currently connected drivers and real shared cars are counted, never demo ones;
 *  - nothing found is answered as zero, not filled in;
 *  - ride-request counts under 5 are hidden so no one can be singled out;
 *  - checking stores nothing and moves no money; confirming a ride books through /api/ridelink/book.
 */
import { Router, type Request, type Response } from "express";
import path from "node:path";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { db } from "./db";
import { seatStreams, users, vehicles } from "@shared/schema";
import { storage } from "./storage";
import * as brain from "./bookingBrain";
import { calculateOptimalPrice } from "./aiEngine";
import { computeSplit } from "./settlement";
import { detectRegionFromCoordinatesWithFallback } from "./regionService";
import { serverFeatureEnabled } from "./featureFlags";
import { REAL_STREAM_FRESH_MS } from "./seatSlicing";
import { bumpWindow, callerIp } from "./scheduledArrivals";
import { famousPlaces } from "./famousPlaces";
import { takeRequest, waitingRiders } from "./waitingRiders";
import { requireLinkAuth } from "./rideLinkRoutes";

export const liveDemoRouter = Router();

const DRIVER_RADIUS_KM = 25;
const SEAT_PICKUP_KM = 20;
const SEAT_DEST_KM = 3;
export const MAX_TRIP_KM = 300;
export const MIN_REQUESTS_SHOWN = 5;

export interface Point { lat: number; lng: number }

export function readPoint(query: Record<string, unknown>, prefix: string): Point | null {
  const rawLat = query[`${prefix}Lat`], rawLng = query[`${prefix}Lng`];
  if (typeof rawLat !== "string" || typeof rawLng !== "string" || !rawLat || !rawLng) return null;
  const lat = Number(rawLat), lng = Number(rawLng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

const money = (minor: number) => Math.round(minor) / 100;

const signed = (percent: number) => `${percent > 0 ? "+" : ""}${percent}%`;

/** The parts behind a fare, in plain words, each add-on by its own name. */
export function describeFare(
  b: { baseFare: number; distanceCharge: number; timeCharge: number; addOns: { label: string; percent: number }[]; addOnPercent: number; total: number },
  distanceKm: number,
  currency: string,
) {
  const lines = [
    `Base fare: ${currency} ${b.baseFare.toFixed(2)}`,
    `Distance (${distanceKm.toFixed(1)} km, straight line): ${currency} ${b.distanceCharge.toFixed(2)}`,
    `Time (estimated): ${currency} ${b.timeCharge.toFixed(2)}`,
    ...b.addOns.map((a) => `${a.label}: ${signed(a.percent)}`),
  ];
  const subtotal = b.baseFare + b.distanceCharge + b.timeCharge;
  if (b.total > subtotal * (1 + b.addOnPercent / 100) + 0.05) lines.push("The minimum fare applies to this trip.");
  return lines;
}

export async function demoPrice(from: Point, to: Point) {
  const straightKm = brain.calculateDistanceKm(from.lat, from.lng, to.lat, to.lng);
  if (straightKm < 0.2) return { available: false as const, reason: "The two places are too close together for a ride." };
  if (straightKm > MAX_TRIP_KM) return { available: false as const, reason: "That is too far for a city ride." };
  if (!detectRegionFromCoordinatesWithFallback(from.lat, from.lng).isConfiguredRegion) {
    return { available: false as const, reason: "Travony has not set prices for this area yet." };
  }

  const quote = await brain.getQuote(from, to);
  const cheapest = quote.estimates[0];
  if (!cheapest) return { available: false as const, reason: "There is no fare card for this area yet." };

  // The parts behind the cheapest fare, described as what the engine really does.
  const breakdown = await calculateOptimalPrice(from.lat, from.lng, to.lat, to.lng, cheapest.type, quote.regionCode);
  const matches = Math.abs(breakdown.total - cheapest.fare) < 0.005;

  const split = computeSplit(Math.round(cheapest.fare * 100), quote.feePercent, false);
  return {
    available: true as const,
    currency: quote.currency,
    distanceKm: Math.round(quote.distanceKm * 10) / 10,
    durationMin: quote.durationMin,
    options: quote.estimates.map((e) => ({ label: e.label, fare: e.fare })),
    cheapest: {
      type: cheapest.type,
      label: cheapest.label,
      fare: cheapest.fare,
      lines: matches ? describeFare(breakdown, quote.distanceKm, quote.currency) : [],
      parts: matches ? [
        { label: "Base", amount: breakdown.baseFare },
        { label: "Distance", amount: breakdown.distanceCharge },
        { label: "Time", amount: breakdown.timeCharge },
      ] : [],
      addOns: matches ? breakdown.addOns : [],
      addOnPercent: matches ? breakdown.addOnPercent : null,
      trafficChecked: breakdown.trafficChecked,
      driverReceives: money(split.driverMinor),
      travonyKeeps: money(split.platformMinor),
      driverPercent: 100 - split.feeBps / 100,
    },
  };
}

/** Drivers who are connected right now near the point, without review or test accounts. */
export async function driversNow(at: Point) {
  const near = await storage.getAvailableDrivers(at.lat, at.lng, DRIVER_RADIUS_KM);
  if (!near.length) return { online: 0, vehicleChecked: 0 };
  const accounts = await db.select({ id: users.id }).from(users).where(and(
    inArray(users.id, near.map((d) => d.userId)),
    sql`COALESCE(${users.email}, '') <> 'review-driver@travony.com'`,
    sql`COALESCE(${users.name}, '') NOT ILIKE '%test%'`,
    sql`COALESCE(${users.name}, '') NOT ILIKE 'demo%'`,
  ));
  const real = new Set(accounts.map((a) => a.id));
  const ids = near.filter((d) => real.has(d.userId)).map((d) => d.id);
  if (!ids.length) return { online: 0, vehicleChecked: 0 };
  const checked = await db.selectDistinct({ driverId: vehicles.driverId }).from(vehicles).where(and(
    inArray(vehicles.driverId, ids),
    eq(vehicles.isActive, true),
    inArray(vehicles.verificationStatus, ["ai_verified", "admin_verified"]),
  ));
  return { online: ids.length, vehicleChecked: checked.length };
}

/** Real shared cars (never simulated) near the pickup and heading close to the destination. */
export async function sharedCarsNow(from: Point, to: Point, now = new Date()) {
  if (!serverFeatureEnabled("seatSlicing")) return { cars: 0, seats: 0 };
  const rows = await db.select().from(seatStreams).where(and(
    eq(seatStreams.isSimulated, false),
    eq(seatStreams.status, "STREAMING"),
    gt(seatStreams.availableSeats, 0),
    gt(seatStreams.updatedAt, new Date(now.getTime() - REAL_STREAM_FRESH_MS)),
  )).limit(200);
  const fit = rows.filter((r) =>
    brain.calculateDistanceKm(from.lat, from.lng, Number(r.currentLat), Number(r.currentLng)) <= SEAT_PICKUP_KM &&
    brain.calculateDistanceKm(to.lat, to.lng, Number(r.destLat), Number(r.destLng)) <= SEAT_DEST_KM);
  return { cars: fit.length, seats: fit.reduce((n, r) => n + r.availableSeats, 0) };
}

/** Ride requests that started near the point in the last 7 days, or null when there are fewer than 5. */
export async function requestsLastWeek(at: Point): Promise<number | null> {
  const dLat = DRIVER_RADIUS_KM / 111;
  const dLng = DRIVER_RADIUS_KM / (111 * Math.max(0.2, Math.cos((at.lat * Math.PI) / 180)));
  const r = await db.execute(sql`
    SELECT count(*)::int AS n
    FROM rides r JOIN users c ON c.id = r.customer_id
    WHERE r.created_at > now() - interval '7 days'
      AND r.id NOT LIKE 'test-%'
      AND c.email IS DISTINCT FROM 'review-rider@travony.com'
      AND COALESCE(c.name, '') NOT ILIKE '%test%'
      AND COALESCE(c.name, '') NOT ILIKE 'demo%'
      AND r.pickup_lat BETWEEN ${at.lat - dLat} AND ${at.lat + dLat}
      AND r.pickup_lng BETWEEN ${at.lng - dLng} AND ${at.lng + dLng}`);
  const n = Number((r.rows[0] as any)?.n ?? 0);
  return n >= MIN_REQUESTS_SHOWN ? n : null;
}

function limited(req: Request, res: Response): boolean {
  if (bumpWindow(`demo:${callerIp(req)}`, 40, 60_000)) return false;
  res.status(429).json({ message: "Too many checks in a row. Wait a minute." });
  return true;
}

async function answer(req: Request, res: Response, work: () => Promise<unknown>) {
  if (limited(req, res)) return;
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(await work());
  } catch (e: any) {
    console.error("[try] failed:", e?.message || e);
    res.status(500).json({ message: "This check failed. Nothing is shown rather than a guess." });
  }
}

const badPoints = (res: Response) => res.status(400).json({ message: "A valid pickup and destination are needed" });

liveDemoRouter.get("/api/demo/price", (req, res) => {
  const from = readPoint(req.query, "from"), to = readPoint(req.query, "to");
  if (!from || !to) return badPoints(res);
  return answer(req, res, () => demoPrice(from, to));
});

liveDemoRouter.get("/api/demo/supply", (req, res) => {
  const from = readPoint(req.query, "from"), to = readPoint(req.query, "to");
  if (!from || !to) return badPoints(res);
  return answer(req, res, async () => {
    const [drivers, shared] = await Promise.all([driversNow(from), sharedCarsNow(from, to)]);
    return { drivers, shared };
  });
});

liveDemoRouter.get("/api/demo/area", (req, res) => {
  const from = readPoint(req.query, "from");
  if (!from) return badPoints(res);
  return answer(req, res, async () => ({ requestsLastWeek: await requestsLastWeek(from) }));
});

liveDemoRouter.get("/api/demo/famous", (req, res) => {
  const from = readPoint(req.query, "from");
  if (!from) return badPoints(res);
  return answer(req, res, () => famousPlaces(from, MAX_TRIP_KM));
});

liveDemoRouter.get("/api/demo/waiting", (req, res) => {
  const from = readPoint(req.query, "from");
  if (!from) return badPoints(res);
  return answer(req, res, async () => ({ riders: await waitingRiders(from) }));
});

liveDemoRouter.post("/api/demo/take", requireLinkAuth, async (req: any, res) => {
  if (limited(req, res)) return;
  try {
    const result = await takeRequest(req.userId, String(req.body?.ref || ""));
    if ("url" in result) return res.json(result);
    res.status(result.code === "GONE" ? 409 : 403).json(result);
  } catch (e: any) {
    console.error("[try] take failed:", e?.message || e);
    res.status(500).json({ message: "Could not open that request. Try again." });
  }
});

const page = (file: string) => (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-cache, must-revalidate");
  res.sendFile(path.resolve(process.cwd(), "server", "templates", file));
};
liveDemoRouter.get("/try", page("try.html"));
liveDemoRouter.get("/try/confirm.js", page("try-confirm.js"));
liveDemoRouter.get("/try/app.js", page("try-app.js"));
