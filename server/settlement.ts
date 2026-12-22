/**
 * Settlement engine — the single place where a completed ride turns into money
 * movements and a signed ledger entry.
 *
 * Split (derived server-side only, in integer minor units so it always sums
 * exactly):
 *   direct booking   : driver 90% / platform 10%
 *   partner / agent  : driver 90% / partner 5% / platform 5%
 * The total fee is the region's platform fee (never above the 10% cap), so
 * budget markets such as Bangladesh (5%) keep their lower fee; there the
 * partner commission is capped at half of the total fee.
 *
 * Idempotency + atomicity: the first statement inside the transaction claims
 * `ride_settlements` (UNIQUE ride_id and idempotency_key). A second or
 * concurrent call blocks on that unique index until the first commits, then
 * does nothing. Wallet moves, stats, the payment record, the ride's stored
 * split and the hash-chained ML-DSA-65 ledger entry all commit together or not
 * at all.
 */
import { randomUUID } from "crypto";
import { and, eq, sql } from "drizzle-orm";
import { AsyncLocalStorage } from "async_hooks";
import { db, pool } from "./db";
import {
  rides, rideSettlements, ledgerEntries, payments, walletTransactions, platformLedger,
  agentBookings, tripQuotes, settlementConfig, users, corridors, corridorBudgetEntries,
} from "@shared/schema";
import { getRegionByCode } from "./regionService";
import { canonicalJson, signCanonicalString } from "./agentGateway";
import { sha3Hex, getActiveSigner } from "./pqcSigner";
import { peekVoucher, settleVoucherInTx, releaseCancelledVoucherHolds } from "./vouchers";
import { captureForRide, releaseStaleHolds } from "./riderCard";

export const FEE_CAP_BPS = 1000; // 10% protocol fee cap
export const PARTNER_COMMISSION_BPS = 500; // 5% to the AI / developer partner
export const LEDGER_SCHEMA = "travony.ledger.entry/1";
export const GENESIS_HASH = "0".repeat(64);

const LEDGER_CHAIN_LOCK = 894217411; // xact-scoped advisory lock serialising the chain head
export const PLATFORM_LEDGER_LOCK = 894217412;

// ---------------------------------------------------------------------------
// Pure money helpers
// ---------------------------------------------------------------------------

export function toMinor(amount: string | number | null | undefined): number {
  const n = typeof amount === "number" ? amount : parseFloat(String(amount ?? "0"));
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

export function minorToDecimal(minor: number): string {
  const neg = minor < 0;
  const abs = Math.abs(Math.trunc(minor));
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

export interface Split {
  grossMinor: number;
  driverMinor: number;
  partnerMinor: number;
  platformMinor: number;
  feeBps: number;
  partnerBps: number;
  /** Tip passed straight through to the driver (never part of the fee base). */
  tipMinor?: number;
}

/** GMP-1: an integrator takes 3 of the 10 fee points (7 treasury / 3 integrator), i.e. 30% of the fee. */
export const INTEGRATOR_BPS_MAX = 300;

export interface SplitOptions {
  /** Trip came in through the GMP-1 federation API: split the fee 70/30 treasury/integrator. */
  integrator?: boolean;
  /** Tip already given on this trip, in minor units. Goes 100% to the driver. */
  tipMinor?: number;
}

/** Deterministic split. driver + partner + platform === gross, always (tips are on top, 100% driver). */
export function computeSplit(grossMinor: number, regionFeePercent: number, hasPartner: boolean, opts: SplitOptions = {}): Split {
  if (!Number.isInteger(grossMinor) || grossMinor < 0) throw new Error("grossMinor must be a non-negative integer");
  const regionBps = Math.round((Number.isFinite(regionFeePercent) ? regionFeePercent : 10) * 100);
  const feeBps = Math.max(0, Math.min(regionBps, FEE_CAP_BPS));
  const feeMinor = Math.round((grossMinor * feeBps) / 10000);
  const referrer = hasPartner || !!opts.integrator;
  const partnerBps = !referrer ? 0 : opts.integrator && !hasPartner
    ? Math.min(INTEGRATOR_BPS_MAX, Math.floor((feeBps * 3) / 10))
    : Math.min(PARTNER_COMMISSION_BPS, Math.floor(feeBps / 2));
  const partnerMinor = referrer ? Math.min(feeMinor, Math.round((grossMinor * partnerBps) / 10000)) : 0;
  const platformMinor = feeMinor - partnerMinor;
  const driverMinor = grossMinor - feeMinor;
  const tipMinor = Number.isInteger(opts.tipMinor) && (opts.tipMinor as number) > 0 ? (opts.tipMinor as number) : 0;
  return { grossMinor, driverMinor, partnerMinor, platformMinor, feeBps, partnerBps, ...(tipMinor ? { tipMinor } : {}) };
}

// ---------------------------------------------------------------------------
// Ledger entry construction (pure) — shared by the writer and the tests
// ---------------------------------------------------------------------------

export interface LedgerPayload {
  schema: string;
  seq: number;
  ride_id: string;
  city_code: string | null;
  country_code: string;
  currency: string;
  gross_fare: string;
  driver_payout: string;
  partner_payout: string;
  platform_fee: string;
  completed_at_utc: string;
  prev_hash: string;
  /** Present only on corridor rides, so older entries keep their exact bytes. */
  corridor_rebate?: string;
  founding_topup?: string;
  /** Present only when a sponsor voucher paid part of the fare. */
  sponsor_discount?: string;
}

export function buildLedgerPayload(input: {
  seq: number; rideId: string; regionCode: string | null | undefined; currency: string;
  split: Split; completedAt: Date; prevHash: string;
  corridor?: { rebateMinor: number; topupMinor: number };
  voucher?: { discountMinor: number };
  channel?: string;
}): LedgerPayload {
  const region = String(input.regionCode || "AE").toUpperCase();
  const [country, city] = region.split("-");
  return {
    schema: LEDGER_SCHEMA,
    seq: input.seq,
    ride_id: input.rideId,
    city_code: city ? region : null,
    country_code: country,
    currency: input.currency,
    gross_fare: minorToDecimal(input.split.grossMinor),
    driver_payout: minorToDecimal(input.split.driverMinor),
    partner_payout: minorToDecimal(input.split.partnerMinor),
    platform_fee: minorToDecimal(input.split.platformMinor),
    completed_at_utc: input.completedAt.toISOString(),
    prev_hash: input.prevHash,
    ...(input.corridor
      ? {
          corridor_rebate: minorToDecimal(input.corridor.rebateMinor),
          founding_topup: minorToDecimal(input.corridor.topupMinor),
        }
      : {}),
    ...(input.voucher && input.voucher.discountMinor > 0 ? { sponsor_discount: minorToDecimal(input.voucher.discountMinor) } : {}),
    ...(input.channel === "integrator" ? { channel: "integrator", treasury_payout: minorToDecimal(input.split.platformMinor), integrator_payout: minorToDecimal(input.split.partnerMinor) } : {}),
    ...(input.split.tipMinor ? { tip_to_driver: minorToDecimal(input.split.tipMinor) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Corridor terms: rebate (rider side) and Founding Driver Guarantee top-up
// ---------------------------------------------------------------------------

export interface CorridorSettlementTerms { rebateMinor: number; topupMinor: number }

/**
 * The rebate was frozen on the ride when the group closed; the fare itself is
 * never touched. A single-rider trip on a Founding Driver Guarantee corridor is
 * topped up to the payout that was locked at booking. Group trips (rebate > 0)
 * already pay the driver more and need no top-up.
 */
export async function corridorSettlementTerms(
  ride: { corridorId?: string | null; corridorRebate?: any; lockedDriverPayout?: any },
  fareMinor: number,
  driverMinorAfterRebate: number,
): Promise<CorridorSettlementTerms> {
  if (!ride.corridorId) return { rebateMinor: 0, topupMinor: 0 };
  const rebateMinor = Math.max(0, Math.min(toMinor(ride.corridorRebate), fareMinor));
  let topupMinor = 0;
  if (rebateMinor === 0) {
    const [c] = await db.select({ g: corridors.foundingDriverGuarantee }).from(corridors).where(eq(corridors.id, ride.corridorId)).limit(1);
    if (c?.g) topupMinor = Math.max(0, toMinor(ride.lockedDriverPayout) - driverMinorAfterRebate);
  }
  return { rebateMinor, topupMinor };
}

export function hashLedgerPayload(payload: Record<string, any>): { canonical: string; hash: string } {
  const canonical = canonicalJson(payload);
  return { canonical, hash: sha3Hex(canonical) };
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export type SettleResult =
  | { status: "settled"; split: Split; ledgerSeq: number; ledgerHash: string }
  | { status: "already_settled" }
  | { status: "payment_pending" }
  | { status: "skipped"; reason: string };

class PaymentPending extends Error {}

// ---------------------------------------------------------------------------
// One money operation per ride at a time (settlement, card capture, paying an unpaid ride).
// A session advisory lock on a dedicated connection spans the Stripe call and the DB transaction,
// so two requests can never take two card payments for the same ride. Re-entrant per async chain.
// ---------------------------------------------------------------------------
const heldRideLocks = new AsyncLocalStorage<Set<string>>();
export async function withRideMoneyLock<T>(rideId: string, fn: () => Promise<T>): Promise<T> {
  const held = heldRideLocks.getStore();
  if (held?.has(rideId)) return fn();
  const key = `ride-money:${rideId}`;
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [key]);
    try {
      return await heldRideLocks.run(new Set([...(held ?? []), rideId]), fn);
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

let postHooksEnabled = true;
/** Tests switch receipt emails, invoices and other post-settlement hooks off; production always runs them. */
export function setSettlementHooks(on: boolean) { postHooksEnabled = on; }

export function settlementKey(rideId: string): string {
  return `settle:${rideId}`;
}

export async function settleRide(rideId: string, opts: { source?: string; runHooks?: boolean } = {}): Promise<SettleResult> {
  return withRideMoneyLock(rideId, () => settleRideLocked(rideId, opts));
}

async function settleRideLocked(rideId: string, opts: { source?: string; runHooks?: boolean }): Promise<SettleResult> {
  const [ride] = await db.select().from(rides).where(eq(rides.id, rideId)).limit(1);
  if (!ride) return { status: "skipped", reason: "ride_not_found" };
  if (ride.status !== "completed") return { status: "skipped", reason: "not_completed" };
  if (!ride.driverId) return { status: "skipped", reason: "no_driver" };

  const fareMinor = toMinor(ride.actualFare || ride.estimatedFare || "0");
  if (fareMinor <= 0) return { status: "skipped", reason: "free_ride" }; // prayer rides etc.
  // Corridor rebate comes off what the rider pays (the locked fare stays as booked).
  const rebateMinor = ride.corridorId ? Math.max(0, Math.min(toMinor((ride as any).corridorRebate), fareMinor)) : 0;
  const grossMinor = fareMinor - rebateMinor;
  if (grossMinor <= 0) return { status: "skipped", reason: "free_ride" };

  const [customer] = await db.select({ id: users.id }).from(users).where(eq(users.id, ride.customerId)).limit(1);
  if (!customer) return { status: "skipped", reason: "customer_missing" };

  const region = await getRegionByCode(ride.regionCode || "AE").catch(() => null);
  const regionFeePercent = region ? region.platformFeePercent : 10;

  // Partner attribution comes from the booking intent the Agent Gateway wrote
  // when the key booked this ride — never from anything a client can send.
  const [agentBooking] = await db
    .select({ keyId: agentBookings.keyId })
    .from(agentBookings)
    .where(and(eq(agentBookings.rideId, ride.id), eq(agentBookings.status, "booked")))
    .limit(1);
  // GMP-1 integrator: a ride booked through POST /v1/dispatch/book carries the integrator's key on its quote row.
  const [integratorQuote] = agentBooking
    ? [undefined]
    : await db.select({ keyId: tripQuotes.integratorKeyId }).from(tripQuotes).where(eq(tripQuotes.rideId, ride.id)).limit(1);
  const integratorKeyId = integratorQuote?.keyId ?? null;
  const partnerKeyId = agentBooking?.keyId ?? integratorKeyId ?? null;
  const channel = agentBooking ? "partner" : integratorKeyId ? "integrator" : "direct";

  const split = computeSplit(grossMinor, regionFeePercent, !!agentBooking, { integrator: !!integratorKeyId, tipMinor: toMinor((ride as any).tipAmount || "0") });
  const corridorTerms = ride.corridorId
    ? await corridorSettlementTerms(ride as any, fareMinor, split.driverMinor)
    : null;
  const topupMinor = corridorTerms?.topupMinor ?? 0;
  // Sponsor voucher: reserved at booking, charged to the pool only now that the ride completed.
  const voucher = await peekVoucher(ride.id, grossMinor);
  const voucherMinor = voucher?.discountMinor ?? 0;
  const topup = minorToDecimal(topupMinor);
  const paymentMethod = String((ride as any).paymentMethod || "cash");
  const currency = String(ride.currency || "AED");
  const gross = minorToDecimal(split.grossMinor);
  const driverShare = minorToDecimal(split.driverMinor);
  const totalFee = minorToDecimal(split.partnerMinor + split.platformMinor);
  const platformFee = minorToDecimal(split.platformMinor);
  const feePctLabel = split.feeBps % 100 === 0 ? String(split.feeBps / 100) : (split.feeBps / 100).toFixed(1);
  const completedAt = ride.completedAt ? new Date(ride.completedAt) : new Date();

  const signer = getActiveSigner(); // throws if PQC signing is unavailable → nothing is settled
  const riderPaysMinor = split.grossMinor - voucherMinor;

  // A pending payments row is the ride's "unpaid" marker; it becomes the completed row on success.
  const recordPending = () => db.execute(sql`
    INSERT INTO payments (id, ride_id, user_id, amount, method, status)
    SELECT ${randomUUID()}, ${ride.id}, ${ride.customerId}, ${minorToDecimal(riderPaysMinor)}::numeric, ${paymentMethod}::payment_method, 'pending'
    WHERE NOT EXISTS (SELECT 1 FROM payments WHERE ride_id = ${ride.id})`);

  // Card: take the money from the hold BEFORE any wallet moves. The driver is credited only
  // after Stripe confirms the capture; a declined or expired hold leaves the ride unpaid.
  let cardPaymentIntentId: string | null = null;
  if (paymentMethod === "card" && riderPaysMinor > 0) {
    const [already] = await db.select({ id: rideSettlements.id }).from(rideSettlements).where(eq(rideSettlements.rideId, ride.id)).limit(1);
    if (already) return { status: "already_settled" };
    const cap = await captureForRide(ride.id, riderPaysMinor, currency); // network trouble throws → retried later
    if (!cap.ok) {
      await recordPending();
      import("./notificationService").then((m) => m.notifyUser({
        userId: ride.customerId, kind: "card_payment_failed", title: "Your card payment did not go through",
        body: `${cap.message} Open the trip to pay ${currency} ${minorToDecimal(riderPaysMinor)} by wallet or another card.`,
        urgency: "high", dedupeKey: `card:${ride.id}:unpaid`, dedupeWindowHours: 24, data: { rideId: ride.id },
      })).catch(() => undefined);
      console.warn(`[Settlement] ride ${ride.id.slice(0, 8)} card payment failed (${cap.reason}); left unpaid`);
      return { status: "payment_pending" };
    }
    cardPaymentIntentId = cap.paymentIntentId;
  }

  let outcome: { seq: number; hash: string } | null = null;
  try {
    outcome = await db.transaction(async (tx) => {
      // 1. Atomic idempotency claim.
      const claimed = await tx
        .insert(rideSettlements)
        .values({
          rideId: ride.id,
          idempotencyKey: settlementKey(ride.id),
          channel,
          partnerKeyId,
          currency,
          paymentMethod,
          grossMinor: split.grossMinor,
          driverMinor: split.driverMinor,
          partnerMinor: split.partnerMinor,
          platformMinor: split.platformMinor,
          feeBps: split.feeBps,
          partnerBps: split.partnerBps,
          rebateMinor,
          foundingTopupMinor: topupMinor,
        })
        .onConflictDoNothing()
        .returning({ id: rideSettlements.id });
      if (claimed.length === 0) return null;

      // 2. Rider wallet payment: lock the row so the balance check and debit are one step.
      let paymentStatus = "completed";
      if (paymentMethod === "wallet") {
        const locked = await tx.execute(sql`SELECT wallet_balance FROM users WHERE id = ${ride.customerId} FOR UPDATE`);
        const balanceMinor = toMinor((locked.rows[0] as any)?.wallet_balance ?? "0");
        const riderPaysMinor = split.grossMinor - voucherMinor;
        if (balanceMinor < riderPaysMinor) throw new PaymentPending();
        await tx.execute(sql`UPDATE users SET wallet_balance = wallet_balance - ${minorToDecimal(riderPaysMinor)}::numeric, updated_at = now() WHERE id = ${ride.customerId}`);
        await tx.insert(walletTransactions).values({
          id: randomUUID(), userId: ride.customerId, rideId: ride.id, type: "ride_payment",
          amount: `-${minorToDecimal(split.grossMinor - voucherMinor)}`, status: "completed",
          description: `Payment for ride to ${ride.dropoffAddress}`, completedAt: new Date(),
        } as any);
      }

      // 3. Driver side. Earnings credit the VEHICLE wallet (the economic actor);
      // legacy rides with no vehicle fall back to the driver wallet.
      // Card reaches this point only after a confirmed Stripe capture, so the platform holds the money.
      const creditsDriver = paymentMethod === "wallet" || paymentMethod === "card" || paymentMethod === "usdt" || paymentMethod === "hrs";
      // cash: driver collected the fare (less any sponsor discount, which the pool pays back) and owes the fee
      const baseDelta = creditsDriver ? driverShare : minorToDecimal(voucherMinor - toMinor(totalFee));
      // Founding Driver Guarantee top-up is paid by the platform on every payment method.
      const walletDelta = topupMinor > 0 ? minorToDecimal(toMinor(baseDelta) + topupMinor) : baseDelta;
      if (ride.vehicleId) {
        await tx.execute(sql`UPDATE vehicles SET wallet_balance = wallet_balance + ${walletDelta}::numeric WHERE id = ${ride.vehicleId}`);
      } else {
        await tx.execute(sql`UPDATE drivers SET wallet_balance = wallet_balance + ${walletDelta}::numeric, updated_at = now() WHERE id = ${ride.driverId}`);
      }
      await tx.insert(walletTransactions).values({
        id: randomUUID(), driverId: ride.driverId, vehicleId: ride.vehicleId || undefined, rideId: ride.id,
        type: creditsDriver ? "ride_payment" : "platform_fee",
        amount: baseDelta, status: "completed",
        description: creditsDriver
          ? `Earnings from ride (${paymentMethod} payment)`
          : `Platform fee deducted (${paymentMethod} ride - driver collected full fare)`,
        completedAt: new Date(),
      } as any);
      if (topupMinor > 0) {
        await tx.insert(walletTransactions).values({
          id: randomUUID(), driverId: ride.driverId, vehicleId: ride.vehicleId || undefined, rideId: ride.id,
          type: "guarantee_payout", amount: topup, status: "completed",
          description: `Founding Driver Guarantee top-up on ${ride.corridorName || "corridor"} trip`, completedAt: new Date(),
        } as any);
      }

      // 4. Platform income + driver / vehicle lifetime stats.
      await tx.insert(walletTransactions).values({
        id: randomUUID(), rideId: ride.id, type: "platform_fee", amount: platformFee, status: "completed",
        description: `Platform service fee (${feePctLabel}% total fee) - ${paymentMethod} ride`, completedAt: new Date(),
      } as any);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${PLATFORM_LEDGER_LOCK})`);
      const bal = await tx.execute(sql`
        SELECT COALESCE(SUM(CASE WHEN type = 'platform_fee_income' THEN amount ELSE 0 END), 0)
             - COALESCE(SUM(CASE WHEN type IN ('guarantee_payout','accountability_payout','operational_expense') THEN amount ELSE 0 END), 0) AS balance
        FROM platform_ledger`);
      const before = toMinor((bal.rows[0] as any)?.balance ?? "0");
      let platformBalanceAfterIncome = before + split.platformMinor;
      await tx.insert(platformLedger).values({
        type: "platform_fee_income", amount: platformFee, currency: currency as any, rideId: ride.id, driverId: ride.driverId,
        description: `${feePctLabel}% total fee from ${paymentMethod} ride ${ride.id.substring(0, 8)}` +
          (split.partnerMinor > 0 ? ` (platform ${platformFee}, partner commission ${minorToDecimal(split.partnerMinor)})` : ""),
        balanceBefore: minorToDecimal(before), balanceAfter: minorToDecimal(before + split.platformMinor),
      } as any);
      if (voucher) {
        await settleVoucherInTx(tx, voucher);
        if (voucher.feeMinor > 0) {
          await tx.insert(platformLedger).values({
            type: "platform_fee_income", amount: minorToDecimal(voucher.feeMinor), currency: currency as any, rideId: ride.id, driverId: ride.driverId,
            description: `Sponsor voucher service fee (5% of ${minorToDecimal(voucherMinor)}) ride ${ride.id.substring(0, 8)}`,
            balanceBefore: minorToDecimal(platformBalanceAfterIncome), balanceAfter: minorToDecimal(platformBalanceAfterIncome + voucher.feeMinor),
          } as any);
          platformBalanceAfterIncome += voucher.feeMinor;
        }
      }
      if (topupMinor > 0) {
        // Visible budget line: one row in the corridor budget and one platform expense.
        await tx.insert(corridorBudgetEntries).values({
          rideId: ride.id, corridorId: ride.corridorId!, kind: "founding_topup",
          amountMinor: topupMinor, currency,
          note: `Founding Driver Guarantee top-up, ${ride.corridorName || ride.corridorId}`,
        });
        await tx.insert(platformLedger).values({
          type: "operational_expense", amount: topup, currency: currency as any, rideId: ride.id, driverId: ride.driverId,
          description: `Founding Driver Guarantee top-up (${ride.corridorName || "corridor"}) ride ${ride.id.substring(0, 8)}`,
          balanceBefore: minorToDecimal(platformBalanceAfterIncome), balanceAfter: minorToDecimal(platformBalanceAfterIncome - topupMinor),
        } as any);
      }
      const driverTotal = minorToDecimal(split.driverMinor + topupMinor);
      await tx.execute(sql`UPDATE drivers SET total_earnings = total_earnings + ${driverTotal}::numeric, total_trips = COALESCE(total_trips, 0) + 1, updated_at = now() WHERE id = ${ride.driverId}`);
      if (ride.vehicleId) {
        await tx.execute(sql`UPDATE vehicles SET total_earnings = total_earnings + ${driverTotal}::numeric, total_trips = COALESCE(total_trips, 0) + 1 WHERE id = ${ride.vehicleId}`);
      }

      // 5. Payment record + the split stored on the ride.
      // An earlier "unpaid" row (short wallet, failed card) becomes the paid row; otherwise insert one.
      const paidRow = await tx.update(payments).set({
        amount: minorToDecimal(riderPaysMinor), method: paymentMethod as any, status: paymentStatus, stripePaymentId: cardPaymentIntentId,
      } as any).where(and(eq(payments.rideId, ride.id), eq(payments.status, "pending"))).returning({ id: payments.id });
      if (paidRow.length === 0) {
        await tx.insert(payments).values({
          id: randomUUID(), rideId: ride.id, userId: ride.customerId, amount: minorToDecimal(riderPaysMinor),
          method: paymentMethod as any, status: paymentStatus, stripePaymentId: cardPaymentIntentId,
        } as any);
      }
      await tx.update(rides).set({ paymentStatus: "paid" } as any).where(eq(rides.id, ride.id));
      await tx.update(rides).set({
        platformFee, driverEarnings: minorToDecimal(split.driverMinor + topupMinor),
        partnerKeyId, partnerPayout: minorToDecimal(split.partnerMinor), updatedAt: new Date(),
      } as any).where(eq(rides.id, ride.id));

      // 6. Hash-chained, dual-signed ledger entry (chain head serialised by lock).
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${LEDGER_CHAIN_LOCK})`);
      const head = await tx.execute(sql`SELECT seq, hash FROM ledger_entries ORDER BY seq DESC LIMIT 1`);
      const prevHash = (head.rows[0] as any)?.hash ?? GENESIS_HASH;
      const seq = ((head.rows[0] as any)?.seq ?? 0) + 1;
      const payload = buildLedgerPayload({ seq, rideId: ride.id, regionCode: ride.regionCode, currency, split, completedAt, prevHash, corridor: corridorTerms || undefined, voucher: voucher ? { discountMinor: voucherMinor } : undefined, channel });
      const { canonical, hash } = hashLedgerPayload(payload);
      const [entry] = await tx.insert(ledgerEntries).values({
        seq, rideId: ride.id, idempotencyKey: settlementKey(ride.id), payload, canonical, hash, prevHash,
        signingKeyId: signer.keyId, signature: signer.sign(hash), edSignature: signCanonicalString(canonical),
      }).returning({ id: ledgerEntries.id });
      await tx.update(rideSettlements).set({ ledgerEntryId: entry.id }).where(eq(rideSettlements.rideId, ride.id));

      return { seq, hash };
    });
  } catch (err) {
    if (err instanceof PaymentPending) {
      // Not enough wallet balance: legacy behaviour — record a pending payment, move no money.
      await recordPending();
      return { status: "payment_pending" };
    }
    throw err;
  }

  if (!outcome) {
    // Should not happen under the ride lock, but never keep a second card payment for a paid ride.
    if (cardPaymentIntentId) {
      const [paid] = await db.select({ pi: payments.stripePaymentId }).from(payments).where(and(eq(payments.rideId, ride.id), eq(payments.status, "completed"))).limit(1);
      if (paid?.pi !== cardPaymentIntentId) {
        const { refundCardPaymentByIntent } = await import("./riderCard");
        await refundCardPaymentByIntent(cardPaymentIntentId, "ride_already_paid").catch((e) => console.error("[Settlement] duplicate card refund failed:", e?.message || e));
      }
    }
    return { status: "already_settled" };
  }

  import("./tripKernel").then((m) => m.syncTripStateSoon(ride.id)).catch(() => {});
  console.log(`[Settlement] ride ${ride.id.slice(0, 8)} settled via ${opts.source || "unknown"}: gross ${gross} ${currency} → driver ${driverShare} / partner ${minorToDecimal(split.partnerMinor)} / platform ${platformFee}; ledger #${outcome.seq}`);
  if (opts.runHooks !== false && postHooksEnabled) {
    runPostSettlementHooks(ride.id, split).catch((e) => console.error("[Settlement] post hooks error:", e?.message || e));
  }
  return { status: "settled", split, ledgerSeq: outcome.seq, ledgerHash: outcome.hash };
}

/**
 * Side effects that must not roll back a settlement (emails, invoices, Car
 * Ladder accrual, referral qualification, TV credit). Each is idempotent or
 * fire-and-forget; they run only for the call that actually settled the ride.
 */
async function runPostSettlementHooks(rideId: string, split: Split): Promise<void> {
  const [ride] = await db.select().from(rides).where(eq(rides.id, rideId)).limit(1);
  if (!ride) return;
  const driverShare = split.driverMinor / 100;
  const fare = split.grossMinor / 100;

  const { sendRideCompletionEmails } = await import("./rideNotifications");
  sendRideCompletionEmails(ride.id).catch(console.error);

  try {
    const { createRideInvoices, sendRideInvoiceEmails } = await import("./invoiceService");
    await createRideInvoices(ride.id);
    sendRideInvoiceEmails(ride.id).catch((err: any) => console.error("[Email] ride invoice notify error:", err));
  } catch (invoiceError: any) {
    console.log("Invoice generation error:", invoiceError.message);
  }

  const { accrueLadderForRide } = await import("./carLadder");
  accrueLadderForRide(ride, driverShare).catch((err) => console.error("[CarLadder] accrual hook error:", err));

  const { qualifyReferralsForRide } = await import("./rewardsRoutes");
  qualifyReferralsForRide(ride).catch((err: any) => console.error("[Rewards] referral qualification hook error:", err));

  const { redeemTvCreditsForRide } = await import("./travonyTv");
  redeemTvCreditsForRide(ride, fare).catch((err: any) => console.error("[tv] credit redemption hook error:", err));
}

// ---------------------------------------------------------------------------
// Reconciler — retries completed rides whose settlement did not commit
// ---------------------------------------------------------------------------

let cutover: Date | null = null;
let reconciling = false;

export async function initSettlement(): Promise<void> {
  await db.insert(settlementConfig).values({ key: "engine_cutover", value: new Date().toISOString() }).onConflictDoNothing();
  const [row] = await db.select().from(settlementConfig).where(eq(settlementConfig.key, "engine_cutover")).limit(1);
  cutover = row ? new Date(row.value) : new Date();
}

export async function reconcileUnsettledRides(limit = 25): Promise<number> {
  if (reconciling || !cutover) return 0;
  reconciling = true;
  let done = 0;
  try {
    await releaseCancelledVoucherHolds().catch((e) => console.error("[Vouchers] release sweep failed:", e?.message || e));
    await releaseStaleHolds().catch((e) => console.error("[card] hold release sweep failed:", e?.message || e));
    // Only rides completed after the engine took over, with no settlement and no
    // payment row (a payment row means the legacy path or a pending wallet payment
    // already handled it) — so nothing is ever settled twice.
    const rows = await db.execute(sql`
      SELECT r.id FROM rides r
      WHERE r.status = 'completed' AND r.driver_id IS NOT NULL
        AND COALESCE(r.actual_fare, r.estimated_fare, 0) > 0
        AND r.completed_at >= ${cutover.toISOString()}::timestamp
        AND r.completed_at < now() - interval '30 seconds'
        AND NOT EXISTS (SELECT 1 FROM ride_settlements s WHERE s.ride_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.ride_id = r.id)
      ORDER BY r.completed_at ASC LIMIT ${limit}`);
    for (const row of rows.rows as any[]) {
      try {
        const res = await settleRide(row.id, { source: "reconciler" });
        if (res.status === "settled") done++;
      } catch (err: any) {
        console.error(`[Settlement] reconcile failed for ${row.id}:`, err?.message || err);
      }
    }
  } finally {
    reconciling = false;
  }
  return done;
}

export function startSettlementEngine(): void {
  initSettlement()
    .then(() => {
      reconcileUnsettledRides().catch(() => {});
      setInterval(() => reconcileUnsettledRides().catch(() => {}), 5 * 60_000).unref?.();
    })
    .catch((e) => console.error("[Settlement] init failed:", e?.message || e));
}
