/**
 * Seat-slicing matching engine (Steps 1-5). Pure: it is given nodes, streams and
 * the seat intervals already booked, and returns ranked options. The database
 * layer (seatSlicing.ts) loads the inputs and re-runs this under a lock before
 * any booking is written, so the engine never trusts a client-side quote.
 */
import { haversineM, projectOnPath, nodeInCorridor, buildPath, type LL, type Path } from "./seatGeo";

// ---- Tunables (documented in replit.md) ------------------------------------
export const MAX_WALK_M = 350;
export const WALK_M = 150; // guardrail walk limit
export const MICRO_RADIUS_M = 1200;
export const CORRIDOR_TOLERANCE_M = 500;
export const HOT_C = 35;
export const WALK_SPEED_MS = 1.3;
export const SCOOTER_SPEED_MS = 4.5;
export const SCOOTER_UNLOCK_SEC = 60;
export const STREET_FACTOR = 1.25; // straight-line to street distance for the feeder legs
export const EARLY_MARGIN_SEC = 30;
export const MAX_EARLY_SEC = 300;
export const DWELL_SEC = 30; // planned stop time; the hard cap is the node's max_dwell_sec (90)
export const RATE_PER_KM_AED = 1.5;
export const MIN_TRUNK_FARE_AED = 5;
export const SCOOTER_FEE_AED = 2; // per scooter leg
export const DETOUR_SPEED_MS = 8.33; // 30 km/h on the access road
export const DETOUR_FACTOR = 1.3;
export const MIN_TRUNK_M = 300;
export const DEFAULT_SPEED_KMH = 40;

export type Weather = "CLEAR" | "RAIN" | "DUST";
export type Gender = "ANY" | "WOMEN_ONLY";
export type Mode = "WALK" | "E_SCOOTER";

export interface IntentInput {
  origin: { lat: number; lng: number };
  destination: { lat: number; lng: number };
  seatsNeeded: number;
  constraints: { genderPreference: Gender; hasLuggage: boolean; maxWalkMeters: number; allowMicromobility: boolean };
  ambient: { tempCelsius: number; weather: Weather };
}

export interface NodeLite {
  id: string; name: string; lat: number; lng: number; h3Cell: string;
  hasScooterDock: boolean; shadedWaiting: boolean; maxDwellSec: number;
  /** Approximate demo bay. Only demo vehicles may use these; real vehicles only use admin-verified bays. */
  simulated?: boolean;
}

/** A seat block already promised on a stream between two positions on its route. */
export interface SeatInterval { fromM: number; toM: number; seatIndexes: number[] }

export interface StreamCtx {
  id: string;
  /** Demo vehicle: matches demo bays only. */
  simulated?: boolean;
  totalSeats: number;
  genderFilter: Gender;
  fleetLicenseVerified: boolean;
  status: string;
  speedMs: number;
  maxDetourBudgetSec: number;
  detourUsedSec: number;
  path: Path;
  corridor: Set<string>;
  progressM: number;
  intervals: SeatInterval[];
}

export function applyGuardrail(c: IntentInput["constraints"], a: IntentInput["ambient"]) {
  const restricted = a.tempCelsius >= HOT_C || a.weather !== "CLEAR" || c.hasLuggage;
  return {
    allowMicromobility: restricted ? false : c.allowMicromobility,
    maxWalkMeters: restricted ? Math.min(c.maxWalkMeters, WALK_M) : c.maxWalkMeters,
    guardrailApplied: restricted,
    reason: restricted
      ? c.hasLuggage ? "luggage" : a.tempCelsius >= HOT_C ? "heat" : "weather"
      : null,
  };
}

export interface FeederLeg { mode: Mode; distanceM: number; etaSec: number; feeAed: number }

function feederFor(distStraightM: number, node: NodeLite, eff: { allowMicromobility: boolean; maxWalkMeters: number }): FeederLeg[] {
  const out: FeederLeg[] = [];
  const street = distStraightM * STREET_FACTOR;
  if (distStraightM <= eff.maxWalkMeters) {
    out.push({ mode: "WALK", distanceM: Math.round(street), etaSec: Math.round(street / WALK_SPEED_MS), feeAed: 0 });
  }
  if (eff.allowMicromobility && node.hasScooterDock && distStraightM <= MICRO_RADIUS_M) {
    out.push({ mode: "E_SCOOTER", distanceM: Math.round(street), etaSec: Math.round(SCOOTER_UNLOCK_SEC + street / SCOOTER_SPEED_MS), feeAed: SCOOTER_FEE_AED });
  }
  return out;
}

export function detourSec(perpM: number): number {
  return Math.round((2 * perpM * DETOUR_FACTOR) / DETOUR_SPEED_MS);
}

/** Stops (existing pickups/drop-offs) strictly between two positions: each adds a planned dwell. */
export function stopsBetween(s: Pick<StreamCtx, "intervals">, fromM: number, toM: number): number {
  let n = 0;
  for (const iv of s.intervals) {
    if (iv.fromM > fromM && iv.fromM < toM) n++;
    if (iv.toM > fromM && iv.toM < toM) n++;
  }
  return n;
}

/** Seconds for the vehicle to reach `alongM` from its current progress (planned dwells included). */
export function secondsToReach(s: StreamCtx, alongM: number): number {
  const dist = Math.max(0, alongM - s.progressM);
  return dist / s.speedMs + stopsBetween(s, s.progressM, alongM) * DWELL_SEC;
}

export function freeSeatIndexes(s: StreamCtx, fromM: number, toM: number, need: number): number[] | null {
  const taken = new Set<number>();
  for (const iv of s.intervals) if (iv.fromM < toM && fromM < iv.toM) iv.seatIndexes.forEach((i) => taken.add(i));
  const free: number[] = [];
  for (let i = 1; i <= s.totalSeats && free.length < need; i++) if (!taken.has(i)) free.push(i);
  return free.length === need ? free : null;
}

/** Distance-weighted average of (seats already booked + this rider's seats) over the trunk. */
export function projectedOccupancy(s: StreamCtx, fromM: number, toM: number, need: number): number {
  const cuts = new Set<number>([fromM, toM]);
  for (const iv of s.intervals) {
    if (iv.fromM > fromM && iv.fromM < toM) cuts.add(iv.fromM);
    if (iv.toM > fromM && iv.toM < toM) cuts.add(iv.toM);
  }
  const xs = [...cuts].sort((a, b) => a - b);
  let acc = 0;
  for (let i = 1; i < xs.length; i++) {
    const mid = (xs[i - 1] + xs[i]) / 2;
    let seats = need;
    for (const iv of s.intervals) if (iv.fromM <= mid && mid < iv.toM) seats += iv.seatIndexes.length;
    acc += seats * (xs[i] - xs[i - 1]);
  }
  return Math.max(1, acc / Math.max(1, toM - fromM));
}

export interface SeatOption {
  streamId: string;
  pickupNode: NodeLite;
  dropoffNode: NodeLite;
  pickupAlongM: number;
  dropoffAlongM: number;
  seatIndexes: number[];
  leg1: FeederLeg & { startCoords: { lat: number; lng: number }; targetNodeId: string };
  leg3: FeederLeg & { startNodeId: string; endCoords: { lat: number; lng: number } };
  tDriverArriveSec: number;
  tRiderArriveSec: number;
  pickupAt: Date;
  dropoffAt: Date;
  riderArriveAt: Date;
  addedDetourSec: number;
  trunkKm: number;
  projectedOccupancy: number;
  fareAed: number;
  doorToDoorSec: number;
  score: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface MatchOutput {
  effective: ReturnType<typeof applyGuardrail>;
  options: SeatOption[]; // [0] = recommended "Smart Relay", up to 2 alternatives follow
  candidatePickupNodes: number;
  candidateDropoffNodes: number;
}

export function matchIntent(intent: IntentInput, nodes: NodeLite[], streams: StreamCtx[], now: Date, opts: { onlyStreamId?: string; excludeStreamIds?: string[]; pair?: { pickupNodeId: string; dropoffNodeId: string } } = {}): MatchOutput {
  // STEP 1: context & weather guardrail
  const eff = applyGuardrail(intent.constraints, intent.ambient);

  // STEP 2: candidate nodes
  const radius = eff.allowMicromobility ? MICRO_RADIUS_M : eff.maxWalkMeters;
  const o: LL = [intent.origin.lat, intent.origin.lng];
  const d: LL = [intent.destination.lat, intent.destination.lng];
  const pickups = nodes.map((n) => ({ n, dist: haversineM(o, [n.lat, n.lng]) })).filter((x) => x.dist <= radius);
  const dropoffs = nodes.map((n) => ({ n, dist: haversineM(d, [n.lat, n.lng]) })).filter((x) => x.dist <= radius);
  const out: MatchOutput = { effective: eff, options: [], candidatePickupNodes: pickups.length, candidateDropoffNodes: dropoffs.length };
  if (!pickups.length || !dropoffs.length) return out;

  const bestPerStream: SeatOption[] = [];
  for (const s of streams) {
    if (opts.onlyStreamId && s.id !== opts.onlyStreamId) continue;
    if (opts.excludeStreamIds?.includes(s.id)) continue;
    // STEP 3: vector & H3 corridor filtering
    if (!s.fleetLicenseVerified || s.status === "COMPLETED") continue;
    if (s.genderFilter !== intent.constraints.genderPreference) continue;
    if (intent.seatsNeeded > s.totalSeats) continue;

    // Real riders are never sent to an approximate demo bay (demo cars may use any bay).
    const sameKind = (n: NodeLite) => !!s.simulated || !n.simulated;
    const pu = pickups
      .filter((x) => sameKind(x.n) && nodeInCorridor(x.n.h3Cell, s.corridor))
      .map((x) => ({ ...x, proj: projectOnPath(s.path, [x.n.lat, x.n.lng]) }))
      .filter((x) => x.proj.distM <= CORRIDOR_TOLERANCE_M && x.proj.alongM >= s.progressM);
    if (!pu.length) continue;
    const dr = dropoffs
      .filter((x) => sameKind(x.n) && nodeInCorridor(x.n.h3Cell, s.corridor))
      .map((x) => ({ ...x, proj: projectOnPath(s.path, [x.n.lat, x.n.lng]) }))
      .filter((x) => x.proj.distM <= CORRIDOR_TOLERANCE_M);
    if (!dr.length) continue;

    let best: SeatOption | null = null;
    for (const p of pu) {
      for (const q of dr) {
        if (p.n.id === q.n.id) continue;
        if (opts.pair && (opts.pair.pickupNodeId !== p.n.id || opts.pair.dropoffNodeId !== q.n.id)) continue;
        if (q.proj.alongM - p.proj.alongM < MIN_TRUNK_M) continue; // pickup_sequence < dropoff_sequence
        const seats = freeSeatIndexes(s, p.proj.alongM, q.proj.alongM, intent.seatsNeeded);
        if (!seats) continue; // seat free at the projected pickup (earlier drop-offs already release theirs)

        // STEP 4: synchronized interception
        const tDriver = secondsToReach(s, p.proj.alongM);
        const feeders1 = feederFor(p.dist, p.n, eff).filter((f) => f.etaSec <= tDriver - EARLY_MARGIN_SEC && tDriver - f.etaSec <= MAX_EARLY_SEC);
        if (!feeders1.length) continue;
        const f1 = feeders1.sort((a, b) => a.feeAed - b.feeAed)[0]; // walking beats a paid scooter when both work
        const feeders3 = feederFor(q.dist, q.n, eff);
        if (!feeders3.length) continue;
        const f3 = feeders3.sort((a, b) => a.feeAed - b.feeAed)[0];

        const added = detourSec(p.proj.distM) + detourSec(q.proj.distM) + 2 * DWELL_SEC;
        if (added > s.maxDetourBudgetSec || s.detourUsedSec + added > s.maxDetourBudgetSec) continue;

        // STEP 5: fare compression (one blended fare, no second flag-fall)
        const trunkM = q.proj.alongM - p.proj.alongM;
        const occ = projectedOccupancy(s, p.proj.alongM, q.proj.alongM, intent.seatsNeeded);
        const trunkKm = trunkM / 1000;
        const base = Math.max(MIN_TRUNK_FARE_AED, (trunkKm * RATE_PER_KM_AED) / occ);
        const fare = round2(base * intent.seatsNeeded + f1.feeAed + f3.feeAed);
        const trunkSec = trunkM / s.speedMs + (stopsBetween(s, p.proj.alongM, q.proj.alongM) + 1) * DWELL_SEC;
        const door = Math.round(tDriver + trunkSec + f3.etaSec);
        const score = round2((door / 60) * 0.6 + fare * 0.4);
        const opt: SeatOption = {
          streamId: s.id,
          pickupNode: p.n, dropoffNode: q.n,
          pickupAlongM: Math.round(p.proj.alongM), dropoffAlongM: Math.round(q.proj.alongM),
          seatIndexes: seats,
          leg1: { ...f1, startCoords: { lat: intent.origin.lat, lng: intent.origin.lng }, targetNodeId: p.n.id },
          leg3: { ...f3, startNodeId: q.n.id, endCoords: { lat: intent.destination.lat, lng: intent.destination.lng } },
          tDriverArriveSec: Math.round(tDriver),
          tRiderArriveSec: f1.etaSec,
          pickupAt: new Date(now.getTime() + tDriver * 1000),
          dropoffAt: new Date(now.getTime() + (tDriver + trunkSec) * 1000),
          riderArriveAt: new Date(now.getTime() + f1.etaSec * 1000),
          addedDetourSec: added,
          trunkKm: round2(trunkKm),
          projectedOccupancy: round2(occ),
          fareAed: fare,
          doorToDoorSec: door,
          score,
        };
        if (!best || opt.score < best.score) best = opt;
      }
    }
    if (best) bestPerStream.push(best);
  }
  out.options = bestPerStream.sort((a, b) => a.score - b.score).slice(0, 3);
  return out;
}

export { buildPath };
