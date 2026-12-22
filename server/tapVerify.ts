/**
 * Tap to Verify, the rules. A phone signs a small "check" every 2 to 3 minutes with a key
 * made in the browser for that session. The server checks the signature, the order and whether
 * the movement makes sense, then seals a finished session into a Merkle root.
 *
 * What this proves: one browser key signed this GPS and motion data, in this order, and it has
 * not been changed since. What it does not prove: that the location is real. A determined person
 * can write their own client and feed it invented readings.
 */
import { createHash, createPublicKey, randomBytes, verify } from "crypto";
import { z } from "zod";
import { and, asc, desc, eq, inArray, isNotNull, lt, ne, or, sql } from "drizzle-orm";
import { db } from "./db";
import { drivers, rides, verifyPulses, verifyReceipts, verifySessions } from "@shared/schema";
import { buildMerkle } from "./merkleBatches";
import { getActiveSigner, sha3Hex } from "./pqcSigner";
import { sendResults, type EndReason } from "./tapVerifyEmail";

export const GENESIS = "0".repeat(64);
export const MIN_GAP_MS = 60_000;
export const SPEED_LIMIT_KMH = 15;
export const STILL_VARIANCE = 0.015; // (m/s2)^2: a phone lying on a table is well under this
export const JUMP_LIMIT_KMH = 220;
export const MAX_ACCURACY_M = 500;
export const PUBLIC_CELL_DEG = 0.006; // cell centre is always within 500 m of the true point
export const ON_MAP_MS = 7 * 60_000;
export const IDLE_CLOSE_MS = 30 * 60_000; // silent this long = the phone stopped checking
const LATE_MS = 10 * 60_000;
const MAX_PULSES = 1000;
const LIVE_RIDE = ["accepted", "arriving", "started", "in_progress"] as const;

export class VerifyError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

export type Session = typeof verifySessions.$inferSelect;

const num = z.number().finite();
export const payloadSchema = z.object({
  v: z.literal(1),
  sessionId: z.string().min(1).max(64),
  seq: z.number().int().min(1),
  prevHash: z.string().regex(/^[0-9a-f]{64}$/),
  ts: z.number().int(),
  lat: num.min(-90).max(90),
  lng: num.min(-180).max(180),
  speedKmh: num.min(0).nullable(),
  heading: num.min(0).max(360).nullable(),
  accuracyM: num.min(0).nullable(),
  accelVar: num.min(0).nullable(), // last 10 seconds
  accelPeak: num.min(0).nullable(), // most motion in any 10 seconds since the last check
  latencyMs: num.min(0).nullable(),
}).strict();
export type Payload = z.infer<typeof payloadSchema>;

export const pulseHash = (payload: string, signature: string) =>
  createHash("sha256").update(`${payload}.${signature}`).digest("hex");

export function importPublicKey(jwk: unknown) {
  const k = jwk as { kty?: string; crv?: string; x?: string; y?: string };
  if (k?.kty !== "EC" || k.crv !== "P-256" || typeof k.x !== "string" || typeof k.y !== "string") {
    throw new VerifyError(400, "bad_key", "Expected an ECDSA P-256 public key");
  }
  try {
    return createPublicKey({ key: { kty: "EC", crv: "P-256", x: k.x, y: k.y }, format: "jwk" });
  } catch {
    throw new VerifyError(400, "bad_key", "That public key is not valid");
  }
}

export function signatureOk(jwk: unknown, payload: string, signatureB64: string): boolean {
  try {
    return verify("sha256", Buffer.from(payload, "utf8"), { key: importPublicKey(jwk), dsaEncoding: "ieee-p1363" }, Buffer.from(signatureB64, "base64"));
  } catch {
    return false;
  }
}

export function metres(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const r = Math.PI / 180;
  const h = Math.sin(((bLat - aLat) * r) / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(((bLng - aLng) * r) / 2) ** 2;
  return 12_742_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The only position strangers get: the centre of a fixed grid cell, never the point itself. */
export function coarse(lat: number, lng: number): [number, number] {
  const cLat = (Math.floor(lat / PUBLIC_CELL_DEG) + 0.5) * PUBLIC_CELL_DEG;
  const lngStep = PUBLIC_CELL_DEG / Math.max(0.2, Math.cos((cLat * Math.PI) / 180));
  const cLng = (Math.floor(lng / lngStep) + 0.5) * lngStep;
  return [+cLat.toFixed(5), +cLng.toFixed(5)];
}

export interface Previous { ts: number; lat: number; lng: number; accuracyM: number | null }

export function assess(prev: Previous | null, p: Payload, ctx: { startedAt: number; lastHash: string; now: number }) {
  const reasons: string[] = [];
  if (p.prevHash !== ctx.lastHash) reasons.push("broken_chain");
  if (p.ts > ctx.now + 120_000 || p.ts < ctx.startedAt - 60_000) reasons.push("clock_wrong");
  if (p.accuracyM == null || p.accuracyM > MAX_ACCURACY_M) reasons.push("weak_gps");
  if (p.accelVar == null || p.accelPeak == null) reasons.push("no_motion_sensor");

  let impliedKmh = 0;
  if (prev && p.ts > prev.ts) {
    const moved = Math.max(0, metres(prev.lat, prev.lng, p.lat, p.lng) - (prev.accuracyM ?? 0) - (p.accuracyM ?? 0));
    impliedKmh = (moved / (p.ts - prev.ts)) * 3600;
  }
  if (impliedKmh > JUMP_LIMIT_KMH || (p.speedKmh ?? 0) > 300) reasons.push("impossible_jump");
  // GPS says driving now but the phone is still, or the position travelled while the phone never moved.
  const stillNow = p.accelVar != null && p.accelVar < STILL_VARIANCE;
  const stillAllAlong = p.accelPeak != null && p.accelPeak < STILL_VARIANCE;
  if (((p.speedKmh ?? 0) > SPEED_LIMIT_KMH && stillNow) || (impliedKmh > SPEED_LIMIT_KMH && stillAllAlong)) {
    reasons.push("moving_without_vibration");
  }
  return { verified: reasons.length === 0, reasons, late: ctx.now - p.ts > LATE_MS, impliedKmh };
}

/* ---------- live rides ---------- */
async function driverId(userId: string): Promise<string | null> {
  const [d] = await db.select({ id: drivers.id }).from(drivers).where(eq(drivers.userId, userId)).limit(1);
  return d?.id ?? null;
}

export async function liveRidesOf(userId: string) {
  const d = await driverId(userId);
  const mine = d ? or(eq(rides.customerId, userId), eq(rides.driverId, d)) : eq(rides.customerId, userId);
  const rows = await db.select({ id: rides.id, customerId: rides.customerId }).from(rides)
    .where(and(mine, inArray(rides.status, [...LIVE_RIDE]))).orderBy(desc(rides.createdAt)).limit(5);
  return { rows, driverId: d };
}

/* ---------- sessions and pulses ---------- */
export async function startSession(userId: string, userRole: string, publicKey: unknown, now = Date.now(), tzOffsetMin: number | null = null) {
  importPublicKey(publicKey);
  const open = await db.select().from(verifySessions).where(and(eq(verifySessions.userId, userId), eq(verifySessions.status, "active")));
  for (const s of open) await finalizeSession(s.id, now, "replaced");

  const live = await liveRidesOf(userId);
  const ride = live.rows[0];
  const role = ride ? (ride.customerId === userId ? "rider" : "driver") : userRole === "driver" ? "driver" : "rider";
  const [s] = await db.insert(verifySessions).values({
    userId, role, rideId: ride?.id ?? null, publicKey: publicKey as object, publicId: randomBytes(8).toString("hex"),
    lastHash: GENESIS, startedAt: new Date(now), tzOffsetMin,
    // An address typed for an earlier session is kept, so it is asked only once.
    notifyEmail: (await db.select({ e: verifySessions.notifyEmail }).from(verifySessions)
      .where(and(eq(verifySessions.userId, userId), isNotNull(verifySessions.notifyEmail)))
      .orderBy(desc(verifySessions.startedAt)).limit(1))[0]?.e ?? null,
  }).returning();
  return s;
}

export async function acceptPulse(payload: string, signature: string, now = Date.now()) {
  let p: Payload;
  try { p = payloadSchema.parse(JSON.parse(payload)); } catch { throw new VerifyError(400, "bad_payload", "That check is not in the expected form"); }

  return db.transaction(async (tx) => {
    const [s] = await tx.select().from(verifySessions).where(eq(verifySessions.id, p.sessionId)).for("update");
    if (!s) throw new VerifyError(404, "no_session", "That verification session does not exist");
    if (!signatureOk(s.publicKey, payload, signature)) throw new VerifyError(401, "bad_signature", "The signature does not match this session");
    const hash = pulseHash(payload, signature);

    if (p.seq <= s.lastSeq) {
      // The phone re-sends when it did not hear the answer. Same text = same answer, nothing counted twice.
      const [old] = await tx.select().from(verifyPulses).where(and(eq(verifyPulses.sessionId, s.id), eq(verifyPulses.seq, p.seq)));
      // ECDSA signatures differ on every signing, so compare what was signed.
      if (old && old.payload === payload) return { session: s, pulse: old, duplicate: true, previous: null };
      throw new VerifyError(409, "replay", "That check number was already used");
    }
    if (s.status !== "active") throw new VerifyError(409, "session_closed", "This session is already finished");
    if (s.lastSeq >= MAX_PULSES) throw new VerifyError(409, "session_full", "This session is full. Start a new one.");
    if (s.lastCapturedAt && p.ts - s.lastCapturedAt.getTime() < MIN_GAP_MS) throw new VerifyError(400, "too_soon", "Checks must be at least a minute apart");

    const previous: Previous | null = s.lastCapturedAt && s.lastLat != null && s.lastLng != null
      ? { ts: s.lastCapturedAt.getTime(), lat: s.lastLat, lng: s.lastLng, accuracyM: s.lastAccuracyM } : null;
    const result = assess(previous, p, { startedAt: s.startedAt.getTime(), lastHash: s.lastHash, now });

    const [pulse] = await tx.insert(verifyPulses).values({
      sessionId: s.id, seq: p.seq, capturedAt: new Date(p.ts), receivedAt: new Date(now), lat: p.lat, lng: p.lng,
      speedKmh: p.speedKmh, heading: p.heading, accuracyM: p.accuracyM, accelVariance: p.accelVar,
      latencyMs: p.latencyMs == null ? null : Math.round(p.latencyMs), payload, signature, hash,
      verified: result.verified, reasons: result.reasons, late: result.late,
    }).returning();
    const [updated] = await tx.update(verifySessions).set({
      lastSeq: p.seq, lastHash: hash, prevLat: s.lastLat, prevLng: s.lastLng, lastLat: p.lat, lastLng: p.lng,
      lastAccuracyM: p.accuracyM, lastCapturedAt: new Date(p.ts), lastReceivedAt: new Date(now), lastVerified: result.verified,
      verifiedCount: s.verifiedCount + (result.verified ? 1 : 0), unverifiedCount: s.unverifiedCount + (result.verified ? 0 : 1),
    }).where(eq(verifySessions.id, s.id)).returning();
    return { session: updated, pulse, duplicate: false, previous };
  });
}

/** Link a ride that was accepted after the session began, and close the session once its ride is over. */
export async function followRide(s: Session): Promise<{ linked: boolean; over: boolean }> {
  if (s.status !== "active" || !s.userId) return { linked: !!s.rideId, over: false };
  if (!s.rideId) {
    const ride = (await liveRidesOf(s.userId)).rows[0];
    if (!ride) return { linked: false, over: false };
    await db.update(verifySessions).set({ rideId: ride.id, role: ride.customerId === s.userId ? "rider" : "driver" }).where(eq(verifySessions.id, s.id));
    return { linked: true, over: false };
  }
  const [r] = await db.select({ status: rides.status }).from(rides).where(eq(rides.id, s.rideId));
  const over = r?.status === "completed" || r?.status === "cancelled";
  if (over) await finalizeSession(s.id, Date.now(), "ride_over");
  return { linked: true, over };
}

/* ---------- the sealed proof ---------- */
const tenMinutes = (d: Date) => new Date(Math.floor(d.getTime() / 600_000) * 600_000);

function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(",")}}`;
}

export function receiptBody(r: typeof verifyReceipts.$inferSelect) {
  return {
    proofId: r.publicId, role: r.role, rideCompleted: r.rideCompleted, merkleRoot: r.merkleRoot, checks: r.pulseCount,
    checksVerified: r.verifiedCount, startedAt: r.startedAt.toISOString(), endedAt: r.endedAt.toISOString(),
  };
}

/** Close a session and email the result. A proof goes on the public record only when there are two or more checks. */
export async function finalizeSession(sessionId: string, now = Date.now(), reason: EndReason = "stopped") {
  let closedNow = false; // true for the one caller that actually closed it, so one email is sent
  const receipt = await db.transaction(async (tx) => {
    const [s] = await tx.select().from(verifySessions).where(eq(verifySessions.id, sessionId)).for("update");
    if (!s) return null;
    const [have] = await tx.select().from(verifyReceipts).where(eq(verifyReceipts.sessionId, s.id));
    if (have || s.status !== "active") return have ?? null;
    const pulses = await tx.select().from(verifyPulses).where(eq(verifyPulses.sessionId, s.id)).orderBy(asc(verifyPulses.seq));
    await tx.update(verifySessions).set({ status: "completed", endedAt: new Date(now) }).where(eq(verifySessions.id, s.id));
    closedNow = true;
    if (pulses.length < 2) return null;

    let rideCompleted = false;
    if (s.rideId) {
      const [r] = await tx.select({ status: rides.status }).from(rides).where(eq(rides.id, s.rideId));
      rideCompleted = r?.status === "completed";
    }
    const signer = getActiveSigner();
    const leaves = pulses.map((p) => p.hash);
    const values = {
      sessionId: s.id, publicId: s.publicId, role: s.role, rideCompleted, merkleRoot: buildMerkle(leaves).root, leaves,
      pulseCount: pulses.length, verifiedCount: pulses.filter((p) => p.verified).length,
      startedAt: tenMinutes(pulses[0].capturedAt), endedAt: tenMinutes(pulses[pulses.length - 1].capturedAt),
      signingKeyId: signer.keyId, signature: "",
    };
    values.signature = signer.sign(sha3Hex(canonical(receiptBody(values as any))));
    const [receipt] = await tx.insert(verifyReceipts).values(values).returning();
    return receipt;
  });
  // A failed email must never undo or hide the finished session.
  if (closedNow) await sendResults(sessionId, reason, now).catch((e) => console.error("[TapVerify] result email", e));
  return receipt;
}

/** Close sessions whose phone went silent or whose ride has ended. Runs on a timer and when the map or record is read. */
export async function closeFinished(now = Date.now()) {
  const rows = await db.select({ id: verifySessions.id, ride: rides.status }).from(verifySessions)
    .leftJoin(rides, eq(rides.id, verifySessions.rideId))
    .where(and(eq(verifySessions.status, "active"), or(
      inArray(rides.status, ["completed", "cancelled"]),
      lt(sql`coalesce(${verifySessions.lastReceivedAt}, ${verifySessions.startedAt})`, new Date(now - IDLE_CLOSE_MS).toISOString()),
    ))).limit(50);
  for (const r of rows) await finalizeSession(r.id, now, r.ride === "completed" || r.ride === "cancelled" ? "ride_over" : "silent");
}

/** The owner's own copy: every signed check, enough for anyone they give it to to verify. */
export async function fullReceipt(sessionId: string) {
  const [s] = await db.select().from(verifySessions).where(eq(verifySessions.id, sessionId));
  const [r] = await db.select().from(verifyReceipts).where(eq(verifyReceipts.sessionId, sessionId));
  const pulses = await db.select().from(verifyPulses).where(eq(verifyPulses.sessionId, sessionId)).orderBy(asc(verifyPulses.seq));
  if (!s) return null;
  return {
    publicKey: s.publicKey,
    proof: r ? { ...receiptBody(r), signingKeyId: r.signingKeyId, signature: r.signature } : null,
    checks: pulses.map((p) => ({ payload: p.payload, signature: p.signature, hash: p.hash, verified: p.verified, reasons: p.reasons, sentLater: p.late })),
    howToCheck: "Each signature is ECDSA P-256 / SHA-256 over 'payload' with publicKey. hash = SHA-256(payload + '.' + signature). merkleRoot = RFC 6962 tree over the hashes in order.",
  };
}

export async function activeSessions(now = Date.now()) {
  return db.select().from(verifySessions)
    .where(and(eq(verifySessions.status, "active"), sql`${verifySessions.lastReceivedAt} > ${new Date(now - ON_MAP_MS).toISOString()}`, ne(verifySessions.lastSeq, 0)))
    .orderBy(desc(verifySessions.lastReceivedAt)).limit(200);
}
