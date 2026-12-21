/**
 * GMP-1 Merkle batches over the settled-trip ledger.
 *
 * The signed ledger (server/settlement.ts) already is the hash chain
 *   H_n = SHA3-256(canonical entry n, which contains H_{n-1}).
 * Every 100 settled trips, or 300 seconds after the oldest unbatched one
 * (whichever comes first), the new entries are grouped into a Merkle tree.
 * Leaves are the ledger entry hashes. The root, a proof path per trip and a
 * batch hash that links to the previous batch are stored. A trip can then be
 * checked against a root without downloading the other trips.
 *
 * Hashing follows RFC 6962: leaf = SHA-256(0x00 || entry hash bytes),
 * node = SHA-256(0x01 || left || right), odd sizes split at the largest power
 * of two below n.
 */
import { Router } from "express";
import { asc, desc, eq, sql } from "drizzle-orm";
import { createHash } from "crypto";
import { db } from "./db";
import { ledgerEntries, merkleBatches, merkleLeaves } from "@shared/schema";
import { sha256Hex, ZERO_HASH } from "./gmpCommon";

export const BATCH_MAX_TRIPS = 100;
export const BATCH_MAX_SECONDS = 300;
const BATCH_LOCK = 894217413;

// ---------------------------------------------------------------------------
// Pure tree code
// ---------------------------------------------------------------------------

export function leafHash(entryHashHex: string): string {
  return createHash("sha256").update(Buffer.concat([Buffer.from([0x00]), Buffer.from(entryHashHex, "hex")])).digest("hex");
}
export function nodeHash(leftHex: string, rightHex: string): string {
  return createHash("sha256").update(Buffer.concat([Buffer.from([0x01]), Buffer.from(leftHex, "hex"), Buffer.from(rightHex, "hex")])).digest("hex");
}

function largestPowerOfTwoBelow(n: number): number {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

function mth(leaves: string[]): string {
  if (leaves.length === 1) return leaves[0];
  const k = largestPowerOfTwoBelow(leaves.length);
  return nodeHash(mth(leaves.slice(0, k)), mth(leaves.slice(k)));
}

export interface ProofStep { position: "left" | "right"; hash: string }

function pathFor(index: number, leaves: string[]): ProofStep[] {
  if (leaves.length === 1) return [];
  const k = largestPowerOfTwoBelow(leaves.length);
  if (index < k) return [...pathFor(index, leaves.slice(0, k)), { position: "right", hash: mth(leaves.slice(k)) }];
  return [...pathFor(index - k, leaves.slice(k)), { position: "left", hash: mth(leaves.slice(0, k)) }];
}

/** Build the root and a proof for every entry hash. */
export function buildMerkle(entryHashes: string[]): { root: string; proofs: ProofStep[][] } {
  if (!entryHashes.length) throw new Error("a batch needs at least one entry");
  const leaves = entryHashes.map(leafHash);
  return { root: mth(leaves), proofs: leaves.map((_, i) => pathFor(i, leaves)) };
}

/** Check one ledger entry hash against a root with its proof path. */
export function verifyMerkleProof(entryHashHex: string, proof: ProofStep[], rootHex: string): boolean {
  try {
    let h = leafHash(entryHashHex);
    for (const step of proof) {
      if (!/^[0-9a-f]{64}$/.test(step.hash)) return false;
      h = step.position === "left" ? nodeHash(step.hash, h) : nodeHash(h, step.hash);
    }
    return h === rootHex;
  } catch {
    return false;
  }
}

export function computeBatchHash(prevBatchHash: string, batchNo: number, fromSeq: number, toSeq: number, root: string): string {
  return sha256Hex(`${prevBatchHash}|${batchNo}|${fromSeq}|${toSeq}|${root}`);
}

// ---------------------------------------------------------------------------
// Batching
// ---------------------------------------------------------------------------

export interface BatchDecisionInput { unbatched: number; oldestAgeSec: number }
export function batchIsDue(i: BatchDecisionInput, maxTrips = BATCH_MAX_TRIPS, maxSeconds = BATCH_MAX_SECONDS): boolean {
  return i.unbatched >= maxTrips || (i.unbatched > 0 && i.oldestAgeSec >= maxSeconds);
}

export async function createMerkleBatchIfDue(opts: { now?: Date; maxTrips?: number; maxSeconds?: number } = {}): Promise<{ batchNo: number; leafCount: number; root: string } | null> {
  const now = opts.now ?? new Date();
  const maxTrips = opts.maxTrips ?? BATCH_MAX_TRIPS;
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${BATCH_LOCK})`);
    const [last] = await tx.select().from(merkleBatches).orderBy(desc(merkleBatches.batchNo)).limit(1);
    const afterSeq = last?.toSeq ?? 0;
    const entries = await tx
      .select({ seq: ledgerEntries.seq, hash: ledgerEntries.hash, createdAt: ledgerEntries.createdAt })
      .from(ledgerEntries)
      .where(sql`${ledgerEntries.seq} > ${afterSeq}`)
      .orderBy(asc(ledgerEntries.seq))
      .limit(maxTrips);
    if (!entries.length) return null;
    const total = await tx.execute(sql`SELECT COUNT(*)::int AS n FROM ledger_entries WHERE seq > ${afterSeq}`);
    const unbatched = Number((total.rows[0] as any)?.n ?? entries.length);
    const oldestAgeSec = (now.getTime() - entries[0].createdAt.getTime()) / 1000;
    if (!batchIsDue({ unbatched, oldestAgeSec }, maxTrips, opts.maxSeconds ?? BATCH_MAX_SECONDS)) return null;

    const { root, proofs } = buildMerkle(entries.map((e) => e.hash));
    const batchNo = (last?.batchNo ?? 0) + 1;
    const fromSeq = entries[0].seq;
    const toSeq = entries[entries.length - 1].seq;
    const prevBatchHash = last?.batchHash ?? ZERO_HASH;
    await tx.insert(merkleBatches).values({
      batchNo, fromSeq, toSeq, leafCount: entries.length, root, prevBatchHash,
      batchHash: computeBatchHash(prevBatchHash, batchNo, fromSeq, toSeq, root),
    });
    await tx.insert(merkleLeaves).values(entries.map((e, i) => ({
      ledgerSeq: e.seq, batchNo, leafIndex: i, leafHash: leafHash(e.hash), proof: proofs[i],
    })));
    return { batchNo, leafCount: entries.length, root };
  });
}

let started = false;
export function startMerkleBatcher(): void {
  if (started) return;
  started = true;
  setInterval(() => createMerkleBatchIfDue().catch((e) => console.error("[Merkle] batch failed:", e?.message || e)), 30_000).unref?.();
}

// ---------------------------------------------------------------------------
// Public endpoints (no ride ids, no personal data: ledger seq + hashes only)
// ---------------------------------------------------------------------------

export const merkleRouter = Router();

async function explorerFor(chain: string | null, tx: string | null): Promise<string | null> {
  if (!chain || !tx) return null;
  const { explorerBase } = await import("./ledgerAnchor");
  const base = explorerBase(chain);
  return base ? `${base}/tx/${tx}` : null;
}

async function describeBatch(b: typeof merkleBatches.$inferSelect) {
  let anchoredBy = b;
  if (b.anchorStatus === "covered" && b.coveredByBatch) {
    const [c] = await db.select().from(merkleBatches).where(eq(merkleBatches.batchNo, b.coveredByBatch)).limit(1);
    if (c) anchoredBy = c;
  }
  return {
    batch_no: b.batchNo, from_seq: b.fromSeq, to_seq: b.toSeq, leaf_count: b.leafCount, root: b.root,
    prev_batch_hash: b.prevBatchHash, batch_hash: b.batchHash, created_at: b.createdAt.toISOString(),
    anchor: {
      status: b.anchorStatus,
      chain: anchoredBy.anchorChain, tx_hash: anchoredBy.anchorTxHash, block_number: anchoredBy.anchorBlock,
      anchored_batch_no: anchoredBy.batchNo,
      explorer_url: await explorerFor(anchoredBy.anchorChain, anchoredBy.anchorTxHash),
      note: b.anchorStatus === "covered" ? `Covered by the anchor of batch ${b.coveredByBatch}: each batch hash includes the previous batch hash.` : undefined,
    },
  };
}

merkleRouter.get("/api/merkle/batches", async (_req, res) => {
  try {
    const rows = await db.select().from(merkleBatches).orderBy(desc(merkleBatches.batchNo)).limit(20);
    res.setHeader("Cache-Control", "public, max-age=15");
    res.json({
      batching: { max_trips: BATCH_MAX_TRIPS, max_seconds: BATCH_MAX_SECONDS },
      hashing: "RFC 6962: leaf = SHA-256(0x00 || ledger entry hash), node = SHA-256(0x01 || left || right)",
      batch_hash: "SHA-256(prev_batch_hash|batch_no|from_seq|to_seq|root)",
      batches: await Promise.all(rows.map(describeBatch)),
    });
  } catch (e: any) { res.status(500).json({ error: "Batches unavailable" }); }
});

/** Proof for one settled trip, addressed by its ledger sequence number. */
merkleRouter.get("/api/merkle/proof/:seq", async (req, res) => {
  try {
    const seq = Number(req.params.seq);
    if (!Number.isInteger(seq) || seq < 1) return res.status(400).json({ error: "seq must be a positive integer" });
    const [leaf] = await db.select().from(merkleLeaves).where(eq(merkleLeaves.ledgerSeq, seq)).limit(1);
    if (!leaf) return res.status(404).json({ error: "That ledger entry is not in a batch yet. Batches close every 100 trips or 300 seconds." });
    const [batch] = await db.select().from(merkleBatches).where(eq(merkleBatches.batchNo, leaf.batchNo)).limit(1);
    const [entry] = await db.select({ hash: ledgerEntries.hash }).from(ledgerEntries).where(eq(ledgerEntries.seq, seq)).limit(1);
    res.json({
      ledger_seq: seq, entry_hash: entry?.hash, leaf_hash: leaf.leafHash, leaf_index: leaf.leafIndex, proof: leaf.proof,
      batch: batch ? await describeBatch(batch) : null,
    });
  } catch (e: any) { res.status(500).json({ error: "Proof unavailable" }); }
});

/**
 * Public check of one trip, by trip id (the id is an unguessable UUID; nothing identifying or monetary is returned):
 * the trip's signed event chain, its settled ledger entry, and that entry's Merkle proof against the stored root.
 */
merkleRouter.get(["/api/v1/verify/trip/:tripId", "/v1/verify/trip/:tripId"], async (req, res) => {
  try {
    const tripId = String(req.params.tripId || "");
    if (!/^[0-9a-f-]{36}$/i.test(tripId)) return res.status(400).json({ error: "tripId must be a trip id (UUID)." });
    const { verifyTripChain } = await import("./tripKernel");
    const chain = await verifyTripChain(tripId);
    if (!chain.events) return res.status(404).json({ error: "No verified history exists for that trip." });
    const [entry] = await db.select({ seq: ledgerEntries.seq, hash: ledgerEntries.hash }).from(ledgerEntries).where(eq(ledgerEntries.rideId, tripId)).limit(1);
    let merkle: any = { batched: false, note: entry ? "The settled entry is not in a batch yet. Batches close every 100 trips or 300 seconds." : "This trip has no settled ledger entry (yet)." };
    if (entry) {
      const [leaf] = await db.select().from(merkleLeaves).where(eq(merkleLeaves.ledgerSeq, entry.seq)).limit(1);
      if (leaf) {
        const [batch] = await db.select().from(merkleBatches).where(eq(merkleBatches.batchNo, leaf.batchNo)).limit(1);
        merkle = {
          batched: true, valid: !!batch && verifyMerkleProof(entry.hash, leaf.proof as ProofStep[], batch.root),
          leaf_index: leaf.leafIndex, proof: leaf.proof, batch: batch ? await describeBatch(batch) : null,
        };
      }
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({
      trip_id: tripId,
      chain: { valid: chain.ok, events: chain.events, head_state: chain.head_state, head_hash: chain.head_hash, errors: chain.errors },
      ledger: entry ? { seq: entry.seq, entry_hash: entry.hash } : null,
      merkle,
    });
  } catch (e: any) { res.status(500).json({ error: "Verification unavailable" }); }
});

/**
 * Public verify. Two forms:
 *  - GET  ?entry_hash=<ledger entry hash>   looks the entry up and checks it against the stored root
 *  - POST { entry_hash, proof, root }       checks a proof you already hold (nothing is looked up)
 */
merkleRouter.get("/api/merkle/verify", async (req, res) => {
  try {
    const entryHash = String(req.query.entry_hash || "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(entryHash)) return res.status(400).json({ error: "entry_hash must be 64 hex characters" });
    const [entry] = await db.select({ seq: ledgerEntries.seq }).from(ledgerEntries).where(eq(ledgerEntries.hash, entryHash)).limit(1);
    if (!entry) return res.status(404).json({ valid: false, error: "No ledger entry has that hash." });
    const [leaf] = await db.select().from(merkleLeaves).where(eq(merkleLeaves.ledgerSeq, entry.seq)).limit(1);
    if (!leaf) return res.json({ valid: false, batched: false, ledger_seq: entry.seq, note: "The entry is real but not in a batch yet." });
    const [batch] = await db.select().from(merkleBatches).where(eq(merkleBatches.batchNo, leaf.batchNo)).limit(1);
    const valid = !!batch && verifyMerkleProof(entryHash, leaf.proof as ProofStep[], batch.root);
    res.json({ valid, batched: true, ledger_seq: entry.seq, batch: batch ? await describeBatch(batch) : null });
  } catch (e: any) { res.status(500).json({ error: "Verification unavailable" }); }
});

merkleRouter.post("/api/merkle/verify", (req, res) => {
  const { entry_hash, proof, root } = req.body || {};
  if (!/^[0-9a-f]{64}$/.test(String(entry_hash || "")) || !/^[0-9a-f]{64}$/.test(String(root || "")) || !Array.isArray(proof) || proof.length > 64) {
    return res.status(400).json({ error: "Send entry_hash (64 hex), root (64 hex) and proof (array of { position, hash })." });
  }
  const steps: ProofStep[] = proof.map((p: any) => ({ position: p?.position === "left" ? "left" : "right", hash: String(p?.hash || "") }));
  res.json({ valid: verifyMerkleProof(entry_hash, steps, root) });
});
