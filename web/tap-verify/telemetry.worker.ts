/**
 * Telemetry worker: makes the session key, runs the jittered 120-180 s timer, signs each check,
 * stores it in IndexedDB and sends it. Sensors live on the page (workers cannot read them), so
 * the worker asks the page for a reading when a check is due.
 */
import * as outbox from "./outbox";
import type { FromWorker, Sample, ToWorker, PulseResult } from "./types";

const ctx = self as unknown as {
  postMessage(m: FromWorker): void;
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
  addEventListener(type: string, fn: () => void): void;
};

interface Session { id: string; key: CryptoKey; seq: number; prevHash: string; token: string }
let session: Session | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let dueAt = 0;
let lastCheckAt = 0;
let asking = false;
let sending: Promise<void> | null = null;
let stopping: { sessionId: string; token: string } | null = null;

const b64 = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const hex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

async function json(res: Response) {
  try { return (await res.json()) as any; } catch { return {}; }
}

function schedule(ms: number) {
  clearTimeout(timer);
  dueAt = Date.now() + ms;
  ctx.postMessage({ type: "next", at: dueAt, intervalMs: ms });
  timer = setTimeout(ask, ms);
}
const jittered = () => 120_000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 60_001);

function ask() {
  if (!session) return;
  asking = true;
  ctx.postMessage({ type: "need-sample" });
}

async function latency(): Promise<number | null> {
  const t = performance.now();
  try {
    await fetch("/api/verify/ping", { cache: "no-store", signal: AbortSignal.timeout(8000) });
    return Math.round(performance.now() - t);
  } catch { return null; }
}

async function check(sample: Sample) {
  const s = session;
  if (!s) return;
  const payload = JSON.stringify({
    v: 1, sessionId: s.id, seq: s.seq + 1, prevHash: s.prevHash, ts: Date.now(), ...sample, latencyMs: await latency(),
  });
  const signature = b64(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, s.key, new TextEncoder().encode(payload)));
  if (session !== s) return; // stopped while signing
  s.seq += 1;
  s.prevHash = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${payload}.${signature}`)));
  lastCheckAt = Date.now();
  await outbox.put({ sessionId: s.id, seq: s.seq, payload, signature });
  schedule(jittered());
  await flush();
}

async function drain() {
  for (const p of await outbox.all()) {
    let res: Response;
    try {
      res = await fetch("/api/verify-pulse", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ payload: p.payload, signature: p.signature }), signal: AbortSignal.timeout(20_000),
      });
    } catch { break; } // offline: try again later
    if (res.status === 429 || res.status >= 500) break;
    const body = await json(res);
    await outbox.remove(p.key);
    if (res.ok) {
      ctx.postMessage({ type: "result", result: body as PulseResult });
      if (session?.id === p.sessionId && (body as PulseResult).ride.over) {
        stopping = { sessionId: p.sessionId, token: session.token }; // the server sealed it; fetch the proof
        session = null; clearTimeout(timer);
        setTimeout(() => void finishStop(), 0); // after this send loop has finished
      }
    } else if (session?.id === p.sessionId) {
      const fatal = body.code === "session_closed" || body.code === "no_session" || body.code === "session_full";
      ctx.postMessage({ type: "error", message: body.message || "A check was refused", fatal });
      if (fatal) { session = null; clearTimeout(timer); }
    }
  }
  ctx.postMessage({ type: "queued", count: (await outbox.all()).length });
}

function flush(): Promise<void> {
  if (!sending) sending = drain().finally(() => { sending = null; });
  return sending;
}

/** Close the session once every saved check has arrived. Waits for a connection if need be. */
async function finishStop() {
  if (!stopping) return;
  await flush();
  const want = stopping;
  if (!want || (await outbox.all()).some((p) => p.sessionId === want.sessionId)) return;
  try {
    const res = await fetch(`/api/verify/sessions/${want.sessionId}/stop`, { method: "POST", headers: { Authorization: `Bearer ${want.token}` } });
    if (res.status >= 500 || res.status === 429) return;
    const body = await json(res);
    stopping = null;
    if (!res.ok) ctx.postMessage({ type: "error", message: body.message || "Could not finish the session", fatal: true });
    else ctx.postMessage({ type: "stopped", sessionId: want.sessionId, proof: body.proof });
  } catch { /* offline: the "online" event tries again */ }
}

let beginning = false;
async function start(token: string) {
  if (session || beginning) return;
  beginning = true;
  try {
    await flush(); // anything left from before goes first, while its session is still open
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    const publicKey = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const res = await fetch("/api/verify/sessions", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ publicKey, tzOffsetMin: new Date().getTimezoneOffset() }),
    });
    const body = await json(res);
    if (!res.ok) return ctx.postMessage({ type: "error", message: body.message || "Could not start", fatal: true });
    stopping = null;
    session = { id: body.sessionId, key: pair.privateKey, seq: 0, prevHash: "0".repeat(64), token };
    ctx.postMessage({ type: "session", sessionId: body.sessionId, publicId: body.publicId, role: body.role, rideLinked: body.rideLinked });
    schedule(12_000); // first check after a short reading of the sensors
  } catch {
    ctx.postMessage({ type: "error", message: "You are offline. Go online to start.", fatal: true });
  } finally { beginning = false; }
}

ctx.onmessage = (e) => {
  const m = e.data;
  if (m.type === "init") void flush();
  else if (m.type === "start") void start(m.token);
  else if (m.type === "sample") {
    if (!asking) return;
    asking = false;
    if (m.sample) void check(m.sample);
    else schedule(5000); // no GPS fix yet
  } else if (m.type === "wake") {
    // The phone slept through a check: take one now, but never closer than two minutes apart.
    if (session && Date.now() > dueAt + 5000 && Date.now() - lastCheckAt > 120_000) ask();
    void flush();
  } else if (m.type === "stop" && session) {
    stopping = { sessionId: session.id, token: m.token };
    session = null;
    clearTimeout(timer);
    void finishStop();
  }
};

ctx.addEventListener("online", () => { void flush().then(finishStop); });
setInterval(() => { void finishStop(); }, 30_000);
