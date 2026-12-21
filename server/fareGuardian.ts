/**
 * GMP-1 Fare Guardian (route deviation check).
 *
 * Inputs for a settled trip:
 *   - locked route length: the distance the fare was priced on (rides.distance, else pickup->dropoff).
 *   - actual trace length: the sum of the straight segments between the driver's device-signed GPS
 *     checkpoints (ride_checkpoints with verified = true). A trace needs a verified start and a verified end.
 *   - road closures an admin entered (road_closures) that overlap the trip's time and touch the route.
 *
 * Rule: if the trace is more than 15% LONGER than the locked route and no verified closure covers it,
 * the rider is refunded the delta: refund = round(gross * (actual - locked) / actual). A trace within
 * 15% (or longer only because of a verified closure) releases the fare to the driver as paid.
 * A shorter route never refunds anything: the fare was locked.
 *
 * Money: the refund is credited to the rider's wallet. The driver's vehicle wallet (driver wallet for
 * legacy rides) bears the driver's share of the refund (driver_minor / gross); the platform bears the rest
 * and records it as an operational expense. The vehicle wallet can go negative, as it already does for cash
 * rides. Every decision stores its inputs and reasons, and one row per trip (unique trip_id) makes the
 * whole thing idempotent. Settlement itself is not delayed: this runs after it.
 *
 * Limitation: the trace is made of sparse signed checkpoints, not a dense road-snapped GPS line, so it
 * is a straight-line estimate between points. Rides with no signed trace get no decision.
 */
import { eq, and, asc, lte, gte, sql } from "drizzle-orm";
import { latLngToCell } from "h3-js";
import { db } from "./db";
import { rides, rideSettlements, rideCheckpoints, roadClosures, fareGuardianDecisions, walletTransactions, platformLedger } from "@shared/schema";
import { haversineKm, did } from "./gmpCommon";
import { toMinor, minorToDecimal, PLATFORM_LEDGER_LOCK } from "./settlement";

export const DEVIATION_LIMIT = 0.15;

export interface TracePoint { lat: number; lng: number }

export function traceLengthKm(points: TracePoint[]): number {
  let km = 0;
  for (let i = 1; i < points.length; i++) km += haversineKm(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng);
  return km;
}

export interface GuardianInputs {
  lockedKm: number;
  traceKm: number;
  closureCovers: boolean;
  grossMinor: number;
  driverMinor: number;
}

export interface GuardianVerdict {
  decision: "refund_delta" | "release_to_driver" | "manual_review";
  refundMinor: number;
  driverBearsMinor: number;
  platformBearsMinor: number;
  deviation: number | null;
  reasons: string[];
}

/** Pure decision. */
export function decideFareGuardian(i: GuardianInputs): GuardianVerdict {
  const none = { refundMinor: 0, driverBearsMinor: 0, platformBearsMinor: 0 };
  if (!(i.lockedKm > 0) || !(i.traceKm > 0)) {
    return { decision: "manual_review", ...none, deviation: null, reasons: ["The locked route length or the trace length is missing or zero, so it needs a person to look."] };
  }
  const deviation = (i.traceKm - i.lockedKm) / i.lockedKm;
  const pct = Math.round(deviation * 1000) / 10;
  if (deviation <= DEVIATION_LIMIT) {
    return { decision: "release_to_driver", ...none, deviation, reasons: [`The trace is ${pct}% ${pct >= 0 ? "longer" : "shorter"} than the locked route, within the ${DEVIATION_LIMIT * 100}% limit. Fare released to the driver.`] };
  }
  if (i.closureCovers) {
    return { decision: "release_to_driver", ...none, deviation, reasons: [`The trace is ${pct}% longer than the locked route, but a verified road closure covers it. Fare released to the driver.`] };
  }
  const refundMinor = Math.max(0, Math.min(i.grossMinor, Math.round((i.grossMinor * (i.traceKm - i.lockedKm)) / i.traceKm)));
  const driverBearsMinor = i.grossMinor > 0 ? Math.min(refundMinor, Math.round((refundMinor * i.driverMinor) / i.grossMinor)) : 0;
  return {
    decision: "refund_delta", refundMinor, driverBearsMinor, platformBearsMinor: refundMinor - driverBearsMinor, deviation,
    reasons: [`The trace is ${pct}% longer than the locked route (limit ${DEVIATION_LIMIT * 100}%) with no verified closure. The rider is refunded the extra distance's share of the fare.`],
  };
}

export type RunResult =
  | { status: "decided"; decision: GuardianVerdict["decision"]; refundMinor: number; replayed: boolean }
  | { status: "skipped"; reason: string };

export async function runFareGuardian(rideId: string): Promise<RunResult> {
  const [existing] = await db.select().from(fareGuardianDecisions).where(eq(fareGuardianDecisions.tripId, rideId)).limit(1);
  if (existing) return { status: "decided", decision: existing.decision as any, refundMinor: existing.refundMinor, replayed: true };

  const [ride] = await db.select().from(rides).where(eq(rides.id, rideId)).limit(1);
  if (!ride) return { status: "skipped", reason: "ride_not_found" };
  if (ride.status !== "completed") return { status: "skipped", reason: "not_completed" };
  const [settlement] = await db.select().from(rideSettlements).where(eq(rideSettlements.rideId, rideId)).limit(1);
  if (!settlement) return { status: "skipped", reason: "not_settled" };

  const cps = await db.select().from(rideCheckpoints).where(and(eq(rideCheckpoints.rideId, rideId), eq(rideCheckpoints.verified, true))).orderBy(asc(rideCheckpoints.seq));
  if (!cps.some((c) => c.kind === "start") || !cps.some((c) => c.kind === "end") || cps.length < 2) {
    return { status: "skipped", reason: "no_signed_trace" };
  }
  const points = cps.map((c) => ({ lat: Number(c.lat), lng: Number(c.lng) }));
  const lockedKm = Number(ride.distance) > 0 ? Number(ride.distance)
    : haversineKm(Number(ride.pickupLat), Number(ride.pickupLng), Number(ride.dropoffLat), Number(ride.dropoffLng));
  const traceKm = traceLengthKm(points);

  // Verified closures overlapping the trip and touching the route (pickup, dropoff, midpoint or any trace point).
  const from = ride.startedAt ?? ride.acceptedAt ?? ride.createdAt;
  const to = ride.completedAt ?? new Date();
  const closures = await db.select().from(roadClosures).where(and(lte(roadClosures.startsAt, to), gte(roadClosures.endsAt, from)));
  const probe: TracePoint[] = [
    { lat: Number(ride.pickupLat), lng: Number(ride.pickupLng) }, { lat: Number(ride.dropoffLat), lng: Number(ride.dropoffLng) },
    { lat: (Number(ride.pickupLat) + Number(ride.dropoffLat)) / 2, lng: (Number(ride.pickupLng) + Number(ride.dropoffLng)) / 2 }, ...points,
  ];
  const covering = closures.filter((c) => probe.some((p) => c.h3Cells.includes(latLngToCell(p.lat, p.lng, c.h3Resolution))));
  const closureCovers = covering.length > 0;

  const verdict = decideFareGuardian({ lockedKm, traceKm, closureCovers, grossMinor: settlement.grossMinor, driverMinor: settlement.driverMinor });
  const inputs = {
    locked_km: Math.round(lockedKm * 1000) / 1000, trace_km: Math.round(traceKm * 1000) / 1000,
    deviation_pct: verdict.deviation == null ? null : Math.round(verdict.deviation * 1000) / 10, limit_pct: DEVIATION_LIMIT * 100,
    signed_points: cps.length, closure_ids: covering.map((c) => c.id),
    gross_minor: settlement.grossMinor, driver_minor: settlement.driverMinor, currency: settlement.currency,
  };
  const reasons = { text: verdict.reasons, driver_bears_minor: verdict.driverBearsMinor, platform_bears_minor: verdict.platformBearsMinor };

  const decided = await db.transaction(async (tx) => {
    // Claim first: the unique trip_id makes a second concurrent run a no-op.
    const claimed = await tx.insert(fareGuardianDecisions).values({
      tripId: rideId, decision: verdict.decision, refundMinor: verdict.refundMinor, currency: settlement.currency, inputs, reasons,
    }).onConflictDoNothing().returning({ id: fareGuardianDecisions.id });
    if (!claimed.length) return null;
    if (verdict.refundMinor > 0) {
      const refund = minorToDecimal(verdict.refundMinor);
      await tx.execute(sql`UPDATE users SET wallet_balance = wallet_balance + ${refund}::numeric, updated_at = now() WHERE id = ${ride.customerId}`);
      await tx.insert(walletTransactions).values({
        userId: ride.customerId, rideId, type: "refund", amount: refund, currency: settlement.currency as any, status: "completed",
        description: `Fare Guardian refund: route was longer than the locked route`, completedAt: new Date(),
      } as any);
      if (verdict.driverBearsMinor > 0 && ride.driverId) {
        const driverPart = minorToDecimal(verdict.driverBearsMinor);
        if (ride.vehicleId) await tx.execute(sql`UPDATE vehicles SET wallet_balance = wallet_balance - ${driverPart}::numeric WHERE id = ${ride.vehicleId}`);
        else await tx.execute(sql`UPDATE drivers SET wallet_balance = wallet_balance - ${driverPart}::numeric, updated_at = now() WHERE id = ${ride.driverId}`);
        await tx.insert(walletTransactions).values({
          driverId: ride.driverId, vehicleId: ride.vehicleId || undefined, rideId, type: "refund", amount: `-${driverPart}`,
          currency: settlement.currency as any, status: "completed",
          description: `Fare Guardian: your share of a route-deviation refund`, completedAt: new Date(),
        } as any);
      }
      if (verdict.platformBearsMinor > 0) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${PLATFORM_LEDGER_LOCK})`);
        const bal = await tx.execute(sql`
          SELECT COALESCE(SUM(CASE WHEN type = 'platform_fee_income' THEN amount ELSE 0 END), 0)
               - COALESCE(SUM(CASE WHEN type IN ('guarantee_payout','accountability_payout','operational_expense') THEN amount ELSE 0 END), 0) AS balance
          FROM platform_ledger`);
        const before = toMinor((bal.rows[0] as any)?.balance ?? "0");
        await tx.insert(platformLedger).values({
          type: "operational_expense", amount: minorToDecimal(verdict.platformBearsMinor), currency: settlement.currency as any, rideId, driverId: ride.driverId,
          description: `Fare Guardian refund, platform share, ride ${rideId.substring(0, 8)}`,
          balanceBefore: minorToDecimal(before), balanceAfter: minorToDecimal(before - verdict.platformBearsMinor),
        } as any);
      }
    }
    return claimed[0].id;
  });
  if (!decided) {
    const [row] = await db.select().from(fareGuardianDecisions).where(eq(fareGuardianDecisions.tripId, rideId)).limit(1);
    return { status: "decided", decision: row.decision as any, refundMinor: row.refundMinor, replayed: true };
  }

  // Trip history: a refund is a dispute that was resolved by the platform.
  try {
    const { appendTripEvent, syncTripState } = await import("./tripKernel");
    // The settlement's own background sync may still be writing the earlier states; wait for it briefly.
    let st = await syncTripState(rideId);
    for (let i = 0; i < 6 && st.state !== "SETTLED_FINAL"; i++) {
      await new Promise((r) => setTimeout(r, 500));
      st = await syncTripState(rideId);
    }
    if (st.state === "SETTLED_FINAL" && verdict.decision === "refund_delta") {
      const payload = { fare_guardian_decision_id: decided, decision: verdict.decision, refund_minor: verdict.refundMinor };
      await appendTripEvent({ tripId: rideId, newState: "DISPUTED_ARBITRATION", actorDid: did.platform(), payload: { ...payload, reason: "route_deviation_over_15_percent" } });
      await appendTripEvent({ tripId: rideId, newState: "SETTLED_FINAL", actorDid: did.platform(), payload: { ...payload, resolved: true } });
    }
  } catch (e: any) {
    console.error("[FareGuardian] could not write trip events:", e?.message || e);
  }
  console.log(`[FareGuardian] ride ${rideId.slice(0, 8)}: ${verdict.decision}${verdict.refundMinor ? ` refund ${minorToDecimal(verdict.refundMinor)} ${settlement.currency}` : ""}`);
  return { status: "decided", decision: verdict.decision, refundMinor: verdict.refundMinor, replayed: false };
}

let started = false;
/** Every 5 minutes: decide settled rides from the last 48 h that now have a signed start and end checkpoint. */
export function startFareGuardian(): void {
  if (started) return;
  started = true;
  setInterval(async () => {
    try {
      const rows = await db.execute(sql`
        SELECT r.id FROM rides r
        JOIN ride_settlements s ON s.ride_id = r.id
        WHERE r.status = 'completed' AND r.completed_at > now() - interval '48 hours'
          AND NOT EXISTS (SELECT 1 FROM fare_guardian_decisions d WHERE d.trip_id = r.id)
          AND EXISTS (SELECT 1 FROM ride_checkpoints c WHERE c.ride_id = r.id AND c.verified AND c.kind = 'start')
          AND EXISTS (SELECT 1 FROM ride_checkpoints c WHERE c.ride_id = r.id AND c.verified AND c.kind = 'end')
        LIMIT 50`);
      for (const row of rows.rows as any[]) await runFareGuardian(row.id).catch((e) => console.error("[FareGuardian] run failed:", e?.message || e));
    } catch (e: any) {
      console.error("[FareGuardian] sweep failed:", e?.message || e);
    }
  }, 5 * 60_000).unref?.();
}
