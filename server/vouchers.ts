/**
 * Prepaid corridor / hub voucher pools.
 *
 * A sponsor funds a pool. A rider's discount is paid ONLY out of that pool:
 *   - at booking the pool RESERVES discount + 5% service fee (atomic, never
 *     oversubscribed: funded - reserved - spent must stay >= 0);
 *   - the reservation is only turned into a charge when the ride COMPLETES, inside
 *     the settlement transaction (so the sponsor pays nothing for a ride that never
 *     happened);
 *   - cancelled rides release their reservation (sweeper below).
 * One voucher per ride, ever (UNIQUE ride_id), and every funding carries its own
 * unique reference, so retries can never double-reserve or double-fund.
 *
 * Zero-speculation: a pool never earns anything. No interest, no yield, no token.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "./db";
import { detectRegionFromCoordinates, getRegionByCode } from "./regionService";
import { voucherPools, voucherFundings, voucherRedemptions, rides, type VoucherPool } from "@shared/schema";

export const VOUCHER_FEE_BPS = 500; // sponsor pays discount + 5%
export const MAX_DISCOUNT_SHARE_BPS = 5000; // a voucher can never cut more than half the fare

export function voucherFeeMinor(discountMinor: number): number {
  return Math.round((discountMinor * VOUCHER_FEE_BPS) / 10000);
}

export class VoucherError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

export async function createPool(input: {
  sponsorUserId: string; name: string; currency: string; discountMinor: number;
  corridorId?: string | null; hubId?: string | null;
}): Promise<VoucherPool> {
  if (!Number.isInteger(input.discountMinor) || input.discountMinor <= 0 || input.discountMinor > 100_000) {
    throw new VoucherError("discount must be a positive amount");
  }
  if (!input.corridorId && !input.hubId) throw new VoucherError("A pool must be tied to a corridor or a hub");
  const [pool] = await db.insert(voucherPools).values({
    sponsorUserId: input.sponsorUserId,
    name: input.name.trim().slice(0, 80) || "Voucher pool",
    currency: input.currency.toUpperCase().slice(0, 8),
    discountMinor: input.discountMinor,
    corridorId: input.corridorId || null,
    hubId: input.hubId || null,
  }).returning();
  return pool;
}

/** Idempotent on `reference`: a second call with the same reference adds nothing. */
export async function fundPool(poolId: string, amountMinor: number, reference: string, source: "stripe" | "admin"): Promise<{ funded: boolean }> {
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) throw new VoucherError("amount must be a positive amount");
  return db.transaction(async (tx) => {
    const ins = await tx.insert(voucherFundings)
      .values({ poolId, amountMinor, reference, source })
      .onConflictDoNothing()
      .returning({ id: voucherFundings.id });
    if (ins.length === 0) return { funded: false };
    const upd = await tx.update(voucherPools)
      .set({ fundedMinor: sql`${voucherPools.fundedMinor} + ${amountMinor}` })
      .where(eq(voucherPools.id, poolId))
      .returning({ id: voucherPools.id });
    if (upd.length === 0) throw new VoucherError("Pool not found", 404);
    return { funded: true };
  });
}

export function poolAvailableMinor(p: Pick<VoucherPool, "fundedMinor" | "reservedMinor" | "spentMinor">): number {
  return p.fundedMinor - p.reservedMinor - p.spentMinor;
}

class Rollback extends Error {}

/**
 * Reserve a voucher for a freshly booked ride. Returns null when no pool applies
 * or none can cover it — the ride simply books at full price.
 */
export async function reserveVoucherForRide(input: {
  rideId: string; fareMinor: number; currency: string; corridorId?: string | null; hubId?: string | null;
}): Promise<{ poolId: string; discountMinor: number } | null> {
  if (input.fareMinor <= 0 || (!input.corridorId && !input.hubId)) return null;
  const scope = input.hubId
    ? eq(voucherPools.hubId, input.hubId)
    : eq(voucherPools.corridorId, input.corridorId!);
  const pools = await db.select().from(voucherPools).where(and(
    scope, eq(voucherPools.status, "active"), eq(voucherPools.currency, input.currency.toUpperCase()),
  ));
  for (const pool of pools) {
    const discount = Math.min(pool.discountMinor, Math.floor((input.fareMinor * MAX_DISCOUNT_SHARE_BPS) / 10000));
    if (discount <= 0) continue;
    const cost = discount + voucherFeeMinor(discount);
    if (poolAvailableMinor(pool) < cost) continue;
    try {
      return await db.transaction(async (tx) => {
        const ins = await tx.insert(voucherRedemptions).values({
          poolId: pool.id, rideId: input.rideId, discountMinor: discount, feeMinor: voucherFeeMinor(discount),
        }).onConflictDoNothing().returning({ id: voucherRedemptions.id });
        if (ins.length === 0) throw new Rollback(); // this ride already holds a voucher
        // Atomic: the WHERE re-checks availability, so concurrent bookings cannot oversubscribe.
        const upd = await tx.execute(sql`
          UPDATE voucher_pools SET reserved_minor = reserved_minor + ${cost}
          WHERE id = ${pool.id} AND status = 'active' AND funded_minor - reserved_minor - spent_minor >= ${cost}
          RETURNING id`);
        if (upd.rows.length === 0) throw new Rollback();
        return { poolId: pool.id, discountMinor: discount };
      });
    } catch (e) {
      if (e instanceof Rollback) continue;
      throw e;
    }
  }
  return null;
}

/** The voucher a ride will use at settlement (reserved, not yet charged). */
export async function peekVoucher(rideId: string, grossMinor: number) {
  const [r] = await db.select().from(voucherRedemptions)
    .where(and(eq(voucherRedemptions.rideId, rideId), eq(voucherRedemptions.status, "reserved"))).limit(1);
  if (!r) return null;
  const discountMinor = Math.max(0, Math.min(r.discountMinor, grossMinor));
  return { id: r.id, poolId: r.poolId, reservedCost: r.discountMinor + r.feeMinor, discountMinor, feeMinor: voucherFeeMinor(discountMinor) };
}

/** Called inside the settlement transaction: turns the reservation into a charge. */
export async function settleVoucherInTx(tx: any, v: NonNullable<Awaited<ReturnType<typeof peekVoucher>>>): Promise<void> {
  const claimed = await tx.execute(sql`
    UPDATE voucher_redemptions
    SET status = 'settled', settled_discount_minor = ${v.discountMinor}, settled_fee_minor = ${v.feeMinor}
    WHERE id = ${v.id} AND status = 'reserved' RETURNING id`);
  if (claimed.rows.length === 0) throw new Error("voucher no longer reserved");
  await tx.execute(sql`
    UPDATE voucher_pools
    SET reserved_minor = reserved_minor - ${v.reservedCost}, spent_minor = spent_minor + ${v.discountMinor + v.feeMinor}
    WHERE id = ${v.poolId}`);
}

/** Release reservations whose ride was cancelled, so the money is usable again. */
export async function releaseCancelledVoucherHolds(limit = 50): Promise<number> {
  const held = await db.select({ id: voucherRedemptions.id, rideId: voucherRedemptions.rideId })
    .from(voucherRedemptions).where(eq(voucherRedemptions.status, "reserved")).limit(500);
  if (!held.length) return 0;
  const cancelled = await db.select({ id: rides.id }).from(rides)
    .where(and(inArray(rides.id, held.map((h) => h.rideId)), eq(rides.status, "cancelled")));
  const set = new Set(cancelled.map((c) => c.id));
  let n = 0;
  for (const h of held.filter((x) => set.has(x.rideId)).slice(0, limit)) {
    n += await releaseVoucher(h.rideId);
  }
  return n;
}

export async function releaseVoucher(rideId: string): Promise<number> {
  return db.transaction(async (tx) => {
    const rel = await tx.execute(sql`
      UPDATE voucher_redemptions SET status = 'released'
      WHERE ride_id = ${rideId} AND status = 'reserved'
      RETURNING pool_id, discount_minor, fee_minor`);
    const row = rel.rows[0] as any;
    if (!row) return 0;
    await tx.execute(sql`
      UPDATE voucher_pools SET reserved_minor = reserved_minor - ${Number(row.discount_minor) + Number(row.fee_minor)}
      WHERE id = ${row.pool_id}`);
    return 1;
  });
}

/** Sponsor-facing summary of one pool. */
export async function poolSummary(poolId: string) {
  const [p] = await db.select().from(voucherPools).where(eq(voucherPools.id, poolId)).limit(1);
  if (!p) return null;
  const rows = await db.execute(sql`
    SELECT status, COUNT(*)::int AS n FROM voucher_redemptions WHERE pool_id = ${poolId} GROUP BY status`);
  const counts: Record<string, number> = {};
  for (const r of rows.rows as any[]) counts[r.status] = r.n;
  return {
    id: p.id, name: p.name, currency: p.currency, status: p.status,
    corridorId: p.corridorId, hubId: p.hubId,
    discountMinor: p.discountMinor,
    fundedMinor: p.fundedMinor, reservedMinor: p.reservedMinor, spentMinor: p.spentMinor,
    availableMinor: poolAvailableMinor(p),
    ridesReserved: counts.reserved || 0, ridesCompleted: counts.settled || 0, ridesReleased: counts.released || 0,
    rule: "Rider discounts come only from this pool. You are charged the discount plus a 5% service fee, only for rides that completed. The pool earns no return.",
  };
}

/** Currency is derived from where the hub is — never supplied by the client. */
export async function currencyForPoint(lat: number, lng: number): Promise<string> {
  const region = await getRegionByCode(detectRegionFromCoordinates(lat, lng)).catch(() => null);
  return String(region?.currency || "AED").toUpperCase();
}

