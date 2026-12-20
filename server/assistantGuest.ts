import { Router } from "express";
import { keywordParse, conversationalReply, buildLiveCard, type Point, type FollowUp } from "./assistantRoutes";
import { getQuote, searchPlaces } from "./bookingBrain";

// ============================================================================
// Guest assistant — the signed-out chat on noderoad.net.
//
// A visitor can ask for a price and see who is live without an account.
// Booking, wallet, trips and everything personal need sign-in, and the reply
// says so. Fares come only from the same quote engine every channel uses; the
// language model (if any) only writes a short sentence with no digits.
// ============================================================================

const router = Router();

// Small in-memory limiter: per IP and global (the free chat can reach a
// language model and a map search, so it must not be an open tap).
const PER_IP_PER_MIN = 20;
const GLOBAL_PER_MIN = 400;
const hits = new Map<string, number[]>();
let globalHits: number[] = [];

function allow(ip: string): boolean {
  const now = Date.now();
  const cutoff = now - 60_000;
  globalHits = globalHits.filter((t) => t > cutoff);
  if (globalHits.length >= GLOBAL_PER_MIN) return false;
  const mine = (hits.get(ip) || []).filter((t) => t > cutoff);
  if (mine.length >= PER_IP_PER_MIN) {
    hits.set(ip, mine);
    return false;
  }
  mine.push(now);
  globalHits.push(now);
  hits.set(ip, mine);
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (!v.some((t) => t > cutoff)) hits.delete(k);
  }
  return true;
}

function parsePoint(raw: any, label: string): Point | null {
  if (!raw) return null;
  const lat = parseFloat(raw.lat);
  const lng = parseFloat(raw.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { address: String(raw.address || label).slice(0, 300), lat, lng };
}

const GUEST_FOLLOW_UPS: FollowUp[] = [
  { id: "g_price", label: "Check a price", icon: "pricetag-outline", message: "How much to the airport?" },
  { id: "g_live", label: "Who's live", icon: "radio-outline", message: "Who is live now" },
];

async function quoteCard(pickup: Point, dropoff: Point) {
  const q = await getQuote(pickup, dropoff);
  return {
    type: "quote" as const,
    pickup,
    dropoff,
    currency: q.currency,
    distanceKm: Math.round(q.distanceKm * 10) / 10,
    durationMin: q.durationMin,
    estimates: q.estimates.map((e) => ({ label: e.label, fare: Math.round(e.fare * 100) / 100 })),
  };
}

router.post("/api/assistant/guest", async (req: any, res) => {
  try {
    if (!allow(req.ip || "unknown")) {
      return res.status(429).json({ message: "Too many messages — please wait a moment." });
    }
    const text = typeof req.body?.text === "string" ? req.body.text.trim().slice(0, 300) : "";
    if (!text) return res.status(400).json({ message: "Message text is required" });

    const pickup = parsePoint(req.body.pickup, "Current location");
    const explicitDest = parsePoint(req.body.destination, "Destination");

    const parsed = explicitDest ? { intent: "book_ride" as const, destination: null } : keywordParse(text);
    const intent = parsed?.intent || "help";

    const done = (reply: string, cards: any[] = [], extra: Record<string, any> = {}) =>
      res.json({ reply, cards, followUps: GUEST_FOLLOW_UPS, intent, ...extra });

    if (intent === "live_now") {
      const card = await buildLiveCard();
      return done(
        card.streams.length > 0 ? "Here's who's live right now:" : "Nobody is live this second. Check back soon.",
        [card]
      );
    }

    if (intent === "book_ride" || intent === "go_home" || intent === "go_work") {
      if (intent !== "book_ride") {
        return done("Sign in and I'll take you home or to work in one tap.", [], { signInRequired: true });
      }
      if (!pickup) {
        return done("Allow location access so I can price the trip from where you are.", [], { needLocation: true });
      }
      if (explicitDest) {
        return done("Here's the price:", [await quoteCard(pickup, explicitDest)], { canBook: true });
      }
      if (!parsed?.destination) {
        return done("Where to? Type a place and I'll price it.");
      }
      const places = await searchPlaces(parsed.destination, pickup, 3);
      if (places.length === 0) {
        return done(`I couldn't find "${parsed.destination}". Try a more specific place name.`);
      }
      if (places.length === 1) {
        return done("Here's the price:", [await quoteCard(pickup, places[0])], { canBook: true });
      }
      return done("Which one do you mean?", [
        {
          type: "places",
          places: places.map((p) => ({
            address: p.address,
            lat: p.lat,
            lng: p.lng,
            label: p.address.split(",")[0].trim(),
            icon: "location-outline",
            reason: "Search result",
          })),
        },
      ]);
    }

    const personal = ["wallet", "ride_history", "active_ride", "rewards", "open_settings", "go_live", "order_coffee", "prayer_ride", "schedule_arrival"];
    if (personal.includes(intent)) {
      return done("Sign in to use that — it only takes a moment.", [], { signInRequired: true });
    }

    const ai = await conversationalReply(text, []);
    return done(
      ai ||
        "I can price a trip, show who's live, and book your ride once you sign in. Try \"How much to the airport?\"."
    );
  } catch (error: any) {
    console.error("[assistant] guest message failed:", error);
    res.status(500).json({ message: "I hit a snag — please try again." });
  }
});

export { router as guestAssistantRouter };
