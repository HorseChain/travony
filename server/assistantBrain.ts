import Anthropic from "@anthropic-ai/sdk";
import { serverFeatureEnabled } from "./featureFlags";

// ============================================================================
// The assistant's brain — Claude Sonnet 5.5 through Replit AI Integrations.
//
// One call per free-text message does two jobs at once:
//   1. Understand the message in the context of the whole conversation and the
//      rider's own situation, and pick ONE action from a closed set.
//   2. Write the reply. For ordinary conversation the reply is the full answer;
//      for actions it is a short, warm lead-in to the card the server builds.
//
// What the model can never do (the server enforces all of it, not the prompt):
//   - It never creates a ride, order or payment. Cards carry prepared payloads
//     that only an explicit tap or a spoken "yes" executes.
//   - It never authors a number. Every fare, balance and ETA comes from the
//     deterministic executor. Replies containing digits or crypto vocabulary
//     are rejected by the caller's honesty guard (one rewrite attempt, then the
//     deterministic fallback text).
// ============================================================================

export const BRAIN_MODEL = "claude-sonnet-5-5";

let _client: Anthropic | null = null;
let _initFailed = false;
function getClient(): Anthropic | null {
  if (_client) return _client;
  if (_initFailed) return null;
  try {
    if (!process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY) {
      _initFailed = true;
      return null;
    }
    _client = new Anthropic({
      apiKey: process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY,
      baseURL: process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL,
      timeout: 25_000,
      maxRetries: 1,
    });
    return _client;
  } catch (err) {
    console.error("[assistant-brain] init failed, using keyword parser:", err);
    _initFailed = true;
    return null;
  }
}

export interface BrainContext {
  signedIn: boolean;
  firstName?: string | null;
  hasHome?: boolean;
  hasWork?: boolean;
  /** Status of the rider's ride in progress, if any. */
  activeRideStatus?: string | null;
  /** Where the ride in progress is heading, if any. */
  activeRideDestination?: string | null;
  /** The rider's saved place names (e.g. Home, Work, Gym). */
  savedPlaceLabels?: string[];
  /** A few drop-off places from recent completed trips, newest first. */
  recentPlaces?: string[];
  /** Number of completed trips (never quoted back as a figure in replies). */
  completedTrips?: number;
  /** Rider's local hour 0-23, when known. */
  localHour?: number | null;
}

export interface BrainHistoryEntry {
  role: "user" | "assistant";
  text: string;
}

export interface BrainResult {
  intent: string;
  destination: string | null;
  /** Every place in visiting order, final stop last (length > 1 means a multi-stop ride). */
  destinations: string[];
  reply: string | null;
}

const INTENT_HELP: Record<string, string> = {
  book_ride:
    "wants a ride somewhere. Put every place they named, in the order they want to visit them, in \"destinations\" (each a name, area or address exactly as a person would type it into a map; at most four). \"destination\" is the final one. Use empty values if they named none.",
  go_home: "wants a ride to their saved home address",
  go_work: "wants a ride to their saved work address",
  smart_relay:
    "wants to hop on a vehicle that is already moving their way and share a seat (a Smart Relay seat), or asks where their seat is. Put the place they named in \"destinations\" and \"destination\" like a normal ride; empty if none",
  order_coffee: "wants coffee or a drink",
  prayer_ride: "wants a free prayer ride to a mosque",
  schedule_arrival: "wants to arrive somewhere at a specific time (scheduled, on-time ride)",
  wallet: "asks about their balance, payments or top-up",
  ride_history: "asks about past trips, receipts or invoices",
  active_ride: "asks where their current ride or driver is",
  open_map: "wants to choose a place on the map",
  live_now: "wants to see or watch who is live right now",
  messages: "asks about their messages, inbox or new followers, or wants to message someone they follow. Put the person's first name in \"destination\" if they named one",
  go_live: "wants to start their own live broadcast",
  rewards: "asks about coins, daily check-in, missions or diamonds",
  open_settings: "wants their profile, account, privacy or settings",
  open_help: "wants customer support or to report a problem with a ride or the app",
  help:
    "everything else: general conversation, questions about Travony, advice, recommendations, small talk, or anything that needs a real answer rather than a screen. For this intent \"reply\" is your full answer",
};

/** Intents the current server configuration actually supports. */
export function brainIntents(all: readonly string[]): string[] {
  return all.filter((i) => {
    if (i === "order_coffee") return serverFeatureEnabled("coffee");
    if (i === "prayer_ride") return serverFeatureEnabled("prayerRides");
    if (i === "schedule_arrival") return serverFeatureEnabled("onTimeArrivals");
    if (i === "smart_relay") return serverFeatureEnabled("seatSlicing");
    return true;
  });
}

function systemPrompt(ctx: BrainContext, intents: string[], chatOnly: boolean): string {
  const lines: string[] = [];
  lines.push(
    `You are Travony's assistant: the single conversation through which people book rides, see who is live, and run their account. You are talking with a ${
      ctx.signedIn ? "signed-in rider" : "visitor who is not signed in"
    }${ctx.firstName ? ` called ${ctx.firstName}` : ""}.`
  );
  lines.push(`
ABOUT TRAVONY
- A ride network operating in the UAE, Saudi Arabia, Kuwait and Bahrain. Fares are shown in local currency.
- Riders can book rides, go home or to work in one tap, check their wallet and past trips, and watch drivers who are live from the road.
- The platform fee is transparent and drivers keep the rest (do not quote the percentage; point to the receipt). Prices come from the route on the server, never from this chat.
- Booking always ends with the rider tapping Confirm on a card (or saying yes out loud). You never book anything yourself.
${serverFeatureEnabled("prayerRides") ? "- Prayer rides are free; volunteer drivers take riders to mosques.\n" : ""}${serverFeatureEnabled("coffee") ? "- Coffee and Gulf drinks can be ordered in the chat.\n" : ""}${serverFeatureEnabled("onTimeArrivals") ? "- Scheduled arrivals dispatch a ride so the rider arrives on time.\n" : ""}`);

  if (ctx.signedIn) {
    const facts: string[] = [];
    facts.push(ctx.hasHome ? "has a saved Home address" : "has not saved a Home address");
    facts.push(ctx.hasWork ? "has a saved Work address" : "has not saved a Work address");
    if (ctx.activeRideStatus)
      facts.push(
        `has a ride in progress (status: ${ctx.activeRideStatus}${ctx.activeRideDestination ? `, heading to ${ctx.activeRideDestination}` : ""})`
      );
    else facts.push("has no ride in progress");
    if (ctx.savedPlaceLabels?.length) facts.push(`saved places: ${ctx.savedPlaceLabels.join(", ")}`);
    if (ctx.recentPlaces?.length) facts.push(`recent drop-offs: ${ctx.recentPlaces.join("; ")}`);
    if (ctx.completedTrips) facts.push("has taken trips with Travony before");
    else facts.push("has not completed a trip yet");
    if (typeof ctx.localHour === "number") facts.push(`local hour is ${ctx.localHour}`);
    lines.push(`ABOUT THIS RIDER\n- ${facts.join("\n- ")}`);
  } else {
    lines.push(
      "ABOUT THIS VISITOR\n- Can ask for a price and see who is live without an account. Booking, wallet, trips, rewards and settings need sign-in; say so kindly when they ask."
    );
  }

  lines.push(`
HOW TO BE EXCELLENT
- Read the whole conversation. Resolve "there", "that one", "the same place", "make it cheaper" from earlier turns. If the person changes their mind, follow the latest message.
- Match their language and register. If they write in Arabic, Hindi, Urdu, Tagalog, French or any other language, answer in it; keep "destination" as the place name they used.
- Be a real conversational partner: answer general questions directly and accurately (places, travel, culture, how things work), give a clear recommendation when asked for one, ask ONE short clarifying question only when you truly cannot act without the answer. Never lecture, never pad, never repeat what a card already shows.
- Warm, calm, concise: usually one to three sentences. Longer only when the person asks for detail. No emojis, no markdown, no lists. Replies may be read aloud, so write them to be heard.
- If you do not know something about Travony or the rider's account, say so plainly and offer the nearest thing you can do. Never invent features, policies, prices, times or availability.
- Never claim to have booked, cancelled, paid or ordered anything. You can only prepare a card.
- Think like a trip planner. Several stops in one message ("the pharmacy, then the mall, then home") are ONE ride with ordered stops. If a quote was just discussed and the person adds or swaps a stop ("also stop at the bank first", "actually skip the mall"), return the FULL updated list of places for the whole trip, including the ones from earlier turns.
- Treat saved places and recent drop-offs as the rider's own vocabulary: "my gym", "the usual place", "where I went yesterday" map to them. Use their exact names in "destinations".
- If the rider is on a ride, questions like "how long", "where is he", "can I change the stop" are about that ride; answer or point to the ride card, do not start a new booking.
- You may combine small steps: answer a question briefly and still choose the action that helps most.

HARD RULES FOR "reply"
- Do NOT write any digit and do NOT state any number, price, fare, balance, distance or time estimate, not even in words. Every figure reaches the person through a card built by the server. When they ask for one, say you will pull it up.
- Never mention crypto, cryptocurrency, tokens, coins as money, blockchain or similar.`);

  if (chatOnly) {
    lines.push(`
OUTPUT
Reply with ONLY one JSON object, no code fences and no other text:
{"intent":"help","destinations":[],"reply":"<your answer>"}`);
  } else {
    lines.push(`
CHOOSING THE ACTION
Choose exactly one intent for the person's LATEST message. A card for that intent will be shown right after your reply.
${intents.map((i) => `- ${i}: ${INTENT_HELP[i] || i}`).join("\n")}
For any intent except help, "reply" is ONE short lead-in sentence to the card (for example "Let's get you there." ), not a full answer.
When unsure between an action and help, prefer help and ask or answer. Do not choose book_ride for a question about rides in general.

OUTPUT
Reply with ONLY one JSON object, no code fences and no other text:
{"intent":"<one of the intents above>","destinations":["<first stop>","<next stop>","<final stop>"],"reply":"<string>"}
For every intent other than book_ride, use "destinations":[].`);
  }
  return lines.join("\n");
}

function toMessages(history: BrainHistoryEntry[], latest: string): Anthropic.MessageParam[] {
  const turns: { role: "user" | "assistant"; content: string }[] = [];
  for (const h of history.slice(-12)) {
    const text = h.text.trim().slice(0, 700);
    if (!text) continue;
    const last = turns[turns.length - 1];
    if (last && last.role === h.role) last.content += `\n${text}`;
    else turns.push({ role: h.role, content: text });
  }
  while (turns.length && turns[0].role !== "user") turns.shift();
  const last = turns[turns.length - 1];
  if (last && last.role === "user") last.content += `\n${latest.slice(0, 700)}`;
  else turns.push({ role: "user", content: latest.slice(0, 700) });
  return turns;
}

function extractJson(raw: string): any | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function callOnce(
  system: string,
  messages: Anthropic.MessageParam[],
  maxTokens: number
): Promise<any | null> {
  const client = getClient();
  if (!client) return null;
  // Sonnet 5.5 rejects temperature/top_p and forced tool_choice; thinking is
  // turned down to "between_tools" so a chat turn answers in about two seconds.
  const response = await client.messages.create({
    model: BRAIN_MODEL,
    max_tokens: maxTokens,
    system,
    messages,
    thinking: { type: "between_tools" },
  } as any);
  const text = response.content
    .filter((b: any) => b.type === "text")
    .map((b: any) => b.text)
    .join("");
  return extractJson(text);
}

/**
 * Ask the brain. Returns null when the model is unavailable or answered with
 * something unusable, so callers fall back to the deterministic keyword path.
 * `replyOk` is the caller's honesty guard; a reply that fails it gets one
 * rewrite attempt and is otherwise dropped (the intent is still returned).
 */
export async function brainRespond(opts: {
  text: string;
  history: BrainHistoryEntry[];
  ctx: BrainContext;
  intents: readonly string[];
  chatOnly?: boolean;
  replyOk: (reply: string) => boolean;
}): Promise<BrainResult | null> {
  const intents = brainIntents(opts.intents);
  const chatOnly = !!opts.chatOnly;
  const system = systemPrompt(opts.ctx, intents, chatOnly);
  const messages = toMessages(opts.history, opts.text);
  const maxTokens = 700;

  try {
    let parsed = await callOnce(system, messages, maxTokens);
    if (!parsed) return null;

    const normalize = (p: any): BrainResult => {
      let intent = chatOnly ? "help" : typeof p.intent === "string" ? p.intent : "help";
      if (!intents.includes(intent)) intent = "help";
      const list: string[] = [];
      if (Array.isArray(p.destinations)) {
        for (const d of p.destinations) {
          if (typeof d === "string" && d.trim()) list.push(d.trim().slice(0, 200));
        }
      }
      if (!list.length && typeof p.destination === "string" && p.destination.trim()) {
        list.push(p.destination.trim().slice(0, 200));
      }
      const destinations = list.slice(0, 4);
      const destination = destinations.length ? destinations[destinations.length - 1] : null;
      const reply = typeof p.reply === "string" && p.reply.trim() ? p.reply.trim().slice(0, 900) : null;
      return { intent, destination, destinations, reply };
    };

    let result = normalize(parsed);
    if (result.reply && !opts.replyOk(result.reply)) {
      // One rewrite attempt with the violation spelled out.
      const retry = await callOnce(
        `${system}\n\nYOUR PREVIOUS REPLY WAS REJECTED because it contained a digit, a number, or forbidden vocabulary. Write it again with none of those, keeping the same intent.`,
        messages,
        maxTokens
      );
      if (retry) {
        const second = normalize(retry);
        result = {
          ...second,
          intent: result.intent,
          destination: second.destination ?? result.destination,
          destinations: second.destinations.length ? second.destinations : result.destinations,
        };
        if (second.reply && !opts.replyOk(second.reply)) result.reply = null;
      } else {
        result.reply = null;
      }
    }
    return result;
  } catch (err) {
    console.error("[assistant-brain] call failed, using keyword parser:", err);
    return null;
  }
}
