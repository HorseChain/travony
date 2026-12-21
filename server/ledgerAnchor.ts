/**
 * Ledger anchoring on BNB Smart Chain.
 *
 * What it does: every few hours, if the signed ledger has new entries, it writes
 * ONE small transaction to BNB Smart Chain whose data is
 *     TRAVONY1|<head seq>|<head hash>
 * The head hash covers every earlier entry (each entry links to the one before),
 * so the transaction is a public, third-party timestamp: "this ledger state
 * existed no later than this block".
 *
 * What it does NOT do: it moves no customer money, holds no tokens, issues no
 * token and runs no smart contract. The transaction is a 0 BNB transfer from the
 * anchor wallet to itself; the wallet only needs a little BNB for gas. It does
 * not make the ledger a blockchain and it cannot prove a ride really happened.
 *
 * It can be submitted by a dedicated server wallet or manually from the
 * browser using an injected wallet extension (such as Trust Wallet Extension).
 * The latter keeps the wallet key in the wallet and requires user approval for
 * every transaction. ANCHOR_NETWORK defaults to "bsc-testnet".
 */
import { Router } from "express";
import { desc, eq, and, isNull, sql } from "drizzle-orm";
import { JsonRpcProvider, Wallet, hexlify, toUtf8Bytes, toUtf8String, isHexString } from "ethers";
import { db } from "./db";
import { ledgerEntries, ledgerAnchors, merkleBatches } from "@shared/schema";

export const ledgerAnchorRouter = Router();

const NETWORKS = {
  bsc: { chainId: 56, name: "BNB Smart Chain", rpc: "https://bsc-dataseed.bnbchain.org", explorer: "https://bscscan.com" },
  "bsc-testnet": { chainId: 97, name: "BNB Smart Chain Testnet", rpc: "https://data-seed-prebsc-1-s1.bnbchain.org:8545", explorer: "https://testnet.bscscan.com" },
  polygon: { chainId: 137, name: "Polygon PoS", rpc: "https://polygon-rpc.com", explorer: "https://polygonscan.com" },
  "polygon-amoy": { chainId: 80002, name: "Polygon Amoy Testnet", rpc: "https://rpc-amoy.polygon.technology", explorer: "https://amoy.polygonscan.com" },
} as const;
export type AnchorNetwork = keyof typeof NETWORKS;

const MIN_INTERVAL_MS = (Number(process.env.ANCHOR_MIN_HOURS) || 6) * 3600_000;
const CHECK_EVERY_MS = 30 * 60_000;
const PREFIX = "TRAVONY1";
const HASH_RE = /^[0-9a-f]{64}$/;

export function encodeAnchor(seq: number, headHash: string): string {
  if (!Number.isInteger(seq) || seq < 1) throw new Error("seq must be a positive integer");
  if (!HASH_RE.test(headHash)) throw new Error("head hash must be 64 lowercase hex characters");
  return hexlify(toUtf8Bytes(`${PREFIX}|${seq}|${headHash}`));
}

export function decodeAnchor(data: string): { seq: number; headHash: string } | null {
  if (!isHexString(data)) return null;
  let text: string;
  try { text = toUtf8String(data); } catch { return null; }
  const [p, seq, hash] = text.split("|");
  if (p !== PREFIX || !/^[1-9][0-9]*$/.test(seq || "") || !HASH_RE.test(hash || "")) return null;
  return { seq: Number(seq), headHash: hash };
}

export function validateAnchorTransaction(tx: {
  from?: string | null;
  to?: string | null;
  value?: bigint | null;
  data?: string | null;
}): { seq: number; headHash: string } | null {
  if (!tx.from || !tx.to || !tx.data || (tx.value ?? -1n) !== 0n) return null;
  try {
    if (tx.from.toLowerCase() !== tx.to.toLowerCase()) return null;
  } catch {
    return null;
  }
  return decodeAnchor(tx.data);
}

export function anchorNetwork(): AnchorNetwork {
  const v = process.env.ANCHOR_NETWORK;
  if (v === "bsc" || v === "polygon" || v === "polygon-amoy") return v;
  return "bsc-testnet";
}

export function isMainnetNetwork(n: string): boolean {
  return n === "bsc" || n === "polygon";
}

export function explorerBase(chain: string): string | null {
  return (NETWORKS as Record<string, { explorer: string }>)[chain]?.explorer ?? null;
}

// --- Merkle batch anchoring (GMP-1) ----------------------------------------
// Data = TRAVONY2|<batch no>|<batch hash>. The batch hash includes the previous
// batch hash, so one anchor covers every earlier batch too.
const MERKLE_PREFIX = "TRAVONY2";
export function encodeMerkleAnchor(batchNo: number, batchHash: string): string {
  if (!Number.isInteger(batchNo) || batchNo < 1) throw new Error("batchNo must be a positive integer");
  if (!HASH_RE.test(batchHash)) throw new Error("batch hash must be 64 lowercase hex characters");
  return hexlify(toUtf8Bytes(`${MERKLE_PREFIX}|${batchNo}|${batchHash}`));
}
export function decodeMerkleAnchor(data: string): { batchNo: number; batchHash: string } | null {
  if (!isHexString(data)) return null;
  let text: string;
  try { text = toUtf8String(data); } catch { return null; }
  const [p, n, h] = text.split("|");
  if (p !== MERKLE_PREFIX || !/^[1-9][0-9]*$/.test(n || "") || !HASH_RE.test(h || "")) return null;
  return { batchNo: Number(n), batchHash: h };
}

export interface MerkleAnchorDeps {
  chain: string;
  send: (data: string) => Promise<string>;
  receipt: (txHash: string) => Promise<number | null>;
}

/** One pass: confirm earlier sends, then anchor the newest un-anchored batch. */
export async function anchorMerkleOnce(d: MerkleAnchorDeps): Promise<"nothing-new" | "sent" | "send-failed" | "waiting"> {
  const pending = await db.select().from(merkleBatches).where(and(eq(merkleBatches.anchorChain, d.chain), eq(merkleBatches.anchorStatus, "pending")));
  for (const b of pending) {
    if (!b.anchorTxHash) continue;
    const block = await d.receipt(b.anchorTxHash).catch(() => null);
    if (block != null) await db.update(merkleBatches).set({ anchorStatus: "confirmed", anchorBlock: block }).where(eq(merkleBatches.id, b.id));
  }
  // A claim that never got a transaction hash (server stopped mid-send) is released after 15 minutes.
  await db.update(merkleBatches).set({ anchorStatus: "none", anchorChain: null })
    .where(and(eq(merkleBatches.anchorStatus, "sending"), isNull(merkleBatches.anchorTxHash), sql`${merkleBatches.createdAt} < now() - interval '15 minutes'`));
  const [stillWaiting] = await db.select({ id: merkleBatches.id }).from(merkleBatches).where(and(eq(merkleBatches.anchorChain, d.chain), eq(merkleBatches.anchorStatus, "pending"))).limit(1);
  if (stillWaiting) return "waiting";

  const [latest] = await db.select().from(merkleBatches).where(eq(merkleBatches.anchorStatus, "none")).orderBy(desc(merkleBatches.batchNo)).limit(1);
  if (!latest) return "nothing-new";
  const claimed = await db.update(merkleBatches).set({ anchorStatus: "sending", anchorChain: d.chain })
    .where(and(eq(merkleBatches.id, latest.id), eq(merkleBatches.anchorStatus, "none"))).returning();
  if (!claimed.length) return "nothing-new";
  let txHash: string;
  try {
    txHash = await d.send(encodeMerkleAnchor(latest.batchNo, latest.batchHash));
  } catch (err: any) {
    await db.update(merkleBatches).set({ anchorStatus: "none", anchorChain: null }).where(eq(merkleBatches.id, latest.id));
    console.error("[Anchor] merkle send failed:", err?.shortMessage || err?.message || err);
    return "send-failed";
  }
  await db.update(merkleBatches).set({ anchorStatus: "pending", anchorTxHash: txHash }).where(eq(merkleBatches.id, latest.id));
  // Earlier un-anchored batches are covered by this one through the batch-hash chain.
  await db.update(merkleBatches).set({ anchorStatus: "covered", coveredByBatch: latest.batchNo })
    .where(and(eq(merkleBatches.anchorStatus, "none"), sql`${merkleBatches.batchNo} < ${latest.batchNo}`));
  const block = await d.receipt(txHash).catch(() => null);
  if (block != null) await db.update(merkleBatches).set({ anchorStatus: "confirmed", anchorBlock: block }).where(eq(merkleBatches.id, latest.id));
  console.log(`[Anchor] merkle batch ${latest.batchNo} anchored on ${d.chain}: ${txHash}`);
  return "sent";
}

export interface AnchorDeps {
  chain: string;
  getHead: () => Promise<{ seq: number; hash: string } | null>;
  /** Broadcast the data and return the tx hash as soon as it is accepted. */
  send: (data: string) => Promise<string>;
  /** Block number if mined, null if still pending. */
  receipt: (txHash: string) => Promise<number | null>;
  now?: () => number;
}

export type AnchorResult = "no-ledger" | "nothing-new" | "too-soon" | "sent" | "send-failed" | "confirmed-pending";

/** One anchoring pass. Safe to call from several servers at once. */
export async function anchorOnce(d: AnchorDeps): Promise<AnchorResult> {
  const now = d.now ? d.now() : Date.now();

  // Settle any earlier anchor that was sent but not yet seen mined.
  const waiting = await db.select().from(ledgerAnchors).where(and(eq(ledgerAnchors.chain, d.chain), eq(ledgerAnchors.status, "pending")));
  for (const row of waiting) {
    if (!row.txHash) {
      // Claimed but never broadcast (server stopped mid-send). Free it for a retry.
      if (now - row.createdAt.getTime() > 15 * 60_000) await db.delete(ledgerAnchors).where(and(eq(ledgerAnchors.id, row.id), isNull(ledgerAnchors.txHash)));
      continue;
    }
    const block = await d.receipt(row.txHash).catch(() => null);
    if (block != null) {
      await db.update(ledgerAnchors).set({ status: "confirmed", blockNumber: block, confirmedAt: new Date(now) }).where(eq(ledgerAnchors.id, row.id));
    }
  }
  const stillOpen = await db.select({ id: ledgerAnchors.id }).from(ledgerAnchors).where(and(eq(ledgerAnchors.chain, d.chain), eq(ledgerAnchors.status, "pending")));
  if (stillOpen.length > 0) return "confirmed-pending";

  const head = await d.getHead();
  if (!head) return "no-ledger";

  const [last] = await db.select().from(ledgerAnchors).where(eq(ledgerAnchors.chain, d.chain)).orderBy(desc(ledgerAnchors.toSeq)).limit(1);
  if (last && last.toSeq >= head.seq) return "nothing-new";
  if (last && now - last.createdAt.getTime() < MIN_INTERVAL_MS) return "too-soon";

  // Atomic claim: the unique (chain, to_seq) index means only one server proceeds.
  const claimed = await db.insert(ledgerAnchors).values({ chain: d.chain, toSeq: head.seq, headHash: head.hash }).onConflictDoNothing().returning();
  if (claimed.length === 0) return "nothing-new";
  const row = claimed[0];

  let txHash: string;
  try {
    txHash = await d.send(encodeAnchor(head.seq, head.hash));
  } catch (err: any) {
    await db.delete(ledgerAnchors).where(eq(ledgerAnchors.id, row.id)); // nothing was broadcast
    console.error("[Anchor] send failed:", err?.shortMessage || err?.message || err);
    return "send-failed";
  }
  await db.update(ledgerAnchors).set({ txHash }).where(eq(ledgerAnchors.id, row.id));
  const block = await d.receipt(txHash).catch(() => null);
  if (block != null) {
    await db.update(ledgerAnchors).set({ status: "confirmed", blockNumber: block, confirmedAt: new Date(now) }).where(eq(ledgerAnchors.id, row.id));
  }
  console.log(`[Anchor] ledger seq ${head.seq} anchored on ${d.chain}: ${txHash}`);
  return "sent";
}

let wallet: Wallet | null = null;
let provider: JsonRpcProvider | null = null;
let lastNote = "Waiting for the first check.";
let lastBalance: string | null = null;

function getWallet(): Wallet | null {
  if (wallet) return wallet;
  const key = process.env.ANCHOR_PRIVATE_KEY;
  if (!key) return null;
  const net = NETWORKS[anchorNetwork()];
  provider = new JsonRpcProvider(process.env.ANCHOR_RPC_URL || net.rpc, net.chainId, { staticNetwork: true });
  try {
    wallet = new Wallet(key.startsWith("0x") ? key : `0x${key}`, provider);
  } catch {
    lastNote = "ANCHOR_PRIVATE_KEY is not a valid key.";
    return null;
  }
  return wallet;
}

function liveDeps(w: Wallet): AnchorDeps {
  return {
    chain: anchorNetwork(),
    getHead: async () => {
      const [h] = await db.select({ seq: ledgerEntries.seq, hash: ledgerEntries.hash }).from(ledgerEntries).orderBy(desc(ledgerEntries.seq)).limit(1);
      return h ?? null;
    },
    send: async (data) => {
      const tx = await w.sendTransaction({ to: w.address, value: 0, data });
      return tx.hash;
    },
    receipt: async (hash) => {
      const r = await w.provider!.getTransactionReceipt(hash);
      if (!r) return null;
      if (r.status !== 1) throw new Error("anchor transaction reverted");
      return r.blockNumber;
    },
  };
}

export async function runAnchorCheck(): Promise<void> {
  const w = getWallet();
  if (!w) return;
  try {
    const bal = await w.provider!.getBalance(w.address);
    lastBalance = (Number(bal) / 1e18).toFixed(5);
    if (bal === 0n) { lastNote = "The anchor wallet has no gas funds on this network, so nothing can be anchored yet."; return; }
    const deps = liveDeps(w);
    const result = await anchorOnce(deps);
    lastNote = result === "sent" ? "Anchored the latest ledger head." : `Last check: ${result}.`;
    await anchorMerkleOnce({ chain: deps.chain, send: deps.send, receipt: deps.receipt });
  } catch (err: any) {
    lastNote = "Last check failed; it will retry.";
    console.error("[Anchor] check failed:", err?.shortMessage || err?.message || err);
  }
}

export function startLedgerAnchor(): void {
  if (!process.env.ANCHOR_PRIVATE_KEY) {
    console.log("[Anchor] ANCHOR_PRIVATE_KEY not set — BNB Chain anchoring is off.");
    return;
  }
  setTimeout(() => runAnchorCheck().catch(() => {}), 60_000).unref?.();
  setInterval(() => runAnchorCheck().catch(() => {}), CHECK_EVERY_MS).unref?.();
}

const confirmHits = new Map<string, { n: number; at: number }>();
function allowConfirm(ip: string): boolean {
  const now = Date.now();
  const old = confirmHits.get(ip);
  if (!old || now - old.at > 60_000) {
    confirmHits.set(ip, { n: 1, at: now });
    return true;
  }
  old.n++;
  return old.n <= 12;
}

ledgerAnchorRouter.post("/api/pqc-ledger/anchors/confirm", async (req, res) => {
  const ip = String(req.headers["x-forwarded-for"] || req.ip || "unknown").split(",")[0].trim();
  if (!allowConfirm(ip)) return res.status(429).json({ error: "Too many submissions. Try again in a minute." });
  const txHash = String(req.body?.txHash || "").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) return res.status(400).json({ error: "Enter a valid transaction hash." });
  try {
    const chain = anchorNetwork();
    const net = NETWORKS[chain];
    const rpc = new JsonRpcProvider(process.env.ANCHOR_RPC_URL || net.rpc, net.chainId, { staticNetwork: true });
    const [tx, receipt] = await Promise.all([
      rpc.getTransaction(txHash),
      rpc.getTransactionReceipt(txHash),
    ]);
    if (!tx || !receipt) return res.status(409).json({ error: "Transaction is not confirmed on the selected BNB Chain network yet." });
    if (receipt.status !== 1) return res.status(422).json({ error: "The wallet transaction failed on-chain." });
    if (tx.chainId !== BigInt(net.chainId)) return res.status(422).json({ error: "Transaction is on the wrong network." });
    const decoded = validateAnchorTransaction({ from: tx.from, to: tx.to, value: tx.value, data: tx.data });
    if (!decoded) return res.status(422).json({ error: "This is not a valid zero-value Travony anchor transaction." });

    const [entry] = await db.select().from(ledgerEntries).where(eq(ledgerEntries.seq, decoded.seq)).limit(1);
    if (!entry || entry.hash !== decoded.headHash) {
      return res.status(422).json({ error: "That sequence and hash do not match the signed Travony ledger." });
    }
    const [existing] = await db.select().from(ledgerAnchors)
      .where(and(eq(ledgerAnchors.chain, chain), eq(ledgerAnchors.toSeq, decoded.seq))).limit(1);
    if (existing) {
      if (existing.txHash === txHash) {
        return res.json({ ok: true, alreadyRecorded: true, ledger_seq: decoded.seq, head_hash: decoded.headHash, tx_hash: txHash, block_number: receipt.blockNumber });
      }
      return res.status(409).json({ error: "This ledger sequence already has a recorded anchor." });
    }
    const [saved] = await db.insert(ledgerAnchors).values({
      chain,
      toSeq: decoded.seq,
      headHash: decoded.headHash,
      txHash,
      blockNumber: receipt.blockNumber,
      status: "confirmed",
      confirmedAt: new Date(),
    }).onConflictDoNothing().returning();
    if (!saved) return res.status(409).json({ error: "Another anchor for this ledger sequence was recorded first." });
    res.json({ ok: true, ledger_seq: decoded.seq, head_hash: decoded.headHash, tx_hash: txHash, block_number: receipt.blockNumber });
  } catch (err: any) {
    console.error("[Anchor] wallet confirmation failed:", err?.shortMessage || err?.message || err);
    res.status(503).json({ error: "Could not verify this transaction on BNB Chain right now. Try again shortly." });
  }
});

ledgerAnchorRouter.get("/api/pqc-ledger/anchors", async (_req, res) => {
  try {
    const net = NETWORKS[anchorNetwork()];
    const w = process.env.ANCHOR_PRIVATE_KEY ? getWallet() : null;
    const rows = await db.select().from(ledgerAnchors).orderBy(desc(ledgerAnchors.toSeq)).limit(20);
    res.setHeader("Cache-Control", "public, max-age=30");
    res.json({
      active: !!w,
      network: net.name,
      chain_id: net.chainId,
      is_mainnet: isMainnetNetwork(anchorNetwork()),
      anchor_address: w ? w.address : null,
      status: w ? lastNote : "Anchoring is not switched on yet.",
      manual_wallet_supported: true,
      wallet_bnb: w ? lastBalance : null,
      anchors: rows.map((r) => ({
        ledger_seq: r.toSeq,
        head_hash: r.headHash,
        chain: r.chain,
        tx_hash: r.txHash,
        block_number: r.blockNumber,
        status: r.status,
        anchored_at: r.createdAt.toISOString(),
        explorer_url: r.txHash ? `${NETWORKS[r.chain as AnchorNetwork]?.explorer ?? net.explorer}/tx/${r.txHash}` : null,
      })),
      how_to_verify: `Open the transaction, copy its input data, decode it as UTF-8 text. It reads ${PREFIX}|<seq>|<head hash>. Compare that hash with the entry at that seq in /api/pqc-ledger. It proves the ledger head existed by that block. It does not make the ledger a blockchain.`,
      holds_funds: false,
    });
  } catch (err: any) {
    console.error("[Anchor] anchors endpoint error:", err?.message || err);
    res.status(500).json({ error: "Anchors unavailable" });
  }
});
