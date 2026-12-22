/**
 * HTTP layer for rider card payments: save a card (Stripe-hosted page), card wallet top-up,
 * paying an unpaid finished ride, and the signature-checked Stripe webhook.
 * Money logic lives in riderCard.ts and the settlement engine.
 */
import { Router, type Request, type Response, type NextFunction } from "express";
import { randomUUID } from "crypto";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";
import { rides, payments, rideSettlements, users, seatBookings } from "@shared/schema";
import {
  CardError, cardPaymentsAvailable, getSavedCard, startCardSetup, syncCardFromSessionId, refreshSavedCard, removeSavedCard,
  chargeNow, creditTopupIfPaid, placeHold, releaseRideHolds, cardCurrencyOk, handleRiderStripeEvent, cardLabel,
} from "./riderCard";
import { settleRide, toMinor, withRideMoneyLock } from "./settlement";
import { settleSeatBooking } from "./seatSlicing";
import { getRegionByCode } from "./regionService";
import Stripe from "stripe";
import { getTravonyBaseUrl } from "./telegramStreaming";

export const riderCardRouter = Router();

type Authed = Request & { cardUserId: string };

async function requireUser(req: Request, res: Response, next: NextFunction) {
  try {
    const h = req.headers.authorization;
    if (!h?.startsWith("Bearer ")) return res.status(401).json({ message: "Sign in to use card payments" });
    const s = await storage.getSession(h.slice(7));
    if (!s || new Date() > s.expiresAt) return res.status(401).json({ message: "Sign in to use card payments" });
    (req as Authed).cardUserId = s.userId;
    next();
  } catch { res.status(500).json({ message: "Auth check failed" }); }
}

const hits = new Map<string, number[]>();
function limited(key: string, max: number, windowMs = 60_000): boolean {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(key, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > windowMs) hits.delete(k);
  return arr.length > max;
}

function fail(res: Response, e: any, fallback: string) {
  if (e instanceof CardError) return res.status(e.status).json({ code: e.code, message: e.message });
  console.error(`[card] ${fallback}:`, e?.message || e);
  return res.status(500).json({ message: fallback });
}

/** The site the rider is on (only our own domains), so Stripe sends them back to the same place. */
function originFor(req: Request): string {
  const host = String(req.get("x-forwarded-host") || req.get("host") || "").split(",")[0].trim().toLowerCase();
  const own = [
    ...(process.env.REPLIT_DOMAINS || "").split(",").map((d: string) => d.trim().toLowerCase()).filter(Boolean),
    (process.env.REPLIT_DEV_DOMAIN || "").toLowerCase(),
  ].filter(Boolean);
  if (host && (own.includes(host) || host === "noderoad.net" || host.endsWith(".noderoad.net"))) return `https://${host}`;
  return getTravonyBaseUrl();
}

async function walletCurrency(userId: string): Promise<string> {
  const [u] = await db.select({ r: users.regionCode }).from(users).where(eq(users.id, userId));
  const region = await getRegionByCode(u?.r || "AE").catch(() => null);
  return region?.currency || "AED";
}

// ---------------------------------------------------------------------------
// Where a finished ride stands on payment (its rider or its driver only)
// ---------------------------------------------------------------------------
riderCardRouter.get("/api/rides/:id/payment", requireUser, async (req, res) => {
  try {
    const userId = (req as Authed).cardUserId;
    const [ride] = await db.select().from(rides).where(eq(rides.id, req.params.id));
    const isRider = !!ride && ride.customerId === userId;
    const driver = ride && !isRider ? await storage.getDriverByUserId(userId) : null;
    if (!ride || (!isRider && (!driver || ride.driverId !== driver.id))) return res.status(404).json({ message: "Ride not found" });

    const method = ride.paymentMethod;
    // "none": nothing is collected through us (unfinished, cash, or free).
    if (ride.status !== "completed" || (method !== "card" && method !== "wallet") || !(Number(ride.actualFare || ride.estimatedFare) > 0)) {
      return res.json({ status: "none", method });
    }
    const [settled] = await db.select({ id: rideSettlements.id }).from(rideSettlements).where(eq(rideSettlements.rideId, ride.id));
    if (settled) return res.json({ status: "paid", method });
    const [pending] = await db.select().from(payments).where(and(eq(payments.rideId, ride.id), eq(payments.status, "pending")));
    if (!pending) return res.json({ status: "processing", method });

    const due = { status: "unpaid", method, amount: Number(pending.amount), currency: ride.currency || "AED" };
    if (!isRider) return res.json(due);
    const [u] = await db.select({ balance: users.walletBalance }).from(users).where(eq(users.id, userId));
    const card = await getSavedCard(userId);
    res.json({
      ...due,
      walletOk: Number(u?.balance || 0) + 0.0001 >= due.amount,
      cardAvailable: cardCurrencyOk(due.currency) && (await cardPaymentsAvailable()),
      savedCard: card ? { ...card, label: cardLabel(card) } : null,
    });
  } catch (e) { fail(res, e, "Could not check the payment"); }
});

// ---------------------------------------------------------------------------
// Saved card
// ---------------------------------------------------------------------------
riderCardRouter.get("/api/payments/card", requireUser, async (req, res) => {
  try {
    const userId = (req as Authed).cardUserId;
    const card = await getSavedCard(userId);
    res.json({ available: await cardPaymentsAvailable(), card: card ? { ...card, label: cardLabel(card) } : null, topupCurrency: await walletCurrency(userId) });
  } catch (e) { fail(res, e, "Could not load your card"); }
});

riderCardRouter.post("/api/payments/card/setup", requireUser, async (req, res) => {
  try {
    const userId = (req as Authed).cardUserId;
    if (limited(`setup:${userId}`, 6)) return res.status(429).json({ message: "Too many attempts, wait a moment" });
    const base = originFor(req);
    // Web pages come back to themselves; the app gets a plain "close this page" screen.
    const web = req.body?.client === "web" ? "/" : req.body?.client === "try" ? "/try" : null;
    const done = `${base}/payments/card-done?session_id={CHECKOUT_SESSION_ID}${web ? `&client=${req.body.client}` : ""}`;
    const cancel = web ? `${base}${web}?card=cancelled` : `${base}/payments/card-done?cancelled=1`;
    res.json({ url: await startCardSetup(userId, done, cancel) });
  } catch (e) { fail(res, e, "Could not open the card page"); }
});

riderCardRouter.post("/api/payments/card/refresh", requireUser, async (req, res) => {
  try {
    const card = await refreshSavedCard((req as Authed).cardUserId);
    res.json({ card: card ? { ...card, label: cardLabel(card) } : null });
  } catch (e) { fail(res, e, "Could not check your card"); }
});

riderCardRouter.delete("/api/payments/card", requireUser, async (req, res) => {
  try {
    await removeSavedCard((req as Authed).cardUserId);
    res.json({ card: null });
  } catch (e) { fail(res, e, "Could not remove the card"); }
});

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
function donePage(title: string, body: string) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f7f9;color:#111}
main{max-width:420px;padding:32px 24px;text-align:center}h1{font-size:22px;margin:0 0 12px}p{font-size:16px;line-height:1.5;color:#444}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(body)}</p></main></body></html>`;
}

// Stripe sends the rider here after the card page. No sign-in is needed: the session id is
// unguessable and the session itself (read from Stripe) says which account it belongs to.
riderCardRouter.get("/payments/card-done", async (req, res) => {
  const web = req.query.client === "web" ? "/" : req.query.client === "try" ? "/try" : null;
  if (req.query.cancelled) {
    return res.type("html").send(donePage("No card added", "You can close this page and go back to the app."));
  }
  const sessionId = String(req.query.session_id || "");
  let saved = false;
  if (/^cs_[A-Za-z0-9_]+$/.test(sessionId)) {
    try {
      saved = !!(await syncCardFromSessionId(sessionId));
    } catch (e: any) {
      console.error("[card] card-done sync failed:", e?.message || e);
    }
  }
  if (web) return res.redirect(302, `${web}?card=${saved ? "added" : "failed"}`);
  res.type("html").send(saved
    ? donePage("Card saved", "Your card is ready. You can close this page and go back to the app.")
    : donePage("Card not saved", "Something went wrong. Close this page and try again in the app."));
});

// ---------------------------------------------------------------------------
// Wallet top-up by card
// ---------------------------------------------------------------------------
export const TOPUP_MIN = 10;
export const TOPUP_MAX = 1000;

riderCardRouter.post("/api/payments/card/topup", requireUser, async (req, res) => {
  try {
    const userId = (req as Authed).cardUserId;
    if (limited(`topup:${userId}`, 5)) return res.status(429).json({ message: "Too many attempts, wait a moment" });
    const amount = Math.round(Number(req.body?.amount) * 100) / 100;
    const currency = await walletCurrency(userId);
    if (!Number.isFinite(amount) || amount < TOPUP_MIN || amount > TOPUP_MAX) {
      return res.status(400).json({ message: `Top up between ${currency} ${TOPUP_MIN} and ${currency} ${TOPUP_MAX}` });
    }
    if (!cardCurrencyOk(currency)) return res.status(400).json({ message: "Card top-up is not available in your currency yet" });
    // A client retry with the same request id reuses the same Stripe payment.
    const rid = String(req.body?.requestId || "");
    const requestId = /^[A-Za-z0-9-]{8,64}$/.test(rid) ? rid : randomUUID();
    const row = await chargeNow({
      userId, purpose: "topup", amountMinor: Math.round(amount * 100), currency,
      idempotencyKey: `travony-topup:${userId}:${requestId}`, description: "Travony wallet top-up",
    });
    const state = await creditTopupIfPaid(row.paymentIntentId);
    const [u] = await db.select({ b: users.walletBalance }).from(users).where(eq(users.id, userId));
    if (state === "failed") return res.status(402).json({ code: "card_declined", message: "Your card did not go through. Nothing was added." });
    res.json({
      status: state === "credited" || state === "already" ? "credited" : "processing",
      amount, currency, balance: u?.b ?? "0.00", paidWith: cardLabel({ brand: row.cardBrand, last4: row.cardLast4 }),
    });
  } catch (e) { fail(res, e, "Could not top up by card"); }
});

// ---------------------------------------------------------------------------
// Paying a finished ride that is still unpaid
// ---------------------------------------------------------------------------
export async function payUnpaidRide(userId: string, rideId: string, methodRaw: unknown) {
  const method = methodRaw === "wallet" || methodRaw === "card" ? methodRaw : null;
  if (!method) throw new CardError(400, "Pay by wallet or card", "bad_method");
  // Serialised with every other money step on this ride (settlement sweeps, webhooks, a double tap):
  // the checks below run only after any other payment attempt has finished.
  const out = await withRideMoneyLock(rideId, () => payUnpaidRideLocked(userId, rideId, method));
  // A Smart Relay seat on this ride is marked paid right away (not on the next seat sweep).
  const [seat] = await db.select({ id: seatBookings.id }).from(seatBookings).where(and(eq(seatBookings.rideId, rideId), isNull(seatBookings.settledAt)));
  if (seat) {
    await db.update(seatBookings).set({ paymentMethod: method }).where(eq(seatBookings.id, seat.id));
    await settleSeatBooking(seat.id).catch((e) => console.error("[card] seat mark-paid failed:", e?.message || e));
  }
  return out;
}

async function payUnpaidRideLocked(userId: string, rideId: string, method: "wallet" | "card") {
  const [ride] = await db.select().from(rides).where(eq(rides.id, rideId));
  if (!ride || ride.customerId !== userId) throw new CardError(404, "Ride not found", "not_found");
  if (ride.status !== "completed") throw new CardError(409, "This ride has not finished yet", "not_completed");
  const [settled] = await db.select({ id: rideSettlements.id }).from(rideSettlements).where(eq(rideSettlements.rideId, rideId));
  if (settled) throw new CardError(409, "This ride is already paid", "already_paid");
  const [pending] = await db.select().from(payments).where(and(eq(payments.rideId, rideId), eq(payments.status, "pending")));
  if (!pending) throw new CardError(409, "This ride is not waiting for a payment", "not_unpaid");
  const currency = ride.currency || "AED";

  if (method === "card") {
    if (!cardCurrencyOk(currency)) throw new CardError(400, "Card payment is not available in this currency yet", "card_currency");
    if (limited(`repay:${userId}`, 5)) throw new CardError(429, "Too many attempts, wait a moment", "rate_limited");
    // A fresh hold for exactly what is owed; the settlement engine captures it.
    await placeHold({
      userId, purpose: "ride_hold", rideId, amountMinor: toMinor(pending.amount), currency,
      idempotencyKey: `travony-ride-repay:${rideId}:${randomUUID()}`, description: `Ride payment ${rideId.slice(0, 8)}`,
    });
  }
  await db.update(rides).set({ paymentMethod: method, updatedAt: new Date() }).where(eq(rides.id, rideId));
  const r = await settleRide(rideId, { source: "rider_pay" });
  if (r.status === "settled" || r.status === "already_settled") {
    await releaseRideHolds(rideId, "paid_another_way").catch(() => undefined);
    return { paid: true, method };
  }
  if (r.status === "payment_pending") {
    throw new CardError(402, method === "wallet" ? "Your wallet is still below what you owe. Top up, or pay by card." : "Your card did not go through. Try another card or your wallet.", method === "wallet" ? "insufficient_wallet" : "card_declined");
  }
  throw new CardError(409, "This ride cannot be paid right now", "skipped");
}

// ---------------------------------------------------------------------------
// Stripe webhook (rider payments). Signature verification is mandatory.
// ---------------------------------------------------------------------------
riderCardRouter.post("/api/payments/stripe/webhook", async (req: Request, res: Response) => {
  const secrets = [process.env.STRIPE_RIDER_WEBHOOK_SECRET, process.env.STRIPE_WEBHOOK_SECRET].filter(Boolean) as string[];
  if (!secrets.length) return res.status(503).json({ error: "Webhook not configured" });
  const sig = req.headers["stripe-signature"] as string | undefined;
  const rawBody = (req as any).rawBody;
  if (!sig || !rawBody) return res.status(400).json({ error: "Missing signature" });
  let event: any = null;
  // Signature checking is local maths with the signing secret; no API key is used.
  const verifier = new Stripe("sk_signature_check_only");
  for (const secret of secrets) {
    try { event = verifier.webhooks.constructEvent(rawBody, sig, secret); break; } catch { /* try the next secret */ }
  }
  if (!event) return res.status(400).json({ error: "Invalid signature" });
  try {
    const outcome = await handleRiderStripeEvent(event);
    res.json({ received: true, outcome });
  } catch (e: any) {
    console.error("[card] webhook handling failed:", e?.message || e);
    res.status(500).json({ error: "Webhook handling failed" });
  }
});
