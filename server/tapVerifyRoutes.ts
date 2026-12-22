/** HTTP layer for Tap to Verify. Rules live in tapVerify.ts. */
import { Router, type Request, type Response } from "express";
import { desc, eq } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";
import { verifyReceipts, verifySessions } from "@shared/schema";
import {
  VerifyError, acceptPulse, activeSessions, closeFinished, coarse, finalizeSession, followRide, fullReceipt,
  liveRidesOf, metres, receiptBody, startSession,
} from "./tapVerify";
import { emailTarget, isRealEmail, maskEmail } from "./tapVerifyEmail";

export const tapVerifyRouter = Router();

const hits = new Map<string, number[]>();
function limit(key: string, max: number, windowMs = 60_000) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(key, arr);
  if (hits.size > 5000) hits.clear();
  if (arr.length > max) throw new VerifyError(429, "slow_down", "Too many requests. Try again in a minute.");
}

async function userOf(req: Request) {
  const h = req.headers.authorization;
  if (!h?.startsWith("Bearer ")) return null;
  const s = await storage.getSession(h.slice(7));
  return s && new Date() <= s.expiresAt ? s : null;
}
async function mustUser(req: Request) {
  const u = await userOf(req);
  if (!u) throw new VerifyError(401, "sign_in", "Sign in to get verified");
  return u;
}

const handle = (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    await fn(req, res);
  } catch (e) {
    if (e instanceof VerifyError) return res.status(e.status).json({ code: e.code, message: e.message });
    console.error("[TapVerify]", e);
    res.status(500).json({ code: "server_error", message: "Verification is not available right now" });
  }
};

/* Phones that stopped sending get their result closed and emailed even if nobody opens the map. */
const sweep = () => void closeFinished().catch((e) => console.error("[TapVerify] sweep", e));
setTimeout(sweep, 30_000).unref();
setInterval(sweep, 5 * 60_000).unref();

/* Road line between two checkpoints (public OSRM), cached; straight line if it cannot answer. */
type LL = [number, number];
const roads = new Map<string, LL[]>();
async function roadPath(a: LL, b: LL): Promise<LL[]> {
  if (metres(a[0], a[1], b[0], b[1]) < 30) return [a, b];
  const key = [...a, ...b].map((n) => n.toFixed(4)).join(",");
  const cached = roads.get(key);
  if (cached) return cached;
  let path: LL[] = [a, b];
  try {
    const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${a[1]},${a[0]};${b[1]},${b[0]}?overview=full&geometries=geojson`, { signal: AbortSignal.timeout(3000) });
    const coords = ((await r.json()) as any)?.routes?.[0]?.geometry?.coordinates as [number, number][] | undefined;
    if (r.ok && coords && coords.length > 1) path = coords.map(([lng, lat]) => [lat, lng]);
  } catch {
    return path; // not cached, so the next read tries again
  }
  if (roads.size > 500) roads.clear();
  roads.set(key, path);
  return path;
}

/* The same screen on its own, for the T Ride and T Driver apps to show full screen. */
tapVerifyRouter.get("/tap-verify-app", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover"><title>Tap to Verify</title><link rel="stylesheet" href="/tap-verify/index.css"></head><body style="margin:0;background:#070b10"><script src="/tap-verify/index.js"></script></body></html>`);
});

tapVerifyRouter.get("/api/verify/ping", (_req, res) => { res.setHeader("Cache-Control", "no-store"); res.status(204).end(); });

tapVerifyRouter.post("/api/verify/sessions", handle(async (req, res) => {
  const auth = await mustUser(req);
  limit(`start:${auth.userId}`, 10);
  const user = await storage.getUser(auth.userId);
  const tz = Number(req.body?.tzOffsetMin);
  const s = await startSession(auth.userId, user?.role ?? "customer", req.body?.publicKey, Date.now(), Number.isInteger(tz) && Math.abs(tz) <= 900 ? tz : null);
  res.json({ sessionId: s.id, publicId: s.publicId, role: s.role, rideLinked: !!s.rideId });
}));

/* No bearer token here: the signature by the session's key is the proof of who is sending,
   so checks saved offline can still be delivered later. */
tapVerifyRouter.post("/api/verify-pulse", handle(async (req, res) => {
  limit(`pulse:${req.ip}`, 200);
  const { payload, signature } = req.body ?? {};
  if (typeof payload !== "string" || typeof signature !== "string" || payload.length > 1000 || signature.length > 200) {
    throw new VerifyError(400, "bad_payload", "payload and signature are required");
  }
  const { session, pulse, duplicate, previous } = await acceptPulse(payload, signature);
  const ride = duplicate ? { linked: !!session.rideId, over: false } : await followRide(session);
  res.json({
    sessionId: session.id, seq: pulse.seq, hash: pulse.hash, verified: pulse.verified, reasons: pulse.reasons, sentLater: pulse.late, duplicate,
    verifiedCount: session.verifiedCount, unverifiedCount: session.unverifiedCount, at: pulse.capturedAt.getTime(),
    ride: { linked: ride.linked, over: ride.over },
    // Road line from the previous checkpoint, only for the person being checked and only when both ends passed.
    path: previous && pulse.verified && !duplicate ? await roadPath([previous.lat, previous.lng], [pulse.lat, pulse.lng]) : null,
  });
}));

tapVerifyRouter.post("/api/verify/sessions/:id/stop", handle(async (req, res) => {
  const auth = await mustUser(req);
  const [s] = await db.select().from(verifySessions).where(eq(verifySessions.id, String(req.params.id)));
  if (!s || s.userId !== auth.userId) throw new VerifyError(404, "no_session", "Session not found");
  const receipt = await finalizeSession(s.id);
  res.json({ proof: receipt ? receiptBody(receipt) : null, checks: s.lastSeq });
}));

/* Where the result goes: the account's email, or one typed here when the account has none. */
async function ownSession(req: Request) {
  const auth = await mustUser(req);
  const [s] = await db.select().from(verifySessions).where(eq(verifySessions.id, String(req.params.id)));
  if (!s || s.userId !== auth.userId) throw new VerifyError(404, "no_session", "Session not found");
  return { s, account: (await storage.getUser(auth.userId))?.email };
}

tapVerifyRouter.get("/api/verify/sessions/:id/email", handle(async (req, res) => {
  const { s, account } = await ownSession(req);
  const to = emailTarget(account, s.notifyEmail);
  res.json({ resultsTo: to ? maskEmail(to) : null, canSet: !isRealEmail(account) });
}));

tapVerifyRouter.post("/api/verify/sessions/:id/email", handle(async (req, res) => {
  const { s, account } = await ownSession(req);
  limit(`email:${s.userId}`, 5);
  if (isRealEmail(account)) throw new VerifyError(400, "has_email", "Results go to your account email");
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  if (email.length > 120 || !isRealEmail(email)) throw new VerifyError(400, "bad_email", "That email address does not look right");
  await db.update(verifySessions).set({ notifyEmail: email }).where(eq(verifySessions.id, s.id));
  res.json({ resultsTo: maskEmail(email), canSet: true });
}));

tapVerifyRouter.get("/api/verify/sessions/:id/receipt", handle(async (req, res) => {
  const auth = await mustUser(req);
  const [s] = await db.select().from(verifySessions).where(eq(verifySessions.id, String(req.params.id)));
  if (!s || s.userId !== auth.userId) throw new VerifyError(404, "no_session", "Session not found");
  res.json(await fullReceipt(s.id));
}));

tapVerifyRouter.get("/api/verify/live", handle(async (req, res) => {
  limit(`live:${req.ip}`, 120);
  await closeFinished();
  const me = await userOf(req);
  // Exact positions only for your own dot and for people on the same live ride as you.
  const myRides = me ? new Set((await liveRidesOf(me.userId)).rows.map((r) => r.id)) : new Set<string>();
  const now = Date.now();
  const nodes = [];
  for (const s of await activeSessions(now)) {
    if (s.lastLat == null || s.lastLng == null) continue;
    const self = !!me && s.userId === me.userId;
    const sameRide = !self && !!s.rideId && myRides.has(s.rideId);
    const exact = self || sameRide;
    if (!exact && !s.lastVerified) continue; // strangers only ever see checked positions
    const last: LL = exact ? [s.lastLat, s.lastLng] : coarse(s.lastLat, s.lastLng);
    const prev: LL | null = s.prevLat == null || s.prevLng == null ? null : exact ? [s.prevLat, s.prevLng] : coarse(s.prevLat, s.prevLng);
    nodes.push({
      id: s.publicId, role: s.role, self, sameRide, exact, verified: !!s.lastVerified, verifiedCount: s.verifiedCount,
      position: last,
      path: prev && sameRide && s.lastVerified ? await roadPath(prev, last) : prev ? [prev, last] : [last],
      ageSec: Math.max(0, Math.round((now - s.lastReceivedAt!.getTime()) / 1000)),
    });
  }
  res.json({ nodes });
}));

tapVerifyRouter.get("/api/verify/feed", handle(async (req, res) => {
  limit(`feed:${req.ip}`, 60);
  await closeFinished();
  const rows = await db.select().from(verifyReceipts).orderBy(desc(verifyReceipts.createdAt)).limit(30);
  res.json({ proofs: rows.map((r) => ({ ...receiptBody(r), leaves: r.leaves, signingKeyId: r.signingKeyId, signature: r.signature })) });
}));
