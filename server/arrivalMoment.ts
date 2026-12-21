/**
 * GMP-1 arrival moment engine.
 *
 *   recommended pickup = deadline - (transit + venue buffer + walking buffer + variance buffer)
 *   latest safe pickup = deadline - (transit + venue buffer + walking buffer)
 *
 * Each part is returned with how it was worked out.
 *
 *  - transit: the dispatch engine's own travel-time estimate for the distance, plus the
 *    time-of-day traffic model already used by Name the Moment. NOT live traffic.
 *  - venue buffer: a table per venue type. Airport depends on flight type (domestic or
 *    international) and baggage drop, and uses the existing airport table when the airport is
 *    in it. Mosque is a calculated prayer time for the place and date minus wudu and parking.
 *    University, mall and office are fixed defaults. These are common guidance figures, not
 *    measured, and are labelled as such.
 *  - walking buffer: a fixed figure per venue type.
 *  - variance buffer: 95th percentile minus the median of REAL completed trip durations on
 *    similar trips (same region, distance within 30%, same time of day +-2 h, last 180 days,
 *    demo and test rides excluded). Needs at least MIN_VARIANCE_SAMPLES trips. With fewer, a
 *    stated default (20% of the transit time, at least 5 minutes) is used and the response
 *    says so.
 *
 * Not used, and said so in the response: live traffic, live airport terminal congestion.
 */
import { sql, eq } from "drizzle-orm";
import { db } from "./db";
import { hubs } from "@shared/schema";
import { storage } from "./storage";
import * as brain from "./bookingBrain";
import { calculateOptimalPrice } from "./aiEngine";
import {
  detectRegionFromCoordinatesWithFallback,
  getTimezoneOffsetMinutesForRegion,
} from "./regionService";
import { getPrayerTimesAround, PRAYER_NAMES, type PrayerName, type DayPrayerTimes } from "./prayerTimes";
import { AIRPORTS, trafficFactor } from "./momentPlanner";

export const VENUE_TYPES = ["airport", "mosque", "university", "mall", "office"] as const;
export type VenueType = (typeof VENUE_TYPES)[number];

export const MIN_VARIANCE_SAMPLES = 20;
export const DEFAULT_VARIANCE_FRACTION = 0.2;
export const DEFAULT_VARIANCE_MIN = 5;

/** Fixed venue buffers (minutes). Defaults based on common guidance, not measured by Travony. */
export const VENUE_BUFFERS = {
  airport: { domesticFloor: 90, domesticOffset: 60, internationalDefault: 180, baggageDrop: 20 },
  mosque: { wudu: 15, parking: 5 },
  university: { parking: 10, reachRoom: 5 },
  mall: { parking: 10 },
  office: { parkingLobby: 5, securityLift: 5 },
} as const;

export const WALKING_BUFFER_MIN: Record<VenueType, number> = { airport: 10, mosque: 3, university: 8, mall: 6, office: 4 };

export class ArrivalMomentError extends Error {
  constructor(public code: string, message: string, public httpStatus = 400) { super(message); }
}

// ---------------------------------------------------------------------------
// Pure arithmetic
// ---------------------------------------------------------------------------

/** Nearest-rank percentile (p in 0..100) of a list of numbers. */
export function percentile(values: number[], p: number): number {
  if (!values.length) throw new Error("no values");
  const s = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * s.length));
  return s[rank - 1];
}

export interface VenueBufferInput {
  venue: VenueType;
  flightType?: "domestic" | "international";
  baggage?: boolean;
  /** Minutes the existing airport table recommends at the terminal (international guidance). */
  airportTableMinutes?: number | null;
}
export interface VenueBuffer { minutes: number; parts: { label: string; minutes: number }[]; basis: string }

export function venueBuffer(i: VenueBufferInput): VenueBuffer {
  switch (i.venue) {
    case "airport": {
      const b = VENUE_BUFFERS.airport;
      const international = i.airportTableMinutes ?? b.internationalDefault;
      const flightType = i.flightType ?? "international";
      const checkin = flightType === "domestic" ? Math.max(b.domesticFloor, international - b.domesticOffset) : international;
      const parts = [{ label: `Be at the terminal before departure (${flightType})`, minutes: checkin }];
      if (i.baggage) parts.push({ label: "Baggage drop", minutes: b.baggageDrop });
      return {
        minutes: parts.reduce((a, p) => a + p.minutes, 0), parts,
        basis: i.airportTableMinutes != null
          ? "Travony's airport table (common guidance figures; check your airline). Domestic = table minus 60 min, at least 90."
          : "Default guidance for an airport not in Travony's table (check your airline).",
      };
    }
    case "mosque": {
      const parts = [{ label: "Wudu", minutes: VENUE_BUFFERS.mosque.wudu }, { label: "Parking", minutes: VENUE_BUFFERS.mosque.parking }];
      return { minutes: 20, parts, basis: "Fixed defaults, subtracted from the calculated prayer time." };
    }
    case "university": {
      const parts = [{ label: "Parking and entry", minutes: VENUE_BUFFERS.university.parking }, { label: "Reach the room", minutes: VENUE_BUFFERS.university.reachRoom }];
      return { minutes: 15, parts, basis: "Fixed defaults." };
    }
    case "mall": {
      const parts = [{ label: "Parking", minutes: VENUE_BUFFERS.mall.parking }];
      return { minutes: 10, parts, basis: "Fixed default." };
    }
    case "office": {
      const parts = [{ label: "Parking and lobby", minutes: VENUE_BUFFERS.office.parkingLobby }, { label: "Security and lift", minutes: VENUE_BUFFERS.office.securityLift }];
      return { minutes: 10, parts, basis: "Fixed defaults." };
    }
  }
}

export interface VarianceInput { durationsMin: number[]; transitMin: number }
export interface VarianceBuffer {
  minutes: number;
  method: "p95_minus_median" | "default";
  source: "empirical_p95" | "default_fallback";
  samples: number;
  min_samples: number;
  p95_min: number | null;
  median_min: number | null;
  label: string;
}

export function varianceBuffer(i: VarianceInput): VarianceBuffer {
  const n = i.durationsMin.length;
  if (n >= MIN_VARIANCE_SAMPLES) {
    const p95 = percentile(i.durationsMin, 95);
    const med = percentile(i.durationsMin, 50);
    return {
      minutes: Math.max(0, Math.ceil(p95 - med)), method: "p95_minus_median", source: "empirical_p95", samples: n, min_samples: MIN_VARIANCE_SAMPLES,
      p95_min: p95, median_min: med,
      label: `Real data: the 95th percentile (${p95} min) minus the median (${med} min) of ${n} completed trips on similar routes and times.`,
    };
  }
  const minutes = Math.max(DEFAULT_VARIANCE_MIN, Math.ceil(i.transitMin * DEFAULT_VARIANCE_FRACTION));
  return {
    minutes, method: "default", source: "default_fallback", samples: n, min_samples: MIN_VARIANCE_SAMPLES, p95_min: null, median_min: null,
    label: `Default, not measured: only ${n} similar completed trips exist (need ${MIN_VARIANCE_SAMPLES}). Using ${Math.round(DEFAULT_VARIANCE_FRACTION * 100)}% of the transit time, at least ${DEFAULT_VARIANCE_MIN} min.`,
  };
}

export interface ConfidenceInput {
  varianceSamples: number;
  entityKnown: boolean; // venue table entry / calculated prayer time actually used
  leadMinutes: number; // minutes between now and the recommended pickup
  rushHour: boolean;
}
export const CONFIDENCE_WEIGHTS = { data: 0.4, venue: 0.2, lead: 0.2, traffic: 0.2 } as const;

export function confidenceScore(i: ConfidenceInput) {
  const data = Math.min(1, i.varianceSamples / (3 * MIN_VARIANCE_SAMPLES));
  const venue = i.entityKnown ? 1 : 0.5;
  const lead = Math.max(0, Math.min(1, (i.leadMinutes - 15) / 105)); // 15 min -> 0, 2 h -> 1
  const traffic = i.rushHour ? 0.5 : 1;
  const score = data * CONFIDENCE_WEIGHTS.data + venue * CONFIDENCE_WEIGHTS.venue + lead * CONFIDENCE_WEIGHTS.lead + traffic * CONFIDENCE_WEIGHTS.traffic;
  return {
    score: Math.round(score * 100) / 100,
    inputs: {
      variance_data: { value: Math.round(data * 100) / 100, weight: CONFIDENCE_WEIGHTS.data, detail: `${i.varianceSamples} similar real trips (full marks at ${3 * MIN_VARIANCE_SAMPLES})` },
      venue_known: { value: venue, weight: CONFIDENCE_WEIGHTS.venue, detail: i.entityKnown ? "venue table or calculated prayer time used" : "generic default used" },
      lead_time: { value: Math.round(lead * 100) / 100, weight: CONFIDENCE_WEIGHTS.lead, detail: `${Math.round(i.leadMinutes)} min until the recommended pickup (0 at 15 min, full marks at 2 h)` },
      traffic_model: { value: traffic, weight: CONFIDENCE_WEIGHTS.traffic, detail: i.rushHour ? "rush hour by the time-of-day model (not live traffic)" : "off-peak by the time-of-day model (not live traffic)" },
    },
  };
}

export interface MomentCalcInput {
  deadline: Date;
  venue: VenueType;
  distanceKm: number;
  tzOffsetMinutes: number;
  now: Date;
  flightType?: "domestic" | "international";
  baggage?: boolean;
  airportTableMinutes?: number | null;
  durationsMin: number[];
  prayer?: { name: PrayerName; at: Date } | null;
}

export function calculateMoment(i: MomentCalcInput) {
  const effectiveDeadline = i.prayer ? i.prayer.at : i.deadline;
  const baseEta = brain.etaFromDistanceKm(i.distanceKm);
  const doorGuess = new Date(effectiveDeadline.getTime() - baseEta * 60_000);
  const factor = trafficFactor(doorGuess, i.tzOffsetMinutes, i.distanceKm);
  const trafficExtra = Math.ceil(baseEta * (factor - 1));
  const transit = baseEta + trafficExtra;
  const venue = venueBuffer({ venue: i.venue, flightType: i.flightType, baggage: i.baggage, airportTableMinutes: i.airportTableMinutes });
  const walking = WALKING_BUFFER_MIN[i.venue];
  const variance = varianceBuffer({ durationsMin: i.durationsMin, transitMin: transit });

  const lead = transit + venue.minutes + walking;
  const total = lead + variance.minutes;
  const recommended = new Date(effectiveDeadline.getTime() - total * 60_000);
  const latestSafe = new Date(effectiveDeadline.getTime() - lead * 60_000);
  const conf = confidenceScore({
    varianceSamples: variance.samples,
    entityKnown: i.venue === "mosque" ? !!i.prayer : i.venue === "airport" ? i.airportTableMinutes != null : i.venue !== "office",
    leadMinutes: (recommended.getTime() - i.now.getTime()) / 60_000,
    rushHour: factor > 1,
  });
  return {
    effective_deadline: effectiveDeadline,
    recommended_pickup: recommended,
    latest_safe_pickup: latestSafe,
    parts: {
      transit: {
        minutes: transit, base_eta_min: baseEta, traffic_factor: factor, traffic_extra_min: trafficExtra,
        method: "Dispatch engine travel-time estimate for the distance plus a time-of-day traffic model. Not live traffic.",
      },
      venue_buffer: venue,
      walking_buffer: { minutes: walking, method: "Fixed figure for this venue type." },
      variance_buffer: variance,
    },
    total_buffer_min: total,
    formula: `pickup = deadline - (${transit} transit + ${venue.minutes} venue + ${walking} walking + ${variance.minutes} variance) = deadline - ${total} min`,
    confidence: conf,
  };
}

// ---------------------------------------------------------------------------
// Data access
// ---------------------------------------------------------------------------

/** Real completed-trip durations (minutes) on similar routes and times. */
export async function loadSimilarDurations(opts: { regionCode: string; distanceKm: number; atUtc: Date; tzOffsetMinutes: number }): Promise<number[]> {
  const lo = opts.distanceKm * 0.7, hi = opts.distanceKm * 1.3;
  const localHour = new Date(opts.atUtc.getTime() + opts.tzOffsetMinutes * 60_000).getUTCHours();
  const rows = await db.execute(sql`
    SELECT EXTRACT(EPOCH FROM (r.completed_at - r.started_at)) / 60.0 AS minutes
    FROM rides r
    JOIN users c ON c.id = r.customer_id
    LEFT JOIN drivers d ON d.id = r.driver_id
    LEFT JOIN users du ON du.id = d.user_id
    WHERE r.status = 'completed' AND r.started_at IS NOT NULL AND r.completed_at IS NOT NULL
      AND r.completed_at > now() - interval '180 days'
      AND r.region_code = ${opts.regionCode}
      AND r.distance IS NOT NULL AND r.distance::numeric BETWEEN ${lo} AND ${hi}
      AND r.id NOT LIKE 'test-%'
      AND c.email IS DISTINCT FROM 'review-rider@travony.com'
      AND (du.email IS NULL OR du.email <> 'review-driver@travony.com')
      AND COALESCE(c.name, '') NOT ILIKE '%test%' AND COALESCE(c.name, '') NOT ILIKE 'demo%'
      AND COALESCE(du.name, '') NOT ILIKE '%test%' AND COALESCE(du.name, '') NOT ILIKE 'demo%'
      AND ABS(EXTRACT(HOUR FROM (r.started_at + (${opts.tzOffsetMinutes} * interval '1 minute'))) - ${localHour}) <= 2
      AND EXTRACT(EPOCH FROM (r.completed_at - r.started_at)) BETWEEN 120 AND 14400
    LIMIT 500`);
  return (rows.rows as any[]).map((r) => Number(r.minutes)).filter((n) => Number.isFinite(n));
}

const HUB_VENUE: Record<string, VenueType | undefined> = { airport: "airport", mosque: "mosque", university: "university", mall: "mall", coworking: "office" };

function parseLatLng(v: any): { lat: number; lng: number } {
  let lat: number, lng: number;
  if (typeof v === "string") { const [a, b] = v.split(","); lat = Number(a); lng = Number(b); }
  else { lat = Number(v?.lat); lng = Number(v?.lng); }
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new ArrivalMomentError("INVALID_ORIGIN", "origin_lat_lng must be \"lat,lng\" or { lat, lng } in decimal degrees.");
  }
  return { lat, lng };
}

function airportCodeFor(hubName: string, explicit?: string): string | null {
  if (explicit && AIRPORTS[explicit.toUpperCase()]) return explicit.toUpperCase();
  const name = hubName.toLowerCase();
  for (const [code, a] of Object.entries(AIRPORTS)) {
    const core = a.name.replace(/\s*\(.*\)/, "").toLowerCase();
    if (name.includes(code.toLowerCase()) || name.includes(core)) return code;
  }
  return null;
}

export interface WorldwideDestination {
  name: string;
  lat: number;
  lng: number;
  venue_type?: VenueType;
  airport_code?: string;
}

export interface MomentRequest {
  destination_entity_id?: string;
  destination?: WorldwideDestination;
  deadline_iso8601?: string;
  origin_lat_lng?: any;
  buffer_profile?: any;
}

export interface PlanDeps {
  now?: Date;
  prayerTimes?: (lat: number, lng: number, at: Date) => Promise<DayPrayerTimes[]>;
  durations?: typeof loadSimilarDurations;
  price?: (a: { oLat: number; oLng: number; dLat: number; dLng: number; region: string }) => Promise<{ total: number; currency: string }>;
  availableDrivers?: (lat: number, lng: number, radiusKm: number) => Promise<number>;
}

export function inferVenueTypeFromName(name: string): VenueType {
  if (/\b(airport|terminal|aeroport|aeropuerto|flughafen|intl)\b/i.test(name)) return "airport";
  if (/\b(mosque|masjid|jami)\b/i.test(name)) return "mosque";
  if (/\b(university|college|campus|institute)\b/i.test(name)) return "university";
  if (/\b(mall|shopping|galleria|plaza)\b/i.test(name)) return "mall";
  return "office";
}

function solarTimezoneOffsetMinutes(lng: number): number {
  return Math.max(-720, Math.min(840, Math.round(lng / 15) * 60));
}

export async function planArrivalMoment(req: MomentRequest, deps: PlanDeps = {}) {
  const now = deps.now ?? new Date();
  const id = String(req.destination_entity_id || "").trim();
  const hasWorldwideDest = !id && req.destination && typeof req.destination === "object";
  if (!id && !hasWorldwideDest) {
    throw new ArrivalMomentError("DESTINATION_REQUIRED", "destination_entity_id or destination ({ name, lat, lng }) is required.");
  }
  const deadline = new Date(String(req.deadline_iso8601 || ""));
  if (isNaN(deadline.getTime())) throw new ArrivalMomentError("INVALID_DEADLINE", "deadline_iso8601 must be an ISO-8601 time such as 2026-12-21T08:30:00+04:00.");
  const origin = parseLatLng(req.origin_lat_lng);

  const profile: any = typeof req.buffer_profile === "string" ? { venue_type: req.buffer_profile } : (req.buffer_profile || {});

  let entityId: string | null = null;
  let destName: string;
  let dest: { lat: number; lng: number };
  let venue: VenueType | undefined;
  let explicitAirportCode: string | undefined = profile.airport_code;

  if (id) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ArrivalMomentError("UNKNOWN_ENTITY", "destination_entity_id must be a Travony hub id (UUID). List hubs with GET /api/openclaw/hubs/browse.", 404);
    const [hub] = await db.select().from(hubs).where(eq(hubs.id, id)).limit(1);
    if (!hub) throw new ArrivalMomentError("UNKNOWN_ENTITY", "No hub with that destination_entity_id.", 404);
    const venueRaw = String(profile.venue_type || "").toLowerCase();
    venue = (VENUE_TYPES as readonly string[]).includes(venueRaw) ? (venueRaw as VenueType) : HUB_VENUE[hub.type];
    if (!venue) throw new ArrivalMomentError("VENUE_UNSUPPORTED", `This hub is a '${hub.type}'. Pass buffer_profile.venue_type as one of ${VENUE_TYPES.join(", ")}.`, 422);
    entityId = hub.id;
    destName = hub.name;
    dest = { lat: Number(hub.lat), lng: Number(hub.lng) };
  } else {
    const rawDest = req.destination!;
    const name = String(rawDest.name || "").trim().slice(0, 200);
    const dLat = Number(rawDest.lat), dLng = Number(rawDest.lng);
    if (!name || !Number.isFinite(dLat) || !Number.isFinite(dLng) || Math.abs(dLat) > 90 || Math.abs(dLng) > 180) {
      throw new ArrivalMomentError("INVALID_DESTINATION", "destination must include a place name and valid lat/lng coordinates.");
    }
    const venueRaw = String(profile.venue_type || rawDest.venue_type || "").toLowerCase();
    venue = (VENUE_TYPES as readonly string[]).includes(venueRaw) ? (venueRaw as VenueType) : inferVenueTypeFromName(name);
    destName = name;
    dest = { lat: dLat, lng: dLng };
    explicitAirportCode = explicitAirportCode || rawDest.airport_code;
  }

  const distanceKm = brain.calculateDistanceKm(origin.lat, origin.lng, dest.lat, dest.lng);
  if (distanceKm < 0.2) throw new ArrivalMomentError("TOO_CLOSE", "Origin and destination are the same place.");
  if (distanceKm > 150) throw new ArrivalMomentError("TOO_FAR", "That is too far for a scheduled arrival (150 km max).");

  // Time zone: calculated prayer day -> caller tz_offset_minutes -> configured region IANA timezone -> longitude fallback.
  let tzOffsetMinutes = 0;
  let prayer: { name: PrayerName; at: Date; source: string } | null = null;
  let prayerNote: string | null = null;
  const needPrayerTimes = venue === "mosque" && !!profile.prayer;
  if (venue === "mosque" && profile.prayer && !(PRAYER_NAMES as string[]).includes(String(profile.prayer))) {
    throw new ArrivalMomentError("INVALID_PRAYER", `buffer_profile.prayer must be one of ${PRAYER_NAMES.join(", ")}.`);
  }
  if (needPrayerTimes) {
    const days = await (deps.prayerTimes ?? getPrayerTimesAround)(dest.lat, dest.lng, deadline);
    tzOffsetMinutes = days[0]?.tzOffsetMinutes ?? 0;
    const name = profile.prayer as PrayerName;
    const candidates = days.map((d) => d.times[name]).filter(Boolean);
    const nearest = candidates.sort((a, b) => Math.abs(a.getTime() - deadline.getTime()) - Math.abs(b.getTime() - deadline.getTime()))[0];
    if (!nearest || Math.abs(nearest.getTime() - deadline.getTime()) > 12 * 3600_000) {
      throw new ArrivalMomentError("PRAYER_OUT_OF_RANGE", "No calculated time for that prayer within 12 hours of the deadline. Calculated times are available for the deadline's day and the next day.", 422);
    }
    prayer = { name, at: nearest, source: "Aladhan calculation, method 4 (Umm al-Qura), for the mosque's coordinates" };
    prayerNote = `Using the calculated ${name} time instead of the deadline you gave (${deadline.toISOString()}).`;
  } else {
    const destRegion = detectRegionFromCoordinatesWithFallback(dest.lat, dest.lng);
    const regionTz = destRegion.isConfiguredRegion ? getTimezoneOffsetMinutesForRegion(destRegion.regionCode, deadline) : null;
    tzOffsetMinutes = regionTz ?? solarTimezoneOffsetMinutes(dest.lng);
  }
  if (profile.tz_offset_minutes !== undefined && Number.isFinite(Number(profile.tz_offset_minutes))) {
    tzOffsetMinutes = Math.max(-840, Math.min(840, Math.round(Number(profile.tz_offset_minutes))));
  }

  const effective = prayer ? prayer.at : deadline;
  if (effective.getTime() > now.getTime() + 7 * 24 * 3600_000) throw new ArrivalMomentError("TOO_FAR_AHEAD", "The deadline must be within the next 7 days.");

  const originRegion = detectRegionFromCoordinatesWithFallback(origin.lat, origin.lng);
  const regionCode = originRegion.regionCode;
  const durations = await (deps.durations ?? loadSimilarDurations)({ regionCode, distanceKm, atUtc: effective, tzOffsetMinutes });
  const airportCode = venue === "airport" ? airportCodeFor(destName, explicitAirportCode) : null;
  const calc = calculateMoment({
    deadline, venue, distanceKm, tzOffsetMinutes, now,
    flightType: profile.flight_type === "domestic" ? "domestic" : "international",
    baggage: profile.baggage === true,
    airportTableMinutes: airportCode ? AIRPORTS[airportCode].minutes : null,
    durationsMin: durations, prayer,
  });
  if (calc.latest_safe_pickup.getTime() < now.getTime() + 10 * 60_000) {
    throw new ArrivalMomentError("TOO_SOON", "Even the latest safe pickup is under 10 minutes away, so a driver cannot be dispatched in time.", 422);
  }

  const pricing = deps.price
    ? await deps.price({ oLat: origin.lat, oLng: origin.lng, dLat: dest.lat, dLng: dest.lng, region: regionCode })
    : await calculateOptimalPrice(origin.lat, origin.lng, dest.lat, dest.lng, "economy", regionCode, { flat: true });
  const fare = Math.round(pricing.total * 100) / 100;

  let localDriversNearby: number | null = null;
  try {
    const countFn = deps.availableDrivers ?? ((lat: number, lng: number, radiusKm: number) => storage.getAvailableDriversCount(lat, lng, radiusKm));
    localDriversNearby = await countFn(origin.lat, origin.lng, 35);
  } catch {
    localDriversNearby = null;
  }
  const driversActive = localDriversNearby != null && localDriversNearby > 0;

  return {
    destination: { entity_id: entityId, name: destName, venue_type: venue, airport_code: airportCode, lat: dest.lat, lng: dest.lng, source: entityId ? "hub" : "worldwide" },
    deadline_iso8601: deadline.toISOString(),
    effective_deadline_iso8601: calc.effective_deadline.toISOString(),
    ...(prayer ? { prayer: { name: prayer.name, calculated_time: prayer.at.toISOString(), source: prayer.source, note: prayerNote } } : {}),
    recommended_pickup: calc.recommended_pickup.toISOString(),
    latest_safe_pickup: calc.latest_safe_pickup.toISOString(),
    parts: calc.parts,
    total_buffer_min: calc.total_buffer_min,
    variance_source: calc.parts.variance_buffer.source,
    formula: calc.formula,
    confidence_score: calc.confidence.score,
    confidence_inputs: calc.confidence.inputs,
    region_code: regionCode,
    is_configured_region: originRegion.isConfiguredRegion,
    tz_offset_minutes: tzOffsetMinutes,
    availability: {
      drivers_nearby: localDriversNearby,
      status: driversActive ? "drivers_active" : "no_local_drivers_yet",
      note: driversActive
        ? "Drivers are active near this pickup."
        : "No local drivers are online near this pickup right now. Timing and fare are ready to review or schedule ahead.",
    },
    locked_fare: {
      amount: fare, currency: pricing.currency, locked: false,
      note: originRegion.isConfiguredRegion
        ? "Flat price: no surge, no demand multiplier. It is locked on the booking when you also pass rider_phone and idempotency_key."
        : "International USD estimate: flat price with no surge. Local regional rates are not configured for this country yet.",
    },
    distance_km: Math.round(distanceKm * 10) / 10,
    not_used: ["Live traffic (a time-of-day model is used)", "Live airport terminal congestion (no data source)"],
    // internal: used when the caller also schedules the ride
    _internal: { origin, dest, regionCode, venue, fare, currency: pricing.currency, bufferMinutes: calc.total_buffer_min - parts_eta(calc), momentKind: venue },
  };
}

function parts_eta(calc: { parts: { transit: { base_eta_min: number } } }): number {
  return calc.parts.transit.base_eta_min;
}
