/**
 * Corridors — published fixed-fare routes between two endpoints.
 *
 * Money rules (all server-derived, integer minor units):
 *  - The corridor fare is locked into rides.estimated_fare at booking and is
 *    never recomputed: zero surge, nothing changes after dispatch.
 *  - 2-3 riders booking the same corridor + direction inside a 15-minute window
 *    (and adding under 4 minutes of detour) are grouped atomically. Each gets
 *    the EXISTING pooling tiers as a rebate (2 riders 30%, 3 riders 40%) via
 *    rides.corridor_rebate; settleRide() subtracts it exactly once.
 *  - The Founding Driver Guarantee tops up a single-rider launch trip to the
 *    corridor's full pay. The top-up is a visible platform budget line
 *    (corridor_budget_entries + platform_ledger), never silent.
 */
import { Router, type Request, type Response } from "express";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { createPublicKey, verify as edVerify } from "crypto";
import { db } from "./db";
import { storage } from "./storage";
import {
  corridors, corridorGroups, corridorBudgetEntries, rides, vehicles, drivers,
  driverDeviceKeys, rideCheckpoints, type Corridor,
} from "@shared/schema";
import { getRegionByCode, detectRegionFromCoordinates } from "./regionService";
import { getShareDiscount } from "./sharedRideService";
import { computeSplit, toMinor, minorToDecimal } from "./settlement";
import * as brain from "./bookingBrain";
import { publicTrackUrl } from "./trackLinks";

export const CORRIDOR_MATCH_WINDOW_MS = 15 * 60 * 1000;
export const CORRIDOR_MAX_RIDERS = 3;
export const CORRIDOR_MAX_DETOUR_SECONDS = 4 * 60 - 1; // strictly under 4 minutes
const URBAN_SECONDS_PER_KM = 120; // 30 km/h average
const MAX_CUSTOM_STOP_KM = 1.5; // a rider's own pickup/drop must sit near the endpoint
export const HUB_TYPES = ["airport", "university", "mosque", "station", "mall", "hospital", "other"] as const;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Rebate for one rider at a given occupancy, using the shared pooling tiers. */
export function rebateMinorFor(fareMinor: number, occupancy: number): number {
  return Math.round(fareMinor * getShareDiscount(occupancy));
}

export interface CorridorPayouts {
  soloDriverMinor: number;
  /** Driver pay for a full 2-rider trip (the corridor's "full pay"). */
  fullPayMinor: number;
  /** What is locked on a single-rider ride at booking. */
  lockedSoloMinor: number;
}

export function corridorPayouts(fareMinor: number, feePercent: number, foundingGuarantee: boolean): CorridorPayouts {
  const soloDriverMinor = computeSplit(fareMinor, feePercent, false).driverMinor;
  const twoRiderFare = fareMinor - rebateMinorFor(fareMinor, 2);
  const fullPayMinor = 2 * computeSplit(twoRiderFare, feePercent, false).driverMinor;
  return {
    soloDriverMinor,
    fullPayMinor,
    lockedSoloMinor: foundingGuarantee ? Math.max(soloDriverMinor, fullPayMinor) : soloDriverMinor,
  };
}

/** Group driver pay for n riders (each rider pays fare minus the tier rebate). */
export function groupDriverPayMinor(fareMinor: number, feePercent: number, riders: number): number {
  if (riders < 2) return computeSplit(fareMinor, feePercent, false).driverMinor;
  const net = fareMinor - rebateMinorFor(fareMinor, riders);
  return riders * computeSplit(net, feePercent, false).driverMinor;
}

export function isCorridorBookable(c: Corridor, now = new Date()): { ok: boolean; reason?: string } {
  if (c.status !== "active") return { ok: false, reason: "This corridor is paused" };
  if (c.activeFrom && now < new Date(c.activeFrom)) return { ok: false, reason: "This corridor has not opened yet" };
  if (c.activeUntil && now > new Date(c.activeUntil)) return { ok: false, reason: "This corridor has closed" };
  if (c.dailyStartMin != null && c.dailyEndMin != null) {
    const local = (((now.getUTCHours() * 60 + now.getUTCMinutes() + c.tzOffsetMinutes) % 1440) + 1440) % 1440;
    const inside = c.dailyStartMin <= c.dailyEndMin
      ? local >= c.dailyStartMin && local < c.dailyEndMin
      : local >= c.dailyStartMin || local < c.dailyEndMin;
    if (!inside) return { ok: false, reason: "This corridor is outside its daily running hours" };
  }
  return { ok: true };
}

function num(v: unknown): number { return parseFloat(String(v)); }

async function feePercentFor(regionCode: string): Promise<number> {
  const region = await getRegionByCode(regionCode).catch(() => null);
  return region ? region.platformFeePercent : 10;
}

export async function publicCorridor(c: Corridor) {
  const fareMinor = toMinor(c.fixedFare);
  const fee = await feePercentFor(c.regionCode);
  const p = corridorPayouts(fareMinor, fee, c.foundingDriverGuarantee);
  return {
    id: c.id,
    name: c.name,
    hubType: c.hubType,
    endpointA: { name: c.endpointAName, lat: num(c.endpointALat), lng: num(c.endpointALng) },
    endpointB: { name: c.endpointBName, lat: num(c.endpointBLat), lng: num(c.endpointBLng) },
    fixedFare: minorToDecimal(fareMinor),
    currency: c.currency,
    regionCode: c.regionCode,
    activeFrom: c.activeFrom,
    activeUntil: c.activeUntil,
    dailyStartMin: c.dailyStartMin,
    dailyEndMin: c.dailyEndMin,
    tzOffsetMinutes: c.tzOffsetMinutes,
    foundingDriverGuarantee: c.foundingDriverGuarantee,
    status: c.status,
    bookableNow: isCorridorBookable(c).ok,
    // What a rider ends up paying when 2 or 3 riders share (rebate applied at settlement).
    sharedFares: {
      "2": minorToDecimal(fareMinor - rebateMinorFor(fareMinor, 2)),
      "3": minorToDecimal(fareMinor - rebateMinorFor(fareMinor, 3)),
    },
    rebatePercent: { "2": getShareDiscount(2) * 100, "3": getShareDiscount(3) * 100 },
    driverPay: {
      solo: minorToDecimal(p.lockedSoloMinor),
      twoRiders: minorToDecimal(groupDriverPayMinor(fareMinor, fee, 2)),
      threeRiders: minorToDecimal(groupDriverPayMinor(fareMinor, fee, 3)),
    },
  };
}

// ---------------------------------------------------------------------------
// Matcher
// ---------------------------------------------------------------------------

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Recompute every still-pending member's rebate from the live occupancy. */
async function applyRebates(tx: Tx, groupId: string): Promise<number> {
  const members = await tx.select().from(rides)
    .where(and(eq(rides.corridorGroupId, groupId), eq(rides.status, "pending")));
  const occupancy = members.length;
  for (const m of members) {
    const rebate = occupancy >= 2 ? rebateMinorFor(toMinor(m.estimatedFare), occupancy) : 0;
    await tx.update(rides)
      .set({ corridorRebate: minorToDecimal(rebate), updatedAt: new Date() } as any)
      .where(eq(rides.id, m.id));
  }
  return occupancy;
}

export interface JoinResult { groupId: string; riders: number; created: boolean }

/**
 * Place a freshly created corridor ride into an open group, or open a new one.
 * All matchers for one corridor+direction serialise on an advisory lock, and the
 * group row is locked FOR UPDATE, so concurrent bookings can never form two
 * groups out of the same riders or push a group past 3.
 */
export async function joinCorridorGroup(rideId: string): Promise<JoinResult | null> {
  const [ride] = await db.select().from(rides).where(eq(rides.id, rideId)).limit(1);
  if (!ride || !ride.corridorId) return null;
  const direction = (ride.matchType === "corridor_ba" ? "ba" : "ab");
  const [corridor] = await db.select().from(corridors).where(eq(corridors.id, ride.corridorId)).limit(1);
  if (!corridor) return null;

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`corridor:${corridor.id}:${direction}`}))`);

    const pLat = num(ride.pickupLat), pLng = num(ride.pickupLng);
    const dLat = num(ride.dropoffLat), dLng = num(ride.dropoffLng);
    const cutoff = new Date(Date.now() - CORRIDOR_MATCH_WINDOW_MS);

    const open = await tx.execute(sql`
      SELECT id FROM corridor_groups
      WHERE corridor_id = ${corridor.id} AND direction = ${direction}
        AND status = 'forming' AND window_started_at >= ${cutoff.toISOString()}::timestamp
      ORDER BY window_started_at ASC
      FOR UPDATE`);

    for (const row of open.rows as any[]) {
      const [g] = await tx.select().from(corridorGroups).where(eq(corridorGroups.id, row.id)).limit(1);
      if (!g || g.status !== "forming") continue;
      const members = await tx.select({ id: rides.id }).from(rides)
        .where(and(eq(rides.corridorGroupId, g.id), eq(rides.status, "pending")));
      if (members.length === 0) {
        // Everyone in this group cancelled: it is dead, never join it (a join would skip the driver broadcast).
        await tx.update(corridorGroups).set({ status: "closed", closedAt: new Date() }).where(eq(corridorGroups.id, g.id));
        continue;
      }
      if (members.length >= CORRIDOR_MAX_RIDERS) continue;
      const extraKm = haversineKm(num(g.anchorPickupLat), num(g.anchorPickupLng), pLat, pLng) +
        haversineKm(num(g.anchorDropoffLat), num(g.anchorDropoffLng), dLat, dLng);
      const extraSeconds = Math.round(extraKm * URBAN_SECONDS_PER_KM);
      if (g.detourSeconds + extraSeconds > CORRIDOR_MAX_DETOUR_SECONDS) continue;

      await tx.update(rides).set({ corridorGroupId: g.id, updatedAt: new Date() } as any).where(eq(rides.id, ride.id));
      await tx.update(corridorGroups).set({ detourSeconds: g.detourSeconds + extraSeconds }).where(eq(corridorGroups.id, g.id));
      const riders = await applyRebates(tx, g.id);
      return { groupId: g.id, riders, created: false };
    }

    const [g] = await tx.insert(corridorGroups).values({
      corridorId: corridor.id,
      direction,
      anchorPickupLat: ride.pickupLat, anchorPickupLng: ride.pickupLng,
      anchorDropoffLat: ride.dropoffLat, anchorDropoffLng: ride.dropoffLng,
    }).returning();
    await tx.update(rides).set({ corridorGroupId: g.id, updatedAt: new Date() } as any).where(eq(rides.id, ride.id));
    return { groupId: g.id, riders: 1, created: true };
  });
}

/**
 * A driver claimed one member of a corridor group. Close the group (no more
 * joiners), freeze rebates at the true occupancy and take every still-pending
 * sibling for the same driver so the group always rides together.
 */
export async function acceptCorridorGroup(claimedRideId: string, driverId: string): Promise<string[]> {
  const [claimed] = await db.select().from(rides).where(eq(rides.id, claimedRideId)).limit(1);
  if (!claimed?.corridorGroupId) return [claimedRideId];
  const groupId = claimed.corridorGroupId;

  const driverVehicles = await db.select().from(vehicles).where(eq(vehicles.driverId, driverId));
  const vehicleId = (driverVehicles.find((v) => v.isActive) || driverVehicles[0])?.id || null;

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM corridor_groups WHERE id = ${groupId} FOR UPDATE`);
    await tx.update(corridorGroups)
      .set({ status: "closed", closedAt: new Date() })
      .where(eq(corridorGroups.id, groupId));

    const siblings = await tx.select().from(rides)
      .where(and(eq(rides.corridorGroupId, groupId), eq(rides.status, "pending")));
    const occupancy = siblings.length + 1; // + the claimed ride
    const now = new Date();
    const taken: string[] = [claimed.id];

    const rebateFor = (r: { estimatedFare: any }) =>
      occupancy >= 2 ? rebateMinorFor(toMinor(r.estimatedFare), occupancy) : 0;
    await tx.update(rides)
      .set({ corridorRebate: minorToDecimal(rebateFor(claimed)), updatedAt: now } as any)
      .where(eq(rides.id, claimed.id));
    for (const s of siblings) {
      const upd = await tx.update(rides)
        .set({
          status: "accepted", driverId, vehicleId, acceptedAt: now, updatedAt: now,
          corridorRebate: minorToDecimal(rebateFor(s)),
        } as any)
        .where(and(eq(rides.id, s.id), eq(rides.status, "pending")))
        .returning({ id: rides.id });
      if (upd.length) taken.push(s.id);
    }
    return taken;
  });
}

/** A rider cancelled: the remaining pending members' rebates follow the new occupancy. */
export async function reconcileCorridorOnCancel(ride: { corridorGroupId?: string | null }): Promise<void> {
  if (!ride.corridorGroupId) return;
  const groupId = ride.corridorGroupId;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM corridor_groups WHERE id = ${groupId} FOR UPDATE`);
    const left = await applyRebates(tx, groupId);
    if (left === 0) {
      await tx.update(corridorGroups).set({ status: "closed", closedAt: new Date() }).where(eq(corridorGroups.id, groupId));
    }
  });
}

// ---------------------------------------------------------------------------
// Booking — goes through the shared booking brain like every other channel
// ---------------------------------------------------------------------------

export class CorridorBookingError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

export async function bookCorridorRide(input: {
  userId: string;
  corridorId: string;
  direction: "ab" | "ba";
  pickup?: { lat: number; lng: number; address?: string };
  dropoff?: { lat: number; lng: number; address?: string };
  channel?: "link" | "whatsapp" | "telegram" | "agent";
  /** Bind the ride to a durable intent written before the ride exists (agent bookings). */
  presetRideId?: string;
}) {
  const [c] = await db.select().from(corridors).where(eq(corridors.id, input.corridorId)).limit(1);
  if (!c) throw new CorridorBookingError("Corridor not found", 404);
  const bookable = isCorridorBookable(c);
  if (!bookable.ok) throw new CorridorBookingError(bookable.reason || "Corridor unavailable", 409);

  const ab = input.direction === "ab";
  const from = { name: ab ? c.endpointAName : c.endpointBName, lat: num(ab ? c.endpointALat : c.endpointBLat), lng: num(ab ? c.endpointALng : c.endpointBLng) };
  const to = { name: ab ? c.endpointBName : c.endpointAName, lat: num(ab ? c.endpointBLat : c.endpointALat), lng: num(ab ? c.endpointBLng : c.endpointALng) };

  const stop = (custom: typeof input.pickup, base: typeof from) => {
    if (!custom) return { lat: base.lat, lng: base.lng, address: base.name };
    if (!Number.isFinite(custom.lat) || !Number.isFinite(custom.lng)) throw new CorridorBookingError("Invalid stop coordinates");
    if (haversineKm(custom.lat, custom.lng, base.lat, base.lng) > MAX_CUSTOM_STOP_KM) {
      throw new CorridorBookingError(`Your stop must be within ${MAX_CUSTOM_STOP_KM} km of ${base.name}`);
    }
    return { lat: custom.lat, lng: custom.lng, address: (custom.address || base.name).slice(0, 200) };
  };
  const pickup = stop(input.pickup, from);
  const dropoff = stop(input.dropoff, to);

  const fareMinor = toMinor(c.fixedFare);
  const fee = await feePercentFor(c.regionCode);
  const payouts = corridorPayouts(fareMinor, fee, c.foundingDriverGuarantee);
  const distanceKm = haversineKm(from.lat, from.lng, to.lat, to.lng) * 1.25;

  const joinedRef: { value: JoinResult | null } = { value: null };
  const result = await brain.createBrainRide({
    userId: input.userId,
    pickup,
    dropoff,
    choice: { id: "st-economy", type: "economy", label: c.name, fare: fareMinor / 100 },
    quote: {
      regionCode: c.regionCode, currency: c.currency, feePercent: fee,
      distanceKm, durationMin: Math.round(distanceKm * 3 + 5),
    },
    paymentMethod: "cash",
    withShareToken: true,
    channel: input.channel || "link",
    presetRideId: input.presetRideId,
    rideOverrides: {
      corridorId: c.id,
      corridorName: c.name,
      hubType: c.hubType,
      lockedDriverPayout: minorToDecimal(payouts.lockedSoloMinor),
      corridorRebate: "0.00",
      matchType: input.direction === "ab" ? "corridor_ab" : "corridor_ba",
      surgeMultiplier: "1.00",
    },
    onCreated: async (ride) => {
      joinedRef.value = await joinCorridorGroup(ride.id);
      const joined = joinedRef.value;
      // A rider joining a group that drivers were already told about does not
      // re-broadcast; the group shows as one card.
      return { broadcast: !joined || joined.created };
    },
  });

  // A sponsor pool for this corridor (if one has funds) reserves the rider's discount.
  // Failure here never blocks the booking — the rider just books at full price.
  const voucher = await import("./vouchers")
    .then((m) => m.reserveVoucherForRide({ rideId: result.ride.id, fareMinor, currency: c.currency, corridorId: c.id }))
    .catch((e) => { console.error("[Vouchers] corridor reserve failed:", e?.message || e); return null; });

  const [fresh] = await db.select().from(rides).where(eq(rides.id, result.ride.id)).limit(1);
  return { ...result, ride: fresh || result.ride, group: joinedRef.value, trackingUrl: publicTrackUrl(result.ride.shareToken), sponsorDiscountMinor: voucher?.discountMinor ?? 0 };
}

// ---------------------------------------------------------------------------
// Driver-facing payload fields
// ---------------------------------------------------------------------------

/** Corridor / deadline / locked-payout fields every driver ride card shows. */
export function driverRideTerms(ride: any, extra?: { groupRiders?: number; groupDriverPayMinor?: number }) {
  const locked = ride.lockedDriverPayout != null ? String(ride.lockedDriverPayout) : null;
  const lockedMinor = locked != null ? toMinor(locked) : 0;
  const bonusMinor = extra?.groupDriverPayMinor != null ? Math.max(0, extra.groupDriverPayMinor - lockedMinor) : 0;
  const rebate = ride.corridorRebate != null ? String(ride.corridorRebate) : "0.00";
  return {
    corridorId: ride.corridorId ?? null,
    corridorName: ride.corridorName ?? null,
    arrivalDeadline: ride.arrivalDeadline ?? null,
    hubType: ride.hubType ?? null,
    lockedDriverPayout: locked,
    corridorRebate: rebate,
    amountDue: minorToDecimal(Math.max(0, toMinor(ride.estimatedFare) - toMinor(rebate))),
    corridorGroupId: ride.corridorGroupId ?? null,
    groupRiders: extra?.groupRiders ?? (ride.corridorGroupId ? 1 : 0),
    multiRiderBonus: minorToDecimal(bonusMinor),
    groupDriverPayout: extra?.groupDriverPayMinor != null ? minorToDecimal(extra.groupDriverPayMinor) : locked,
  };
}

/**
 * Collapse corridor group members into one card per group and attach group
 * pay terms. Non-corridor rides pass through untouched.
 */
export async function collapseCorridorGroups<T extends { id: string; corridorGroupId?: string | null; corridorId?: string | null; estimatedFare?: any; regionCode?: string | null }>(
  list: T[],
): Promise<Array<T & { groupRiders: number; groupDriverPayMinor: number | null }>> {
  const byGroup = new Map<string, T[]>();
  for (const r of list) {
    if (r.corridorGroupId) byGroup.set(r.corridorGroupId, [...(byGroup.get(r.corridorGroupId) || []), r]);
  }
  const seen = new Set<string>();
  const out: Array<T & { groupRiders: number; groupDriverPayMinor: number | null }> = [];
  for (const r of list) {
    if (!r.corridorGroupId) { out.push({ ...r, groupRiders: 0, groupDriverPayMinor: null }); continue; }
    if (seen.has(r.corridorGroupId)) continue;
    seen.add(r.corridorGroupId);
    const members = byGroup.get(r.corridorGroupId)!;
    const fee = await feePercentFor(r.regionCode || "AE");
    out.push({
      ...r,
      groupRiders: members.length,
      groupDriverPayMinor: groupDriverPayMinor(toMinor(r.estimatedFare), fee, members.length),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export const corridorRouter = Router();

async function sessionOf(req: Request): Promise<{ userId: string; role: string } | null> {
  const h = req.headers.authorization;
  if (!h?.startsWith("Bearer ")) return null;
  const token = h.slice(7);
  const s = await storage.getSession(token);
  if (!s) return null;
  if (new Date() > s.expiresAt) { await storage.deleteSession(token); return null; }
  return { userId: s.userId, role: s.role };
}

corridorRouter.get("/api/corridors", async (_req, res) => {
  try {
    const rows = await db.select().from(corridors).where(eq(corridors.status, "active")).orderBy(asc(corridors.name));
    res.json(await Promise.all(rows.map(publicCorridor)));
  } catch (e: any) {
    console.error("[Corridors] list error:", e);
    res.status(500).json({ message: "Could not load corridors" });
  }
});

function parseCoord(v: any, min: number, max: number): number | null {
  const n = typeof v === "number" ? v : parseFloat(String(v));
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

corridorRouter.post("/api/corridors", async (req: Request, res: Response) => {
  try {
    const s = await sessionOf(req);
    if (!s) return res.status(401).json({ message: "Authentication required" });
    if (!["admin", "fleet_owner"].includes(s.role)) {
      return res.status(403).json({ message: "Only admins and fleet captains can publish corridors" });
    }
    const b = req.body || {};
    const name = String(b.name || "").trim();
    if (name.length < 3 || name.length > 80) return res.status(400).json({ message: "Name must be 3-80 characters" });
    const a = { name: String(b.endpointA?.name || "").trim(), lat: parseCoord(b.endpointA?.lat, -90, 90), lng: parseCoord(b.endpointA?.lng, -180, 180) };
    const z = { name: String(b.endpointB?.name || "").trim(), lat: parseCoord(b.endpointB?.lat, -90, 90), lng: parseCoord(b.endpointB?.lng, -180, 180) };
    if (!a.name || !z.name || a.lat == null || a.lng == null || z.lat == null || z.lng == null) {
      return res.status(400).json({ message: "Both endpoints need a name and valid coordinates" });
    }
    if (haversineKm(a.lat, a.lng, z.lat, z.lng) < 0.5) return res.status(400).json({ message: "Endpoints are too close together" });
    const fare = parseFloat(String(b.fixedFare));
    if (!Number.isFinite(fare) || fare <= 0 || fare > 10000) return res.status(400).json({ message: "Fixed fare must be a positive amount" });
    const hubType = HUB_TYPES.includes(b.hubType) ? b.hubType : "other";
    const regionCode = detectRegionFromCoordinates(a.lat, a.lng);
    const region = await getRegionByCode(regionCode).catch(() => null);
    const currency = region?.currency || "AED";

    const dateOrNull = (v: any) => {
      if (v == null || v === "") return null;
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? undefined : d;
    };
    const activeFrom = dateOrNull(b.activeFrom), activeUntil = dateOrNull(b.activeUntil);
    if (activeFrom === undefined || activeUntil === undefined) return res.status(400).json({ message: "Invalid active window dates" });
    if (activeFrom && activeUntil && activeUntil <= activeFrom) return res.status(400).json({ message: "Active window must end after it starts" });
    const mins = (v: any) => (v == null || v === "" ? null : Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) < 1440 ? Number(v) : undefined);
    const dailyStartMin = mins(b.dailyStartMin), dailyEndMin = mins(b.dailyEndMin);
    if (dailyStartMin === undefined || dailyEndMin === undefined || (dailyStartMin == null) !== (dailyEndMin == null)) {
      return res.status(400).json({ message: "Daily hours need both a start and end (minutes after midnight, 0-1439)" });
    }
    const tz = Number.isInteger(Number(b.tzOffsetMinutes ?? 0)) ? Number(b.tzOffsetMinutes ?? 0) : 0;

    const [created] = await db.insert(corridors).values({
      name, hubType,
      endpointAName: a.name, endpointALat: String(a.lat), endpointALng: String(a.lng),
      endpointBName: z.name, endpointBLat: String(z.lat), endpointBLng: String(z.lng),
      fixedFare: fare.toFixed(2), currency, regionCode,
      activeFrom, activeUntil, dailyStartMin, dailyEndMin,
      tzOffsetMinutes: Math.max(-840, Math.min(840, tz)),
      foundingDriverGuarantee: b.foundingDriverGuarantee === true,
      createdBy: s.userId,
    } as any).returning();
    res.status(201).json(await publicCorridor(created));
  } catch (e: any) {
    console.error("[Corridors] publish error:", e);
    res.status(500).json({ message: "Could not publish corridor" });
  }
});

corridorRouter.patch("/api/corridors/:id", async (req: Request, res: Response) => {
  try {
    const s = await sessionOf(req);
    if (!s) return res.status(401).json({ message: "Authentication required" });
    const [c] = await db.select().from(corridors).where(eq(corridors.id, req.params.id)).limit(1);
    if (!c) return res.status(404).json({ message: "Corridor not found" });
    if (s.role !== "admin" && !(s.role === "fleet_owner" && c.createdBy === s.userId)) {
      return res.status(403).json({ message: "Only the publisher or an admin can change this corridor" });
    }
    const status = req.body?.status;
    if (!["active", "paused"].includes(status)) return res.status(400).json({ message: "status must be active or paused" });
    // Fare and terms are deliberately not editable: pause and publish a new corridor instead.
    const [u] = await db.update(corridors).set({ status }).where(eq(corridors.id, c.id)).returning();
    res.json(await publicCorridor(u));
  } catch (e: any) {
    res.status(500).json({ message: "Could not update corridor" });
  }
});

corridorRouter.post("/api/corridors/:id/book", async (req: Request, res: Response) => {
  try {
    const s = await sessionOf(req);
    if (!s) return res.status(401).json({ message: "Authentication required" });
    const direction = req.body?.direction === "ba" ? "ba" : req.body?.direction === "ab" ? "ab" : null;
    if (!direction) return res.status(400).json({ message: "direction must be ab or ba" });
    const pt = (v: any) => v && typeof v === "object"
      ? { lat: Number(v.lat), lng: Number(v.lng), address: typeof v.address === "string" ? v.address : undefined }
      : undefined;
    const r = await bookCorridorRide({
      userId: s.userId, corridorId: req.params.id, direction,
      pickup: pt(req.body?.pickup), dropoff: pt(req.body?.dropoff),
    });
    res.status(201).json({
      rideId: r.ride.id,
      status: r.ride.status,
      fare: r.ride.estimatedFare,
      currency: r.ride.currency,
      corridorName: r.ride.corridorName,
      lockedDriverPayout: r.ride.lockedDriverPayout,
      riders: r.group?.riders ?? 1,
      rebate: r.ride.corridorRebate,
      otp: r.ride.otp,
      shareToken: r.ride.shareToken,
      trackingUrl: r.trackingUrl,
    });
  } catch (e: any) {
    if (e instanceof CorridorBookingError) return res.status(e.status).json({ message: e.message });
    if (e instanceof brain.EngagedRideError) {
      return res.status(409).json({ message: "You already have an active trip", activeRideId: e.ride.id });
    }
    console.error("[Corridors] book error:", e);
    res.status(500).json({ message: "Booking failed — please try again" });
  }
});

// Visible platform budget line for the Founding Driver Guarantee.
corridorRouter.get("/api/admin/corridors/budget", async (req: Request, res: Response) => {
  try {
    const s = await sessionOf(req);
    if (!s) return res.status(401).json({ message: "Authentication required" });
    if (s.role !== "admin") return res.status(403).json({ message: "Admin access required" });
    const entries = await db.select().from(corridorBudgetEntries).orderBy(desc(corridorBudgetEntries.createdAt)).limit(200);
    const total = await db.execute(sql`SELECT currency, SUM(amount_minor)::bigint AS spent FROM corridor_budget_entries GROUP BY currency`);
    res.json({
      line: "Founding Driver Guarantee top-ups",
      spentByCurrency: (total.rows as any[]).map((r) => ({ currency: r.currency, spent: minorToDecimal(Number(r.spent)) })),
      entries: entries.map((e) => ({ ...e, amount: minorToDecimal(e.amountMinor) })),
    });
  } catch (e: any) {
    res.status(500).json({ message: "Could not load budget" });
  }
});

// ---------------------------------------------------------------------------
// Device-signed checkpoints (offline-first): never block completion or payout
// ---------------------------------------------------------------------------

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function checkpointMessage(p: { rideId: string; seq: number; kind: string; lat: number; lng: number; deviceTs: number }): string {
  return `travony.cp/1|${p.rideId}|${p.seq}|${p.kind}|${p.lat.toFixed(6)}|${p.lng.toFixed(6)}|${p.deviceTs}`;
}

export function verifyCheckpointSignature(publicKeyHex: string, message: string, signatureHex: string): boolean {
  try {
    if (!/^[0-9a-f]{64}$/i.test(publicKeyHex) || !/^[0-9a-f]{128}$/i.test(signatureHex)) return false;
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, "hex")]), format: "der", type: "spki" });
    return edVerify(null, Buffer.from(message), key, Buffer.from(signatureHex, "hex"));
  } catch {
    return false;
  }
}

corridorRouter.post("/api/driver/device-key", async (req: Request, res: Response) => {
  try {
    const s = await sessionOf(req);
    if (!s) return res.status(401).json({ message: "Authentication required" });
    const driver = await storage.getDriverByUserId(s.userId);
    if (!driver) return res.status(403).json({ message: "Drivers only" });
    const pub = String(req.body?.publicKeyHex || "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(pub)) return res.status(400).json({ message: "publicKeyHex must be 32 bytes of hex" });
    await db.insert(driverDeviceKeys).values({ driverId: driver.id, publicKeyHex: pub }).onConflictDoNothing();
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ message: "Could not register device key" });
  }
});

const MAX_CHECKPOINTS_PER_UPLOAD = 200;
const CHECKPOINT_FUTURE_SKEW_MS = 5 * 60 * 1000;

corridorRouter.post("/api/rides/:id/checkpoints", async (req: Request, res: Response) => {
  try {
    const s = await sessionOf(req);
    if (!s) return res.status(401).json({ message: "Authentication required" });
    const driver = await storage.getDriverByUserId(s.userId);
    const [ride] = await db.select().from(rides).where(eq(rides.id, req.params.id)).limit(1);
    if (!ride) return res.status(404).json({ message: "Ride not found" });
    if (!driver || ride.driverId !== driver.id) return res.status(403).json({ message: "Only the assigned driver can upload checkpoints" });

    const items: any[] = Array.isArray(req.body?.checkpoints) ? req.body.checkpoints.slice(0, MAX_CHECKPOINTS_PER_UPLOAD) : [];
    if (items.length === 0) return res.status(400).json({ message: "checkpoints required" });

    const keys = await db.select().from(driverDeviceKeys).where(eq(driverDeviceKeys.driverId, driver.id));
    const keySet = new Set(keys.map((k) => k.publicKeyHex.toLowerCase()));

    const results: Array<{ seq: number; status: "accepted" | "duplicate" | "rejected"; reason?: string }> = [];
    let startTs: Date | null = null, endTs: Date | null = null;

    for (const it of items) {
      const seq = Number(it?.seq);
      const kind = String(it?.kind || "");
      const lat = Number(it?.lat), lng = Number(it?.lng), deviceTs = Number(it?.deviceTs);
      const pub = String(it?.publicKeyHex || "").toLowerCase();
      const sig = String(it?.signatureHex || "").toLowerCase();
      if (!Number.isInteger(seq) || seq < 0 || !["start", "point", "end"].includes(kind) ||
        !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || !Number.isFinite(deviceTs)) {
        results.push({ seq: Number.isFinite(seq) ? seq : -1, status: "rejected", reason: "malformed" });
        continue;
      }
      if (!keySet.has(pub)) { results.push({ seq, status: "rejected", reason: "unknown_device_key" }); continue; }
      if (deviceTs > Date.now() + CHECKPOINT_FUTURE_SKEW_MS) { results.push({ seq, status: "rejected", reason: "timestamp_in_future" }); continue; }
      if (!verifyCheckpointSignature(pub, checkpointMessage({ rideId: ride.id, seq, kind, lat, lng, deviceTs }), sig)) {
        results.push({ seq, status: "rejected", reason: "bad_signature" });
        continue;
      }
      const ins = await db.insert(rideCheckpoints).values({
        rideId: ride.id, driverId: driver.id, seq, kind,
        lat: lat.toFixed(6), lng: lng.toFixed(6), deviceTs: new Date(deviceTs),
        signatureHex: sig, publicKeyHex: pub, verified: true,
      }).onConflictDoNothing().returning({ id: rideCheckpoints.id });
      results.push({ seq, status: ins.length ? "accepted" : "duplicate" });
      if (ins.length && kind === "start" && (!startTs || deviceTs < startTs.getTime())) startTs = new Date(deviceTs);
      if (ins.length && kind === "end" && (!endTs || deviceTs > endTs.getTime())) endTs = new Date(deviceTs);
    }

    // Verified device times fill gaps only; they never alter a fare, a payout or a status.
    if (startTs && !ride.startedAt) {
      await db.update(rides).set({ startedAt: startTs } as any).where(and(eq(rides.id, ride.id), sql`${rides.startedAt} IS NULL`));
    }
    if (endTs && ride.status === "completed" && !ride.completedAt) {
      await db.update(rides).set({ completedAt: endTs } as any).where(and(eq(rides.id, ride.id), sql`${rides.completedAt} IS NULL`));
    }
    res.json({ results });
  } catch (e: any) {
    console.error("[Checkpoints] upload error:", e);
    res.status(500).json({ message: "Could not save checkpoints" });
  }
});

corridorRouter.get("/api/rides/:id/checkpoints", async (req: Request, res: Response) => {
  try {
    const s = await sessionOf(req);
    if (!s) return res.status(401).json({ message: "Authentication required" });
    const [ride] = await db.select().from(rides).where(eq(rides.id, req.params.id)).limit(1);
    if (!ride) return res.status(404).json({ message: "Ride not found" });
    const driver = await storage.getDriverByUserId(s.userId);
    const allowed = s.role === "admin" || ride.customerId === s.userId || (driver && ride.driverId === driver.id);
    if (!allowed) return res.status(403).json({ message: "Access denied" });
    const rows = await db.select().from(rideCheckpoints).where(eq(rideCheckpoints.rideId, ride.id)).orderBy(asc(rideCheckpoints.seq));
    res.json(rows.map((r) => ({ seq: r.seq, kind: r.kind, lat: r.lat, lng: r.lng, deviceTs: r.deviceTs, verified: r.verified, receivedAt: r.receivedAt })));
  } catch (e: any) {
    res.status(500).json({ message: "Could not load checkpoints" });
  }
});
