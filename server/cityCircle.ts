/**
 * City Circle: when someone opens Travony and shares their location, work out which Travony
 * city they are in and show a live, privacy-safe picture of it: how many people are here right
 * now, drivers near them, public live broadcasts in the city, and a few real places to go.
 *
 * Privacy rules (see memory "social location privacy"):
 *  - coordinates are rounded to ~1 km on arrival and are never stored;
 *  - the answer is counts plus public items only (public live streams, hub names);
 *  - "people here now" is an in-memory presence count (expires after 90 s), never a list;
 *  - the rider count for the last 24 h is hidden below 5 so no one can be singled out.
 * Nothing here moves money: tapping a place sends a normal chat message, and the booking
 * flow quotes the price on the server as usual.
 */
import { Router } from "express";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { db } from "./db";
import { cities, hubs, ridePosts, rides, users } from "@shared/schema";
import { storage } from "./storage";
import { bumpWindow, callerIp } from "./scheduledArrivals";
import { getAgoraViewerCount } from "./agoraStreaming";
import * as brain from "./bookingBrain";

export const cityCircleRouter = Router();

const PRESENCE_TTL_MS = 90_000;
const CITY_CACHE_MS = 10_000;
const MIN_RIDERS_SHOWN = 5;
const OPEN_STATUSES = new Set(["soft_launch", "active", "density_validation", "supply_seeding", "invite_only_riders", "controlled_real_driver_access"]);
const PLACE_TYPES = ["airport", "mall", "university", "mosque", "station", "hospital", "market", "park"];
const TYPE_LABEL: Record<string, string> = {
  airport: "Airport", mall: "Mall", university: "University", mosque: "Mosque", station: "Station",
  hospital: "Hospital", market: "Market", park: "Park",
};

type CityRow = typeof cities.$inferSelect;
type HubRow = { id: string; name: string; type: unknown; lat: unknown; lng: unknown };

const presence = new Map<string, Map<string, number>>();

/** Records that this visitor is here now and returns how many distinct visitors are. */
export function touchPresence(citySlug: string, visitorId: string, now = Date.now()): number {
  let m = presence.get(citySlug);
  if (!m) { m = new Map(); presence.set(citySlug, m); }
  m.set(visitorId, now);
  for (const [k, t] of m) if (now - t > PRESENCE_TTL_MS) m.delete(k);
  if (m.size > 5000) {
    const oldest = [...m.entries()].sort((a, b) => a[1] - b[1]).slice(0, m.size - 5000);
    for (const [k] of oldest) m.delete(k);
  }
  return m.size;
}

export function resetPresenceForTests() { presence.clear(); }

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/** The nearest active city whose circle covers the point, or null. */
export function pickCity<T extends Pick<CityRow, "centerLat" | "centerLng" | "radiusKm">>(lat: number, lng: number, list: T[]): T | null {
  let best: { city: T; km: number } | null = null;
  for (const c of list) {
    const clat = parseFloat(String(c.centerLat)), clng = parseFloat(String(c.centerLng));
    if (!Number.isFinite(clat) || !Number.isFinite(clng)) continue;
    const km = haversineKm(lat, lng, clat, clng);
    const radius = parseFloat(String(c.radiusKm)) || 30;
    if (km <= radius && (!best || km < best.km)) best = { city: c, km };
  }
  return best?.city ?? null;
}

function plural(n: number, one: string, many: string) { return `${n} ${n === 1 ? one : many}`; }

export function circleSummary(a: { hereNow: number; driversNear: number; liveCount: number; riders24h: number | null }): string {
  const parts: string[] = [];
  parts.push(a.hereNow <= 1 ? "You are the first one here right now" : `${plural(a.hereNow, "person", "people")} here right now`);
  if (a.driversNear > 0) parts.push(`${plural(a.driversNear, "driver", "drivers")} near you`);
  if (a.liveCount > 0) parts.push(`${a.liveCount} live`);
  if (a.riders24h != null) parts.push(`${plural(a.riders24h, "rider", "riders")} booked today`);
  return parts.join(" · ");
}

let cityList: { at: number; rows: CityRow[] } | null = null;
async function loadCities(): Promise<CityRow[]> {
  if (cityList && Date.now() - cityList.at < 5 * 60_000) return cityList.rows;
  const rows = await db.select().from(cities).where(eq(cities.isActive, true));
  cityList = { at: Date.now(), rows };
  return rows;
}

type CityFacts = {
  live: { name: string; avatar: string | null; postId: string; viewers: number }[];
  riders24h: number | null;
  places: { id: string; name: string; type: string; typeLabel: string; lat: number; lng: number }[];
};
const factsCache = new Map<string, { at: number; facts: CityFacts }>();

async function cityFacts(city: CityRow): Promise<CityFacts> {
  const hit = factsCache.get(city.id);
  if (hit && Date.now() - hit.at < CITY_CACHE_MS) return hit.facts;

  const clat = parseFloat(String(city.centerLat)), clng = parseFloat(String(city.centerLng));
  const radius = parseFloat(String(city.radiusKm)) || 30;
  const dLat = radius / 111, dLng = radius / (111 * Math.max(0.2, Math.cos((clat * Math.PI) / 180)));

  const [livePosts, riderRows, hubRows] = await Promise.all([
    db.select({ id: ridePosts.id, name: users.name, avatar: users.avatar })
      .from(ridePosts).innerJoin(users, eq(users.id, ridePosts.userId))
      .where(and(eq(ridePosts.type, "stream"), eq(ridePosts.streamProvider, "agora"), eq(ridePosts.isLive, true), isNull(ridePosts.endedAt), sql`lower(${ridePosts.cityName}) = lower(${city.name})`))
      .orderBy(desc(ridePosts.createdAt)).limit(5),
    db.execute(sql`
      SELECT count(DISTINCT customer_id)::int AS n FROM rides
      WHERE created_at > now() - interval '24 hours'
        AND pickup_lat BETWEEN ${clat - dLat} AND ${clat + dLat}
        AND pickup_lng BETWEEN ${clng - dLng} AND ${clng + dLng}`),
    db.select({ id: hubs.id, name: hubs.name, type: hubs.type, lat: hubs.lat, lng: hubs.lng })
      .from(hubs).where(and(eq(hubs.status, "active"), eq(hubs.cityId, city.id))).limit(200),
  ]);

  const riders = Number((riderRows.rows[0] as any)?.n ?? 0);
  const facts: CityFacts = {
    live: livePosts.map((p: { id: string; name: string; avatar: string | null }) => ({ name: p.name, avatar: p.avatar ?? null, postId: p.id, viewers: getAgoraViewerCount(p.id) })),
    riders24h: riders >= MIN_RIDERS_SHOWN ? riders : null,
    places: hubRows
      .filter((h: HubRow) => PLACE_TYPES.includes(String(h.type)))
      .map((h: HubRow) => ({ id: h.id, name: h.name, type: String(h.type), typeLabel: TYPE_LABEL[String(h.type)] || "Place", lat: parseFloat(String(h.lat)), lng: parseFloat(String(h.lng)) }))
      .filter((h: { lat: number; lng: number }) => Number.isFinite(h.lat) && Number.isFinite(h.lng)),
  };
  factsCache.set(city.id, { at: Date.now(), facts });
  return facts;
}

/** Nearest few places of different kinds, so the card is varied instead of three malls. */
export function pickPlaces(places: CityFacts["places"], lat: number, lng: number, max = 3) {
  const ranked = places
    .map((p) => ({ ...p, km: haversineKm(lat, lng, p.lat, p.lng) }))
    .sort((a, b) => a.km - b.km);
  const out: typeof ranked = [];
  const seenTypes = new Set<string>();
  for (const p of ranked) {
    if (out.length >= max) break;
    if (seenTypes.has(p.type)) continue;
    seenTypes.add(p.type);
    out.push(p);
  }
  for (const p of ranked) {
    if (out.length >= max) break;
    if (!out.includes(p)) out.push(p);
  }
  return out.map((p) => ({
    id: p.id, name: p.name, type: p.type, typeLabel: p.typeLabel,
    distanceKm: Math.round(p.km * 10) / 10,
    // The words sent to the chat when tapped; the booking flow prices it on the server.
    message: `Take me to ${p.name}`,
  }));
}

async function viewerId(req: any): Promise<string | null> {
  const h = req.headers.authorization;
  if (typeof h === "string" && h.startsWith("Bearer ")) {
    const s = await storage.getSession(h.slice(7)).catch(() => undefined);
    if (s && new Date() < s.expiresAt) return `u:${s.userId}`;
  }
  const pid = String(req.query.pid || "");
  return /^[A-Za-z0-9-]{8,40}$/.test(pid) ? `g:${pid}` : null;
}

cityCircleRouter.get("/api/city/circle", async (req, res) => {
  if (!bumpWindow(`city-circle:${callerIp(req)}`, 40, 60_000)) {
    return res.status(429).json({ message: "Too many requests, give it a minute" });
  }
  const rawLat = Number(req.query.lat), rawLng = Number(req.query.lng);
  if (!Number.isFinite(rawLat) || !Number.isFinite(rawLng) || Math.abs(rawLat) > 90 || Math.abs(rawLng) > 180) {
    return res.status(400).json({ message: "A valid location is needed" });
  }
  // About 1 km precision: enough for a city and for "near you", never an exact spot.
  const lat = Math.round(rawLat * 100) / 100, lng = Math.round(rawLng * 100) / 100;
  try {
    const city = pickCity(lat, lng, await loadCities());
    if (!city) {
      const place = await brain.reverseGeocodePoint(lat, lng).catch(() => null);
      return res.json({ city: null, place, message: "Travony has not opened a city circle where you are yet. You are early.", generatedAt: new Date().toISOString() });
    }
    const vid = await viewerId(req);
    const [facts, driversNear] = await Promise.all([
      cityFacts(city),
      storage.getAvailableDriversCount(lat, lng, 25).catch(() => 0),
    ]);
    const hereNow = vid ? touchPresence(city.slug, vid) : (presence.get(city.slug)?.size ?? 0);
    const open = OPEN_STATUSES.has(String(city.launchStatus));
    res.json({
      city: { name: city.name, slug: city.slug, status: open ? "open" : "opening" },
      circle: {
        hereNow,
        driversNear,
        live: facts.live,
        riders24h: facts.riders24h,
        summary: circleSummary({ hereNow, driversNear, liveCount: facts.live.length, riders24h: facts.riders24h }),
      },
      places: pickPlaces(facts.places, lat, lng),
      note: open ? null : `Travony is still opening in ${city.name}, so rides may take longer to find a driver.`,
      generatedAt: new Date().toISOString(),
    });
  } catch (e: any) {
    console.error("[city-circle] failed:", e?.message || e);
    res.status(500).json({ message: "Your city circle is unavailable right now" });
  }
});
