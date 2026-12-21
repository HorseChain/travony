/**
 * "Name the Moment" — the public planner behind the noderoad.net homepage.
 *
 * The rider names the moment (flight departure, lecture start, hotel / mall
 * arrival, prayer time). We work BACK from it to a pickup time, price the
 * ride once with NO dynamic multipliers, lock that fare on the booking, and
 * hand the booking to the existing On-Time Arrivals engine
 * (server/scheduledArrivals.ts). There is no second scheduler here: this
 * file only plans, prices and inserts a `scheduled_arrivals` row.
 *
 * Endpoints
 *   GET  /api/moment/status   — switch state, airports, tested voice languages
 *   POST /api/moment/plan     — plan + locked fare quote (no booking)
 *   POST /api/moment/book     — re-plans server-side, requires the quoted fare to match
 *   POST /api/moment/parse    — forwarded text / calendar invite → draft to CONFIRM
 *   POST /api/moment/voice    — browser voice bar: speech → card fields (+ quote)
 *
 * Trust rules
 *   - The fare is always computed on the server from coordinates. It is never
 *     read from pasted text, speech or the request body (quotedFare is only
 *     compared, never used).
 *   - Parsed / spoken details are drafts. Nothing is booked until the person
 *     confirms the card and submits name + phone.
 *   - Traffic is a time-of-day model, NOT a live traffic feed. Say so.
 */
import { Router } from "express";
import fs from "fs";
import path from "path";
import { and, eq } from "drizzle-orm";
import { db } from "./db";
import { scheduledArrivals, hubs as hubsTable } from "@shared/schema";
import { storage } from "./storage";
import { calculateOptimalPrice } from "./aiEngine";
import {
  detectRegionFromCoordinates,
  detectRegionFromCoordinatesWithFallback,
  getRegionByCode,
} from "./regionService";
import { serverFeatureEnabled } from "./featureFlags";
import * as brain from "./bookingBrain";
import {
  DISPATCH_LEAD_MIN,
  MAX_ACTIVE_PER_GUEST,
  bumpWindow,
  callerIp,
} from "./scheduledArrivals";
import {
  DIDNT_CATCH,
  allowVoiceIp,
  bumpVoiceGlobal,
  isAffirmative,
  isNegative,
  speakInRiderLanguage,
  synthesize,
  toTurnText,
  transcribeBase64,
  voiceGlobalExhausted,
} from "./voiceAssistant";
import { openai as llm } from "./replit_integrations/audio/client";

export const momentRouter = Router();

// ---------------------------------------------------------------------------
// Moment types and buffers
// ---------------------------------------------------------------------------

export const MOMENT_KINDS = ["flight", "lecture", "hotel", "mall", "prayer"] as const;
export type MomentKind = (typeof MOMENT_KINDS)[number];

/** Minutes before the named moment that the rider should be AT THE DOOR. */
export const LEAD_MINUTES: Record<Exclude<MomentKind, "flight">, number> = {
  lecture: 15, // walk to the room and sit down
  hotel: 10,
  mall: 10,
  prayer: 15, // wudu buffer
};

/**
 * Typical recommended time to be at the terminal before departure. These are
 * common guidance figures, not airline rules: always check the airline.
 */
export const AIRPORTS: Record<string, { name: string; minutes: number; query: string }> = {
  DXB: { name: "Dubai International (DXB)", minutes: 180, query: "Dubai International Airport" },
  DWC: { name: "Al Maktoum International (DWC)", minutes: 150, query: "Al Maktoum International Airport" },
  AUH: { name: "Abu Dhabi International (AUH)", minutes: 180, query: "Abu Dhabi International Airport" },
  SHJ: { name: "Sharjah International (SHJ)", minutes: 150, query: "Sharjah International Airport" },
  DOH: { name: "Hamad International (DOH)", minutes: 180, query: "Hamad International Airport" },
  RUH: { name: "King Khalid International (RUH)", minutes: 180, query: "King Khalid International Airport" },
  JED: { name: "King Abdulaziz International (JED)", minutes: 180, query: "King Abdulaziz International Airport" },
  KWI: { name: "Kuwait International (KWI)", minutes: 180, query: "Kuwait International Airport" },
  BAH: { name: "Bahrain International (BAH)", minutes: 150, query: "Bahrain International Airport" },
  MCT: { name: "Muscat International (MCT)", minutes: 150, query: "Muscat International Airport" },
};

const DEFAULT_AIRPORT_MINUTES = 180;

const CATEGORY_FOR_KIND: Record<MomentKind, string> = {
  flight: "airport",
  lecture: "university",
  hotel: "hotel",
  mall: "mall",
  prayer: "mosque",
};

const KIND_LABEL: Record<MomentKind, string> = {
  flight: "Flight",
  lecture: "Lecture",
  hotel: "Hotel",
  mall: "Mall",
  prayer: "Prayer",
};

// ---------------------------------------------------------------------------
// Pure planning
// ---------------------------------------------------------------------------

function distanceKmBetween(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Same straight-line speed assumption the dispatch engine uses (25 km/h). */
function baseEtaMin(distanceKm: number): number {
  return Math.max(2, Math.round((distanceKm / 25) * 60));
}

/**
 * Time-of-day traffic model for the hour the rider is travelling.
 * Mon–Fri 07–09 and 17–19 local: heavier traffic. This is NOT live traffic.
 */
export function trafficFactor(doorAtUtc: Date, tzOffsetMinutes: number, distanceKm: number): number {
  const local = new Date(doorAtUtc.getTime() + tzOffsetMinutes * 60_000);
  const hour = local.getUTCHours();
  const dow = local.getUTCDay();
  const weekend = dow === 0 || dow === 6;
  if (weekend) return 1;
  if ((hour >= 7 && hour <= 9) || (hour >= 17 && hour <= 19)) return distanceKm > 10 ? 1.25 : 1.15;
  return 1;
}

export interface MomentPlanInput {
  kind: MomentKind;
  momentAt: Date;
  airportCode?: string | null;
  distanceKm: number;
  tzOffsetMinutes: number;
}

export interface MomentTimes {
  doorAt: Date;
  pickupAt: Date;
  dispatchAt: Date;
  leadMin: number;
  leadLabel: string;
  etaMin: number;
  trafficFactor: number;
  trafficExtraMin: number;
  safetyMin: number;
  /** Goes into scheduled_arrivals.buffer_minutes (traffic extra + safety). */
  bufferMinutes: number;
}

export function planTimes(input: MomentPlanInput): MomentTimes {
  let leadMin: number;
  let leadLabel: string;
  if (input.kind === "flight") {
    const ap = input.airportCode ? AIRPORTS[input.airportCode.toUpperCase()] : undefined;
    leadMin = ap?.minutes ?? DEFAULT_AIRPORT_MINUTES;
    leadLabel = ap
      ? `${Math.floor(leadMin / 60)}h${leadMin % 60 ? ` ${leadMin % 60}m` : ""} at the terminal before departure (${ap.name})`
      : `${Math.floor(leadMin / 60)}h at the terminal before departure (default for an airport we have no table entry for)`;
  } else {
    leadMin = LEAD_MINUTES[input.kind];
    leadLabel =
      input.kind === "prayer"
        ? `${leadMin} min before the prayer, for wudu`
        : `${leadMin} min before it starts`;
  }
  const doorAt = new Date(input.momentAt.getTime() - leadMin * 60_000);
  const etaMin = baseEtaMin(input.distanceKm);
  const factor = trafficFactor(doorAt, input.tzOffsetMinutes, input.distanceKm);
  const trafficExtraMin = Math.ceil(etaMin * (factor - 1));
  const safetyFloor = input.kind === "flight" ? 10 : 5;
  const safetyMin = Math.max(safetyFloor, Math.ceil(etaMin * 0.15));
  const bufferMinutes = trafficExtraMin + safetyMin;
  // Identical to computeTimes() in scheduledArrivals.ts:
  // pickup = door − (eta + buffer); dispatch = pickup − DISPATCH_LEAD_MIN.
  const pickupAt = new Date(doorAt.getTime() - (etaMin + bufferMinutes) * 60_000);
  const dispatchAt = new Date(pickupAt.getTime() - DISPATCH_LEAD_MIN * 60_000);
  return { doorAt, pickupAt, dispatchAt, leadMin, leadLabel, etaMin, trafficFactor: factor, trafficExtraMin, safetyMin, bufferMinutes };
}

// ---------------------------------------------------------------------------
// Input handling shared by plan / book / voice
// ---------------------------------------------------------------------------

interface Point {
  lat: number;
  lng: number;
  address: string;
}

function parsePoint(raw: any): Point | null {
  if (!raw || typeof raw !== "object") return null;
  const lat = Number(raw.lat);
  const lng = Number(raw.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const address =
    typeof raw.address === "string" && raw.address.trim()
      ? raw.address.trim().slice(0, 300)
      : `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  return { lat, lng, address };
}

class PlanError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

function parseTz(raw: any): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-14 * 60, Math.min(14 * 60, Math.round(n)));
}

export interface MomentPlan {
  kind: MomentKind;
  momentAt: string;
  doorAt: string;
  pickupAt: string;
  dispatchAt: string;
  airportCode: string | null;
  pickup: Point;
  dest: Point;
  distanceKm: number;
  etaMin: number;
  leadMin: number;
  leadLabel: string;
  trafficFactor: number;
  trafficExtraMin: number;
  safetyMin: number;
  bufferMinutes: number;
  fare: number;
  currency: string;
  regionCode: string;
  fareNote: string;
  explain: string[];
  trafficNote: string;
}

async function buildPlan(body: any, now = new Date()): Promise<MomentPlan> {
  const kind = String(body?.kind || "") as MomentKind;
  if (!MOMENT_KINDS.includes(kind)) throw new PlanError("Pick what kind of moment this is");

  const momentAt = new Date(String(body?.momentAt || ""));
  if (isNaN(momentAt.getTime())) throw new PlanError("Pick the date and time");
  if (momentAt.getTime() > now.getTime() + 7 * 24 * 3600_000) throw new PlanError("The moment must be within the next 7 days");

  const pickup = parsePoint(body?.pickup);
  if (!pickup) throw new PlanError("Share your location or pick a pickup place");

  let airportCode: string | null = null;
  if (kind === "flight") {
    const code = String(body?.airportCode || "").toUpperCase().trim();
    if (code && !/^[A-Z]{3}$/.test(code)) throw new PlanError("Airport code looks wrong");
    airportCode = code || null;
  }

  let dest = parsePoint(body?.dest);
  if (!dest && kind === "flight" && airportCode && AIRPORTS[airportCode]) {
    const found = await brain.searchPlaces(AIRPORTS[airportCode].query, pickup, 1);
    if (found[0]) dest = { lat: found[0].lat, lng: found[0].lng, address: found[0].address };
  }
  if (!dest) throw new PlanError(kind === "flight" ? "Choose your departure airport" : "Choose where you need to be");

  const distanceKm = distanceKmBetween(pickup.lat, pickup.lng, dest.lat, dest.lng);
  if (distanceKm < 0.2) throw new PlanError("Pickup and destination can't be the same place");
  if (distanceKm > 150) throw new PlanError("That is too far for a scheduled arrival — pick a closer pickup point");

  const tz = parseTz(body?.tzOffsetMinutes);
  const times = planTimes({ kind, momentAt, airportCode, distanceKm, tzOffsetMinutes: tz });
  if (times.pickupAt.getTime() < now.getTime() + 10 * 60_000) {
    throw new PlanError("That is too soon to plan a pickup — the driver needs at least 10 minutes");
  }

  const regionCode = detectRegionFromCoordinates(pickup.lat, pickup.lng);
  const pricing = await calculateOptimalPrice(pickup.lat, pickup.lng, dest.lat, dest.lng, "economy", regionCode, { flat: true });
  const fare = Math.round(pricing.total * 100) / 100;

  const trafficNote =
    times.trafficFactor > 1
      ? `Rush-hour model adds ${times.trafficExtraMin} min (time-of-day estimate, not a live traffic feed).`
      : "Off-peak by our time-of-day model (not a live traffic feed).";

  return {
    kind,
    momentAt: momentAt.toISOString(),
    doorAt: times.doorAt.toISOString(),
    pickupAt: times.pickupAt.toISOString(),
    dispatchAt: times.dispatchAt.toISOString(),
    airportCode,
    pickup,
    dest,
    distanceKm: Math.round(distanceKm * 10) / 10,
    etaMin: times.etaMin,
    leadMin: times.leadMin,
    leadLabel: times.leadLabel,
    trafficFactor: times.trafficFactor,
    trafficExtraMin: times.trafficExtraMin,
    safetyMin: times.safetyMin,
    bufferMinutes: times.bufferMinutes,
    fare,
    currency: pricing.currency,
    regionCode,
    fareNote: "Locked when you book. No surge, no demand pricing, no change after dispatch.",
    explain: [
      `Be at the door ${times.leadLabel}.`,
      `Drive about ${times.etaMin} min.`,
      times.trafficExtraMin > 0 ? `+${times.trafficExtraMin} min for traffic.` : "No extra traffic time.",
      `+${times.safetyMin} min safety margin.`,
    ],
    trafficNote,
  };
}

// ---------------------------------------------------------------------------
// Tested voice languages (written by scripts/test-voice-languages.ts)
// ---------------------------------------------------------------------------

export interface TestedLanguage { code: string; name: string }

function readTestedLanguages(): { testedAt: string | null; languages: TestedLanguage[] } {
  try {
    const raw = fs.readFileSync(path.resolve(process.cwd(), "server", "voiceLanguagesTested.json"), "utf-8");
    const parsed = JSON.parse(raw);
    const languages = Array.isArray(parsed.languages)
      ? parsed.languages.filter((l: any) => l && typeof l.code === "string" && typeof l.name === "string")
      : [];
    return { testedAt: typeof parsed.testedAt === "string" ? parsed.testedAt : null, languages };
  } catch {
    return { testedAt: null, languages: [] };
  }
}

// ---------------------------------------------------------------------------
// Draft extraction: pasted confirmations (deterministic first) + LLM fallback
// ---------------------------------------------------------------------------

export interface MomentDraft {
  kind: MomentKind | null;
  destinationText: string | null;
  airportCode: string | null;
  /** Local wall-clock fields (what the person sees on the card). */
  localDate: string | null; // YYYY-MM-DD
  localTime: string | null; // HH:mm
  /** Present only when the source carried an explicit UTC instant. */
  momentAtUtc: string | null;
  source: "calendar" | "flight" | "hotel" | "assistant" | "none";
  notes: string[];
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function validDate(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

function findDate(text: string): string | null {
  let m = text.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (m) return validDate(+m[1], +m[2], +m[3]);
  m = text.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(20\d{2})\b/);
  if (m) {
    const mon = MONTHS[m[2].toLowerCase()] ?? MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (mon) return validDate(+m[3], mon, +m[1]);
  }
  m = text.match(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})\b/);
  if (m) {
    const mon = MONTHS[m[1].toLowerCase()] ?? MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mon) return validDate(+m[3], mon, +m[2]);
  }
  return null; // numeric dd/mm vs mm/dd is ambiguous — leave it for the person to set
}

function findTime(text: string, near?: RegExp): string | null {
  const scope = near ? (text.match(near)?.[0] ?? "") : text;
  if (!scope) return null;
  let m = scope.match(/\b(\d{1,2}):(\d{2})\s*(am|pm|AM|PM)?\b/);
  if (m) {
    let h = +m[1];
    const mi = +m[2];
    const ap = m[3]?.toLowerCase();
    if (ap === "pm" && h < 12) h += 12;
    if (ap === "am" && h === 12) h = 0;
    if (h > 23 || mi > 59) return null;
    return `${pad(h)}:${pad(mi)}`;
  }
  m = scope.match(/\b(\d{1,2})\s*(am|pm)\b/i);
  if (m) {
    let h = +m[1];
    const ap = m[2].toLowerCase();
    if (h < 1 || h > 12) return null;
    if (ap === "pm" && h < 12) h += 12;
    if (ap === "am" && h === 12) h = 0;
    return `${pad(h)}:00`;
  }
  return null;
}

const FLIGHT_STOPWORDS = new Set(["THE", "AND", "FOR", "YOU", "ARE", "NOT", "ALL", "PDF", "USD", "AED", "SAR", "QAR", "EUR", "GBP", "VAT", "TAX", "FAX", "WWW", "COM", "NET", "ORG"]);

export function parseForwardedText(raw: string): MomentDraft {
  const text = String(raw || "").replace(/\r/g, "").slice(0, 8000);
  const draft: MomentDraft = {
    kind: null, destinationText: null, airportCode: null,
    localDate: null, localTime: null, momentAtUtc: null, source: "none", notes: [],
  };

  // 1) Calendar invite (ICS)
  const dtstart = text.match(/^DTSTART(?:;[^:\n]*)?:(\d{8})T(\d{6})(Z?)/m);
  if (dtstart) {
    const d = dtstart[1];
    const t = dtstart[2];
    const date = validDate(+d.slice(0, 4), +d.slice(4, 6), +d.slice(6, 8));
    if (date) {
      draft.source = "calendar";
      draft.localDate = date;
      draft.localTime = `${t.slice(0, 2)}:${t.slice(2, 4)}`;
      if (dtstart[3] === "Z") draft.momentAtUtc = `${date}T${draft.localTime}:00.000Z`;
      const loc = text.match(/^LOCATION:(.+)$/m);
      if (loc) draft.destinationText = loc[1].replace(/\\,/g, ",").trim().slice(0, 160);
      const summary = (text.match(/^SUMMARY:(.+)$/m)?.[1] || "").toLowerCase();
      if (/lecture|class|lesson|exam|seminar|university|college|school/.test(summary)) draft.kind = "lecture";
      else if (/flight|airport/.test(summary)) draft.kind = "flight";
      else if (/hotel|check-?in/.test(summary)) draft.kind = "hotel";
      else if (/prayer|jumu|friday/.test(summary)) draft.kind = "prayer";
      draft.notes.push("Read from a calendar invite. Check the time zone before you confirm.");
    }
  }

  // 2) Flight confirmation
  const lower = text.toLowerCase();
  const looksFlight = /\b(flight|boarding|depart(?:s|ure)?|itinerary|e-?ticket)\b/.test(lower);
  if (looksFlight && draft.source !== "calendar") {
    draft.source = "flight";
    draft.kind = "flight";
    const route = text.match(/\b([A-Z]{3})\s*(?:→|->|–|—|-|to)\s*([A-Z]{3})\b/);
    let from: string | null = null;
    if (route && !FLIGHT_STOPWORDS.has(route[1])) from = route[1];
    if (!from) {
      const paren = text.match(/\(([A-Z]{3})\)/);
      if (paren && AIRPORTS[paren[1]]) from = paren[1];
    }
    if (from) {
      draft.airportCode = from;
      draft.destinationText = AIRPORTS[from]?.name ?? `${from} airport`;
    }
    const depSegment = text.match(/depart[^\n]{0,80}/i)?.[0] ?? text.match(/[^\n]*\bboarding\b[^\n]*/i)?.[0] ?? "";
    draft.localTime = findTime(depSegment) ?? findTime(text);
    draft.localDate = findDate(depSegment) ?? findDate(text);
    draft.notes.push("Departure time, not check-in. We subtract the airport lead time ourselves.");
  }

  // 3) Hotel booking
  if (draft.source === "none" && /\b(hotel|resort|check-?in|reservation|booking\.com)\b/i.test(text)) {
    draft.source = "hotel";
    draft.kind = "hotel";
    const nameLine = text.split("\n").map((l) => l.trim()).find((l) => /\b(hotel|resort|suites?|inn)\b/i.test(l) && l.length < 100 && !/check-?in|confirm|reservation|booking/i.test(l));
    if (nameLine) draft.destinationText = nameLine.replace(/^(hotel|property|name)\s*[:\-]\s*/i, "").slice(0, 100);
    const ci = text.match(/check-?in[^\n]{0,60}/i)?.[0] ?? "";
    draft.localTime = findTime(ci);
    draft.localDate = findDate(ci) ?? findDate(text);
  }

  if (draft.source === "none") draft.notes.push("Couldn't find details we trust. Fill in the card yourself.");
  return draft;
}

function numbersIn(text: string): Set<number> {
  return new Set((text.match(/\d+/g) || []).map((n) => parseInt(n, 10)));
}

/** True only if the extracted time could have come from digits the person actually wrote or said. */
function timeSupportedByText(time: string, text: string): boolean {
  const nums = numbersIn(text);
  const [h, mi] = time.split(":").map(Number);
  const hourOk = nums.has(h) || nums.has(h % 12) || (h % 12 === 0 && nums.has(12));
  const minuteOk = mi === 0 || nums.has(mi);
  return hourOk && minuteOk;
}

const LLM_MODEL = "gpt-6-luna";

export async function llmExtractMoment(text: string): Promise<Partial<MomentDraft> & { relativeDay?: "today" | "tomorrow" | null }> {
  try {
    const resp = await llm.chat.completions.create({
      model: LLM_MODEL,
      max_completion_tokens: 300,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            'A person (any language) told a ride service where they must be and when. Extract ONLY what was said. Respond as JSON: {"kind":"flight|lecture|hotel|mall|prayer|null","destination":string|null,"airport_code":"IATA 3 letters"|null,"day":"today|tomorrow|YYYY-MM-DD"|null,"time":"HH:mm 24h"|null,"time_quote":"the exact words, copied letter for letter from the text, that state the time"|null}. For a flight, time is the DEPARTURE time. Use null for anything not stated. Never invent a time, date or price.',
        },
        { role: "user", content: text.slice(0, 1500) },
      ],
    });
    const j = JSON.parse(resp.choices[0]?.message?.content || "{}");
    const out: any = {};
    if (MOMENT_KINDS.includes(j.kind)) out.kind = j.kind;
    if (typeof j.destination === "string" && j.destination.trim()) out.destinationText = j.destination.trim().slice(0, 120);
    if (typeof j.airport_code === "string" && /^[A-Za-z]{3}$/.test(j.airport_code)) out.airportCode = j.airport_code.toUpperCase();
    if (typeof j.time === "string" && /^\d{1,2}:\d{2}$/.test(j.time)) {
      const [h, m] = j.time.split(":").map(Number);
      const t = `${pad(h)}:${pad(m)}`;
      // Grounding: the time must come from digits that were written/said, or from
      // words (e.g. "siete", "سبعة") that the model quotes verbatim from the text.
      const quote = typeof j.time_quote === "string" ? j.time_quote.trim() : "";
      const quoted = quote.length >= 1 && text.toLowerCase().includes(quote.toLowerCase());
      if (h < 24 && m < 60 && (timeSupportedByText(t, text) || quoted)) out.localTime = t;
    }
    if (j.day === "today" || j.day === "tomorrow") out.relativeDay = j.day;
    else if (typeof j.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(j.day)) {
      const [y, mo, d] = j.day.split("-").map(Number);
      if (numbersIn(text).has(d) && validDate(y, mo, d)) out.localDate = j.day;
    }
    return out;
  } catch (err: any) {
    console.error("[moment] LLM extraction failed (draft stays empty):", err?.message || err);
    return {};
  }
}

function localDateFor(rel: "today" | "tomorrow", tzOffsetMinutes: number, now = new Date()): string {
  const local = new Date(now.getTime() + tzOffsetMinutes * 60_000 + (rel === "tomorrow" ? 24 * 3600_000 : 0));
  return `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}`;
}

/** Local wall-clock date+time → UTC ISO, given minutes east of UTC. */
export function localToUtcIso(date: string, time: string, tzOffsetMinutes: number): string | null {
  const m = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const t = time.match(/^(\d{2}):(\d{2})$/);
  if (!m || !t) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +t[1], +t[2], 0, 0) - tzOffsetMinutes * 60_000;
  return new Date(ms).toISOString();
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

function schedulingOff(res: any) {
  return res.status(503).json({
    error: "Scheduled arrivals are not switched on for this server yet.",
    code: "scheduling_disabled",
  });
}

momentRouter.get("/api/moment/status", (_req, res) => {
  const tested = readTestedLanguages();
  res.json({
    schedulingEnabled: serverFeatureEnabled("onTimeArrivals"),
    kinds: MOMENT_KINDS.map((k) => ({
      kind: k,
      label: KIND_LABEL[k],
      leadMin: k === "flight" ? null : LEAD_MINUTES[k as Exclude<MomentKind, "flight">],
    })),
    airports: Object.entries(AIRPORTS).map(([code, a]) => ({ code, name: a.name, minutes: a.minutes })),
    defaultAirportMinutes: DEFAULT_AIRPORT_MINUTES,
    voice: { testedLanguages: tested.languages, testedAt: tested.testedAt },
    traffic: "time-of-day model, not a live feed",
  });
});

function rateLimit(req: any, res: any, name: string, perMin: number): boolean {
  const ip = callerIp(req);
  if (!bumpWindow(`moment-${name}:${ip}`, perMin, 60_000)) {
    res.status(429).json({ error: "Too many requests — give it a minute" });
    return false;
  }
  return true;
}

momentRouter.post("/api/moment/plan", async (req, res) => {
  if (!rateLimit(req, res, "plan", 30)) return;
  if (!serverFeatureEnabled("onTimeArrivals")) return schedulingOff(res);
  try {
    res.json(await buildPlan(req.body));
  } catch (err: any) {
    if (err instanceof PlanError) return res.status(err.status).json({ error: err.message });
    console.error("[moment] plan error:", err);
    res.status(500).json({ error: "Couldn't plan that — try again" });
  }
});

momentRouter.post("/api/moment/book", async (req, res) => {
  const ip = callerIp(req);
  const DAY = 24 * 3600_000;
  if (!bumpWindow(`moment-book-min:${ip}`, 5, 60_000)) return res.status(429).json({ error: "Too many requests — give it a minute" });
  if (!bumpWindow(`moment-book-day:${ip}`, 20, DAY)) return res.status(429).json({ error: "Daily limit reached — come back tomorrow or use the T Ride app" });
  if (!serverFeatureEnabled("onTimeArrivals")) return schedulingOff(res);
  try {
    // Signed-in app users book under their own account; web guests give a name + phone.
    let signedIn: { id: string; name: string } | null = null;
    const token = String(req.headers.authorization || "").split(" ")[1] || "";
    if (token) {
      const session = await storage.getSession(token);
      if (session && new Date() <= session.expiresAt) {
        const u = await storage.getUser(session.userId);
        if (u) signedIn = { id: u.id, name: u.name || "Rider" };
      }
    }

    let name = signedIn?.name || String(req.body?.name || "").trim().slice(0, 60);
    let digits = "";
    if (!signedIn) {
      if (!name) return res.status(400).json({ error: "Your name is required" });
      digits = String(req.body?.phone || "").replace(/[^0-9]/g, "");
      if (digits.length < 8 || digits.length > 15) return res.status(400).json({ error: "Enter a valid phone number with country code" });
      if (!bumpWindow(`phone-day:${digits}`, 10, DAY)) return res.status(429).json({ error: "This number has hit today's limit — use the T Ride app for more" });
    }

    // Re-plan on the server. The fare the person confirmed must equal the fare we lock.
    const plan = await buildPlan(req.body);
    const quoted = Number(req.body?.quotedFare);
    if (!Number.isFinite(quoted) || Math.abs(quoted - plan.fare) > 0.001) {
      return res.status(409).json({ error: "The quote changed. Check the new fare and confirm again.", code: "quote_changed", plan });
    }

    let user: { id: string } | undefined = signedIn ?? undefined;
    if (!user) {
      const guestEmail = `ontime_${digits}@web.travony`;
      user = (await storage.getUserByEmail(guestEmail)) ?? undefined;
      if (!user) {
        user = await storage.createUser({
          email: guestEmail, name, phone: `+${digits}`, role: "customer", isGuest: true,
          preferredLanguage: "en", regionCode: plan.regionCode,
        } as any);
      }
    }
    const active = await db
      .select({ id: scheduledArrivals.id })
      .from(scheduledArrivals)
      .where(and(eq(scheduledArrivals.userId, user.id), eq(scheduledArrivals.status, "active")));
    if (active.length >= MAX_ACTIVE_PER_GUEST) {
      return res.status(429).json({ error: `You already have ${MAX_ACTIVE_PER_GUEST} upcoming arrivals — one has to happen first` });
    }

    const [created] = await db
      .insert(scheduledArrivals)
      .values({
        userId: user.id,
        label: `${KIND_LABEL[plan.kind]} · ${plan.dest.address.split(",")[0]}`.slice(0, 80),
        category: CATEGORY_FOR_KIND[plan.kind],
        hubId: null,
        destAddress: plan.dest.address.slice(0, 300),
        destLat: String(plan.dest.lat),
        destLng: String(plan.dest.lng),
        pickupAddress: plan.pickup.address.slice(0, 300),
        pickupLat: String(plan.pickup.lat),
        pickupLng: String(plan.pickup.lng),
        mode: "once",
        arriveAtUtc: new Date(plan.doorAt),
        tzOffsetMinutes: 0,
        bufferMinutes: plan.bufferMinutes,
        status: "active",
        lockedFare: plan.fare.toFixed(2),
        lockedCurrency: plan.currency,
        momentKind: plan.kind,
      })
      .returning({ id: scheduledArrivals.id });

    res.status(201).json({ success: true, bookingId: created.id, rider: name, plan });
  } catch (err: any) {
    if (err instanceof PlanError) return res.status(err.status).json({ error: err.message });
    console.error("[moment] book error:", err);
    res.status(500).json({ error: "Something went wrong — try again" });
  }
});

// ---------------------------------------------------------------------------
// GMP-1 arrival moment for the web chat (same engine as the schedule_arrival_moment agent tool).
// Destinations are Travony hubs (airports, malls, universities, mosques): the engine needs a known venue.
// ---------------------------------------------------------------------------

const ARRIVAL_PLACE_TYPES = ["airport", "mall", "university", "mosque", "office"];

momentRouter.get("/api/moment/reverse-geocode", async (req, res) => {
  if (!rateLimit(req, res, "reverse-geocode", 30)) return;
  const lat = Number(req.query.lat), lng = Number(req.query.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return res.status(400).json({ error: "Valid lat and lng coordinates are required." });
  }
  try {
    const [address, driversNearby] = await Promise.all([
      brain.reverseGeocodePoint(lat, lng).catch(() => null),
      storage.getAvailableDriversCount(lat, lng, 35).catch(() => 0),
    ]);
    const detected = detectRegionFromCoordinatesWithFallback(lat, lng);
    const region = await getRegionByCode(detected.regionCode).catch(() => null);
    res.json({
      address: address || `${lat.toFixed(4)}, ${lng.toFixed(4)}`,
      lat,
      lng,
      regionCode: detected.regionCode,
      currency: region?.currency || "USD",
      isConfiguredRegion: detected.isConfiguredRegion,
      localDriversNearby: driversNearby,
    });
  } catch (err: any) {
    console.error("[moment] reverse-geocode error:", err);
    res.status(500).json({ error: "Couldn't detect place name" });
  }
});

momentRouter.get("/api/moment/geocode", async (req, res) => {
  if (!rateLimit(req, res, "geocode", 30)) return;
  const q = String(req.query.q || "").trim().slice(0, 100);
  if (q.length < 2) return res.json({ places: [] });
  const lat = Number(req.query.lat), lng = Number(req.query.lng);
  const near = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : undefined;
  try {
    const found = await brain.searchPlaces(q, near, 5);
    res.json({ places: found.map((p) => ({ address: p.address, lat: p.lat, lng: p.lng })) });
  } catch (err: any) {
    console.error("[moment] geocode error:", err);
    res.status(500).json({ error: "Place search is unavailable right now" });
  }
});

momentRouter.get("/api/moment/places", async (req, res) => {
  if (!rateLimit(req, res, "places", 60)) return;
  try {
    const type = String(req.query.type || "").toLowerCase();
    const q = String(req.query.q || "").trim().slice(0, 80);
    const qLower = q.toLowerCase();
    const worldwide = req.query.worldwide === "1" || req.query.worldwide === "true";
    const lat = Number(req.query.lat), lng = Number(req.query.lng);
    const near = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : undefined;

    const rows = await db.select({ id: hubsTable.id, name: hubsTable.name, type: hubsTable.type, lat: hubsTable.lat, lng: hubsTable.lng })
      .from(hubsTable).where(eq(hubsTable.status, "active"));
    const hubList = rows
      .filter((h) => ARRIVAL_PLACE_TYPES.includes(h.type as string) && (!type || h.type === type) && (!qLower || h.name.toLowerCase().includes(qLower)))
      .map((h) => {
        const hLat = Number(h.lat), hLng = Number(h.lng);
        const distanceKm = near ? Math.round(distanceKmBetween(near.lat, near.lng, hLat, hLng) * 10) / 10 : null;
        return { id: h.id as string | null, name: h.name, type: h.type as string, lat: hLat, lng: hLng, distanceKm, source: "hub" as const };
      })
      .sort((a, b) => {
        if (a.distanceKm != null && b.distanceKm != null) return a.distanceKm - b.distanceKm;
        return a.name.localeCompare(b.name);
      })
      .slice(0, 40);

    const places: Array<{ id: string | null; name: string; type: string; lat: number; lng: number; distanceKm: number | null; source: "hub" | "worldwide" }> = [...hubList];

    if (q.length >= 2 && (worldwide || hubList.length < 5)) {
      const searchQ = type === "airport" && !/airport/i.test(q) ? `${q} airport` : q;
      const globalHits = await brain.searchPlaces(searchQ, near, 6).catch(() => []);
      for (const hit of globalHits) {
        const dup = places.some((p) => distanceKmBetween(p.lat, p.lng, hit.lat, hit.lng) < 0.5);
        if (dup) continue;
        const distanceKm = near ? Math.round(distanceKmBetween(near.lat, near.lng, hit.lat, hit.lng) * 10) / 10 : null;
        places.push({
          id: null,
          name: hit.address,
          type: type && ARRIVAL_PLACE_TYPES.includes(type) ? type : "office",
          lat: hit.lat,
          lng: hit.lng,
          distanceKm,
          source: "worldwide",
        });
      }
    }

    res.json({ places });
  } catch (err: any) {
    console.error("[moment] places error:", err);
    res.status(500).json({ error: "Couldn't load places" });
  }
});

async function planForWeb(body: any) {
  const { planArrivalMoment } = await import("./arrivalMoment"); // dynamic: arrivalMoment imports this file
  const origin = body?.origin;
  const profile: Record<string, any> = body?.profile && typeof body.profile === "object" ? { ...body.profile } : {};
  if (body?.tzOffsetMinutes !== undefined && Number.isFinite(Number(body.tzOffsetMinutes)) && profile.tz_offset_minutes === undefined) {
    profile.tz_offset_minutes = parseTz(body.tzOffsetMinutes);
  }
  const plan = await planArrivalMoment({
    destination_entity_id: body?.destinationId || undefined,
    destination: body?.destination && typeof body.destination === "object" ? body.destination : undefined,
    deadline_iso8601: body?.deadline,
    origin_lat_lng: origin ? { lat: Number(origin.lat), lng: Number(origin.lng) } : undefined,
    buffer_profile: profile,
  });
  return plan;
}

async function webArrivalError(err: any, res: any) {
  const { ArrivalMomentError } = await import("./arrivalMoment");
  if (err instanceof ArrivalMomentError) return res.status(err.httpStatus || 400).json({ error: err.message, code: err.code });
  console.error("[moment] arrival error:", err);
  return res.status(500).json({ error: "Couldn't plan that — try again" });
}

momentRouter.post("/api/moment/arrival-plan", async (req, res) => {
  if (!rateLimit(req, res, "arrival-plan", 30)) return;
  if (!serverFeatureEnabled("onTimeArrivals")) return schedulingOff(res);
  try {
    const { _internal, ...visible } = await planForWeb(req.body);
    res.json(visible);
  } catch (err: any) { webArrivalError(err, res); }
});

momentRouter.post("/api/moment/arrival-book", async (req, res) => {
  const ip = callerIp(req);
  if (!bumpWindow(`moment-arrival-book:${ip}`, 5, 60_000)) return res.status(429).json({ error: "Too many requests — give it a minute" });
  if (!serverFeatureEnabled("onTimeArrivals")) return schedulingOff(res);
  try {
    const token = String(req.headers.authorization || "").split(" ")[1] || "";
    const session = token ? await storage.getSession(token) : null;
    const user = session && new Date() <= session.expiresAt ? await storage.getUser(session.userId) : null;
    if (!user) return res.status(401).json({ error: "Sign in to lock a pickup and price.", code: "sign_in_required" });

    const { _internal, ...visible } = await planForWeb(req.body);
    const quoted = Number(req.body?.quotedFare);
    if (!Number.isFinite(quoted) || Math.abs(quoted - visible.locked_fare.amount) > 0.001) {
      return res.status(409).json({ error: "The price changed.", code: "quote_changed", plan: visible });
    }
    const active = await db.select({ id: scheduledArrivals.id }).from(scheduledArrivals)
      .where(and(eq(scheduledArrivals.userId, user.id), eq(scheduledArrivals.status, "active")));
    if (active.length >= MAX_ACTIVE_PER_GUEST) return res.status(429).json({ error: `You already have ${MAX_ACTIVE_PER_GUEST} upcoming arrivals — one has to happen first` });

    const venue = _internal.venue;
    const category = venue === "airport" ? "airport" : venue === "university" ? "university" : venue === "mall" ? "mall" : "other";
    const origin = _internal.origin;
    const originAddress = String(req.body?.origin?.address || "Current location").slice(0, 300);
    const [created] = await db.insert(scheduledArrivals).values({
      userId: user.id, label: `Arrive at ${visible.destination.name}`.slice(0, 80), category,
      hubId: visible.destination.entity_id || null, destAddress: visible.destination.name.slice(0, 300),
      destLat: String(_internal.dest.lat), destLng: String(_internal.dest.lng),
      pickupAddress: originAddress, pickupLat: String(origin.lat), pickupLng: String(origin.lng),
      mode: "once", arriveAtUtc: new Date(visible.effective_deadline_iso8601),
      tzOffsetMinutes: Number.isFinite(visible.tz_offset_minutes) ? visible.tz_offset_minutes : 0,
      bufferMinutes: _internal.bufferMinutes, status: "active",
      lockedFare: visible.locked_fare.amount.toFixed(2), lockedCurrency: visible.locked_fare.currency, momentKind: venue,
    } as any).returning({ id: scheduledArrivals.id });
    res.status(201).json({ success: true, bookingId: created.id, plan: { ...visible, locked_fare: { ...visible.locked_fare, locked: true } } });
  } catch (err: any) { webArrivalError(err, res); }
});

momentRouter.post("/api/moment/parse", async (req, res) => {
  if (!rateLimit(req, res, "parse", 20)) return;
  const text = typeof req.body?.text === "string" ? req.body.text : "";
  if (text.trim().length < 6) return res.status(400).json({ error: "Paste the confirmation or invite text" });
  const tz = parseTz(req.body?.tzOffsetMinutes);
  const draft = parseForwardedText(text);
  if (draft.source === "none") {
    const guess = await llmExtractMoment(text);
    if (guess.kind || guess.destinationText || guess.localTime) {
      Object.assign(draft, {
        kind: guess.kind ?? draft.kind,
        destinationText: guess.destinationText ?? null,
        airportCode: guess.airportCode ?? null,
        localTime: guess.localTime ?? null,
        localDate: guess.localDate ?? (guess.relativeDay ? localDateFor(guess.relativeDay, tz) : null),
        source: "assistant",
        notes: ["Read by our assistant. Check every field before you confirm."],
      });
    }
  }
  if (draft.localDate && draft.localTime && !draft.momentAtUtc) {
    draft.momentAtUtc = null; // local wall-clock only; the browser converts with its own time zone
  }
  res.json({
    draft,
    needsConfirmation: true,
    fare: null,
    fareNote: "The fare is always calculated by Travony from the route. It is never taken from pasted text.",
  });
});

function shortAddr(a: string): string {
  return String(a || "").split(",")[0].trim().slice(0, 60);
}

function fmtLocal(iso: string, tz: number): string {
  const d = new Date(new Date(iso).getTime() + tz * 60_000);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

momentRouter.post("/api/moment/voice", async (req: any, res) => {
  const ip = req.ip || req.socket?.remoteAddress || "?";
  if (voiceGlobalExhausted()) return res.status(429).json({ message: "Voice is busy right now — please try again shortly." });
  if (!allowVoiceIp(ip)) return res.status(429).json({ message: "Too many voice requests — slow down." });
  if (!bumpVoiceGlobal()) return res.status(429).json({ message: "Voice is busy right now — please try again shortly." });
  try {
    const audioB64 = typeof req.body?.audio === "string" ? req.body.audio : "";
    if (!audioB64) return res.status(400).json({ message: "audio (base64) is required" });
    const tz = parseTz(req.body?.tzOffsetMinutes);
    const pending = req.body?.pending === "moment";

    let transcript = "";
    try {
      ({ transcript } = await transcribeBase64(audioB64));
    } catch (err: any) {
      if (err?.status === 413) return res.status(413).json({ message: "Audio too large" });
      throw err;
    }

    const finish = async (speech: string, effect?: any) => {
      const spoken = await speakInRiderLanguage(speech, transcript || "");
      const audio = await synthesize(spoken);
      res.json({ transcript, speech: spoken, effect: effect ?? null, audio, audioMime: audio ? "audio/mpeg" : null });
    };

    if (!transcript) return finish(DIDNT_CATCH);

    if (pending) {
      if (isAffirmative(transcript)) return finish("Booking your arrival now.", { type: "book" });
      if (isNegative(transcript)) return finish("No problem. Nothing was booked.", { type: "clear" });
    }

    const guess = await llmExtractMoment(toTurnText(transcript));
    const fields: any = {
      kind: guess.kind ?? null,
      destinationText: guess.destinationText ?? null,
      airportCode: guess.airportCode ?? null,
      localDate: guess.localDate ?? (guess.relativeDay ? localDateFor(guess.relativeDay, tz) : null),
      localTime: guess.localTime ?? null,
    };
    if (!fields.kind && !fields.destinationText && !fields.localTime) {
      return finish("Tell me the moment, for example: be at Dubai Mall at 7 pm tomorrow.");
    }

    // Try to price it when the card is complete enough and we know the pickup.
    const pickup = parsePoint(req.body?.pickup);
    let plan: MomentPlan | null = null;
    let places: any[] = [];
    let dest: Point | null = parsePoint(req.body?.dest);
    if (fields.kind === "flight" && fields.airportCode && !AIRPORTS[fields.airportCode]) fields.airportCode = null;
    if (!dest && fields.destinationText) {
      places = await brain.searchPlaces(fields.destinationText.slice(0, 100), pickup || undefined, 5);
      if (places.length === 1) dest = { lat: places[0].lat, lng: places[0].lng, address: places[0].address };
    }
    const date = fields.localDate ?? (fields.localTime ? localDateFor("today", tz) : null);
    let momentAt = date && fields.localTime ? localToUtcIso(date, fields.localTime, tz) : null;
    // A time that already passed today means tomorrow, but only when the person gave no date.
    if (momentAt && !guess.localDate && !guess.relativeDay && new Date(momentAt).getTime() < Date.now() + 30 * 60_000) {
      momentAt = localToUtcIso(localDateFor("tomorrow", tz), fields.localTime, tz);
      fields.localDate = localDateFor("tomorrow", tz);
    } else if (date && !fields.localDate) {
      fields.localDate = date;
    }

    let planError: string | null = null;
    if (serverFeatureEnabled("onTimeArrivals") && fields.kind && momentAt && pickup && (dest || fields.airportCode)) {
      try {
        plan = await buildPlan({ kind: fields.kind, momentAt, airportCode: fields.airportCode, pickup, dest, tzOffsetMinutes: tz });
      } catch (e: any) {
        planError = e instanceof PlanError ? e.message : null;
        if (!(e instanceof PlanError)) console.error("[moment] voice plan error:", e);
      }
    }

    let speech: string;
    if (plan) {
      // Engine numbers in a fixed template — never LLM-composed.
      speech = `${KIND_LABEL[plan.kind]} at ${shortAddr(plan.dest.address)}. Fare locked at ${plan.currency} ${plan.fare.toFixed(2)}. Your driver arrives at ${fmtLocal(plan.pickupAt, tz)}. Say yes to book it.`;
    } else if (planError) {
      speech = planError;
    } else if (!serverFeatureEnabled("onTimeArrivals")) {
      speech = "I filled in the card, but scheduled arrivals are not switched on yet.";
    } else if (!pickup) {
      speech = "I filled in the card. Tap use my location so I can lock the fare.";
    } else if (places.length > 1) {
      speech = "I found a few matching places. Choose the right one on the card.";
    } else if (!fields.localTime) {
      speech = "What time must you be there? Set it on the card or say it.";
    } else {
      speech = "I filled in the card. Check the details and I will lock the fare.";
    }
    return finish(speech, { type: "fill", fields, momentAt, places: places.length > 1 ? places : [], dest: dest ?? null, plan });
  } catch (err: any) {
    console.error("[moment] voice error:", err);
    res.status(500).json({ message: "Voice failed — try again" });
  }
});
