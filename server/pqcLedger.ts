/**
 * Post-quantum ledger endpoints.
 *
 *   GET  /.well-known/travony-pqc-keys.json  every active + historical ML-DSA-65 public key
 *   GET  /api/pqc-ledger                     public, redacted feed of signed entries (no ride ids)
 *   POST /api/pqc-ledger/verify              verify a receipt: hash, signature, key, chain position
 *   GET  /api/rides/:id/pqc-receipt          the full signed receipt, for that ride's rider/driver only
 *
 * The public feed never includes ride ids, names, contacts or coordinates.
 * Anyone holding a receipt (which includes the ride id) can verify it in full.
 */
import { Router } from "express";
import { desc, eq, gt, lt } from "drizzle-orm";
import { db } from "./db";
import { ledgerEntries, rides, drivers } from "@shared/schema";
import { storage } from "./storage";
import { canonicalJson, PLATFORM_PUBLIC_KEY_PEM } from "./agentGateway";
import { PQC_ALGORITHM, listPqcKeys, sha3Hex, verifyWithRegistry, pqcReady } from "./pqcSigner";
import { GENESIS_HASH, LEDGER_SCHEMA } from "./settlement";

export const pqcLedgerRouter = Router();

const ROUND_MS = 10 * 60 * 1000;

const VERIFY_SPEC = {
  hash: "SHA3-256 of the canonical JSON (object keys sorted, UTF-8, no whitespace) of the entry payload",
  signature: "ML-DSA-65 (FIPS 204) signature over the raw 32-byte SHA3-256 digest, base64",
  chain: "each entry's prev_hash equals the previous entry's hash; entry 1 uses 64 zeros",
};

pqcLedgerRouter.get("/.well-known/travony-pqc-keys.json", async (_req, res) => {
  try {
    const keys = await listPqcKeys();
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json({
      issuer: "travony",
      algorithm: PQC_ALGORITHM,
      standard: "NIST FIPS 204",
      encoding: "base64 (raw ML-DSA-65 public key bytes)",
      signing: VERIFY_SPEC,
      keys: keys.map((k) => ({
        key_id: k.keyId,
        algorithm: k.algorithm,
        status: k.status,
        public_key: k.publicKey,
        created_at: k.createdAt.toISOString(),
        retired_at: k.retiredAt ? k.retiredAt.toISOString() : null,
      })),
      legacy_ed25519_public_key_pem: PLATFORM_PUBLIC_KEY_PEM,
      note: "Retired keys stay listed forever so historical receipts remain verifiable.",
    });
  } catch (err: any) {
    console.error("[PQC] keys endpoint error:", err?.message || err);
    res.status(500).json({ error: "Key registry unavailable" });
  }
});


type LedgerRow = typeof ledgerEntries.$inferSelect;

/** Public shape of an entry: no ride id, names, contacts, addresses or coordinates. */
function redactEntry(e: LedgerRow) {
  const p = e.payload as Record<string, any>;
  return {
    seq: e.seq,
    hash: e.hash,
    prev_hash: e.prevHash,
    signing_key_id: e.signingKeyId,
    algorithm: PQC_ALGORITHM,
    signature: e.signature,
    completed_at: new Date(Math.round(new Date(p.completed_at_utc).getTime() / ROUND_MS) * ROUND_MS).toISOString(),
    country_code: p.country_code,
    currency: p.currency,
    gross_fare: p.gross_fare,
    driver_payout: p.driver_payout,
    partner_payout: p.partner_payout,
    platform_fee: p.platform_fee,
  };
}

// ---------------------------------------------------------------------------
// Live feed (server-sent events). One shared poller serves every connected
// browser; it runs only while someone is listening.
// ---------------------------------------------------------------------------
const MAX_STREAM_CLIENTS = 200;
const streamClients = new Set<any>();
let streamHead = 0;
let streamTimer: NodeJS.Timeout | null = null;

async function pollLedgerHead() {
  try {
    const rows = await db.select().from(ledgerEntries).where(gt(ledgerEntries.seq, streamHead)).orderBy(ledgerEntries.seq).limit(50);
    for (const row of rows) {
      streamHead = row.seq;
      const data = `id: ${row.seq}\nevent: entry\ndata: ${JSON.stringify(redactEntry(row))}\n\n`;
      for (const c of streamClients) c.write(data);
    }
  } catch (err: any) {
    console.error("[PQC] live feed poll error:", err?.message || err);
  }
}

function stopStreamTimerIfIdle() {
  if (streamClients.size === 0 && streamTimer) {
    clearInterval(streamTimer);
    streamTimer = null;
  }
}

pqcLedgerRouter.get("/api/pqc-ledger/stream", async (req, res) => {
  if (streamClients.size >= MAX_STREAM_CLIENTS) return res.status(503).json({ error: "Live feed is full — try again shortly" });
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const first = streamClients.size === 0;
  streamClients.add(res);
  const beat = setInterval(() => res.write(": keep-alive\n\n"), 25_000);
  req.on("close", () => {
    clearInterval(beat);
    streamClients.delete(res);
    stopStreamTimerIfIdle();
  });
  if (first) {
    const [head] = await db.select({ seq: ledgerEntries.seq }).from(ledgerEntries).orderBy(desc(ledgerEntries.seq)).limit(1);
    streamHead = head?.seq ?? 0;
  }
  res.write(`retry: 5000\nevent: hello\ndata: ${JSON.stringify({ head_seq: streamHead })}\n\n`);
  if (!streamTimer && streamClients.size > 0) {
    streamTimer = setInterval(pollLedgerHead, 4000);
    streamTimer.unref?.();
  }
});

pqcLedgerRouter.get("/api/pqc-ledger", async (req, res) => {
  try {
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit || "50"), 10) || 50));
    const before = parseInt(String(req.query.before || ""), 10);
    const rows = await db
      .select()
      .from(ledgerEntries)
      .where(Number.isFinite(before) ? lt(ledgerEntries.seq, before) : undefined)
      .orderBy(desc(ledgerEntries.seq))
      .limit(limit);
    const [head] = await db.select({ seq: ledgerEntries.seq, hash: ledgerEntries.hash }).from(ledgerEntries).orderBy(desc(ledgerEntries.seq)).limit(1);

    res.setHeader("Cache-Control", "public, max-age=15");
    res.json({
      count: head?.seq ?? 0,
      head_hash: head?.hash ?? null,
      signer_ready: pqcReady(),
      entries: rows.map(redactEntry),
      keys_url: "/.well-known/travony-pqc-keys.json",
      verify: VERIFY_SPEC,
      privacy: "Ride ids, names, contacts, addresses and coordinates are never published. The receipt holder gets the full payload and can verify the hash.",
    });
  } catch (err: any) {
    console.error("[PQC] ledger feed error:", err?.message || err);
    res.status(500).json({ error: "Ledger unavailable" });
  }
});

// Light per-IP limit so the public verifier can't be used to burn CPU.
const verifyHits = new Map<string, { n: number; at: number }>();
function allowVerify(ip: string): boolean {
  const now = Date.now();
  const rec = verifyHits.get(ip);
  if (!rec || now - rec.at > 60_000) {
    verifyHits.set(ip, { n: 1, at: now });
    return true;
  }
  rec.n++;
  return rec.n <= 60;
}

const PAYLOAD_STRING_FIELDS = ["schema", "ride_id", "country_code", "currency", "gross_fare", "driver_payout", "partner_payout", "platform_fee", "completed_at_utc", "prev_hash"];

/** Verify a receipt. Pure with respect to the request: reads the registry and ledger only. */
export async function verifyReceipt(input: { payload: any; signature: any; signing_key_id: any; hash?: any }) {
  const checks = { payloadWellFormed: false, hashMatches: false, keyKnown: false, signatureValid: false, onLedger: false, chainLinked: null as boolean | null };
  const fail = (reason: string) => ({ valid: false, reason, checks, hash: null as string | null });

  const payload = input.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return fail("payload must be an object");
  for (const f of PAYLOAD_STRING_FIELDS) if (typeof payload[f] !== "string") return fail(`payload.${f} must be a string`);
  if (payload.schema !== LEDGER_SCHEMA) return fail("unsupported payload schema");
  if (!Number.isInteger(payload.seq)) return fail("payload.seq must be an integer");
  if (typeof input.signature !== "string" || typeof input.signing_key_id !== "string") return fail("signature and signing_key_id are required");
  checks.payloadWellFormed = true;

  const hash = sha3Hex(canonicalJson(payload));
  checks.hashMatches = input.hash === undefined || input.hash === null || String(input.hash).toLowerCase() === hash;

  const sig = await verifyWithRegistry(input.signing_key_id, hash, input.signature);
  checks.keyKnown = sig.keyKnown;
  checks.signatureValid = sig.valid;

  const [stored] = await db.select().from(ledgerEntries).where(eq(ledgerEntries.hash, hash)).limit(1);
  if (stored) {
    checks.onLedger = true;
    let linked = stored.prevHash === payload.prev_hash;
    if (linked) {
      if (stored.seq === 1) linked = payload.prev_hash === GENESIS_HASH;
      else {
        const [prev] = await db.select({ hash: ledgerEntries.hash }).from(ledgerEntries).where(eq(ledgerEntries.seq, stored.seq - 1)).limit(1);
        linked = !!prev && prev.hash === payload.prev_hash;
      }
    }
    checks.chainLinked = linked;
  }

  const valid = checks.hashMatches && checks.signatureValid && checks.chainLinked !== false;
  let reason: string | null = null;
  if (!checks.hashMatches) reason = "hash does not match the payload (payload was altered)";
  else if (!checks.keyKnown) reason = "unknown signing key id";
  else if (!checks.signatureValid) reason = "signature does not verify under that key";
  else if (checks.chainLinked === false) reason = "entry is on the ledger but its chain link is broken";
  return { valid, reason, checks, hash, signing_key_id: input.signing_key_id, algorithm: PQC_ALGORITHM };
}

pqcLedgerRouter.post("/api/pqc-ledger/verify", async (req, res) => {
  try {
    if (!allowVerify(req.ip || "unknown")) return res.status(429).json({ error: "Too many verification requests. Try again in a minute." });
    const body = req.body || {};
    const result = await verifyReceipt({
      payload: body.payload,
      signature: body.signature,
      signing_key_id: body.signing_key_id ?? body.signingKeyId,
      hash: body.hash,
    });
    res.status(result.valid ? 200 : 422).json(result);
  } catch (err: any) {
    console.error("[PQC] verify error:", err?.message || err);
    res.status(500).json({ error: "Verification unavailable" });
  }
});

pqcLedgerRouter.get("/api/rides/:id/pqc-receipt", async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) return res.status(401).json({ message: "Authentication required" });
    const session = await storage.getSession(authHeader.slice(7));
    if (!session || new Date() > session.expiresAt) return res.status(401).json({ message: "Invalid or expired token" });

    const [ride] = await db.select().from(rides).where(eq(rides.id, req.params.id)).limit(1);
    if (!ride) return res.status(404).json({ message: "Ride not found" });
    let allowed = session.role === "admin" || ride.customerId === session.userId;
    if (!allowed && ride.driverId) {
      const [d] = await db.select({ userId: drivers.userId }).from(drivers).where(eq(drivers.id, ride.driverId)).limit(1);
      allowed = d?.userId === session.userId;
    }
    if (!allowed) return res.status(403).json({ message: "Access denied" });

    const [entry] = await db.select().from(ledgerEntries).where(eq(ledgerEntries.rideId, ride.id)).limit(1);
    if (!entry) return res.status(404).json({ message: "No signed receipt for this ride yet" });
    res.json({
      payload: entry.payload,
      canonical: entry.canonical,
      hash: entry.hash,
      signing_key_id: entry.signingKeyId,
      algorithm: PQC_ALGORITHM,
      signature: entry.signature,
      ed25519_signature: entry.edSignature,
      keys_url: "/.well-known/travony-pqc-keys.json",
      verify_url: "/api/pqc-ledger/verify",
    });
  } catch (err: any) {
    console.error("[PQC] receipt error:", err?.message || err);
    res.status(500).json({ message: "Receipt unavailable" });
  }
});
