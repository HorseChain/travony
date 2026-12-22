/**
 * Famous places in the visitor's country for the "Where to?" step on /try.
 * Real places from Google Places (most reviewed first), kept for a day per area.
 * Without a key, or outside the countries Travony prices, the list is empty.
 */
import { detectRegionFromCoordinatesWithFallback } from "@shared/regionDetect";
import { getRegionByCode } from "./regionService";
import { calculateDistanceKm } from "./bookingBrain";
import { bumpWindow } from "./scheduledArrivals";

export type PlaceKind = "airport" | "mall" | "nature" | "landmark";
export interface FamousPlace { name: string; address: string; lat: number; lng: number; kind: PlaceKind }
export interface FamousAnswer { country: string | null; dialCode: string | null; places: FamousPlace[] }

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_REVIEWS = 500;
const SHOWN = 8;

interface Found extends FamousPlace { reviews: number }
const cache = new Map<string, { at: number; found: Found[] }>();

/** Which picture the page shows beside the place. */
function placeKind(name: string, types: string[] = []): PlaceKind {
  if (types.includes("airport")) return "airport";
  if (types.includes("shopping_mall") || /\b(mall|souk|market)\b/i.test(name)) return "mall";
  if (types.includes("park") || types.includes("natural_feature") || /\b(beach|park|garden|island)\b/i.test(name)) return "nature";
  return "landmark";
}

async function search(query: string, at: { lat: number; lng: number }, key: string): Promise<Found[]> {
  const params = new URLSearchParams({ query, key, language: "en", location: `${at.lat},${at.lng}`, radius: "50000" });
  const res = await fetch(`https://maps.googleapis.com/maps/api/place/textsearch/json?${params}`);
  const data: any = res.ok ? await res.json() : null;
  if (!data || (data.status !== "OK" && data.status !== "ZERO_RESULTS")) throw new Error(`Places search: ${data?.status || res.status}`);
  return (data.results || [])
    .filter((r: any) => r.name && r.geometry?.location && !r.types?.includes("travel_agency"))
    .map((r: any) => ({
      name: String(r.name),
      address: r.formatted_address ? `${r.name}, ${r.formatted_address}` : String(r.name),
      lat: r.geometry.location.lat,
      lng: r.geometry.location.lng,
      kind: placeKind(String(r.name), r.types),
      reviews: Number(r.user_ratings_total) || 0,
    }));
}

export async function famousPlaces(at: { lat: number; lng: number }, maxKm: number): Promise<FamousAnswer> {
  const { regionCode, isConfiguredRegion } = detectRegionFromCoordinatesWithFallback(at.lat, at.lng);
  const region = isConfiguredRegion ? await getRegionByCode(regionCode) : null;
  if (!region) return { country: null, dialCode: null, places: [] };
  const answer = { country: region.name, dialCode: region.phoneCode };

  const key = process.env.GOOGLE_API_KEY;
  const cell = `${regionCode}:${Math.round(at.lat * 2)}:${Math.round(at.lng * 2)}`;
  let entry = cache.get(cell);
  if ((!entry || Date.now() - entry.at > DAY_MS) && key && bumpWindow("famous:google", 200, DAY_MS)) {
    try {
      const lists = await Promise.all([
        search(`famous places in ${region.name}`, at, key),
        search(`international airport and biggest shopping mall in ${region.name}`, at, key),
      ]);
      const byName = new Map(lists.flat().map((p) => [p.name.toLowerCase(), p]));
      entry = { at: Date.now(), found: [...byName.values()].filter((p) => p.reviews >= MIN_REVIEWS).sort((a, b) => b.reviews - a.reviews) };
      if (cache.size > 500) cache.clear();
      cache.set(cell, entry);
    } catch (e: any) {
      console.error("[try] famous places:", e?.message || e);
    }
  }

  const places = (entry?.found || [])
    .filter((p) => {
      const km = calculateDistanceKm(at.lat, at.lng, p.lat, p.lng);
      return km > 0.5 && km <= maxKm;
    })
    .slice(0, SHOWN)
    .map(({ name, address, lat, lng, kind }) => ({ name, address, lat, lng, kind }));
  return { ...answer, places };
}
