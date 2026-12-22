/**
 * Rider-facing receipt facts for the web chat: the settled split (amounts only, taken from the settlement
 * row), a Fare Guardian refund if one was made, and the rider's verified-trips list.
 */
import { and, desc, eq } from "drizzle-orm";
import { db } from "./db";
import { rides, rideSettlements, fareGuardianDecisions, ledgerEntries, merkleLeaves } from "@shared/schema";

export interface RideReceipt {
  currency: string;
  grossAmount: string;
  driverAmount: string;
  driverPercent: number;
  refundAmount: string | null;
  /** How the rider paid: "Visa •••• 4242", "Wallet", "Cash". */
  paidWith: string;
}

async function paidWithLabel(rideId: string, method: string): Promise<string> {
  if (method === "card") {
    const { capturedCardForRide, cardLabel } = await import("./riderCard");
    return cardLabel(await capturedCardForRide(rideId));
  }
  if (method === "wallet") return "Wallet";
  if (method === "cash") return "Cash";
  return method.toUpperCase();
}

const fmt = (minor: number) => (minor / 100).toFixed(2);

export async function getRideReceipt(rideId: string): Promise<RideReceipt | null> {
  const [s] = await db.select().from(rideSettlements).where(eq(rideSettlements.rideId, rideId)).limit(1);
  if (!s || !(s.grossMinor > 0)) return null;
  const [g] = await db.select().from(fareGuardianDecisions).where(eq(fareGuardianDecisions.tripId, rideId)).limit(1);
  return {
    currency: s.currency,
    grossAmount: fmt(s.grossMinor),
    driverAmount: fmt(s.driverMinor),
    driverPercent: Math.round((s.driverMinor / s.grossMinor) * 100),
    refundAmount: g && g.refundMinor > 0 ? fmt(g.refundMinor) : null,
    paidWith: await paidWithLabel(rideId, s.paymentMethod),
  };
}

export interface VerifiedTrip {
  rideId: string;
  dropoffAddress: string;
  completedAt: string | null;
  receipt: RideReceipt;
  record: { intact: boolean; steps: number; publicBatch: boolean };
}

export async function getVerifiedTrips(userId: string, limit = 10): Promise<VerifiedTrip[]> {
  const { verifyTripChain } = await import("./tripKernel");
  const rows = await db.select().from(rides)
    .where(and(eq(rides.customerId, userId), eq(rides.status, "completed")))
    .orderBy(desc(rides.completedAt)).limit(limit);
  const out: VerifiedTrip[] = [];
  for (const r of rows) {
    const receipt = await getRideReceipt(r.id);
    if (!receipt) continue;
    const chain = await verifyTripChain(r.id);
    const [entry] = await db.select({ seq: ledgerEntries.seq }).from(ledgerEntries).where(eq(ledgerEntries.rideId, r.id)).limit(1);
    const [leaf] = entry ? await db.select({ b: merkleLeaves.batchNo }).from(merkleLeaves).where(eq(merkleLeaves.ledgerSeq, entry.seq)).limit(1) : [];
    out.push({
      rideId: r.id, dropoffAddress: r.dropoffAddress, completedAt: r.completedAt ? r.completedAt.toISOString() : null, receipt,
      record: { intact: chain.ok && chain.events > 0, steps: chain.events, publicBatch: !!leaf },
    });
  }
  return out;
}
