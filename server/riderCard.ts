/**
 * Rider card payments through Stripe.
 *
 * - Saving a card: Stripe Checkout in "setup" mode collects the card on Stripe's own page.
 *   We keep only Stripe ids plus brand / last 4 for display.
 * - Rides and seats: booking places a manual-capture hold for the server-derived fare.
 *   The settlement engine captures the final amount (never more than the hold) and only then
 *   credits the driver. Cancelled / released bookings get their hold released.
 * - Wallet top-up and tips: charged straight away; money is credited only after Stripe itself
 *   reports the payment as succeeded, exactly once per payment (credited_at claim).
 *
 * Every amount here is set by the server. The webhook only confirms state we already expect.
 */
import Stripe from "stripe";
import { randomUUID } from "crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "./db";
import { users, cardPayments, rides, seatBookings, walletTransactions, type CardPayment } from "@shared/schema";
import { getUncachableStripeClient, getStripeSecretKey } from "./stripeClient";

export class CardError extends Error {
  constructor(public status: number, message: string, public code: string, public transient = false) {
    super(message);
  }
}

// Two-decimal currencies Stripe charges by card. Zero-decimal (JPY, KRW, VND), crypto and
// sanctioned currencies are left out, so minor units here always mean amount * 100.
const CARD_CURRENCIES = new Set([
  "AED", "USD", "EUR", "GBP", "INR", "NGN", "KES", "ZAR", "SGD", "THB", "PHP", "MYR", "PKR", "BDT", "EGP", "TRY", "BRL", "MXN", "CNY", "IDR",
]);
export function cardCurrencyOk(currency: string | null | undefined): boolean {
  return CARD_CURRENCIES.has(String(currency || "").toUpperCase());
}

/** Holds expire at Stripe after 7 days; refuse card holds for rides further out than this. */
export const MAX_HOLD_LEAD_MS = 5 * 24 * 3600_000;

// ---------------------------------------------------------------------------
// Stripe access (tests inject a fake; development refuses live keys)
// ---------------------------------------------------------------------------
let injected: any = null;
export function setRiderStripeForTests(fake: any) { injected = fake; }

async function stripe(): Promise<Stripe> {
  if (injected) return injected as Stripe;
  let key: string | null = null;
  try { key = await getStripeSecretKey(); } catch { key = null; }
  if (!key) throw new CardError(503, "Card payments are not available right now.", "card_unavailable");
  // Never charge real cards from the development workspace.
  if (process.env.REPLIT_DEPLOYMENT !== "1" && key.startsWith("sk_live")) {
    throw new CardError(503, "Card payments run only in Stripe test mode during development.", "card_live_key_in_dev");
  }
  return getUncachableStripeClient();
}

export async function cardPaymentsAvailable(): Promise<boolean> {
  try { await stripe(); return true; } catch { return false; }
}

function stripeMessage(err: any): string {
  return String(err?.raw?.message || err?.message || "Card payment failed").slice(0, 300);
}
function isTransient(err: any): boolean {
  const t = err?.type || err?.rawType;
  return t === "StripeConnectionError" || t === "StripeAPIError" || t === "StripeRateLimitError" || t === "api_error";
}

// ---------------------------------------------------------------------------
// Customer + saved card
// ---------------------------------------------------------------------------
export interface SavedCard { brand: string; last4: string }

export async function getSavedCard(userId: string): Promise<SavedCard | null> {
  const [u] = await db.select({ pm: users.cardPaymentMethodId, brand: users.cardBrand, last4: users.cardLast4 }).from(users).where(eq(users.id, userId));
  return u?.pm && u.last4 ? { brand: u.brand || "card", last4: u.last4 } : null;
}

export function cardLabel(c: { brand?: string | null; last4?: string | null } | null | undefined): string {
  if (!c?.last4) return "Card";
  const b = String(c.brand || "card");
  return `${b.charAt(0).toUpperCase()}${b.slice(1)} •••• ${c.last4}`;
}

async function ensureCustomer(userId: string): Promise<string> {
  const [u] = await db.select({ id: users.id, c: users.stripeCustomerId, email: users.email, name: users.name }).from(users).where(eq(users.id, userId));
  if (!u) throw new CardError(404, "Account not found", "no_user");
  if (u.c) return u.c;
  const s = await stripe();
  const email = u.email && !u.email.endsWith("@travony.local") && u.email.includes("@") ? u.email : undefined;
  const customer = await s.customers.create({ email, name: u.name || undefined, metadata: { userId } }, { idempotencyKey: `travony-customer:${userId}` });
  const [set] = await db.update(users).set({ stripeCustomerId: customer.id }).where(and(eq(users.id, userId), isNull(users.stripeCustomerId))).returning({ c: users.stripeCustomerId });
  if (set?.c) return set.c;
  const [again] = await db.select({ c: users.stripeCustomerId }).from(users).where(eq(users.id, userId));
  return again!.c!;
}

/** A Stripe-hosted page where the rider enters their card. Returns the page URL. */
export async function startCardSetup(userId: string, successUrl: string, cancelUrl: string): Promise<string> {
  const customer = await ensureCustomer(userId);
  const s = await stripe();
  const session = await s.checkout.sessions.create({
    mode: "setup",
    customer,
    payment_method_types: ["card"],
    success_url: successUrl,
    cancel_url: cancelUrl,
    metadata: { kind: "rider_card_setup", userId },
    setup_intent_data: { metadata: { kind: "rider_card_setup", userId } },
  });
  if (!session.url) throw new CardError(502, "Could not open the card page", "no_session_url");
  return session.url;
}

async function storeCard(userId: string, pm: Stripe.PaymentMethod | null): Promise<SavedCard | null> {
  if (!pm || pm.type !== "card" || !pm.card) {
    await db.update(users).set({ cardPaymentMethodId: null, cardBrand: null, cardLast4: null }).where(eq(users.id, userId));
    return null;
  }
  await db.update(users).set({ cardPaymentMethodId: pm.id, cardBrand: pm.card.brand, cardLast4: pm.card.last4 }).where(eq(users.id, userId));
  return { brand: pm.card.brand, last4: pm.card.last4 };
}

/** Called from the page Stripe sends the rider back to: saves the card that session collected. */
export async function syncCardFromSession(userId: string, sessionId: string): Promise<SavedCard | null> {
  const customer = await ensureCustomer(userId);
  const s = await stripe();
  const session = await s.checkout.sessions.retrieve(sessionId, { expand: ["setup_intent.payment_method"] });
  const sessCustomer = typeof session.customer === "string" ? session.customer : session.customer?.id;
  if (sessCustomer !== customer || session.metadata?.userId !== userId) throw new CardError(403, "This card page belongs to another account", "wrong_session");
  const si = session.setup_intent as Stripe.SetupIntent | null;
  if (!si || si.status !== "succeeded") return getSavedCard(userId);
  const pm = typeof si.payment_method === "string" ? await s.paymentMethods.retrieve(si.payment_method) : (si.payment_method as Stripe.PaymentMethod | null);
  return storeCard(userId, pm);
}

/** Same, when we only have the session id (the page Stripe redirects to carries no sign-in). */
export async function syncCardFromSessionId(sessionId: string): Promise<SavedCard | null> {
  const s = await stripe();
  const session = await s.checkout.sessions.retrieve(sessionId);
  const userId = session.metadata?.kind === "rider_card_setup" ? session.metadata?.userId : undefined;
  if (!userId) return null;
  return syncCardFromSession(userId, sessionId);
}

/** Re-reads the rider's newest card from Stripe (after they come back from the card page). */
export async function refreshSavedCard(userId: string): Promise<SavedCard | null> {
  const [u] = await db.select({ c: users.stripeCustomerId }).from(users).where(eq(users.id, userId));
  if (!u?.c) return null;
  const s = await stripe();
  const list = await s.customers.listPaymentMethods(u.c, { type: "card", limit: 1 });
  return storeCard(userId, list.data[0] ?? null);
}

export async function removeSavedCard(userId: string): Promise<void> {
  const [u] = await db.select({ pm: users.cardPaymentMethodId }).from(users).where(eq(users.id, userId));
  if (u?.pm) {
    const s = await stripe();
    await s.paymentMethods.detach(u.pm).catch((e: any) => console.warn("[card] detach failed:", stripeMessage(e)));
  }
  await storeCard(userId, null);
}

async function requireCard(userId: string) {
  const [u] = await db.select({ c: users.stripeCustomerId, pm: users.cardPaymentMethodId, brand: users.cardBrand, last4: users.cardLast4 }).from(users).where(eq(users.id, userId));
  if (!u?.c || !u.pm) throw new CardError(402, "Add a card first.", "no_card");
  return { customer: u.c, pm: u.pm, brand: u.brand, last4: u.last4 };
}

// ---------------------------------------------------------------------------
// Holds (rides and seats)
// ---------------------------------------------------------------------------
export async function placeHold(a: {
  userId: string; purpose: "ride_hold" | "seat_hold"; rideId?: string; seatBookingId?: string;
  amountMinor: number; currency: string; idempotencyKey: string; description: string;
}): Promise<CardPayment> {
  if (!cardCurrencyOk(a.currency)) throw new CardError(400, "Card payment is not available in this currency yet. Please pay by wallet or cash.", "card_currency");
  if (!(a.amountMinor > 0)) throw new CardError(400, "Nothing to pay by card", "zero_amount");
  const card = await requireCard(a.userId);
  const s = await stripe();
  let pi: Stripe.PaymentIntent;
  try {
    pi = await s.paymentIntents.create({
      amount: a.amountMinor, currency: a.currency.toLowerCase(), customer: card.customer, payment_method: card.pm,
      capture_method: "manual", confirm: true, off_session: true, description: a.description,
      metadata: { kind: a.purpose, userId: a.userId, rideId: a.rideId ?? "", seatBookingId: a.seatBookingId ?? "" },
    }, { idempotencyKey: a.idempotencyKey });
  } catch (err: any) {
    if (isTransient(err)) throw new CardError(503, "Could not reach the card network. Please try again.", "card_network", true);
    throw new CardError(402, `Your card was not accepted: ${stripeMessage(err)}`, "card_declined");
  }
  if (pi.status !== "requires_capture") {
    await s.paymentIntents.cancel(pi.id).catch(() => undefined);
    throw new CardError(402, "Your bank did not approve a hold on this card. Please pay by wallet or cash, or add another card.", "card_not_held");
  }
  await db.insert(cardPayments).values({
    userId: a.userId, purpose: a.purpose, rideId: a.rideId ?? null, seatBookingId: a.seatBookingId ?? null,
    paymentIntentId: pi.id, currency: a.currency.toUpperCase(), amountMinor: a.amountMinor, status: "authorized",
    cardBrand: card.brand, cardLast4: card.last4,
  }).onConflictDoNothing();
  const [row] = await db.select().from(cardPayments).where(eq(cardPayments.paymentIntentId, pi.id));
  return row;
}

export async function releaseHold(row: CardPayment, reason = "released"): Promise<void> {
  if (row.status !== "authorized") return;
  const s = await stripe();
  try {
    await s.paymentIntents.cancel(row.paymentIntentId);
  } catch (err: any) {
    // Already cancelled or expired at Stripe is fine; anything else is retried by the sweep.
    const pi = await s.paymentIntents.retrieve(row.paymentIntentId).catch(() => null);
    if (pi && pi.status === "succeeded") {
      await db.update(cardPayments).set({ status: "captured", capturedMinor: pi.amount_received, updatedAt: new Date() }).where(eq(cardPayments.id, row.id));
      return;
    }
    if (!pi || pi.status !== "canceled") throw err;
  }
  await db.update(cardPayments).set({ status: "released", failureMessage: reason, updatedAt: new Date() })
    .where(and(eq(cardPayments.id, row.id), eq(cardPayments.status, "authorized")));
}

export async function releaseRideHolds(rideId: string, reason = "ride_cancelled"): Promise<number> {
  const rows = await db.select().from(cardPayments).where(and(eq(cardPayments.rideId, rideId), eq(cardPayments.status, "authorized")));
  let n = 0;
  for (const r of rows) { await releaseHold(r, reason); n++; }
  return n;
}

export async function releaseSeatHolds(seatBookingId: string, reason = "seat_closed"): Promise<number> {
  const rows = await db.select().from(cardPayments).where(and(eq(cardPayments.seatBookingId, seatBookingId), eq(cardPayments.status, "authorized")));
  let n = 0;
  for (const r of rows) { await releaseHold(r, reason); n++; }
  return n;
}

/** Driver cancelled and the rider was rematched at the same price: the card hold follows the new ride. */
export async function moveRideHolds(fromRideId: string, toRideId: string): Promise<number> {
  const moved = await db.update(cardPayments).set({ rideId: toRideId, updatedAt: new Date() })
    .where(and(eq(cardPayments.rideId, fromRideId), eq(cardPayments.purpose, "ride_hold"), eq(cardPayments.status, "authorized")))
    .returning({ id: cardPayments.id });
  return moved.length;
}

export async function holdCountForSeat(seatBookingId: string): Promise<number> {
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(cardPayments).where(eq(cardPayments.seatBookingId, seatBookingId));
  return n;
}

/**
 * Sweep: release holds whose booking ended without a card charge (cancelled rides, released or
 * cancelled seats, rides settled another way). A driver-cancel rematch moves the hold to the new ride.
 */
export async function releaseStaleHolds(limit = 50): Promise<number> {
  const rows = await db.execute(sql`
    SELECT cp.id, r.id AS ride_id, r.status AS ride_status,
           EXISTS (SELECT 1 FROM ride_settlements s WHERE s.ride_id = r.id) AS settled,
           sb.status AS seat_status, sb.ride_id AS seat_ride_id
    FROM card_payments cp
    LEFT JOIN rides r ON r.id = cp.ride_id
    LEFT JOIN seat_bookings sb ON sb.id = cp.seat_booking_id
    WHERE cp.status = 'authorized' AND cp.created_at < now() - interval '20 seconds'
      AND (
        (cp.ride_id IS NOT NULL AND (r.status = 'cancelled' OR EXISTS (SELECT 1 FROM ride_settlements s WHERE s.ride_id = cp.ride_id)))
        OR (cp.ride_id IS NULL AND cp.seat_booking_id IS NOT NULL AND sb.status IN ('CANCELLED', 'RELEASED'))
        OR (cp.ride_id IS NULL AND cp.seat_booking_id IS NULL AND cp.purpose = 'ride_hold')
        OR (cp.purpose = 'ride_hold' AND cp.ride_id IS NOT NULL AND r.id IS NULL)
      )
    LIMIT ${limit}`);
  let n = 0;
  for (const r of rows.rows as any[]) {
    const [row] = await db.select().from(cardPayments).where(eq(cardPayments.id, r.id));
    if (!row || row.status !== "authorized") continue;
    try {
      if (r.ride_status === "cancelled" && !r.settled) {
        // Driver cancelled and the rider was rematched at the same price: the hold follows the ride.
        const [child] = await db.select({ id: rides.id }).from(rides)
          .where(and(eq(rides.rematchFromRideId, r.ride_id), eq(rides.paymentMethod, "card"), sql`${rides.status} <> 'cancelled'`)).limit(1);
        if (child) {
          await db.update(cardPayments).set({ rideId: child.id, updatedAt: new Date() }).where(and(eq(cardPayments.id, row.id), eq(cardPayments.status, "authorized")));
          continue;
        }
      }
      await releaseHold(row, "booking_closed");
      n++;
    } catch (e: any) {
      console.error("[card] release sweep failed:", stripeMessage(e));
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// Capture at settlement
// ---------------------------------------------------------------------------
export type CaptureResult =
  | { ok: true; paymentIntentId: string; brand: string | null; last4: string | null }
  | { ok: false; reason: "no_hold" | "over_hold" | "declined" | "expired"; message: string };

/**
 * Takes `amountMinor` from the ride's card hold. Safe to call repeatedly: a hold already captured
 * for the same amount is reported as paid, and Stripe's idempotency key covers a retry mid-capture.
 * Throws CardError(transient) on network trouble so the caller retries later instead of
 * marking the ride unpaid.
 */
export async function captureForRide(rideId: string, amountMinor: number, currency: string): Promise<CaptureResult> {
  // A rematched ride whose hold is still on the cancelled ride takes it over first.
  const [self] = await db.select({ from: rides.rematchFromRideId }).from(rides).where(eq(rides.id, rideId));
  if (self?.from) await moveRideHolds(self.from, rideId);
  const rows = await db.select().from(cardPayments)
    .where(and(eq(cardPayments.rideId, rideId), inArray(cardPayments.purpose, ["ride_hold", "seat_hold"]), inArray(cardPayments.status, ["authorized", "captured"])))
    .orderBy(desc(cardPayments.createdAt));
  const done = rows.find((r) => r.status === "captured" && r.capturedMinor === amountMinor);
  if (done) return { ok: true, paymentIntentId: done.paymentIntentId, brand: done.cardBrand, last4: done.cardLast4 };
  const open = rows.filter((r) => r.status === "authorized");
  if (!open.length) return { ok: false, reason: "no_hold", message: "There is no card hold for this ride." };
  const hold = open.find((r) => r.amountMinor >= amountMinor && r.currency === currency.toUpperCase());
  if (!hold) return { ok: false, reason: "over_hold", message: "The final fare is higher than the amount held on your card." };

  const s = await stripe();
  try {
    const pi = await s.paymentIntents.capture(hold.paymentIntentId, { amount_to_capture: amountMinor }, { idempotencyKey: `travony-capture:${hold.paymentIntentId}:${amountMinor}` });
    if (pi.status !== "succeeded") throw Object.assign(new Error(`capture ended as ${pi.status}`), { type: "StripeAPIError" });
    await db.update(cardPayments).set({ status: "captured", capturedMinor: pi.amount_received || amountMinor, updatedAt: new Date() }).where(eq(cardPayments.id, hold.id));
    return { ok: true, paymentIntentId: hold.paymentIntentId, brand: hold.cardBrand, last4: hold.cardLast4 };
  } catch (err: any) {
    const pi = await s.paymentIntents.retrieve(hold.paymentIntentId).catch(() => null);
    if (pi?.status === "succeeded") {
      await db.update(cardPayments).set({ status: "captured", capturedMinor: pi.amount_received, updatedAt: new Date() }).where(eq(cardPayments.id, hold.id));
      if (pi.amount_received === amountMinor) return { ok: true, paymentIntentId: hold.paymentIntentId, brand: hold.cardBrand, last4: hold.cardLast4 };
    }
    if (pi?.status === "canceled") {
      await db.update(cardPayments).set({ status: "failed", failureMessage: "hold_expired", updatedAt: new Date() }).where(eq(cardPayments.id, hold.id));
      return { ok: false, reason: "expired", message: "The hold on your card expired before the ride finished." };
    }
    if (!pi || isTransient(err)) throw new CardError(503, "Could not reach the card network", "card_network", true);
    await db.update(cardPayments).set({ status: "failed", failureMessage: stripeMessage(err), updatedAt: new Date() }).where(eq(cardPayments.id, hold.id));
    await s.paymentIntents.cancel(hold.paymentIntentId).catch(() => undefined);
    return { ok: false, reason: "declined", message: stripeMessage(err) };
  }
}

/** Card label for a settled ride's receipt (the captured hold), or null. */
export async function capturedCardForRide(rideId: string): Promise<{ brand: string | null; last4: string | null } | null> {
  const [r] = await db.select({ brand: cardPayments.cardBrand, last4: cardPayments.cardLast4 }).from(cardPayments)
    .where(and(eq(cardPayments.rideId, rideId), eq(cardPayments.status, "captured"))).orderBy(desc(cardPayments.updatedAt)).limit(1);
  return r ?? null;
}

// ---------------------------------------------------------------------------
// Immediate charges (wallet top-up, tips)
// ---------------------------------------------------------------------------
export async function chargeNow(a: {
  userId: string; purpose: "topup" | "tip"; rideId?: string; amountMinor: number; currency: string; idempotencyKey: string; description: string;
}): Promise<CardPayment> {
  if (!cardCurrencyOk(a.currency)) throw new CardError(400, "Card payment is not available in this currency yet.", "card_currency");
  const card = await requireCard(a.userId);
  const s = await stripe();
  let pi: Stripe.PaymentIntent;
  try {
    pi = await s.paymentIntents.create({
      amount: a.amountMinor, currency: a.currency.toLowerCase(), customer: card.customer, payment_method: card.pm,
      confirm: true, off_session: true, description: a.description,
      metadata: { kind: a.purpose, userId: a.userId, rideId: a.rideId ?? "" },
    }, { idempotencyKey: a.idempotencyKey });
  } catch (err: any) {
    if (isTransient(err)) throw new CardError(503, "Could not reach the card network. Please try again.", "card_network", true);
    throw new CardError(402, `Your card was not accepted: ${stripeMessage(err)}`, "card_declined");
  }
  await db.insert(cardPayments).values({
    userId: a.userId, purpose: a.purpose, rideId: a.rideId ?? null, paymentIntentId: pi.id,
    currency: a.currency.toUpperCase(), amountMinor: a.amountMinor, status: "pending", cardBrand: card.brand, cardLast4: card.last4,
  }).onConflictDoNothing();
  const [row] = await db.select().from(cardPayments).where(eq(cardPayments.paymentIntentId, pi.id));
  return row;
}

/** Asks Stripe (never the client) whether a charge succeeded. Updates the row; returns the PI status. */
export async function confirmWithStripe(row: CardPayment): Promise<"succeeded" | "failed" | "processing"> {
  const s = await stripe();
  const pi = await s.paymentIntents.retrieve(row.paymentIntentId);
  if (pi.status === "succeeded") {
    if (pi.amount_received !== row.amountMinor || pi.currency.toUpperCase() !== row.currency) {
      console.error(`[card] amount mismatch on ${row.paymentIntentId}; not crediting`);
      return "processing";
    }
    return "succeeded";
  }
  if (pi.status === "canceled" || pi.status === "requires_payment_method") {
    await db.update(cardPayments).set({ status: "failed", failureMessage: pi.last_payment_error?.message || pi.status, updatedAt: new Date() })
      .where(and(eq(cardPayments.id, row.id), isNull(cardPayments.creditedAt)));
    return "failed";
  }
  return "processing";
}

/**
 * Wallet top-up: credits the wallet once Stripe confirms the payment. Idempotent: the credited_at
 * claim and the balance update are one transaction, so duplicate notices never double-credit.
 */
export async function creditTopupIfPaid(paymentIntentId: string): Promise<"credited" | "already" | "failed" | "processing" | "unknown"> {
  const [row] = await db.select().from(cardPayments).where(and(eq(cardPayments.paymentIntentId, paymentIntentId), eq(cardPayments.purpose, "topup")));
  if (!row) return "unknown";
  if (row.creditedAt) return "already";
  const state = await confirmWithStripe(row);
  if (state !== "succeeded") return state;
  return db.transaction(async (tx) => {
    const [claim] = await tx.update(cardPayments).set({ status: "succeeded", creditedAt: new Date(), capturedMinor: row.amountMinor, updatedAt: new Date() })
      .where(and(eq(cardPayments.id, row.id), isNull(cardPayments.creditedAt))).returning({ id: cardPayments.id });
    if (!claim) return "already" as const;
    const amount = (row.amountMinor / 100).toFixed(2);
    await tx.execute(sql`UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + ${amount}::numeric, updated_at = now() WHERE id = ${row.userId}`);
    await tx.insert(walletTransactions).values({
      id: randomUUID(), userId: row.userId, type: "wallet_topup", amount, currency: row.currency as any, status: "completed",
      description: `Wallet top-up by ${cardLabel({ brand: row.cardBrand, last4: row.cardLast4 })}`,
      stripePaymentIntentId: row.paymentIntentId, completedAt: new Date(),
    } as any);
    return "credited" as const;
  });
}

/** Refunds a captured card payment found by its Stripe id (used when a ride turns out to be paid already). */
export async function refundCardPaymentByIntent(paymentIntentId: string, reason: string): Promise<void> {
  const [row] = await db.select().from(cardPayments).where(eq(cardPayments.paymentIntentId, paymentIntentId));
  if (!row || row.status === "refunded") return;
  console.warn(`[card] refunding ${paymentIntentId} (${reason})`);
  await refundCharge(row, reason);
}

export async function refundCharge(row: CardPayment, reason: string): Promise<void> {
  const s = await stripe();
  await s.refunds.create({ payment_intent: row.paymentIntentId }, { idempotencyKey: `travony-refund:${row.paymentIntentId}` });
  await db.update(cardPayments).set({ status: "refunded", failureMessage: reason, updatedAt: new Date() }).where(eq(cardPayments.id, row.id));
}

// ---------------------------------------------------------------------------
// Webhook: confirms state the server already expects; unknown payments are ignored.
// ---------------------------------------------------------------------------
export async function handleRiderStripeEvent(event: { type: string; data: { object: any } }): Promise<string> {
  const obj = event?.data?.object || {};
  const kind = obj?.metadata?.kind;
  if (event.type === "checkout.session.completed" && kind === "rider_card_setup" && obj.metadata?.userId && obj.id) {
    await syncCardFromSession(obj.metadata.userId, obj.id);
    return "card_saved";
  }
  if (!String(event.type).startsWith("payment_intent.") || !obj.id) return "ignored";
  const [row] = await db.select().from(cardPayments).where(eq(cardPayments.paymentIntentId, obj.id));
  if (!row) return "unknown_payment";
  if (row.purpose === "topup") {
    if (event.type === "payment_intent.succeeded" || event.type === "payment_intent.payment_failed" || event.type === "payment_intent.canceled") {
      return creditTopupIfPaid(row.paymentIntentId);
    }
    return "ignored";
  }
  if (row.purpose === "ride_hold" || row.purpose === "seat_hold") {
    if (event.type === "payment_intent.canceled" && row.status === "authorized") {
      // The hold expired or was cancelled at Stripe. If the ride is still unpaid it stays unpaid.
      await db.update(cardPayments).set({ status: "failed", failureMessage: "hold_cancelled_at_stripe", updatedAt: new Date() })
        .where(and(eq(cardPayments.id, row.id), eq(cardPayments.status, "authorized")));
      return "hold_cancelled";
    }
    if (event.type === "payment_intent.succeeded" && row.rideId) {
      // We captured but may have stopped before settling: settle now (idempotent).
      if (row.status === "authorized") {
        await db.update(cardPayments).set({ status: "captured", capturedMinor: obj.amount_received ?? row.amountMinor, updatedAt: new Date() })
          .where(and(eq(cardPayments.id, row.id), eq(cardPayments.status, "authorized")));
      }
      const { settleRide } = await import("./settlement");
      const r = await settleRide(row.rideId, { source: "stripe_webhook" });
      return `settle:${r.status}`;
    }
    return "ignored";
  }
  if (row.purpose === "tip" && event.type === "payment_intent.succeeded" && !row.creditedAt) {
    // A tip whose bank was still confirming during the request: credit it now (or refund it).
    const { finishCardTip } = await import("./tips");
    return finishCardTip(row.paymentIntentId);
  }
  return "ignored";
}
