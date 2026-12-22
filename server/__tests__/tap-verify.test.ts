/**
 * Tap to Verify: signatures, order, anti-spoofing rules, privacy of the public map and the sealed
 * proof. Runs against the dev database and removes every row it creates.
 *
 *   npx tsx --test server/__tests__/tap-verify.test.ts
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import express from "express";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { users, sessions, verifySessions, verifyPulses, verifyReceipts } from "@shared/schema";
import { initPqc, listPqcKeys, sha3Hex, verifyWithPublicKey } from "../pqcSigner";
import { GENESIS, IDLE_CLOSE_MS, assess, closeFinished, coarse, metres, pulseHash, startSession, acceptPulse, finalizeSession, fullReceipt, type Payload } from "../tapVerify";
import { isRealEmail, localTime, setResultMailer } from "../tapVerifyEmail";
import { makeKey, signPayload } from "../../client/lib/verify/signing";
import { randomBytes } from "node:crypto";
import { tapVerifyRouter } from "../tapVerifyRoutes";
import { buildMerkle } from "../merkleBatches";

const tag = `tv${Date.now()}`;
const userIds: string[] = [];
const sessionIds: string[] = [];

async function mkUser(label: string) {
  const [u] = await db.insert(users).values({ email: `${tag}-${label}@verify.test`, name: `${tag} ${label}` } as any).returning();
  userIds.push(u.id);
  return u;
}

async function phone(userId: string, startAt: number) {
  const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const jwk = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  const s = await startSession(userId, "customer", jwk, startAt);
  sessionIds.push(s.id);
  let prevHash = GENESIS;
  let seq = 0;
  return {
    id: s.id,
    publicId: s.publicId,
    async make(at: number, over: Partial<Payload> = {}) {
      const payload = JSON.stringify({ v: 1, sessionId: s.id, seq: seq + 1, prevHash, ts: at, lat: 25.3461, lng: 55.4209, speedKmh: 0, heading: null, accuracyM: 12, accelVar: 0.2, accelPeak: 0.6, latencyMs: 80, ...over });
      const signature = Buffer.from(await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, Buffer.from(payload))).toString("base64");
      return { payload, signature };
    },
    async send(at: number, over: Partial<Payload> = {}) {
      const m = await this.make(at, over);
      const out = await acceptPulse(m.payload, m.signature, at + 200);
      seq += 1;
      prevHash = pulseHash(m.payload, m.signature);
      return { ...m, out };
    },
  };
}

const mails: { to: string; subject: string; text: string }[] = [];
before(async () => {
  setResultMailer((to, subject, _html, text) => { mails.push({ to, subject, text }); }); // nothing real is sent
  await initPqc();
});
after(async () => {
  if (sessionIds.length) {
    await db.delete(verifyReceipts).where(inArray(verifyReceipts.sessionId, sessionIds));
    await db.delete(verifyPulses).where(inArray(verifyPulses.sessionId, sessionIds));
    await db.delete(verifySessions).where(inArray(verifySessions.id, sessionIds));
  }
  if (userIds.length) {
    await db.delete(sessions).where(inArray(sessions.userId, userIds));
    await db.delete(users).where(inArray(users.id, userIds));
  }
});

const base: Payload = { v: 1, sessionId: "s", seq: 2, prevHash: GENESIS, ts: 1_000_000_150_000, lat: 25.3, lng: 55.4, speedKmh: 0, heading: null, accuracyM: 10, accelVar: 0.2, accelPeak: 0.5, latencyMs: 50 };
const ctx = { startedAt: 1_000_000_000_000, lastHash: GENESIS, now: 1_000_000_150_500 };

test("spoofing rules: still phone that travels, teleport, no sensor, weak GPS", () => {
  const prev = { ts: base.ts - 150_000, lat: 25.3, lng: 55.4, accuracyM: 10 };
  assert.deepEqual(assess(prev, base, ctx).reasons, []);
  assert.deepEqual(assess(prev, { ...base, speedKmh: 40, accelVar: 0.001 }, ctx).reasons, ["moving_without_vibration"]);
  assert.deepEqual(assess(prev, { ...base, lat: 25.32, accelVar: 0.001, accelPeak: 0.002 }, ctx).reasons, ["moving_without_vibration"]);
  // Stopped at a red light after really driving: the phone shook on the way, so it passes.
  assert.deepEqual(assess(prev, { ...base, lat: 25.32, accelVar: 0.001, accelPeak: 0.8 }, ctx).reasons, []);
  assert.ok(assess(prev, { ...base, lat: 26.3 }, ctx).reasons.includes("impossible_jump"));
  assert.deepEqual(assess(prev, { ...base, accelVar: null, accelPeak: null }, ctx).reasons, ["no_motion_sensor"]);
  assert.deepEqual(assess(prev, { ...base, accuracyM: 3000 }, ctx).reasons, ["weak_gps"]);
});

test("the public position is always within 500 m and never the point itself", () => {
  for (let i = 0; i < 2000; i++) {
    const lat = -60 + Math.random() * 120, lng = -179 + Math.random() * 358;
    const [a, b] = coarse(lat, lng);
    assert.ok(metres(lat, lng, a, b) <= 500, `${lat},${lng} -> ${metres(lat, lng, a, b)}`);
  }
  assert.deepEqual(coarse(25.3461, 55.4209), coarse(25.3462, 55.4210));
});

test("signed checks: accepted once, forgeries and replays refused, proof seals them", async () => {
  const u = await mkUser("rider");
  const t0 = Date.now() - 20 * 60_000;
  const p = await phone(u.id, t0);
  const first = await p.send(t0 + 12_000);
  assert.equal(first.out.pulse.verified, true);

  const again = await acceptPulse(first.payload, first.signature, t0 + 20_000);
  assert.equal(again.duplicate, true);
  assert.equal(again.session.verifiedCount, 1, "a re-send is not counted twice");

  const next = await p.make(t0 + 150_000);
  await assert.rejects(acceptPulse(next.payload.replace("25.3461", "25.9999"), next.signature), (e: any) => e.code === "bad_signature");
  const reused = await p.make(t0 + 150_000, { seq: 1 });
  await assert.rejects(acceptPulse(reused.payload, reused.signature), (e: any) => e.code === "replay");
  const early = await p.make(t0 + 30_000);
  await assert.rejects(acceptPulse(early.payload, early.signature), (e: any) => e.code === "too_soon");

  const second = await p.send(t0 + 150_000);
  assert.equal(second.out.pulse.verified, true);
  const third = await p.send(t0 + 300_000, { speedKmh: 60, accelVar: 0.001 });
  assert.equal(third.out.pulse.verified, false);

  const receipt = (await finalizeSession(p.id))!;
  assert.equal(receipt.pulseCount, 3);
  assert.equal(receipt.verifiedCount, 2);
  assert.equal(receipt.rideCompleted, false);
  assert.equal(receipt.merkleRoot, buildMerkle(receipt.leaves as string[]).root);
  assert.ok(!JSON.stringify(receipt).includes("25.3461"), "the public row holds no location");
  const key = (await listPqcKeys()).find((k) => k.keyId === receipt.signingKeyId)!;
  const full = (await fullReceipt(p.id))!;
  const { signingKeyId, signature, ...body } = full.proof!;
  const canon = JSON.stringify(Object.fromEntries(Object.entries(body).sort(([a], [b]) => (a < b ? -1 : 1))));
  assert.ok(verifyWithPublicKey(key.publicKey, sha3Hex(canon), signature), "server signature checks out");
  assert.equal(full.checks.length, 3);
  await assert.rejects(acceptPulse((await p.make(t0 + 450_000)).payload, (await p.make(t0 + 450_000)).signature), (e: any) => e.code === "bad_signature" || e.code === "session_closed");
});

test("public map is coarse, the owner sees the exact point; only the owner gets the full proof", async () => {
  const u = await mkUser("mapped");
  const other = await mkUser("other");
  const now = Date.now();
  const p = await phone(u.id, now - 60_000);
  await p.send(now - 1000);

  const app = express();
  app.use(express.json());
  app.use(tapVerifyRouter);
  const server = app.listen(0);
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const auth = async (userId: string) => {
    const token = `${tag}-${userId}`;
    await db.insert(sessions).values({ token, userId, role: "customer", expiresAt: new Date(Date.now() + 60_000) }).onConflictDoNothing();
    return { Authorization: `Bearer ${token}` };
  };
  try {
    const node = async (headers: Record<string, string>) => ((await (await fetch(`${url}/api/verify/live`, { headers })).json()) as any).nodes.find((n: any) => n.id === p.publicId);
    const stranger = await node({});
    assert.equal(stranger.exact, false);
    assert.deepEqual(stranger.position, coarse(25.3461, 55.4209));
    assert.ok(!JSON.stringify(stranger).includes("25.3461"));
    assert.deepEqual((await node(await auth(u.id))).position, [25.3461, 55.4209]);

    assert.equal((await fetch(`${url}/api/verify/sessions/${p.id}/receipt`, { headers: await auth(other.id) })).status, 404);
    assert.equal((await fetch(`${url}/api/verify/sessions/${p.id}/receipt`)).status, 401);
    assert.equal((await fetch(`${url}/api/verify/sessions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 401);
  } finally {
    server.close();
  }
  const [s] = await db.select().from(verifySessions).where(eq(verifySessions.id, p.id));
  assert.equal(s.status, "active");
});

test("a check signed by the apps' own code is accepted", async () => {
  const u = await mkUser("native");
  const key = makeKey((n) => new Uint8Array(randomBytes(n)));
  const at = Date.now() - 5000;
  const s = await startSession(u.id, "customer", key.publicKey, at - 12_000);
  sessionIds.push(s.id);
  const payload = JSON.stringify({ v: 1, sessionId: s.id, seq: 1, prevHash: GENESIS, ts: at, lat: 25.3461, lng: 55.4209, speedKmh: null, heading: null, accuracyM: 9.5, accelVar: 0.3, accelPeak: 0.9, latencyMs: null });
  const out = await acceptPulse(payload, signPayload(key.privateKey, payload));
  assert.equal(out.pulse.verified, true);
  await finalizeSession(s.id);
});

test("one result email per session, only to a real address, with no location in it", async () => {
  assert.equal(isRealEmail("phone_971@travony.local"), false);
  assert.equal(isRealEmail("someone@gmail.com"), true);
  assert.equal(localTime(new Date("2026-12-22T10:05:00Z"), -240), "22 Dec 2026, 14:05 (UTC+4)");

  const u = await mkUser("mail");
  const t0 = Date.now() - 2 * IDLE_CLOSE_MS;
  const p = await phone(u.id, t0);
  await p.send(t0 + 12_000);
  await p.send(t0 + 150_000);

  // No real address on the account and none typed: nothing is sent.
  const quiet = await phone((await mkUser("quiet")).id, t0);
  await quiet.send(t0 + 12_000);
  await db.update(verifySessions).set({ notifyEmail: "typed@gmail.com" }).where(eq(verifySessions.id, p.id));

  mails.length = 0;
  await closeFinished(); // the timer: the phone went silent
  await finalizeSession(p.id);
  await finalizeSession(quiet.id);
  const mine = mails.filter((m) => m.to === "typed@gmail.com");
  assert.equal(mine.length, 1);
  assert.equal(mails.length, 1);
  assert.equal(mine[0].subject, "Tap to Verify: 2 of 2 checks passed");
  assert.ok(mine[0].text.includes("stopped sending"));
  assert.ok(!mine[0].text.includes("25.34") && !mine[0].text.includes("55.42"));

  // The next session remembers the address.
  const again = await phone(u.id, Date.now() - 1000);
  const [s] = await db.select().from(verifySessions).where(eq(verifySessions.id, again.id));
  assert.equal(s.notifyEmail, "typed@gmail.com");
});
