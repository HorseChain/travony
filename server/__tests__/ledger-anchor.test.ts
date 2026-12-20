/**
 * Ledger anchoring tests (no network: the chain is faked).
 *   npx tsx --test server/__tests__/ledger-anchor.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { ledgerAnchors } from "@shared/schema";
import { anchorOnce, encodeAnchor, decodeAnchor, validateAnchorTransaction, type AnchorDeps } from "../ledgerAnchor";

const chain = `test-${Date.now()}`;
const H1 = "a".repeat(64);
const H2 = "b".repeat(64);

after(async () => {
  await db.delete(ledgerAnchors).where(eq(ledgerAnchors.chain, chain));
  process.exit(0);
});

function deps(head: { seq: number; hash: string } | null, sent: string[], opts: { fail?: boolean; mined?: boolean; now?: number } = {}): AnchorDeps {
  return {
    chain,
    now: opts.now ? () => opts.now! : undefined,
    getHead: async () => head,
    send: async (data) => {
      if (opts.fail) throw new Error("rpc down");
      sent.push(data);
      return "0x" + String(sent.length).padStart(64, "0");
    },
    receipt: async () => (opts.mined === false ? null : 12345),
  };
}

test("anchor data round-trips and rejects anything else", () => {
  const data = encodeAnchor(7, H1);
  assert.deepEqual(decodeAnchor(data), { seq: 7, headHash: H1 });
  assert.equal(decodeAnchor("0x1234"), null);
  assert.equal(decodeAnchor("not hex"), null);
  assert.throws(() => encodeAnchor(0, H1));
  assert.throws(() => encodeAnchor(1, "xyz"));
});

test("manual wallet submissions must be zero-value self-transfers with valid anchor data", () => {
  const data = encodeAnchor(8, H1);
  assert.deepEqual(
    validateAnchorTransaction({ from: "0xabc", to: "0xAbC", value: 0n, data }),
    { seq: 8, headHash: H1 },
  );
  assert.equal(validateAnchorTransaction({ from: "0xabc", to: "0xdef", value: 0n, data }), null);
  assert.equal(validateAnchorTransaction({ from: "0xabc", to: "0xabc", value: 1n, data }), null);
  assert.equal(validateAnchorTransaction({ from: "0xabc", to: "0xabc", value: 0n, data: "0x1234" }), null);
});

test("empty ledger sends nothing", async () => {
  const sent: string[] = [];
  assert.equal(await anchorOnce(deps(null, sent)), "no-ledger");
  assert.equal(sent.length, 0);
});

test("anchors a new head once, records the block, and does not repeat", async () => {
  const sent: string[] = [];
  assert.equal(await anchorOnce(deps({ seq: 5, hash: H1 }, sent)), "sent");
  assert.equal(sent.length, 1);
  assert.deepEqual(decodeAnchor(sent[0]), { seq: 5, headHash: H1 });
  const [row] = await db.select().from(ledgerAnchors).where(eq(ledgerAnchors.chain, chain));
  assert.equal(row.status, "confirmed");
  assert.equal(row.blockNumber, 12345);
  assert.equal(await anchorOnce(deps({ seq: 5, hash: H1 }, sent)), "nothing-new");
  assert.equal(sent.length, 1);
});

test("a newer head waits for the minimum interval, then anchors", async () => {
  const sent: string[] = [];
  assert.equal(await anchorOnce(deps({ seq: 6, hash: H2 }, sent)), "too-soon");
  assert.equal(sent.length, 0);
  assert.equal(await anchorOnce(deps({ seq: 6, hash: H2 }, sent, { now: Date.now() + 7 * 3600_000 })), "sent");
  assert.deepEqual(decodeAnchor(sent[0]), { seq: 6, headHash: H2 });
});

test("a failed send leaves no claim behind so it can retry", async () => {
  const sent: string[] = [];
  const later = Date.now() + 14 * 3600_000;
  assert.equal(await anchorOnce(deps({ seq: 9, hash: H2 }, sent, { fail: true, now: later })), "send-failed");
  const rows = await db.select().from(ledgerAnchors).where(eq(ledgerAnchors.chain, chain));
  assert.equal(rows.some((r) => r.toSeq === 9), false);
  assert.equal(await anchorOnce(deps({ seq: 9, hash: H2 }, sent, { now: later })), "sent");
});

test("a sent-but-unmined anchor blocks a second send until it is mined", async () => {
  const sent: string[] = [];
  const t = Date.now() + 30 * 3600_000;
  assert.equal(await anchorOnce(deps({ seq: 12, hash: H1 }, sent, { mined: false, now: t })), "sent");
  assert.equal(await anchorOnce(deps({ seq: 13, hash: H2 }, sent, { mined: false, now: t + 8 * 3600_000 })), "confirmed-pending");
  assert.equal(sent.length, 1);
  assert.equal(await anchorOnce(deps({ seq: 13, hash: H2 }, sent, { mined: true, now: t + 8 * 3600_000 })), "sent");
});
