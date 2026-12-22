/**
 * Paid tips. The rider is charged first (wallet debit or saved card), then the driver side is
 * credited — the tip goes 100% to the driver, landing where ride earnings land (the vehicle
 * wallet, or the driver wallet for rides without a vehicle). One tip per ride: the claim on
 * rides.tip_amount and the money moves commit together.
 */
import { randomUUID } from "crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "./db";
import { rides, cardPayments, walletTransactions, type Ride } from "@shared/schema";
import { withRideMoneyLock } from "./settlement";
import { CardError, chargeNow, confirmWithStripe, refundCharge, cardLabel, getSavedCard } from "./riderCard";

export const MAX_TIP = 100;

export class TipError extends Error {
  constructor(public status: number, message: string, public code: string) { super(message); }
}

export type TipMethod = "wallet" | "card";

export function parseTipMethod(v: unknown): TipMethod | undefined {
  if (v == null || v === "") return undefined;
  if (v === "wallet" || v === "card") return v;
  throw new TipError(400, "Tip can be paid by wallet or card", "bad_method");
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Claims the ride's one tip and credits the driver side, inside the caller's transaction. */
async function claimAndCreditDriver(tx: Tx, ride: Ride, amount: string, how: string): Promise<boolean> {
  const claimed = await tx.execute(sql`
    UPDATE rides SET tip_amount = ${amount}::numeric, updated_at = now()
    WHERE id = ${ride.id} AND COALESCE(tip_amount, 0) = 0 RETURNING id`);
  if (claimed.rows.length === 0) return false;
  if (ride.vehicleId) {
    await tx.execute(sql`UPDATE vehicles SET wallet_balance = wallet_balance + ${amount}::numeric WHERE id = ${ride.vehicleId}`);
  } else {
    await tx.execute(sql`UPDATE drivers SET wallet_balance = wallet_balance + ${amount}::numeric, updated_at = now() WHERE id = ${ride.driverId}`);
  }
  await tx.insert(walletTransactions).values({
    id: randomUUID(), driverId: ride.driverId!, vehicleId: ride.vehicleId || undefined, rideId: ride.id, type: "tip",
    amount, currency: (ride.currency || "AED") as any, status: "completed",
    description: `Tip from rider, paid by ${how} (100% yours, no platform cut)`, completedAt: new Date(),
  } as any);
  return true;
}

/**
 * Charges the rider and credits the driver. `method` defaults to the saved card when the ride
 * itself was paid by card, otherwise the wallet.
 */
export async function payTip(a: { riderId: string; rideId: string; amount: unknown; method?: TipMethod }) {
  // One money operation per ride at a time, so a double tap cannot charge twice.
  return withRideMoneyLock(a.rideId, () => payTipLocked(a));
}

async function payTipLocked(a: { riderId: string; rideId: string; amount: unknown; method?: TipMethod }) {
  const amountNum = Math.round(Number(a.amount) * 100) / 100;
  if (!Number.isFinite(amountNum) || amountNum <= 0) throw new TipError(400, "Invalid tip amount", "bad_amount");
  const [ride] = await db.select().from(rides).where(eq(rides.id, a.rideId));
  if (!ride) throw new TipError(404, "Ride not found", "not_found");
  if (ride.customerId !== a.riderId) throw new TipError(403, "Only the rider can add a tip", "not_rider");
  if (ride.status !== "completed") throw new TipError(400, "Can only tip completed rides", "not_completed");
  if (!ride.driverId) throw new TipError(400, "This ride has no driver to tip", "no_driver");
  const currency = ride.currency || "AED";
  if (amountNum > MAX_TIP) throw new TipError(400, `Maximum tip is ${MAX_TIP} ${currency}`, "too_much");
  if (Number.parseFloat(ride.tipAmount || "0") > 0) throw new TipError(409, "You already tipped for this ride", "already_tipped");
  const amount = amountNum.toFixed(2);

  let method = a.method;
  if (!method) method = ride.paymentMethod === "card" && (await getSavedCard(a.riderId)) ? "card" : "wallet";

  if (method === "wallet") {
    const ok = await db.transaction(async (tx) => {
      const locked = await tx.execute(sql`SELECT wallet_balance FROM users WHERE id = ${a.riderId} FOR UPDATE`);
      const balance = Number.parseFloat((locked.rows[0] as any)?.wallet_balance ?? "0") || 0;
      if (balance + 0.0001 < amountNum) throw new TipError(402, "Your wallet is below the tip amount. Top up, or tip by card.", "insufficient_wallet");
      if (!(await claimAndCreditDriver(tx, ride, amount, "wallet"))) return false;
      await tx.execute(sql`UPDATE users SET wallet_balance = wallet_balance - ${amount}::numeric, updated_at = now() WHERE id = ${a.riderId}`);
      await tx.insert(walletTransactions).values({
        id: randomUUID(), userId: a.riderId, rideId: ride.id, type: "tip", amount: `-${amount}`, currency: currency as any,
        status: "completed", description: `Tip for your driver`, completedAt: new Date(),
      } as any);
      return true;
    });
    if (!ok) throw new TipError(409, "You already tipped for this ride", "already_tipped");
    return { tipAmount: amountNum, currency, paidWith: "Wallet" };
  }

  // Card: charge first, credit only once Stripe says the charge succeeded.
  let row;
  try {
    row = await chargeNow({
      userId: a.riderId, purpose: "tip", rideId: ride.id, amountMinor: Math.round(amountNum * 100), currency,
      idempotencyKey: `travony-tip:${ride.id}:${randomUUID()}`, description: `Tip for ride ${ride.id.slice(0, 8)}`,
    });
  } catch (e) {
    if (e instanceof CardError) throw new TipError(e.status, e.message, e.code);
    throw e;
  }
  const state = await confirmWithStripe(row);
  if (state !== "succeeded") {
    throw new TipError(402, state === "failed" ? "Your card did not go through for the tip." : "Your bank is still confirming the tip. It reaches the driver once it is confirmed.", `card_${state}`);
  }
  const out = await finishCardTip(row.paymentIntentId);
  if (out === "already_tipped") throw new TipError(409, "You already tipped for this ride", "already_tipped");
  if (out !== "credited") throw new TipError(409, "This tip was already recorded", "already_tipped");
  return { tipAmount: amountNum, currency, paidWith: cardLabel({ brand: row.cardBrand, last4: row.cardLast4 }) };
}

/**
 * Credits a card tip Stripe has confirmed, exactly once (credited_at claim + one tip per ride).
 * If another tip already won, this charge is refunded. Used by the request and by the webhook.
 */
export async function finishCardTip(paymentIntentId: string): Promise<"credited" | "already" | "already_tipped" | "not_paid" | "unknown"> {
  const [row] = await db.select().from(cardPayments).where(and(eq(cardPayments.paymentIntentId, paymentIntentId), eq(cardPayments.purpose, "tip")));
  if (!row || !row.rideId) return "unknown";
  if (row.creditedAt) return "already";
  if (row.status !== "pending" && row.status !== "succeeded") return "not_paid";
  if ((await confirmWithStripe(row)) !== "succeeded") return "not_paid";
  const [ride] = await db.select().from(rides).where(eq(rides.id, row.rideId));
  if (!ride) return "unknown";
  const amount = (row.amountMinor / 100).toFixed(2);
  const how = cardLabel({ brand: row.cardBrand, last4: row.cardLast4 });
  try {
    const ok = await db.transaction(async (tx) => {
      const [claim] = await tx.update(cardPayments).set({ status: "succeeded", creditedAt: new Date(), capturedMinor: row.amountMinor, updatedAt: new Date() })
        .where(and(eq(cardPayments.id, row.id), sql`${cardPayments.creditedAt} IS NULL`)).returning({ id: cardPayments.id });
      if (!claim) return false;
      if (!(await claimAndCreditDriver(tx, ride, amount, how))) throw new TipError(409, "You already tipped for this ride", "already_tipped");
      return true;
    });
    return ok ? "credited" : "already";
  } catch (e) {
    if (e instanceof TipError && e.code === "already_tipped") {
      // Another tip won the race: give this card charge back.
      await refundCharge(row, "duplicate_tip").catch((err) => console.error("[tips] refund failed:", err?.message || err));
      return "already_tipped";
    }
    throw e;
  }
}
