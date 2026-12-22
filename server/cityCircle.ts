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
import { cities, hubs, ridePosts, rides, seatStreams, users } from "@shared/schema";
import { storage } from "./storage";
import { bumpWindow, callerIp } from "./scheduledArrivals";
import { getAgoraViewerCount } from "./agoraStreaming";
import * as brain from "./bookingBrain";
import { serverFeatureEnabled } from "./featureFlags";
import { listThreads } from "./directMessages";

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

export interface ExploreCard {
  id: string;
  kind: "seat" | "live" | "messages" | "place";
  icon: string;
  title: string;
  sub: string;
  badge?: number;
  /** Sent to the chat when the card is tapped, so typing, tapping and speaking all do the same thing. */
  message?: string;
  /** Opens a screen instead of sending a message. */
  action?: "live";
  demo?: boolean;
}

const firstName = (n: string | null | undefined) => (n || "").trim().split(/\s+/)[0] || "Someone";

/** Open seats in moving shared cars near this point, grouped by where they are heading. */
export function seatCardsFrom(
  rows: { destName: string | null; availableSeats: number; lat: number; lng: number; isSimulated: boolean }[],
  lat: number, lng: number, max = 2, radiusKm = 20,
): ExploreCard[] {
  // One card per destination, describing the nearest car heading there (not a sum over every car).
  const groups = new Map<string, { dest: string; seats: number; km: number; cars: number; demo: boolean }>();
  for (const r of rows) {
    if (!r.destName || r.availableSeats <= 0) continue;
    const km = haversineKm(lat, lng, r.lat, r.lng);
    if (km > radiusKm) continue;
    const g = groups.get(r.destName);
    if (!g) { groups.set(r.destName, { dest: r.destName, seats: r.availableSeats, km, cars: 1, demo: r.isSimulated }); continue; }
    g.cars += 1;
    g.demo = g.demo && r.isSimulated;
    if (km < g.km) { g.km = km; g.seats = r.availableSeats; }
  }
  return [...groups.values()]
    .sort((a, b) => Number(a.demo) - Number(b.demo) || a.km - b.km)
    .slice(0, max)
    .map((g) => ({
      id: `seat:${g.dest}`,
      kind: "seat" as const,
      icon: "car-outline",
      title: `${plural(g.seats, "seat", "seats")} to ${g.dest}`,
      sub: `${g.demo ? "Demo car" : "Shared car"} · ${Math.max(0.1, Math.round(g.km * 10) / 10)} km away${g.cars > 1 ? ` · ${g.cars} cars going` : ""} · the cost is split`,
      message: `Find me a seat on a moving vehicle to ${g.dest}`,
      demo: g.demo,
    }));
}

async function exploreCards(userId: string | null, lat: number, lng: number, facts: CityFacts | null, places: ReturnType<typeof pickPlaces>): Promise<ExploreCard[]> {
  const cards: ExploreCard[] = [];

  if (userId) {
    try {
      const { threads, unread } = await listThreads(userId);
      const top = threads.find((t) => t.unread > 0);
      const follower = threads.find((t) => t.newFollower);
      if (top) {
        cards.push({ id: "messages", kind: "messages", icon: "chatbubble-ellipses-outline", title: `${plural(unread, "new message", "new messages")}`, sub: `From ${firstName(top.name)}${unread > 1 ? " and others" : ""}`, badge: unread, message: "Show my messages" });
      } else if (follower) {
        cards.push({ id: "messages", kind: "messages", icon: "person-add-outline", title: `${firstName(follower.name)} followed you`, sub: "Say hi", message: "Show my messages" });
      }
    } catch (e: any) { console.error("[city-circle] messages card failed:", e?.message || e); }
  }

  const seats: ExploreCard[] = [];
  if (serverFeatureEnabled("seatSlicing")) {
    try {
      const rows = await db.select({ destName: seatStreams.destName, availableSeats: seatStreams.availableSeats, lat: seatStreams.currentLat, lng: seatStreams.currentLng, isSimulated: seatStreams.isSimulated })
        .from(seatStreams).where(and(eq(seatStreams.status, "STREAMING"), gt(seatStreams.availableSeats, 0))).limit(400);
      seats.push(...seatCardsFrom(rows.map((r) => ({ ...r, lat: parseFloat(String(r.lat)), lng: parseFloat(String(r.lng)) })), lat, lng));
    } catch (e: any) { console.error("[city-circle] seat cards failed:", e?.message || e); }
  }

  if (seats[0]) cards.push(seats[0]);
  const live = facts?.live ?? [];
  if (live.length > 0) {
    const l = live[0];
    cards.push({ id: `live:${l.postId}`, kind: "live", icon: "radio-outline", title: `${firstName(l.name)} is live`, sub: `${l.viewers ? `${l.viewers} watching` : "Watch now"}${live.length > 1 ? ` · ${live.length - 1} more live` : ""}`, action: "live" });
  }

  const placeCards: ExploreCard[] = places.slice(0, 2).map((p) => ({ id: `place:${p.id}`, kind: "place" as const, icon: "location-outline", title: `Go to ${p.name}`, sub: `${p.typeLabel} · ${p.distanceKm} km`, message: p.message }));
  // Four cards at most, mixed: messages first, then a seat, who is live, a place, then more of each.
  if (placeCards[0]) cards.push(placeCards[0]);
  if (seats[1]) cards.push(seats[1]);
  if (placeCards[1]) cards.push(placeCards[1]);
  return cards.slice(0, 4);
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

const userIdOf = (vid: string | null) => (vid && vid.startsWith("u:") ? vid.slice(2) : null);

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
      const early = await exploreCards(userIdOf(await viewerId(req)), lat, lng, null, []);
      return res.json({ city: null, place, cards: early, message: "Travony has not opened a city circle where you are yet. You are early.", generatedAt: new Date().toISOString() });
    }
    const vid = await viewerId(req);
    const [facts, driversNear] = await Promise.all([
      cityFacts(city),
      storage.getAvailableDriversCount(lat, lng, 25).catch(() => 0),
    ]);
    const hereNow = vid ? touchPresence(city.slug, vid) : (presence.get(city.slug)?.size ?? 0);
    const places = pickPlaces(facts.places, lat, lng);
    const cards = await exploreCards(userIdOf(vid), lat, lng, facts, places);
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
      places,
      cards,
      note: open ? null : `Travony is still opening in ${city.name}, so rides may take longer to find a driver.`,
      generatedAt: new Date().toISOString(),
    });
  } catch (e: any) {
    console.error("[city-circle] failed:", e?.message || e);
    res.status(500).json({ message: "Your city circle is unavailable right now" });
  }
});
