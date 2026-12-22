import { listThreads } from "./directMessages";
import { Router } from "express";
import { Router as RouterType } from "express";
import { storage } from "./storage";
import { db } from "./db";
import {
  assistantInteractions,
  prayerRideSubscriptions,
  scheduledArrivals,
  ridePosts,
  users,
} from "@shared/schema";
import { and, desc, eq, gte, isNull, sql } from "drizzle-orm";
import { getAgoraViewerCount } from "./agoraStreaming";
import { getOrCreateAccount, CHECKIN_SCHEDULE } from "./rewardsService";
import { saveTurn } from "./assistantConversations";
import { calculateOptimalPrice } from "./aiEngine";
import { detectRegionFromCoordinates, getRegionByCode } from "./regionService";
import { getRiderDestinationSuggestions } from "./intentEngine";
import { searchPlaces } from "./bookingBrain";
import { COFFEE_MENU } from "./coffeeService";
import { brainRespond, type BrainContext } from "./assistantBrain";
import { priceRoute } from "./multiStop";
import { handleConversationalArrival } from "./conversationalArrival";
import { serverFeatureEnabled } from "./featureFlags";
import { SeatError } from "./seatSlicing";
import { buildSeatRelayCard, buildSquadJoinCard, activeSeatCard, extractSquadToken } from "./assistantSeat";

const router: RouterType = Router();

// ============================================================================
// T Ride Assistant — the AI front door of the rider app.
//
// Hard rules (mirror the Car Agent honesty pattern):
//   - The LLM ONLY parses intent and phrases short replies. It NEVER authors
//     numbers: every fare, balance, ETA and price in a card comes from the
//     deterministic executor below, which calls the same services the classic
//     screens use.
//   - The assistant NEVER creates rides, orders or payments. Cards carry a
//     prepared payload; the client executes it only on an explicit tap against
//     the existing authenticated endpoints (POST /api/rides etc.), where the
//     server re-derives region/fees from pickup coords regardless of payload.
// ============================================================================

// ---------- session ----------
export async function getSessionUser(req: any) {
  const token = req.headers.authorization?.split(" ")[1] || "";
  if (!token) return null;
  const session = await storage.getSession(token);
  if (!session) return null;
  if (new Date() > session.expiresAt) return null;
  return session;
}

// ---------- closed intent set ----------
const INTENTS = [
  "book_ride",
  "go_home",
  "go_work",
  "smart_relay",
  "order_coffee",
  "prayer_ride",
  "schedule_arrival",
  "wallet",
  "ride_history",
  "active_ride",
  "open_map",
  "live_now",
  "messages",
  "go_live",
  "rewards",
  "open_settings",
  "open_help",
  "help",
] as const;
type AssistantIntent = (typeof INTENTS)[number];

interface ParsedMessage {
  intent: AssistantIntent;
  destination: string | null;
  /** All places in order (final last) when the brain heard several stops. */
  destinations?: string[];
  reply: string | null; // LLM-phrased; must pass the honesty guard or is dropped
  /** Words the person asked to send in a message; only ever placed in the box as a draft. */
  draft?: string;
  fromBrain?: boolean; // true when the language model produced this parse
}

// Fast deterministic keyword parser. Chip taps send exact phrases, and common
// free text is caught here without an LLM round-trip.
export function keywordParse(text: string): ParsedMessage | null {
  const t = text.trim().toLowerCase();
  if (!t) return { intent: "help", destination: null, reply: null };

  const hasAny = (...words: string[]) => words.some((w) => t.includes(w));

  if (hasAny("take me home", "go home", "going home", "home please")) {
    return { intent: "go_home", destination: null, reply: null };
  }
  if (hasAny("take me to work", "go to work", "to the office", "to office", "work please")) {
    return { intent: "go_work", destination: null, reply: null };
  }
  if (hasAny("smart relay", "moving car", "moving vehicle", "moving taxi", "share a seat", "my seat", "hop on a")) {
    const to = t.match(/\bto\s+(.{2,})$/);
    return { intent: "smart_relay", destination: to ? to[1].trim() : null, reply: null };
  }
  if (hasAny("coffee", "karak", "latte", "espresso", "cappuccino", "americano", "mocha", "matcha")) {
    return { intent: "order_coffee", destination: null, reply: null };
  }
  if (hasAny("prayer", "mosque", "salah", "fajr", "dhuhr", "asr", "maghrib", "isha", "jumuah")) {
    return { intent: "prayer_ride", destination: null, reply: null };
  }
  if (hasAny("schedule", "arrive by", "arrive at", "arrival", "on time", "on-time", "airport run", "when should i leave", "i have a flight", "flight from", "need to be at")) {
    return { intent: "schedule_arrival", destination: null, reply: null };
  }
  if (hasAny("go live", "start a live", "start streaming", "start a stream", "broadcast my")) {
    return { intent: "go_live", destination: null, reply: null };
  }
  const dm = text.trim().match(/^(?:message|dm)\s+([\p{L}][\p{L}'.-]*)\s*(.*)$/iu);
  if (dm) return { intent: "messages", destination: dm[1], draft: dm[2].trim().slice(0, 500) || undefined, reply: null };
  if (hasAny("my messages", "new messages", "inbox", "direct message", "followed me", "new follower", "my followers", "who followed", "show messages", "open messages", "check messages", "read my messages") || /^messages?$/.test(t)) {
    return { intent: "messages", destination: null, reply: null };
  }
  const heading = /(take me to|ride to|go to|drive me to|bring me to|book (?:a )?ride to)\s/.test(t);
  if (!heading && (/\blive\b/.test(t) || hasAny("who is streaming", "watch someone", "streams"))) {
    return { intent: "live_now", destination: null, reply: null };
  }
  if (hasAny("reward", "my coins", "check in", "check-in", "streak", "diamonds", "missions")) {
    return { intent: "rewards", destination: null, reply: null };
  }
  if (hasAny("settings", "my profile", "my account", "privacy", "emergency contact", "sign out", "log out", "logout")) {
    return { intent: "open_settings", destination: null, reply: null };
  }
  if (hasAny("support", "customer service", "contact you", "report a problem", "something went wrong")) {
    return { intent: "open_help", destination: null, reply: null };
  }
  if (hasAny("wallet", "balance", "top up", "topup", "payment method")) {
    return { intent: "wallet", destination: null, reply: null };
  }
  if (hasAny("history", "my rides", "past rides", "recent rides", "trips", "receipt", "invoice")) {
    return { intent: "ride_history", destination: null, reply: null };
  }
  if (hasAny("where is my", "my ride", "current ride", "ride status", "driver eta", "track")) {
    return { intent: "active_ride", destination: null, reply: null };
  }
  if (hasAny("map", "pick on map", "choose on map")) {
    return { intent: "open_map", destination: null, reply: null };
  }
  if (hasAny("help", "what can you do")) {
    return { intent: "help", destination: null, reply: null };
  }

  // "take me to X" / "ride to X" / "go to X" — extract the destination phrase.
  const destMatch = t.match(
    /(?:take me to|ride to|go to|bring me to|drive me to|i want to go to|book (?:a )?ride to|to)\s+(.+)/
  );
  if (destMatch && destMatch[1] && destMatch[1].length >= 2) {
    return { intent: "book_ride", destination: destMatch[1].trim(), reply: null };
  }
  if (hasAny("book", "ride")) {
    return { intent: "book_ride", destination: null, reply: null };
  }
  return null;
}

// Honesty guard for LLM-phrased replies: the reply may not contain ANY digits
// (all numbers reach the user through deterministic cards), and no crypto
// vocabulary may leak into rider-facing words.
function replyIsHonest(reply: string): boolean {
  if (/\d/.test(reply)) return false;
  if (/\b(crypto|cryptocurrency|token|tokens|blockchain|erc[- ]?20|ethereum|on[- ]?chain|coin|coins|stablecoin|usdt|hrs)\b/i.test(reply)) {
    return false;
  }
  return true;
}

export type HistoryEntry = { role: "user" | "assistant"; text: string };

async function llmParse(
  text: string,
  history: HistoryEntry[] = [],
  ctx: BrainContext
): Promise<ParsedMessage | null> {
  const r = await brainRespond({ text, history, ctx, intents: INTENTS, replyOk: replyIsHonest });
  if (!r) return null;
  return {
    intent: INTENTS.includes(r.intent as AssistantIntent) ? (r.intent as AssistantIntent) : "help",
    destination: r.destination,
    destinations: r.destinations,
    reply: r.reply,
    fromBrain: true,
  };
}

// For general conversation — the brain writes a full reply using the whole
// conversation. The honesty guard still applies (one rewrite, then null).
export async function conversationalReply(
  text: string,
  history: HistoryEntry[],
  ctx: BrainContext = { signedIn: false }
): Promise<string | null> {
  const r = await brainRespond({ text, history, ctx, intents: ["help"], chatOnly: true, replyOk: replyIsHonest });
  return r?.reply || null;
}

// How a message is understood. Short, unambiguous messages and chip taps take
// the instant keyword path. Anything longer, or phrased as a question, goes to
// the brain first so "what's the best way to get to the airport?" is a
// conversation, not a booking for "the airport". The keyword parser is also the
// fallback whenever the brain is unavailable.
export async function parseMessage(
  text: string,
  history: HistoryEntry[],
  ctx: BrainContext
): Promise<ParsedMessage> {
  // If the assistant just asked for the airport/place/time in an arrival flow,
  // treat the rider's reply (typed or spoken) as part of that arrival turn.
  const lastAssistant = [...history].reverse().find((h) => h.role === "assistant")?.text || "";
  if (
    /\b(which airport|where do you need to (?:be|arrive)|what time does your flight|what time do you need to be)\b/i.test(
      lastAssistant
    ) &&
    !/\b(cancel|never ?mind|stop|forget it)\b/i.test(text)
  ) {
    return { intent: "schedule_arrival", destination: null, reply: null };
  }

  const kw = keywordParse(text);
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const looksLikeQuestion = /\?\s*$/.test(text.trim()) || /^(what|why|how|when|where|who|which|is|are|do|does|can|could|should|tell|explain)\b/i.test(text.trim());
  const keywordIsSure = !!kw && (kw.intent === "schedule_arrival" || (words <= 6 && !(looksLikeQuestion && (kw.intent === "book_ride" || kw.intent === "help"))));
  if (keywordIsSure && kw) return kw;
  const smart = await llmParse(text, history, ctx);
  if (smart) return smart;
  return kw || { intent: "help", destination: null, reply: null };
}

// ---------- deterministic quote builder ----------
export interface Point {
  address: string;
  lat: number;
  lng: number;
}

function distanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.max(R * c, 1);
}

// Builds the booking card: a real, deterministic quote plus the exact payload
// the client will POST to /api/rides when (and only when) the rider taps
// Confirm. The rides endpoint re-derives region and fees from pickup coords
// server-side, so this payload is a convenience, not a trust surface.
export async function buildBookingCard(
  userId: string,
  pickup: Point,
  dropoff: Point,
  stops: Point[] = []
) {
  const regionCode = detectRegionFromCoordinates(pickup.lat, pickup.lng);
  const region = await getRegionByCode(regionCode).catch(() => null);
  const vehicleType = region?.vehicleTypes?.[0]?.type || "economy";

  let pricing = await calculateOptimalPrice(
    pickup.lat,
    pickup.lng,
    dropoff.lat,
    dropoff.lng,
    vehicleType,
    regionCode
  );

  let dist = distanceKm(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng);
  let duration = Math.round(dist * 3);

  // Several stops: price the whole route leg by leg on the server. POST
  // /api/rides prices it again from the same stops, so this is a preview only.
  if (stops.length > 0) {
    const rp = await priceRoute([pickup, ...stops, dropoff], vehicleType, regionCode);
    pricing = {
      ...pricing,
      total: rp.fare,
      platformFee: rp.platformFee,
      driverEarnings: rp.driverEarnings,
      baseFare: rp.baseFare,
      distanceCharge: rp.distanceCharge,
      timeCharge: rp.timeCharge,
      priceExplanation: rp.priceExplanation,
      addOns: rp.addOns,
    };
    dist = rp.distanceKm;
    duration = rp.durationMin;
  }

  const combinedMultiplier = Math.min(
    pricing.demandMultiplier * pricing.timeOfDayMultiplier * pricing.trafficMultiplier,
    pricing.surgeCap
  );

  const user = await storage.getUser(userId);
  const walletBalance = parseFloat(user?.walletBalance || "0") || 0;
  const rc = await import("./riderCard");
  const savedCard = user?.cardPaymentMethodId && user.cardLast4 ? { brand: user.cardBrand || "card", last4: user.cardLast4, label: rc.cardLabel({ brand: user.cardBrand, last4: user.cardLast4 }) } : null;
  // Card is offered only where Stripe is set up and the currency can be charged by card.
  const cardAvailable = rc.cardCurrencyOk(pricing.currency) && (await rc.cardPaymentsAvailable());

  return {
    type: "booking" as const,
    pickup,
    dropoff,
    stops: stops.map((p) => ({ address: p.address, lat: p.lat, lng: p.lng })),
    vehicleType,
    regionCode,
    currency: pricing.currency,
    fare: Math.round(pricing.total * 100) / 100,
    platformFee: pricing.platformFee,
    driverEarnings: pricing.driverEarnings,
    distanceKm: Math.round(dist * 10) / 10,
    durationMin: duration,
    surgeMultiplier: Math.round(combinedMultiplier * 100) / 100,
    priceExplanation: pricing.priceExplanation,
    addOns: pricing.addOns,
    walletBalance,
    savedCard,
    cardAvailable,
    licensedInsured: await (await import("./zoneCompliance")).licensedInsuredAt(pickup.lat, pickup.lng),
    confirmPayload: {
      pickupAddress: pickup.address,
      pickupLat: pickup.lat.toString(),
      pickupLng: pickup.lng.toString(),
      dropoffAddress: dropoff.address,
      dropoffLat: dropoff.lat.toString(),
      dropoffLng: dropoff.lng.toString(),
      ...(stops.length > 0
        ? { stops: stops.map((p) => ({ address: p.address, lat: p.lat, lng: p.lng })) }
        : {}),
      serviceTypeId: vehicleType,
      estimatedFare: pricing.total.toFixed(2),
      distance: Number(dist.toFixed(2)),
      duration,
      paymentMethod: "cash",
      surgeMultiplier: combinedMultiplier.toFixed(2),
      platformFee: pricing.platformFee.toFixed(2),
      driverEarnings: pricing.driverEarnings.toFixed(2),
      priceBreakdown: JSON.stringify({
        baseFare: pricing.baseFare,
        distanceCharge: pricing.distanceCharge,
        timeCharge: pricing.timeCharge,
        surgeMultiplier: combinedMultiplier,
        finalPrice: pricing.total,
        currency: pricing.currency,
      }),
      regionCode,
      currency: pricing.currency,
    },
  };
}

// ---------- destination resolution (saved places → ride history) ----------
export async function resolveDestination(
  userId: string,
  query: string,
  hour: number,
  dow: number,
  tzOffset: number,
  near?: { lat: number; lng: number } | null
): Promise<{ resolved: Point | null; options: Array<Point & { label: string; icon: string; reason: string }> }> {
  const q = query.trim().toLowerCase();
  const saved = await storage.getSavedAddresses(userId);

  const savedMatches = saved.filter((s) => {
    const label = (s.label || "").toLowerCase();
    const addr = (s.address || "").toLowerCase();
    return label.includes(q) || q.includes(label) || addr.includes(q);
  });
  if (savedMatches.length === 1) {
    const m = savedMatches[0];
    return {
      resolved: { address: m.address, lat: parseFloat(m.lat), lng: parseFloat(m.lng) },
      options: [],
    };
  }

  const { suggestions } = await getRiderDestinationSuggestions(userId, hour, dow, tzOffset);
  const suggMatches = suggestions.filter((s) => {
    const label = (s.label || "").toLowerCase();
    const addr = (s.address || "").toLowerCase();
    return label.includes(q) || addr.includes(q);
  });
  if (savedMatches.length === 0 && suggMatches.length === 1) {
    const m = suggMatches[0];
    return { resolved: { address: m.address, lat: m.lat, lng: m.lng }, options: [] };
  }

  const options = [
    ...savedMatches.map((s) => ({
      address: s.address,
      lat: parseFloat(s.lat),
      lng: parseFloat(s.lng),
      label: s.label,
      icon: s.label?.toLowerCase() === "home" ? "home-outline" : "location-outline",
      reason: "Saved place",
    })),
    ...suggMatches.map((s) => ({
      address: s.address,
      lat: s.lat,
      lng: s.lng,
      label: s.label,
      icon: s.icon,
      reason: s.reason,
    })),
  ].slice(0, 5);

  if (options.length === 0) {
    // Nothing personal matched — fall back to a real place search so
    // "take me to Dubai Mall" works for a first-time rider too. Same
    // deterministic geocoding the booking brain uses everywhere else.
    try {
      let places = await searchPlaces(query, near || undefined, 3);
      if (places.length === 0) {
        // Maps often don't know "Terminal 3" or "Gate B"; retry with the venue itself.
        const simpler = query.replace(/\b(terminal|gate|entrance|door)\s*\w+\b/gi, "").replace(/\s{2,}/g, " ").trim();
        if (simpler && simpler.toLowerCase() !== query.trim().toLowerCase()) {
          places = await searchPlaces(simpler, near || undefined, 3);
        }
      }
      if (places.length === 1) {
        return {
          resolved: { address: places[0].address, lat: places[0].lat, lng: places[0].lng },
          options: [],
        };
      }
      if (places.length > 1) {
        return {
          resolved: null,
          options: places.map((p) => ({
            address: p.address,
            lat: p.lat,
            lng: p.lng,
            label: p.address.split(",")[0].trim(),
            icon: "location-outline",
            reason: "Search result",
          })),
        };
      }
    } catch (err) {
      console.error("[assistant] place search fallback failed:", err);
    }
  }

  return { resolved: null, options };
}

// ---------- card builders for lookups ----------
const ACTIVE_STATUSES = ["pending", "accepted", "arriving", "in_progress", "started"];

export async function findActiveRide(userId: string) {
  const rides = await storage.getRidesByCustomer(userId);
  return rides.find((r) => ACTIVE_STATUSES.includes(r.status)) || null;
}

async function buildWalletCard(userId: string) {
  const user = await storage.getUser(userId);
  const transactions = await storage.getWalletTransactions(userId);
  const recent = transactions.slice(0, 5).map((t) => ({
    id: t.id,
    type: t.type,
    amount: t.amount,
    currency: t.currency || "AED",
    description: t.description || "",
    status: t.status,
    createdAt: t.createdAt,
  }));
  return {
    type: "wallet" as const,
    balance: user?.walletBalance || "0.00",
    currency: recent[0]?.currency || "AED",
    transactions: recent,
    savedCard: user?.cardPaymentMethodId && user.cardLast4 ? { brand: user.cardBrand || "card", last4: user.cardLast4, label: (await import("./riderCard")).cardLabel({ brand: user.cardBrand, last4: user.cardLast4 }) } : null,
    cardAvailable: await (await import("./riderCard")).cardPaymentsAvailable(),
  };
}

async function buildRidesCard(userId: string) {
  const rides = await storage.getRidesByCustomer(userId);
  const completed = rides
    .filter((r) => r.status === "completed")
    .sort((a, b) => new Date(b.createdAt as any).getTime() - new Date(a.createdAt as any).getTime())
    .slice(0, 5)
    .map((r) => ({
      id: r.id,
      pickupAddress: r.pickupAddress,
      dropoffAddress: r.dropoffAddress,
      fare: r.actualFare || r.estimatedFare || "0.00",
      currency: r.currency || "AED",
      status: r.status,
      createdAt: r.createdAt,
      hasBlockchainProof: !!(r.blockchainTxHash || r.blockchainHash),
    }));
  return { type: "rides" as const, rides: completed };
}

function buildCoffeeCard() {
  return {
    type: "coffee" as const,
    items: COFFEE_MENU.slice(0, 6).map((i) => ({
      id: i.id,
      name: i.name,
      basePrice: i.basePrice,
      currency: i.currency,
      description: i.description,
      category: i.category,
    })),
  };
}

async function buildPrayerCard(userId: string) {
  const subs = await db
    .select()
    .from(prayerRideSubscriptions)
    .where(eq(prayerRideSubscriptions.userId, userId))
    .orderBy(desc(prayerRideSubscriptions.createdAt))
    .limit(3);
  return {
    type: "prayer" as const,
    subscriptions: subs.map((s) => ({
      id: s.id,
      mosqueName: s.mosqueName,
      prayers: s.prayers,
      status: s.status,
    })),
  };
}

async function buildArrivalCard(userId: string) {
  const rows = await db
    .select()
    .from(scheduledArrivals)
    .where(and(eq(scheduledArrivals.userId, userId), eq(scheduledArrivals.status, "active")))
    .orderBy(desc(scheduledArrivals.createdAt))
    .limit(3);
  return {
    type: "arrival" as const,
    arrivals: rows.map((a) => ({
      id: a.id,
      label: a.label,
      destAddress: a.destAddress,
      mode: a.mode,
      arriveTimeLocal: a.arriveTimeLocal,
      arriveAtUtc: a.arriveAtUtc,
      status: a.status,
    })),
  };
}

// Live streams happening right now — same source and privacy rules as the
// public landing feed: name, city and viewer count only, never coordinates.
export async function buildLiveCard() {
  const posts = await db
    .select({
      postId: ridePosts.id,
      name: users.name,
      city: ridePosts.cityName,
      startedAt: ridePosts.createdAt,
    })
    .from(ridePosts)
    .innerJoin(users, eq(users.id, ridePosts.userId))
    .where(
      and(
        eq(ridePosts.type, "stream"),
        isNull(ridePosts.endedAt),
        eq(ridePosts.streamProvider, "agora"),
        eq(ridePosts.isLive, true)
      )
    )
    .orderBy(desc(ridePosts.createdAt))
    .limit(6);
  return {
    type: "live" as const,
    streams: posts.map((p) => ({
      postId: p.postId,
      name: (p.name || "Driver").split(" ")[0],
      city: p.city || null,
      viewerCount: getAgoraViewerCount(p.postId),
    })),
  };
}

async function buildMessagesCard(userId: string, nameHint: string | null | undefined, draft?: string) {
  const { threads, unread } = await listThreads(userId);
  const hint = (nameHint || "").trim().toLowerCase();
  const match = hint ? threads.find((t) => t.name.toLowerCase().split(/\s+/).some((w) => w === hint) || t.name.toLowerCase().startsWith(hint)) : null;
  return {
    type: "messages" as const,
    threads,
    unread,
    openUserId: match?.userId ?? null,
    openName: match ? match.name.split(/\s+/)[0] : null,
    draft: match && draft ? draft : null,
  };
}

async function buildRewardsCard(userId: string) {
  const acct = await getOrCreateAccount(userId);
  const today = new Date().toISOString().slice(0, 10);
  const streakDay = acct?.streakDay || 0;
  const checkedInToday = acct?.lastCheckInDate === today;
  const nextDay = checkedInToday ? streakDay : streakDay + 1;
  const nextCheckInCoins = CHECKIN_SCHEDULE[(Math.max(nextDay, 1) - 1) % CHECKIN_SCHEDULE.length];
  const coins = acct?.coins || 0;
  const diamonds = acct?.diamonds || 0;
  return {
    type: "rewards" as const,
    coins,
    diamonds,
    streakDay,
    checkedInToday,
    nextCheckInCoins,
    cashableAed: (diamonds * 0.05).toFixed(2),
  };
}

// Lookup intents are read-only and can be answered side by side in one reply
// ("show my wallet and who's live"). Booking intents never combine.
const LOOKUP_INTENTS: AssistantIntent[] = ["wallet", "ride_history", "live_now", "rewards", "active_ride"];

async function buildLookupCard(userId: string, intent: AssistantIntent): Promise<any | null> {
  switch (intent) {
    case "wallet":
      return buildWalletCard(userId);
    case "ride_history":
      return buildRidesCard(userId);
    case "live_now":
      return buildLiveCard();
    case "rewards":
      return buildRewardsCard(userId);
    case "active_ride": {
      const active = await findActiveRide(userId);
      return active ? { type: "live_ride", rideId: active.id, status: active.status } : null;
    }
    default:
      return null;
  }
}

// Quiet follow-up chips offered after a reply. Deterministic and short: the
// next most useful thing, never a menu.
export interface FollowUp {
  id: string;
  label: string;
  icon: string;
  message: string;
}
const FOLLOW_UPS: Record<string, FollowUp[]> = {
  book_ride: [
    { id: "fu_wallet", label: "My wallet", icon: "wallet-outline", message: "Show my wallet" },
    { id: "fu_live", label: "Who's live", icon: "radio-outline", message: "Who is live now" },
  ],
  wallet: [
    { id: "fu_trips", label: "Recent trips", icon: "time-outline", message: "Show my recent trips" },
    { id: "fu_ride", label: "Book a ride", icon: "car-outline", message: "Book a ride" },
  ],
  ride_history: [
    { id: "fu_wallet", label: "My wallet", icon: "wallet-outline", message: "Show my wallet" },
    { id: "fu_ride", label: "Book a ride", icon: "car-outline", message: "Book a ride" },
  ],
  live_now: [
    { id: "fu_ride", label: "Book a ride", icon: "car-outline", message: "Book a ride" },
    { id: "fu_golive", label: "Go live", icon: "videocam-outline", message: "Go live" },
  ],
  rewards: [
    { id: "fu_live", label: "Who's live", icon: "radio-outline", message: "Who is live now" },
    { id: "fu_wallet", label: "My wallet", icon: "wallet-outline", message: "Show my wallet" },
  ],
  active_ride: [
    { id: "fu_trips", label: "Recent trips", icon: "time-outline", message: "Show my recent trips" },
  ],
  help: [
    { id: "fu_ride", label: "Book a ride", icon: "car-outline", message: "Book a ride" },
    { id: "fu_live", label: "Who's live", icon: "radio-outline", message: "Who is live now" },
  ],
};
FOLLOW_UPS.smart_relay = [
  { id: "fu_trips", label: "Recent trips", icon: "time-outline", message: "Show my recent trips" },
  { id: "fu_ride", label: "Book a ride", icon: "car-outline", message: "Book a ride" },
];
FOLLOW_UPS.messages = [
  { id: "fu_ride", label: "Book a ride", icon: "car-outline", message: "Book a ride" },
  { id: "fu_live", label: "Who's live", icon: "radio-outline", message: "Who is live now" },
];
FOLLOW_UPS.go_home = FOLLOW_UPS.book_ride;
FOLLOW_UPS.go_work = FOLLOW_UPS.book_ride;

// ---------- interaction logging ----------
async function logInteraction(
  userId: string,
  intent: string,
  opts: {
    queryText?: string | null;
    destination?: Point | null;
    accepted?: boolean | null;
    hour?: number;
    dow?: number;
  } = {}
) {
  try {
    const now = new Date();
    await db.insert(assistantInteractions).values({
      userId,
      intent,
      queryText: opts.queryText ? opts.queryText.slice(0, 500) : null,
      destinationAddress: opts.destination?.address?.slice(0, 500) || null,
      destinationLat: opts.destination ? opts.destination.lat.toString() : null,
      destinationLng: opts.destination ? opts.destination.lng.toString() : null,
      hourOfDay: Number.isFinite(opts.hour) ? (opts.hour as number) : now.getHours(),
      dayOfWeek: Number.isFinite(opts.dow) ? (opts.dow as number) : now.getDay(),
      accepted: opts.accepted ?? null,
    });
  } catch (err) {
    console.error("[assistant] interaction log failed:", err);
  }
}

// ============================================================================
// GET /api/assistant/home — greeting + adaptive chips + current live context.
// ============================================================================
router.get("/api/assistant/home", async (req: any, res) => {
  try {
    const session = await getSessionUser(req);
    if (!session) return res.status(401).json({ message: "Authentication required" });
    const userId = session.userId;

    const parseIntParam = (v: any, fallback: number) => {
      const n = parseInt(String(v), 10);
      return Number.isFinite(n) ? n : fallback;
    };
    const now = new Date();
    const hour = Math.max(0, Math.min(23, parseIntParam(req.query.hour, now.getHours())));
    const dow = Math.max(0, Math.min(6, parseIntParam(req.query.dow, now.getDay())));
    const tzOffset = parseIntParam(req.query.tzOffset, -now.getTimezoneOffset());

    const [user, saved, activeRide] = await Promise.all([
      storage.getUser(userId),
      storage.getSavedAddresses(userId),
      findActiveRide(userId),
    ]);

    const firstName = (user?.name || "").split(" ")[0] || "there";
    let timeGreeting: string;
    if (hour < 5) timeGreeting = "Late night";
    else if (hour < 12) timeGreeting = "Good morning";
    else if (hour < 18) timeGreeting = "Good afternoon";
    else timeGreeting = "Good evening";
    const greeting = `${timeGreeting}, ${firstName}`;

    // ---- adaptive chips from the user's own interaction history ----
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const recentInteractions = await db
      .select({
        intent: assistantInteractions.intent,
        hourOfDay: assistantInteractions.hourOfDay,
        count: sql<number>`count(*)::int`,
      })
      .from(assistantInteractions)
      .where(and(eq(assistantInteractions.userId, userId), gte(assistantInteractions.createdAt, thirtyDaysAgo)))
      .groupBy(assistantInteractions.intent, assistantInteractions.hourOfDay);

    // Weight usage of each intent by proximity to the current hour so evening
    // habits float up in the evening.
    const intentScore = new Map<string, number>();
    for (const row of recentInteractions) {
      const hd = Math.min(
        Math.abs(row.hourOfDay - hour),
        24 - Math.abs(row.hourOfDay - hour)
      );
      const proximity = Math.max(0.25, 1 - hd / 6); // same hour = 1, 6h+ away = 0.25
      intentScore.set(row.intent, (intentScore.get(row.intent) || 0) + row.count * proximity);
    }

    const hasHome = saved.some((s) => s.label?.toLowerCase() === "home");
    const hasWork = saved.some((s) => s.label?.toLowerCase() === "work");

    interface Chip {
      id: string;
      label: string;
      icon: string;
      message: string;
      baseScore: number;
    }
    const chips: Chip[] = [];
    if (hasHome) {
      // Evening/weekday bias: the "Home?" chip leads after 4pm.
      const eveningBoost = hour >= 16 && hour <= 23 ? 3 : 0;
      chips.push({ id: "go_home", label: "Take me home", icon: "home-outline", message: "Take me home", baseScore: 2 + eveningBoost });
    }
    if (hasWork) {
      const morningBoost = hour >= 5 && hour <= 11 && dow >= 1 && dow <= 5 ? 3 : 0;
      chips.push({ id: "go_work", label: "To work", icon: "briefcase-outline", message: "Take me to work", baseScore: 1.5 + morningBoost });
    }
    chips.push({ id: "book_ride", label: "Book a ride", icon: "car-outline", message: "Book a ride", baseScore: 2 });
    if (serverFeatureEnabled("seatSlicing")) {
      chips.push({ id: "smart_relay", label: "Hop on a moving car", icon: "git-compare-outline", message: "Find me a seat on a moving vehicle", baseScore: 0.9 });
    }
    chips.push({ id: "order_coffee", label: "Coffee", icon: "cafe-outline", message: "Order coffee", baseScore: 1 });
    chips.push({ id: "prayer_ride", label: "Prayer ride", icon: "moon-outline", message: "Prayer rides", baseScore: 0.8 });
    chips.push({ id: "schedule_arrival", label: "Arrive on time", icon: "alarm-outline", message: "Schedule an arrival", baseScore: 0.7 });
    chips.push({ id: "wallet", label: "Wallet", icon: "wallet-outline", message: "Show my wallet", baseScore: 0.6 });
    chips.push({ id: "ride_history", label: "My trips", icon: "time-outline", message: "Show my recent trips", baseScore: 0.5 });

    const chipIntentMap: Record<string, string> = {
      go_home: "go_home",
      go_work: "go_work",
      smart_relay: "smart_relay",
      book_ride: "book_ride",
      order_coffee: "order_coffee",
      prayer_ride: "prayer_ride",
      schedule_arrival: "schedule_arrival",
      wallet: "wallet",
      ride_history: "ride_history",
    };
    const ranked = chips
      .map((c) => ({
        ...c,
        score: c.baseScore + (intentScore.get(chipIntentMap[c.id]) || 0),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 6)
      .map(({ id, label, icon, message }) => ({ id, label, icon, message }));

    // Personal subline from the top time-slot destination (deterministic).
    let subline = "Where to? Ask me anything.";
    try {
      const { suggestions, source } = await getRiderDestinationSuggestions(userId, hour, dow, tzOffset, 1);
      if (source === "history" && suggestions[0]) {
        subline = `Heading to ${suggestions[0].label}?`;
      }
    } catch {
      // best-effort personalization
    }

    res.json({
      greeting,
      subline,
      chips: ranked,
      activeRideId: activeRide?.id || null,
      activeSeatId: serverFeatureEnabled("seatSlicing") ? (await activeSeatCard(userId))?.bookingId ?? null : null,
      hasHome,
      hasWork,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to load assistant home" });
  }
});

// ============================================================================
// runAssistantTurn — parse intent, run the deterministic executor, return
// text + a structured card. Never creates rides or moves money. Shared by
// the typed endpoint below AND the voice endpoint (server/voiceAssistant.ts),
// so voice and text follow exactly the same honesty and card rules.
// ============================================================================
// Who the brain is talking to — first name, whether home/work are saved, and
// whether a ride is in progress. Facts only; nothing the brain could turn into
// a number.
async function buildBrainContext(userId: string, hour: number): Promise<BrainContext> {
  try {
    const [user, saved, active, rides] = await Promise.all([
      storage.getUser(userId),
      storage.getSavedAddresses(userId),
      findActiveRide(userId),
      storage.getRidesByCustomer(userId),
    ]);
    const has = (label: string) => saved.some((a) => (a.label || "").toLowerCase() === label);
    const completed = rides
      .filter((r) => r.status === "completed")
      .sort((a, b) => new Date(b.createdAt as any).getTime() - new Date(a.createdAt as any).getTime());
    const recentPlaces: string[] = [];
    for (const r of completed) {
      const place = (r.dropoffAddress || "").split(",")[0].trim().slice(0, 60);
      if (place && !recentPlaces.includes(place)) recentPlaces.push(place);
      if (recentPlaces.length >= 5) break;
    }
    return {
      signedIn: true,
      firstName: (user?.name || "").split(" ")[0] || null,
      hasHome: has("home"),
      hasWork: has("work"),
      activeRideStatus: active?.status || null,
      activeRideDestination: active ? (active.dropoffAddress || "").split(",")[0].trim().slice(0, 60) : null,
      savedPlaceLabels: saved
        .map((a) => (a.label || "").trim().slice(0, 30))
        .filter(Boolean)
        .slice(0, 8),
      recentPlaces,
      completedTrips: completed.length,
      localHour: hour,
    };
  } catch (err) {
    console.error("[assistant] brain context failed:", err);
    return { signedIn: true, localHour: hour };
  }
}

export interface AssistantTurnInput {
  text: string;
  pickup: Point | null;
  /** Rider tapped a place option in a card — skips text resolution. */
  explicitDest?: Point | null;
  history?: HistoryEntry[];
  hour?: number;
  dow?: number;
  tzOffset?: number;
}

export interface AssistantTurnResult {
  reply: string;
  /** Primary card (kept for the voice loop and older clients). */
  card: any;
  /** All cards for this reply, primary first — at most two. */
  cards: any[];
  followUps: FollowUp[];
  intent: AssistantIntent;
}

export async function runAssistantTurn(
  userId: string,
  input: AssistantTurnInput
): Promise<AssistantTurnResult> {
  const text = input.text;
  const pickup = input.pickup;
  const explicitDest = input.explicitDest || null;
  const history = input.history || [];

  const now = new Date();
  const hour = Math.max(
    0,
    Math.min(23, Number.isFinite(input.hour as number) ? (input.hour as number) : now.getHours())
  );
  const dow = Math.max(
    0,
    Math.min(6, Number.isFinite(input.dow as number) ? (input.dow as number) : now.getDay())
  );
  const tzOffset = Number.isFinite(input.tzOffset as number)
    ? (input.tzOffset as number)
    : -now.getTimezoneOffset();

  // 1) Parse: explicit destination beats everything, then keyword fast-path,
  // then LLM for free text.
  let parsed: ParsedMessage;
  // "join ride <code>" from a friend's invite is read from the original text (the code is case-sensitive).
  const squadToken = !explicitDest && serverFeatureEnabled("seatSlicing") ? extractSquadToken(text) : null;
  if (squadToken) {
    parsed = { intent: "smart_relay", destination: null, reply: null };
  } else if (explicitDest) {
    parsed = { intent: "book_ride", destination: null, reply: null };
  } else {
    parsed = await parseMessage(text, history, await buildBrainContext(userId, hour));
  }

    // 2) Deterministic executor.
    let reply = parsed.reply || "";
    let card: any = null;
    let loggedDestination: Point | null = null;

    const needPickupReply =
      "I need your pickup location for a quote. Enable location access, or pick your pickup on the map.";

    switch (parsed.intent) {
      case "go_home":
      case "go_work": {
        const wanted = parsed.intent === "go_home" ? "home" : "work";
        const saved = await storage.getSavedAddresses(userId);
        const place = saved.find((s) => s.label?.toLowerCase() === wanted);
        if (!place) {
          reply = `You haven't saved a ${wanted} address yet. Add it in Saved Places and I'll take you there with one tap.`;
          card = { type: "action", action: "open_saved_addresses", label: "Open Saved Places" };
          break;
        }
        if (!pickup) {
          reply = needPickupReply;
          card = { type: "action", action: "open_map", label: "Pick on map" };
          break;
        }
        const dropoff: Point = {
          address: place.address,
          lat: parseFloat(place.lat),
          lng: parseFloat(place.lng),
        };
        card = await buildBookingCard(userId, pickup, dropoff);
        loggedDestination = dropoff;
        if (!reply) reply = wanted === "home" ? "Let's get you home. Here's your ride:" : "Off to work. Here's your ride:";
        break;
      }

      case "smart_relay": {
        if (!serverFeatureEnabled("seatSlicing")) {
          reply = "Moving-vehicle seats are not available yet. Tell me where you're going and I'll book a normal ride.";
          card = { type: "action", action: "open_map", label: "Pick on map" };
          break;
        }
        // A seat the rider already holds comes first (also what "where is my seat" asks for).
        const held = squadToken ? null : await activeSeatCard(userId);
        if (held) {
          card = held;
          reply = "Here's your seat right now:";
          break;
        }
        if (/\bmy seat\b|where is my|where'?s my/i.test(text) && !parsed.destination && !(parsed.destinations && parsed.destinations.length)) {
          reply = "You don't have a seat right now. Tell me where you're going and I'll look for a vehicle already heading that way.";
          card = null;
          break;
        }
        if (!pickup) {
          reply = needPickupReply;
          card = { type: "action", action: "open_map", label: "Pick on map" };
          break;
        }
        if (squadToken) {
          try {
            card = await buildSquadJoinCard(userId, squadToken, pickup);
            reply = "Your friend's invite is open. Here's your seat on their vehicle:";
          } catch (e) {
            reply = e instanceof SeatError ? `${e.message}.` : "I couldn't open that invite. Ask your friend for a fresh one.";
            card = null;
          }
          break;
        }
        const relayDest = parsed.destinations && parsed.destinations.length > 0 ? parsed.destinations[parsed.destinations.length - 1] : parsed.destination;
        if (!relayDest) {
          const { suggestions } = await getRiderDestinationSuggestions(userId, hour, dow, tzOffset);
          if (suggestions.length > 0) {
            card = {
              type: "places",
              places: suggestions.slice(0, 4).map((s) => ({ address: s.address, lat: s.lat, lng: s.lng, label: s.label, icon: s.icon, reason: s.reason })),
              mapOption: true,
            };
            reply = "Where to? I'll look for a vehicle already heading that way:";
          } else {
            card = { type: "action", action: "open_map", label: "Pick on map" };
            reply = "Where to? Pick your destination and I'll look for a vehicle already heading that way.";
          }
          break;
        }
        const found = await resolveDestination(userId, relayDest, hour, dow, tzOffset, pickup);
        if (!found.resolved) {
          if (found.options.length > 0) {
            card = { type: "places", places: found.options, mapOption: true };
            reply = "I found a few matching places — which one?";
          } else {
            card = { type: "action", action: "open_map", label: "Pick on map" };
            reply = `I couldn't find "${relayDest}". Pick it on the map and I'll look for a vehicle.`;
          }
          break;
        }
        loggedDestination = found.resolved;
        const relay = await buildSeatRelayCard(userId, pickup, found.resolved);
        if (relay) {
          card = relay;
          reply = "I found a vehicle already heading your way:";
        } else {
          card = await buildBookingCard(userId, pickup, found.resolved);
          reply = "No moving vehicle fits that trip right now. Here's a regular ride instead:";
        }
        break;
      }

      case "book_ride": {
        if (explicitDest) {
          if (!pickup) {
            reply = needPickupReply;
            card = { type: "action", action: "open_map", label: "Pick on map" };
            break;
          }
          card = await buildBookingCard(userId, pickup, explicitDest);
          loggedDestination = explicitDest;
          if (!reply) reply = "Here's your ride:";
          break;
        }
        if (!parsed.destination) {
          const { suggestions } = await getRiderDestinationSuggestions(userId, hour, dow, tzOffset);
          if (suggestions.length > 0) {
            card = {
              type: "places",
              places: suggestions.slice(0, 4).map((s) => ({
                address: s.address,
                lat: s.lat,
                lng: s.lng,
                label: s.label,
                icon: s.icon,
                reason: s.reason,
              })),
              mapOption: true,
            };
            if (!reply) reply = "Where would you like to go? Here are your usual spots, or pick on the map:";
          } else {
            card = { type: "action", action: "open_map", label: "Pick on map" };
            if (!reply) reply = "Where to? Pick your destination on the map and I'll get you a quote.";
          }
          break;
        }
        // Several stops: resolve each place, then quote the whole trip as one ride.
        if (parsed.destinations && parsed.destinations.length > 1) {
          if (!pickup) {
            reply = needPickupReply;
            card = { type: "action", action: "open_map", label: "Pick on map" };
            break;
          }
          const points: Point[] = [];
          let unclear: string | null = null;
          for (const name of parsed.destinations.slice(0, 4)) {
            const r = await resolveDestination(userId, name, hour, dow, tzOffset, pickup);
            if (r.resolved) points.push(r.resolved);
            else {
              unclear = name;
              break;
            }
          }
          if (unclear || points.length < 2) {
            reply = `I couldn't pin down "${unclear || "one of those places"}". Tell me the full name or area for it and I'll plan the whole trip again.`;
            card = { type: "action", action: "open_map", label: "Pick on map" };
            break;
          }
          const finalStop = points[points.length - 1];
          card = await buildBookingCard(userId, pickup, finalStop, points.slice(0, -1));
          loggedDestination = finalStop;
          if (!reply) reply = "Here's your trip with all the stops:";
          break;
        }
        const { resolved, options } = await resolveDestination(userId, parsed.destination, hour, dow, tzOffset, pickup);
        if (resolved) {
          if (!pickup) {
            reply = needPickupReply;
            card = { type: "action", action: "open_map", label: "Pick on map" };
            break;
          }
          card = await buildBookingCard(userId, pickup, resolved);
          loggedDestination = resolved;
          if (!reply) reply = "Here's your ride:";
        } else if (options.length > 0) {
          card = { type: "places", places: options, mapOption: true };
          if (!reply) reply = "I found a few matching places — which one?";
        } else {
          card = { type: "action", action: "open_map", label: "Pick on map" };
          if (!reply)
            reply = `I couldn't find "${parsed.destination}" in your saved places or trip history. Pick it on the map and I'll quote it.`;
        }
        break;
      }

      case "active_ride": {
        const active = await findActiveRide(userId);
        if (active) {
          card = { type: "live_ride", rideId: active.id, status: active.status };
          if (!reply) reply = "Here's your ride right now:";
        } else {
          const heldSeat = serverFeatureEnabled("seatSlicing") ? await activeSeatCard(userId) : null;
          if (heldSeat) {
            card = heldSeat;
            reply = "Here's your seat right now:";
          } else {
            if (!reply) reply = "You don't have a ride in progress. Want to book one?";
            card = null;
          }
        }
        break;
      }

      case "wallet": {
        card = await buildWalletCard(userId);
        if (!reply) reply = "Here's your wallet:";
        break;
      }

      case "ride_history": {
        card = await buildRidesCard(userId);
        if (!reply) reply = "Here are your recent trips:";
        break;
      }

      case "order_coffee": {
        card = buildCoffeeCard();
        if (!reply) reply = "Here's the menu — tap anything to order, or open the full coffee screen:";
        break;
      }

      case "prayer_ride": {
        card = await buildPrayerCard(userId);
        if (!reply)
          reply =
            (card.subscriptions.length > 0
              ? "Your prayer rides:"
              : "Prayer rides are completely free — drivers volunteer. Set up your mosque and prayers:");
        break;
      }

      case "schedule_arrival": {
        const arrivalRes = await handleConversationalArrival({
          text,
          history,
          pickup,
          tzOffsetMinutes: tzOffset,
        });
        card = arrivalRes.card;
        reply = arrivalRes.reply;
        if (arrivalRes.followUps.length > 0) {
          return {
            reply,
            card: card || null,
            cards: card ? [card] : [],
            followUps: arrivalRes.followUps,
            intent: parsed.intent,
          };
        }
        break;
      }

      case "messages": {
        const dmCard = await buildMessagesCard(userId, parsed.destination, parsed.draft);
        card = dmCard;
        if (dmCard.openUserId) {
          reply = dmCard.draft
            ? `Here is your chat with ${dmCard.openName}. I put your words in the box, check them and tap Send.`
            : `Here is your chat with ${dmCard.openName}.`;
        } else if (parsed.destination && !dmCard.threads.some((t: any) => t.name.toLowerCase().includes(parsed.destination!.toLowerCase()))) {
          reply = `I couldn't find "${parsed.destination}" among the people you can message. Here are your messages:`;
        } else if (dmCard.unread > 0) {
          reply = `You have ${dmCard.unread} new message${dmCard.unread === 1 ? "" : "s"}.`;
        } else if (dmCard.threads.length > 0) {
          reply = "Here are your messages:";
        } else {
          reply = "No messages yet. When someone follows you, they appear here so you can say hi.";
        }
        break;
      }

      case "live_now": {
        card = await buildLiveCard();
        if (!reply)
          reply =
            card.streams.length > 0
              ? "Here's who's live right now:"
              : "Nobody is live right this second. Check back soon, or go live yourself.";
        break;
      }

      case "go_live": {
        card = { type: "action", action: "go_live", label: "Start a live ride" };
        if (!reply) reply = "Ready when you are. Your viewers see only what you choose to share:";
        break;
      }

      case "rewards": {
        card = await buildRewardsCard(userId);
        if (!reply) reply = "Here are your rewards:";
        break;
      }

      case "open_settings": {
        card = { type: "action", action: "open_settings", label: "Open settings" };
        if (!reply) reply = "Your profile, privacy and account settings are one tap away:";
        break;
      }

      case "open_help": {
        card = { type: "action", action: "open_help", label: "Contact support" };
        if (!reply) reply = "I'm sorry something went wrong. Support can help you directly:";
        break;
      }

      case "open_map": {
        card = { type: "action", action: "open_map", label: "Open map" };
        if (!reply) reply = "Opening the map view:";
        break;
      }

      case "help":
      default: {
        if (!reply) {
          // Try a full conversational reply using history context.
          // The brain already wrote its answer in the parse call; only ask
          // again when the parse came from the keyword path.
          const aiReply = parsed.fromBrain
            ? null
            : await conversationalReply(text, history, await buildBrainContext(userId, hour));
          reply = aiReply ||
            "I can book rides, take you home, order coffee, set up prayer rides and on-time arrivals, and show your wallet or trips. Just tell me what you need.";
        }
        card = null;
        break;
      }
    }

    // 3) Log for the user-understanding layer (best-effort).
    logInteraction(userId, parsed.intent, {
      queryText: text,
      destination: loggedDestination,
      hour,
      dow,
    });

  // 3b) A normal quote can come with a seat on a vehicle that is already moving that way.
  // Only a plain two-point quote gets one, and it is a second card (at most two per reply).
  const extraCards: any[] = [];
  if (parsed.intent !== "smart_relay" && card?.type === "booking" && !(card.stops && card.stops.length) && pickup && serverFeatureEnabled("seatSlicing")) {
    const relay = await buildSeatRelayCard(userId, pickup, card.dropoff);
    if (relay) {
      extraCards.push(relay);
      const cheaper = card.currency === "AED" && relay.options[0].fareAed < card.fare;
      reply = `${reply.replace(/:\s*$/, "")}, and ${cheaper ? "a cheaper" : "another"} way there on a vehicle that's already moving:`;
    }
  }

  // 4) Cross-feature reply: when the message asks for two read-only things
  // ("show my wallet and who's live"), answer both with at most two cards.
  const cards: any[] = card ? [card, ...extraCards] : [];
  if (!explicitDest && text.length <= 200 && LOOKUP_INTENTS.includes(parsed.intent)) {
    const segments = text.split(/\b(?:and|also|then|plus)\b|&|,/i).map((x) => x.trim()).filter(Boolean);
    if (segments.length > 1) {
      for (const seg of segments) {
        const p = keywordParse(seg);
        if (!p || p.intent === parsed.intent || !LOOKUP_INTENTS.includes(p.intent)) continue;
        try {
          const extra = await buildLookupCard(userId, p.intent);
          if (extra) {
            cards.push(extra);
            reply = "Here's what you asked for:";
            break;
          }
        } catch (err) {
          console.error("[assistant] secondary card failed:", err);
        }
      }
    }
  }

  const followUps = (FOLLOW_UPS[parsed.intent] || []).filter(
    (f) => !cards.some((c) => c?.type === (f.id === "fu_wallet" ? "wallet" : f.id === "fu_live" ? "live" : f.id === "fu_trips" ? "rides" : "__none"))
  );

  return { reply, card: cards[0] || null, cards, followUps, intent: parsed.intent };
}

// ============================================================================
// POST /api/assistant/message — the typed entry point.
// ============================================================================
router.post("/api/assistant/message", async (req: any, res) => {
  try {
    const session = await getSessionUser(req);
    if (!session) return res.status(401).json({ message: "Authentication required" });

    const text = typeof req.body.text === "string" ? req.body.text.trim().slice(0, 700) : "";
    if (!text) return res.status(400).json({ message: "Message text is required" });

    const rawHistory: any[] = Array.isArray(req.body.history) ? req.body.history : [];
    const history: HistoryEntry[] = rawHistory
      .filter((h) => (h.role === "user" || h.role === "assistant") && typeof h.text === "string" && h.text.trim())
      .slice(-12)
      .map((h) => ({ role: h.role as "user" | "assistant", text: h.text.trim().slice(0, 700) }));

    const parsePoint = (raw: any, fallbackLabel: string): Point | null =>
      raw && Number.isFinite(parseFloat(raw.lat)) && Number.isFinite(parseFloat(raw.lng))
        ? {
            address: String(raw.address || fallbackLabel).slice(0, 300),
            lat: parseFloat(raw.lat),
            lng: parseFloat(raw.lng),
          }
        : null;

    const parseIntParam = (v: any): number | undefined => {
      const n = parseInt(String(v), 10);
      return Number.isFinite(n) ? n : undefined;
    };

    const result = await runAssistantTurn(session.userId, {
      text,
      pickup: parsePoint(req.body.pickup, "Current Location"),
      explicitDest: parsePoint(req.body.destination, "Destination"),
      history,
      hour: parseIntParam(req.body.hour),
      dow: parseIntParam(req.body.dow),
      tzOffset: parseIntParam(req.body.tzOffset),
    });

    // Save the exchange to the user's chat history. A storage hiccup must not
    // lose the reply the rider is waiting for, so it is logged and the reply
    // goes out without a conversation id.
    let conversationId: string | null = null;
    try {
      conversationId = await saveTurn(
        session.userId,
        typeof req.body.conversationId === "string" ? req.body.conversationId : null,
        text,
        result.reply,
        result.cards
      );
    } catch (err) {
      console.error("[assistant] saving conversation failed:", err);
    }

    res.json({ ...result, conversationId });
  } catch (error: any) {
    console.error("[assistant] message failed:", error);
    res.status(500).json({ message: error.message || "Assistant failed" });
  }
});

// ============================================================================
// POST /api/assistant/event — record card outcomes (confirmed / declined /
// drilled), so chips and defaults adapt to what the user actually does.
// ============================================================================
router.post("/api/assistant/event", async (req: any, res) => {
  try {
    const session = await getSessionUser(req);
    if (!session) return res.status(401).json({ message: "Authentication required" });

    const intent = typeof req.body.intent === "string" ? req.body.intent.slice(0, 50) : "";
    if (!intent) return res.status(400).json({ message: "intent is required" });
    if (!INTENTS.includes(intent as AssistantIntent)) {
      return res.status(400).json({ message: "Unknown intent" });
    }
    const accepted = typeof req.body.accepted === "boolean" ? req.body.accepted : null;

    let destination: Point | null = null;
    if (
      req.body.destination &&
      Number.isFinite(parseFloat(req.body.destination.lat)) &&
      Number.isFinite(parseFloat(req.body.destination.lng))
    ) {
      destination = {
        address: String(req.body.destination.address || "").slice(0, 500),
        lat: parseFloat(req.body.destination.lat),
        lng: parseFloat(req.body.destination.lng),
      };
    }

    const now = new Date();
    const parseIntParam = (v: any, fallback: number) => {
      const n = parseInt(String(v), 10);
      return Number.isFinite(n) ? n : fallback;
    };
    await logInteraction(session.userId, intent, {
      queryText: typeof req.body.queryText === "string" ? req.body.queryText : null,
      destination,
      accepted,
      hour: Math.max(0, Math.min(23, parseIntParam(req.body.hour, now.getHours()))),
      dow: Math.max(0, Math.min(6, parseIntParam(req.body.dow, now.getDay()))),
    });
    res.json({ ok: true });
  } catch (error: any) {
    res.status(500).json({ message: error.message || "Failed to log event" });
  }
});

export { router as assistantRouter };
