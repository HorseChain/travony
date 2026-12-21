/**
 * GMP-1 trip kernel.
 *
 * Every ride gets an append-only, hash-chained, signed list of trip states
 * written ALONGSIDE the existing ride status (rides.status is never changed
 * by this file). Each event stores: trip id, hash of the previous event,
 * new state, UTC time, actor DID and an Ed25519 signature. The chain rule is
 *   H_n = sha256(canonical event n, which includes H_{n-1})
 * so changing, deleting or skipping an event is detected by verifyTripChain().
 *
 * How the states are written: the existing code paths still change
 * rides.status exactly as before. syncTripState(rideId) reads the ride, works
 * out which trip state it is in and appends the missing events (states that
 * were skipped are written with inferred:true) under a per-trip lock. It is
 * called right after ride writes and by a periodic reconciler, so the trip
 * history catches up within seconds. It is NOT the same database transaction
 * as the ride status change.
 *
 * Compliance: a trip cannot reach MATCHED unless a signed compliance
 * attestation exists for that trip and driver. Zones with no enforced ruleset
 * get a signature from the default adapter, so current dispatch is unchanged.
 */
import { Router, type Request, type Response } from "express";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "./db";
import {
  rides, rideSettlements, ledgerEntries, tripEvents, tripRejectedTransitions, complianceAttestations,
} from "@shared/schema";
import { canonicalJson, signCanonicalString, verifyPlatformSignature, sha256Hex, ZERO_HASH, did, requireAdminSession } from "./gmpCommon";

// ---------------------------------------------------------------------------
// States and the transition table
// ---------------------------------------------------------------------------

export const TRIP_STATES = [
  "INTENT_CREATED",
  "COMPLIANCE_VERIFIED",
  "QUOTED_LOCKED",
  "ESCROW_FUNDED",
  "MATCHED",
  "DRIVER_ARRIVED",
  "IN_TRANSIT",
  "COMPLETED_UNVERIFIED",
  "SETTLED_FINAL",
  "DISPUTED_ARBITRATION",
  "CANCELLED_PENALTY_APPLIED",
] as const;
export type TripState = (typeof TRIP_STATES)[number];

/** The straight-line happy path. */
export const MAIN_PATH: TripState[] = [
  "INTENT_CREATED", "COMPLIANCE_VERIFIED", "QUOTED_LOCKED", "ESCROW_FUNDED", "MATCHED",
  "DRIVER_ARRIVED", "IN_TRANSIT", "COMPLETED_UNVERIFIED", "SETTLED_FINAL",
];

const CANCEL = "CANCELLED_PENALTY_APPLIED" as const;

/**
 * Allowed transitions. Documented deviations from the plain happy path:
 *  - MATCHED / DRIVER_ARRIVED -> ESCROW_FUNDED: the existing re-match flow puts a ride back to pending.
 *  - SETTLED_FINAL -> DISPUTED_ARBITRATION: this platform settles right after completion, so a dispute
 *    normally arrives after settlement. COMPLETED_UNVERIFIED -> DISPUTED_ARBITRATION is also allowed.
 *  - DISPUTED_ARBITRATION -> SETTLED_FINAL: the resolution.
 *  - Cancellation is allowed from every state before COMPLETED_UNVERIFIED.
 */
export const TRANSITIONS: Record<TripState, TripState[]> = {
  INTENT_CREATED: ["COMPLIANCE_VERIFIED", CANCEL],
  COMPLIANCE_VERIFIED: ["QUOTED_LOCKED", CANCEL],
  QUOTED_LOCKED: ["ESCROW_FUNDED", CANCEL],
  ESCROW_FUNDED: ["MATCHED", CANCEL],
  MATCHED: ["DRIVER_ARRIVED", "ESCROW_FUNDED", CANCEL],
  DRIVER_ARRIVED: ["IN_TRANSIT", "ESCROW_FUNDED", CANCEL],
  IN_TRANSIT: ["COMPLETED_UNVERIFIED", CANCEL],
  COMPLETED_UNVERIFIED: ["SETTLED_FINAL", "DISPUTED_ARBITRATION"],
  SETTLED_FINAL: ["DISPUTED_ARBITRATION"],
  DISPUTED_ARBITRATION: ["SETTLED_FINAL"],
  CANCELLED_PENALTY_APPLIED: [],
};

export function isAllowedTransition(from: TripState | null, to: TripState): boolean {
  if (from === null) return to === "INTENT_CREATED";
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export class TripTransitionError extends Error {
  constructor(public from: TripState | null, public to: TripState, message: string) { super(message); }
}

// ---------------------------------------------------------------------------
// Event hashing (pure)
// ---------------------------------------------------------------------------

export interface TripEventCore {
  trip_id: string;
  seq: number;
  prev_state: TripState | null;
  new_state: TripState;
  prev_state_hash: string;
  timestamp_utc: string;
  actor_did: string;
  payload: Record<string, any>;
}

export function canonicalEvent(core: TripEventCore): string {
  return canonicalJson(core);
}
export function hashEvent(core: TripEventCore): string {
  return sha256Hex(canonicalEvent(core));
}

// ---------------------------------------------------------------------------
// Append (validated, locked)
// ---------------------------------------------------------------------------

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const tripLockSql = (tripId: string) => sql`SELECT pg_advisory_xact_lock(hashtext(${`trip-kernel:${tripId}`}))`;

async function logRejection(tripId: string, from: TripState | null, to: TripState, reason: string) {
  try {
    await db.insert(tripRejectedTransitions).values({ tripId, fromState: from, toState: to, reason: reason.slice(0, 500) });
  } catch (e: any) {
    console.error("[TripKernel] could not log rejected transition:", e?.message || e);
  }
}

export interface AppendInput {
  tripId: string;
  newState: TripState;
  actorDid: string;
  payload?: Record<string, any>;
  at?: Date;
}

export type TripEventListener = (ev: { tripId: string; seq: number; prevState: TripState | null; newState: TripState; at: Date; payload: Record<string, any> }) => void;
const listeners: TripEventListener[] = [];
export function onTripEvent(fn: TripEventListener) { listeners.push(fn); }

async function lastEvent(tx: Tx | typeof db, tripId: string) {
  const [last] = await tx.select().from(tripEvents).where(eq(tripEvents.tripId, tripId)).orderBy(desc(tripEvents.seq)).limit(1);
  return last ?? null;
}

/** Latest attestation for the trip + driver, or null. */
async function findAttestation(tx: Tx | typeof db, tripId: string, driverId: string | null) {
  const [a] = await tx.select().from(complianceAttestations)
    .where(and(eq(complianceAttestations.tripId, tripId), driverId ? eq(complianceAttestations.driverId, driverId) : isNull(complianceAttestations.driverId)))
    .limit(1);
  return a ?? null;
}

/**
 * Append one event. Throws TripTransitionError (and logs the rejection) when the
 * transition is not in the table, or when MATCHED has no valid compliance signature.
 */
export async function appendTripEvent(input: AppendInput): Promise<{ seq: number; hash: string; newState: TripState }> {
  const out = await db.transaction(async (tx) => {
    await tx.execute(tripLockSql(input.tripId));
    const last = await lastEvent(tx, input.tripId);
    const from = (last?.newState as TripState | undefined) ?? null;
    if (!isAllowedTransition(from, input.newState)) {
      throw new TripTransitionError(from, input.newState, `Transition ${from ?? "(none)"} -> ${input.newState} is not allowed`);
    }
    const payload = { ...(input.payload || {}) };
    if (input.newState === "MATCHED") {
      const driverId = String(payload.driver_id || "");
      if (!driverId) throw new TripTransitionError(from, input.newState, "MATCHED needs the matched driver id");
      const att = await findAttestation(tx, input.tripId, driverId);
      if (!att) throw new TripTransitionError(from, input.newState, "MATCHED needs a signed compliance attestation for this driver; none exists");
      if (att.result !== "pass") throw new TripTransitionError(from, input.newState, `Compliance attestation failed: ${JSON.stringify(att.reasons)}`);
      if (!verifyPlatformSignature(att.canonical, att.signature)) throw new TripTransitionError(from, input.newState, "Compliance attestation signature is invalid");
      payload.compliance_attestation_id = att.id;
      payload.compliance_signature = att.signature;
    }
    const seq = (last?.seq ?? 0) + 1;
    let at = input.at ?? new Date();
    if (last && at < last.timestampUtc) at = last.timestampUtc; // keep time non-decreasing
    const core: TripEventCore = {
      trip_id: input.tripId, seq, prev_state: from, new_state: input.newState,
      prev_state_hash: last?.eventHash ?? ZERO_HASH, timestamp_utc: at.toISOString(), actor_did: input.actorDid, payload,
    };
    const canonical = canonicalEvent(core);
    const eventHash = sha256Hex(canonical);
    await tx.insert(tripEvents).values({
      tripId: input.tripId, seq, prevState: from, newState: input.newState, prevStateHash: core.prev_state_hash,
      eventHash, timestampUtc: at, actorDid: input.actorDid, payload, canonical, signature: signCanonicalString(eventHash),
    });
    return { seq, hash: eventHash, newState: input.newState, from, at, payload };
  }).catch(async (err) => {
    if (err instanceof TripTransitionError) await logRejection(input.tripId, err.from, err.to, err.message);
    throw err;
  });
  for (const l of listeners) {
    try { l({ tripId: input.tripId, seq: out.seq, prevState: out.from, newState: out.newState, at: out.at, payload: out.payload }); } catch { /* listener errors never block the chain */ }
  }
  return { seq: out.seq, hash: out.hash, newState: out.newState };
}

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

export interface ChainVerdict {
  ok: boolean;
  trip_id: string;
  events: number;
  head_hash: string | null;
  head_state: TripState | null;
  errors: string[];
}

export async function verifyTripChain(tripId: string): Promise<ChainVerdict> {
  const rows = await db.select().from(tripEvents).where(eq(tripEvents.tripId, tripId)).orderBy(asc(tripEvents.seq));
  const errors: string[] = [];
  let prevHash = ZERO_HASH;
  let prevState: TripState | null = null;
  let expectSeq = 1;
  for (const r of rows) {
    if (r.seq !== expectSeq) errors.push(`event ${expectSeq} is missing (found seq ${r.seq})`);
    expectSeq = r.seq + 1;
    if (r.prevStateHash !== prevHash) errors.push(`event ${r.seq}: prev_state_hash does not match the previous event`);
    const recomputed = sha256Hex(r.canonical);
    if (recomputed !== r.eventHash) errors.push(`event ${r.seq}: stored hash does not match its content`);
    let core: TripEventCore | null = null;
    try { core = JSON.parse(r.canonical); } catch { errors.push(`event ${r.seq}: content unreadable`); }
    if (core) {
      if (core.trip_id !== r.tripId || core.seq !== r.seq || core.new_state !== r.newState || core.prev_state_hash !== r.prevStateHash
        || core.actor_did !== r.actorDid || core.timestamp_utc !== r.timestampUtc.toISOString() || (core.prev_state ?? null) !== (r.prevState ?? null)
        || canonicalJson(core.payload) !== canonicalJson(r.payload)) {
        errors.push(`event ${r.seq}: columns differ from the signed content`);
      }
    }
    if (!verifyPlatformSignature(r.eventHash, r.signature)) errors.push(`event ${r.seq}: signature is invalid`);
    if (!isAllowedTransition(prevState, r.newState as TripState) || (r.prevState ?? null) !== prevState) {
      errors.push(`event ${r.seq}: ${prevState ?? "(none)"} -> ${r.newState} is not an allowed transition`);
    }
    if (r.newState === "MATCHED") {
      const p: any = r.payload;
      const [att] = p?.compliance_attestation_id
        ? await db.select().from(complianceAttestations).where(eq(complianceAttestations.id, p.compliance_attestation_id)).limit(1)
        : [];
      if (!att || att.result !== "pass" || !verifyPlatformSignature(att.canonical, att.signature)) {
        errors.push(`event ${r.seq}: MATCHED has no valid compliance signature`);
      }
    }
    prevHash = r.eventHash;
    prevState = r.newState as TripState;
  }
  const last = rows[rows.length - 1];
  return { ok: errors.length === 0, trip_id: tripId, events: rows.length, head_hash: last?.eventHash ?? null, head_state: (last?.newState as TripState) ?? null, errors };
}

// ---------------------------------------------------------------------------
// Compliance attestations (default adapter + pluggable zone adapter)
// ---------------------------------------------------------------------------

export interface ComplianceOutcome {
  adapter: "default" | "zone";
  result: "pass" | "fail";
  zoneId: string | null;
  inputs: Record<string, any>;
  reasons: string[];
}

export function defaultComplianceOutcome(ride: { regionCode?: string | null }): ComplianceOutcome {
  return {
    adapter: "default", result: "pass", zoneId: null,
    inputs: { region: ride.regionCode ?? null },
    reasons: ["No enforced zone ruleset applies to this trip, so the default adapter signs it."],
  };
}

/** Zone rules decide first; when no enforced zone covers the pickup the default adapter signs. */
export async function evaluateCompliance(ride: any, driverId: string | null): Promise<ComplianceOutcome> {
  const zone = await import("./zoneCompliance");
  const outcome = await zone.evaluateZoneCompliance(ride, driverId);
  return outcome ?? defaultComplianceOutcome(ride);
}

/**
 * Signed compliance result for a trip (+ driver), stored once. With retryFailed, a stored FAIL is
 * evaluated again (a driver may have added a permit since) and replaced by the new signed result.
 */
export async function ensureAttestation(ride: any, driverId: string | null, opts: { retryFailed?: boolean } = {}) {
  const existing = await findAttestation(db, ride.id, driverId);
  if (existing && !(opts.retryFailed && existing.result === "fail")) return existing;
  const outcome = await evaluateCompliance(ride, driverId); // may call the insurer — kept outside any lock
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`trip-att:${ride.id}:${driverId ?? ""}`}))`);
    const again = await findAttestation(tx, ride.id, driverId);
    if (again && !(opts.retryFailed && again.result === "fail")) return again;
    const issuedAt = new Date().toISOString();
    const canonical = canonicalJson({
      trip_id: ride.id, driver_id: driverId, zone_id: outcome.zoneId, adapter: outcome.adapter, result: outcome.result,
      inputs: outcome.inputs, reasons: outcome.reasons, issued_at: issuedAt,
    });
    if (again) {
      const [upd] = await tx.update(complianceAttestations).set({
        zoneId: outcome.zoneId, adapter: outcome.adapter, result: outcome.result, inputs: outcome.inputs, reasons: outcome.reasons,
        canonical, signature: signCanonicalString(canonical), createdAt: new Date(),
      }).where(eq(complianceAttestations.id, again.id)).returning();
      return upd;
    }
    const [row] = await tx.insert(complianceAttestations).values({
      tripId: ride.id, driverId, zoneId: outcome.zoneId, adapter: outcome.adapter, result: outcome.result,
      inputs: outcome.inputs, reasons: outcome.reasons, canonical, signature: signCanonicalString(canonical),
    }).returning();
    return row;
  });
}

// ---------------------------------------------------------------------------
// Sync from the ride row
// ---------------------------------------------------------------------------

export function deriveTarget(ride: { status: string; driverId: string | null }, settled: boolean): TripState {
  switch (ride.status) {
    case "cancelled": return CANCEL;
    case "completed": return settled ? "SETTLED_FINAL" : "COMPLETED_UNVERIFIED";
    case "started":
    case "in_progress": return "IN_TRANSIT";
    case "arriving": return ride.driverId ? "DRIVER_ARRIVED" : "ESCROW_FUNDED";
    case "accepted": return ride.driverId ? "MATCHED" : "ESCROW_FUNDED";
    default: return "ESCROW_FUNDED";
  }
}

/** The states to append, in order, to get from `current` to `target`. Empty = nothing to do or no legal path. */
export function planPath(current: TripState | null, target: TripState): TripState[] {
  if (current === target) return [];
  if (current === CANCEL) return [];
  if (current === "DISPUTED_ARBITRATION") return []; // only arbitration resolves this
  if (target === CANCEL) {
    const i = current ? MAIN_PATH.indexOf(current) : -1;
    if (current && (i < 0 || i >= MAIN_PATH.indexOf("COMPLETED_UNVERIFIED"))) return [];
    return current ? [CANCEL] : ["INTENT_CREATED", CANCEL];
  }
  const ci = current ? MAIN_PATH.indexOf(current) : -1;
  const ti = MAIN_PATH.indexOf(target);
  if (ti < 0) return [];
  if (ti > ci) return MAIN_PATH.slice(ci + 1, ti + 1);
  // moving backwards is only legal as a re-match
  if (target === "ESCROW_FUNDED" && (current === "MATCHED" || current === "DRIVER_ARRIVED")) return ["ESCROW_FUNDED"];
  return [];
}

function stateTime(state: TripState, ride: any, settledAt?: Date | null): Date {
  const now = new Date();
  switch (state) {
    case "INTENT_CREATED": case "COMPLIANCE_VERIFIED": case "QUOTED_LOCKED": case "ESCROW_FUNDED":
      return ride.createdAt ? new Date(ride.createdAt) : now;
    case "MATCHED": return ride.acceptedAt ? new Date(ride.acceptedAt) : now;
    case "IN_TRANSIT": return ride.startedAt ? new Date(ride.startedAt) : now;
    case "COMPLETED_UNVERIFIED": return ride.completedAt ? new Date(ride.completedAt) : now;
    case "SETTLED_FINAL": return settledAt ?? now;
    case CANCEL: return ride.cancelledAt ? new Date(ride.cancelledAt) : now;
    default: return now;
  }
}

function toMinorLoose(v: any): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

export interface SyncResult { appended: number; state: TripState | null; blocked?: string }

export async function syncTripState(rideId: string): Promise<SyncResult> {
  const [ride] = await db.select().from(rides).where(eq(rides.id, rideId)).limit(1);
  if (!ride) return { appended: 0, state: null, blocked: "ride_not_found" };
  const [settlement] = await db.select().from(rideSettlements).where(eq(rideSettlements.rideId, rideId)).limit(1);
  const target = deriveTarget({ status: ride.status, driverId: ride.driverId }, !!settlement);
  const last = await lastEvent(db, rideId);
  const current = (last?.newState as TripState | undefined) ?? null;
  const path = planPath(current, target);
  if (!path.length) return { appended: 0, state: current };

  const riderDid = did.rider(ride.customerId);
  let appended = 0;
  for (let i = 0; i < path.length; i++) {
    const state = path[i];
    const isFinal = i === path.length - 1;
    const inferred = !isFinal;
    try {
      let actor = did.platform();
      const payload: Record<string, any> = {};
      if (inferred) payload.inferred = true;
      switch (state) {
        case "INTENT_CREATED":
          actor = riderDid; payload.region = ride.regionCode ?? null; payload.channel = (ride as any).bookingChannel ?? null;
          break;
        case "COMPLIANCE_VERIFIED": {
          const att = await ensureAttestation(ride, null);
          if (att.result !== "pass") throw new TripTransitionError(current, state, `Trip-level compliance failed: ${JSON.stringify(att.reasons)}`);
          payload.compliance_attestation_id = att.id;
          break;
        }
        case "QUOTED_LOCKED":
          payload.fare_minor = toMinorLoose(ride.estimatedFare); payload.currency = ride.currency; break;
        case "ESCROW_FUNDED": {
          const pm = String((ride as any).paymentMethod || "cash");
          payload.payment_method = pm;
          payload.escrow = pm === "cash" ? "not_applicable" : "deferred_charged_at_settlement";
          if (current === "MATCHED" || current === "DRIVER_ARRIVED") payload.reason = "rematch";
          break;
        }
        case "MATCHED": {
          if (!ride.driverId) throw new TripTransitionError(current, state, "ride has no driver");
          const att = await ensureAttestation(ride, ride.driverId);
          if (att.result !== "pass") throw new TripTransitionError(current, state, `Driver-level compliance failed: ${JSON.stringify(att.reasons)}`);
          actor = did.driver(ride.driverId); payload.driver_id = ride.driverId;
          break;
        }
        case "DRIVER_ARRIVED": case "IN_TRANSIT":
          if (ride.driverId) { actor = did.driver(ride.driverId); payload.driver_id = ride.driverId; }
          break;
        case "COMPLETED_UNVERIFIED":
          if (ride.driverId) actor = did.driver(ride.driverId);
          payload.fare_minor = toMinorLoose(ride.actualFare ?? ride.estimatedFare); payload.currency = ride.currency;
          break;
        case "SETTLED_FINAL": {
          if (settlement) {
            payload.gross_minor = settlement.grossMinor; payload.driver_minor = settlement.driverMinor;
            payload.partner_minor = settlement.partnerMinor; payload.platform_minor = settlement.platformMinor; payload.channel = settlement.channel;
            const [le] = await db.select({ seq: ledgerEntries.seq, hash: ledgerEntries.hash }).from(ledgerEntries).where(eq(ledgerEntries.rideId, rideId)).limit(1);
            if (le) { payload.ledger_seq = le.seq; payload.ledger_hash = le.hash; }
          }
          break;
        }
        case CANCEL:
          actor = (ride as any).cancelledBy === "driver" && ride.driverId ? did.driver(ride.driverId) : riderDid;
          payload.penalty_minor = 0; payload.penalty_policy = "none_defined";
          payload.reason = ride.cancellationReason ?? null;
          break;
      }
      await appendTripEvent({ tripId: rideId, newState: state, actorDid: actor, payload, at: stateTime(state, ride, settlement?.settledAt) });
      appended++;
    } catch (err: any) {
      if (err instanceof TripTransitionError) {
        if (!err.message.includes("is not allowed")) await logRejection(rideId, err.from, err.to, err.message);
        return { appended, state: (await lastEvent(db, rideId))?.newState as TripState ?? null, blocked: err.message };
      }
      throw err;
    }
  }
  return { appended, state: target };
}

/** Fire-and-forget wrapper for the places that write ride rows. Never throws. */
export function syncTripStateSoon(rideId: string | undefined | null): void {
  if (!rideId) return;
  setImmediate(() => syncTripState(rideId).catch((e) => console.error("[TripKernel] sync failed:", e?.message || e)));
}

let reconciling = false;
/** Catch-up pass over recently changed rides. */
export async function reconcileTripStates(): Promise<number> {
  if (reconciling) return 0;
  reconciling = true;
  let n = 0;
  try {
    const rows = await db.execute(sql`
      SELECT r.id FROM rides r
      WHERE r.updated_at > now() - interval '10 minutes' OR r.created_at > now() - interval '10 minutes'
      ORDER BY r.updated_at DESC LIMIT 300`);
    for (const row of rows.rows as any[]) {
      const res = await syncTripState(row.id).catch(() => null);
      if (res?.appended) n += res.appended;
    }
  } finally { reconciling = false; }
  return n;
}

let started = false;
export function startTripKernel(): void {
  if (started) return;
  started = true;
  setInterval(() => reconcileTripStates().catch((e) => console.error("[TripKernel] reconcile failed:", e?.message || e)), 20_000).unref?.();
}

// ---------------------------------------------------------------------------
// Admin endpoints
// ---------------------------------------------------------------------------

export const tripKernelRouter = Router();

tripKernelRouter.get("/api/admin/trips/:id/chain", requireAdminSession, async (req: Request, res: Response) => {
  try {
    const verdict = await verifyTripChain(req.params.id);
    const events = await db.select().from(tripEvents).where(eq(tripEvents.tripId, req.params.id)).orderBy(asc(tripEvents.seq));
    const rejected = await db.select().from(tripRejectedTransitions).where(eq(tripRejectedTransitions.tripId, req.params.id)).orderBy(desc(tripRejectedTransitions.createdAt)).limit(50);
    res.json({
      verdict,
      events: events.map((e) => ({ seq: e.seq, prev_state: e.prevState, new_state: e.newState, prev_state_hash: e.prevStateHash, event_hash: e.eventHash, timestamp_utc: e.timestampUtc.toISOString(), actor_did: e.actorDid, payload: e.payload, signature: e.signature })),
      rejected_transitions: rejected,
    });
  } catch (e: any) {
    res.status(500).json({ message: e?.message || "Could not verify the trip chain" });
  }
});

/** Re-run the sync for one trip (idempotent). */
tripKernelRouter.post("/api/admin/trips/:id/sync", requireAdminSession, async (req: Request, res: Response) => {
  try { res.json(await syncTripState(req.params.id)); }
  catch (e: any) { res.status(500).json({ message: e?.message || "Sync failed" }); }
});
