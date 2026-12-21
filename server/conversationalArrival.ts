/**
 * Conversational AI + voice arrival planner (shared by noderoad.net & T Ride,
 * signed-in and guest, typed and spoken).
 *
 * Keeps the chat 100% conversational and dynamic-card-driven — no multi-field
 * forms dumped into the thread. When the rider taps "Airport run" or "Arrive on
 * time" (or speaks/types a destination + time), the assistant either asks one
 * short question with one-tap nearby chips or returns a live interactive
 * `arrival_plan` card ready to lock in one tap.
 */
import { eq } from "drizzle-orm";
import { db } from "./db";
import { hubs } from "@shared/schema";
import { parseForwardedText, llmExtractMoment, localToUtcIso } from "./momentPlanner";
import { planArrivalMoment, inferVenueTypeFromName, type VenueType } from "./arrivalMoment";

export interface ArrivalPoint {
  address: string;
  lat: number;
  lng: number;
}

export interface ArrivalHistoryEntry {
  role: "user" | "assistant";
  text: string;
}

export interface ArrivalFollowUp {
  id: string;
  label: string;
  icon: string;
  message: string;
}

export interface ConversationalArrivalResult {
  reply: string;
  card: {
    type: "arrival_plan";
    plan: any;
    requestBody: Record<string, any>;
    isFlight: boolean;
  } | null;
  followUps: ArrivalFollowUp[];
  needLocation?: boolean;
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function localDateForOffset(offsetMin: number, addDays = 0): string {
  const shifted = new Date(Date.now() + offsetMin * 60_000 + addDays * 86_400_000);
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
}

/** Quick, friendly 12h clock label for one-tap example chips (4h from now, rounded to the hour). */
function suggestedClockLabel(tzOffsetMinutes: number): string {
  const shifted = new Date(Date.now() + tzOffsetMinutes * 60_000 + 4 * 3600_000);
  const h24 = (shifted.getUTCHours() + (shifted.getUTCMinutes() >= 30 ? 1 : 0)) % 24;
  const suffix = h24 >= 12 ? "pm" : "am";
  const h12 = h24 % 12 || 12;
  return `${h12}${suffix}`;
}

/** Simple deterministic 12h/24h time extractor for casual chat ("at 8pm", "by 6:30 am", "19:30"). */
function extractCasualTime(text: string): string | null {
  const m12 = text.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  if (m12) {
    let hh = parseInt(m12[1], 10);
    const mm = m12[2] ? parseInt(m12[2], 10) : 0;
    const ap = m12[3].toLowerCase();
    if (hh >= 1 && hh <= 12 && mm >= 0 && mm <= 59) {
      if (ap === "pm" && hh !== 12) hh += 12;
      if (ap === "am" && hh === 12) hh = 0;
      return `${pad2(hh)}:${pad2(mm)}`;
    }
  }
  const m24 = text.match(/\b(?:at|by|before|for|leaves?\s+at)?\s*([01]?\d|2[0-3]):([0-5]\d)\b/i);
  if (m24) return `${pad2(parseInt(m24[1], 10))}:${m24[2]}`;
  return null;
}

/** Detect whether the user is talking about an airport/flight. */
function isAirportContext(text: string, history: ArrivalHistoryEntry[]): boolean {
  if (/\b(flight|airport|terminal|dxb|shj|auh|lhr|jfk|syd|ruH|jed|doh|kwi|bah|cai|ist|sin|bom|del|dac|khi|lhe|dam|alp|intl|international|domestic|bags|baggage|boarding)\b/i.test(text)) {
    return true;
  }
  const lastAssistant = [...history].reverse().find((h) => h.role === "assistant")?.text || "";
  return /\b(which airport|flight leave)\b/i.test(lastAssistant);
}

/** Find nearby curated airports or places to offer as one-tap chat chips (no form!). */
async function nearbyChips(
  isAirport: boolean,
  pickup: ArrivalPoint | null,
  tzOffsetMinutes: number
): Promise<ArrivalFollowUp[]> {
  const clock = suggestedClockLabel(tzOffsetMinutes);
  try {
    const rows = await db
      .select({ id: hubs.id, name: hubs.name, type: hubs.type, lat: hubs.lat, lng: hubs.lng })
      .from(hubs)
      .where(eq(hubs.status, "active"));

    const filtered = rows
      .filter((h) => (isAirport ? h.type === "airport" : h.type !== "airport"))
      .map((h) => ({
        ...h,
        dist: pickup ? haversineKm(pickup.lat, pickup.lng, Number(h.lat), Number(h.lng)) : 9999,
      }))
      .sort((a, b) => a.dist - b.dist);

    const nearby = pickup ? filtered.filter((h) => h.dist <= 120) : filtered;
    const picks = (nearby.length > 0 ? nearby : filtered).slice(0, 3);
    if (picks.length > 0) {
      return picks.map((p, idx) => ({
        id: `arr_chip_${idx}`,
        label: `${p.name} at ${clock}`,
        icon: isAirport ? "airplane-outline" : "time-outline",
        message: isAirport ? `Flight from ${p.name} at ${clock}` : `Arrive at ${p.name} by ${clock}`,
      }));
    }
  } catch {
    // non-fatal; fall back to clean examples
  }
  return isAirport
    ? [
        { id: "arr_ex_1", label: `Dubai Airport at ${clock}`, icon: "airplane-outline", message: `Flight from Dubai Airport at ${clock}` },
        { id: "arr_ex_2", label: `Sharjah Airport at ${clock}`, icon: "airplane-outline", message: `Flight from Sharjah Airport at ${clock}` },
      ]
    : [
        { id: "arr_ex_1", label: `Dubai Mall by ${clock}`, icon: "time-outline", message: `Arrive at Dubai Mall by ${clock}` },
      ];
}

/** Resolve a spoken/typed place name against curated hubs first, then Nominatim worldwide. */
async function resolveDestination(
  query: string,
  airportCode: string | null,
  isAirport: boolean,
  pickup: ArrivalPoint | null
): Promise<{ id: string | null; name: string; lat: number; lng: number; venueType: VenueType } | null> {
  const q = query.trim();
  const qLow = q.toLowerCase();
  const codeLow = airportCode?.toLowerCase() || "";

  // 1) Try curated mobility hubs first (matches IATA codes or names)
  try {
    const rows = await db
      .select({ id: hubs.id, name: hubs.name, type: hubs.type, lat: hubs.lat, lng: hubs.lng })
      .from(hubs)
      .where(eq(hubs.status, "active"));

    const matches = rows
      .filter((h) => {
        const n = h.name.toLowerCase();
        if (codeLow && n.includes(codeLow)) return true;
        if (qLow.length >= 3 && (n.includes(qLow) || qLow.includes(n))) return true;
        return false;
      })
      .map((h) => ({
        ...h,
        dist: pickup ? haversineKm(pickup.lat, pickup.lng, Number(h.lat), Number(h.lng)) : 9999,
      }))
      .sort((a, b) => a.dist - b.dist);

    if (matches.length > 0) {
      const m = matches[0];
      return {
        id: m.id,
        name: m.name,
        lat: Number(m.lat),
        lng: Number(m.lng),
        venueType: isAirport ? "airport" : inferVenueTypeFromName(m.name),
      };
    }
  } catch {
    // fall through to Nominatim
  }

  // 2) Worldwide geocoding via Nominatim
  try {
    const searchTerm = isAirport && !/airport/i.test(q) ? `${q} airport` : q;
    const url = new URL("https://nominatim.openstreetmap.org/search");
    url.searchParams.set("q", searchTerm);
    url.searchParams.set("format", "json");
    url.searchParams.set("limit", "3");
    if (pickup) {
      const d = 1.5;
      url.searchParams.set("viewbox", `${pickup.lng - d},${pickup.lat + d},${pickup.lng + d},${pickup.lat - d}`);
    }
    const resp = await fetch(url.toString(), {
      headers: { "User-Agent": "Travony/1.0 (https://noderoad.net)", "Accept-Language": "en" },
    });
    if (resp.ok) {
      const data: any[] = await resp.json();
      if (Array.isArray(data) && data.length > 0) {
        const first = data[0];
        const lat = parseFloat(first.lat);
        const lng = parseFloat(first.lon);
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          const cleanName = String(first.display_name || q).split(",").slice(0, 2).join(", ").trim();
          return {
            id: null,
            name: cleanName || q,
            lat,
            lng,
            venueType: isAirport ? "airport" : inferVenueTypeFromName(cleanName || q),
          };
        }
      }
    }
  } catch {
    // non-fatal
  }

  return null;
}

export async function handleConversationalArrival(opts: {
  text: string;
  history: ArrivalHistoryEntry[];
  pickup: ArrivalPoint | null;
  tzOffsetMinutes?: number;
}): Promise<ConversationalArrivalResult> {
  const tzOffset = typeof opts.tzOffsetMinutes === "number" && Number.isFinite(opts.tzOffsetMinutes)
    ? opts.tzOffsetMinutes
    : 0;
  const text = opts.text.trim();
  const isFlight = isAirportContext(text, opts.history);

  // Generic starter prompt ("Airport run", "I have a flight — when should I leave?", "Arrive on time", etc.)
  const isStarterOnly =
    /^(airport run|arrive on time|schedule an? arrival|i have a flight(\s*[—-]\s*when should i leave\??)?|i need to (be at|arrive at) a place (by a|on) time\.?)$/i.test(
      text
    );

  if (isStarterOnly) {
    const chips = await nearbyChips(isFlight, opts.pickup, tzOffset);
    return {
      reply: isFlight
        ? "Which airport and what time does your flight leave? Type, tap the mic, or pick one below."
        : "Where do you need to be and by what time? Type or tap the mic — for example, 'Dubai Mall by 6pm'.",
      card: null,
      followUps: chips,
    };
  }

  // Extract destination + date/time deterministically first, then LLM fallback
  const det = parseForwardedText(text);
  let destText = det.destinationText;
  let airportCode = det.airportCode;
  let localDate = det.localDate;
  let localTime = det.localTime || extractCasualTime(text);
  let momentAtUtc = det.momentAtUtc;

  // Strip time/filler words if deterministic parser didn't isolate destination
  if (!destText) {
    const cleaned = text
      .replace(/\b(i have a flight|flight|fly|flying|from|to|arrive at|be at|get to|take me to|need to be at|schedule an arrival|for|tomorrow|today|tonight|international|domestic|with bags|checked bags|no bags|luggage|on time)\b/gi, " ")
      .replace(/\b(at|by|before)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/gi, " ")
      .replace(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/gi, " ")
      .replace(/\b([01]?\d|2[0-3]):[0-5]\d\b/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length >= 2) destText = cleaned;
  }

  if (!destText || !localTime) {
    try {
      const llm = await llmExtractMoment(text);
      if (!destText && llm.destinationText) destText = llm.destinationText;
      if (!airportCode && llm.airportCode) airportCode = llm.airportCode;
      if (!localTime && llm.localTime) localTime = llm.localTime;
      if (!localDate && llm.localDate) localDate = llm.localDate;
      if (!localDate && llm.relativeDay === "tomorrow") localDate = localDateForOffset(tzOffset, 1);
      if (!localDate && llm.relativeDay === "today") localDate = localDateForOffset(tzOffset, 0);
    } catch {
      // non-fatal
    }
  }

  // Still missing destination or time? Ask cleanly in ONE sentence with quick chips — never a form!
  if (!destText && !airportCode) {
    const chips = await nearbyChips(isFlight, opts.pickup, tzOffset);
    return {
      reply: isFlight
        ? "Which airport are you flying from? You can type, speak, or tap one below."
        : "Where do you need to arrive? Tell me the place and time.",
      card: null,
      followUps: chips,
    };
  }

  if (!localTime && !momentAtUtc) {
    const placeLabel = destText || airportCode || "there";
    const c1 = suggestedClockLabel(tzOffset);
    const c2 = suggestedClockLabel(tzOffset + 120);
    return {
      reply: isFlight
        ? `What time does your flight from ${placeLabel} leave?`
        : `What time do you need to be at ${placeLabel}?`,
      card: null,
      followUps: [
        { id: "arr_t1", label: `${placeLabel} at ${c1}`, icon: isFlight ? "airplane-outline" : "time-outline", message: `${isFlight ? "Flight from " : "Arrive at "}${placeLabel} at ${c1}` },
        { id: "arr_t2", label: `${placeLabel} at ${c2}`, icon: isFlight ? "airplane-outline" : "time-outline", message: `${isFlight ? "Flight from " : "Arrive at "}${placeLabel} at ${c2}` },
      ],
    };
  }

  if (!opts.pickup) {
    return {
      reply: "Allow location access so I can calculate your pickup time and fixed price from where you are.",
      card: null,
      followUps: [],
      needLocation: true,
    };
  }

  // Resolve deadline ISO (if time already passed today, move to tomorrow automatically)
  let deadlineIso = momentAtUtc;
  if (!deadlineIso && localTime) {
    const tomorrowMentioned = /\btomorrow\b/i.test(text);
    const baseDate = localDate || localDateForOffset(tzOffset, tomorrowMentioned ? 1 : 0);
    deadlineIso = localToUtcIso(baseDate, localTime, tzOffset);
    if (deadlineIso && !localDate && !tomorrowMentioned && new Date(deadlineIso).getTime() <= Date.now() + 10 * 60_000) {
      deadlineIso = localToUtcIso(localDateForOffset(tzOffset, 1), localTime, tzOffset);
    }
  }

  if (!deadlineIso) {
    return {
      reply: "I didn't catch the exact time — try saying something like 'Dubai Airport at 8pm'.",
      card: null,
      followUps: [],
    };
  }

  const resolved = await resolveDestination(destText || airportCode || "", airportCode, isFlight, opts.pickup);
  if (!resolved) {
    return {
      reply: `I couldn't find "${destText || airportCode}". Try the full airport or place name.`,
      card: null,
      followUps: await nearbyChips(isFlight, opts.pickup, tzOffset),
    };
  }

  const domestic = /\bdomestic\b/i.test(text);
  const baggage = /\b(bags|baggage|checked|suitcase|luggage)\b/i.test(text) && !/\b(no bags|carry[- ]?on only|hand luggage only)\b/i.test(text);
  const profile = isFlight
    ? { flight_type: domestic ? ("domestic" as const) : ("international" as const), baggage }
    : { venue_type: resolved.venueType };

  const requestBody: Record<string, any> = {
    deadline: deadlineIso,
    origin: opts.pickup,
    tzOffsetMinutes: tzOffset,
    profile,
  };
  if (resolved.id) {
    requestBody.destinationId = resolved.id;
  } else {
    requestBody.destination = {
      name: resolved.name,
      lat: resolved.lat,
      lng: resolved.lng,
      venue_type: resolved.venueType,
    };
  }

  try {
    const plan = await planArrivalMoment({
      origin_lat_lng: { lat: opts.pickup.lat, lng: opts.pickup.lng },
      destination_entity_id: resolved.id || undefined,
      destination: resolved.id
        ? undefined
        : { name: resolved.name, lat: resolved.lat, lng: resolved.lng, venue_type: resolved.venueType },
      deadline_iso8601: deadlineIso,
      tz_offset_minutes: tzOffset,
      user_profile: profile,
    });
    return {
      reply: isFlight
        ? `Here's your pickup plan for ${plan.destination.name}:`
        : `Here's when you should leave for ${plan.destination.name}:`,
      card: {
        type: "arrival_plan",
        plan,
        requestBody,
        isFlight,
      },
      followUps: [],
    };
  } catch (err: any) {
    return {
      reply: err?.message || "I couldn't plan that arrival time — make sure the time is in the future.",
      card: null,
      followUps: [],
    };
  }
}
