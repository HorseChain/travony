/**
 * Tap to Verify in the background (T Ride and T Driver on Android). The location service
 * shows a notification, keeps the app alive and wakes this code every few seconds; every
 * 2 to 3 minutes it signs one check, the same as the web page does. Imported by
 * client/index.js so the task exists even when Android restarts the app without a screen.
 */
import { Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Crypto from "expo-crypto";
import * as Location from "expo-location";
import * as TaskManager from "expo-task-manager";
import motion from "../../../modules/travony-motion";
import { getApiUrl, getAuthToken } from "@/lib/query-client";
import { makeKey, signPayload } from "./signing";

const TASK = "travony-tap-verify";
const STORE = "@travony_verify";
const MAX_RUN_MS = 12 * 3_600_000; // a forgotten session ends by itself
const GIVE_UP_SENDING_MS = 10 * 60_000;

/** True only in Android builds that carry the motion module. */
export const backgroundVerifyAvailable = Platform.OS === "android" && !!motion;

/** Same shape as the web page's Telemetry, so the page can draw it as it is. */
export interface VerifyState {
  phase: "idle" | "starting" | "running" | "stopping";
  sessionId: string | null;
  role: string | null;
  rideLinked: boolean;
  last: any;
  verified: number;
  total: number;
  queued: number;
  next: { at: number; intervalMs: number } | null;
  proof: any;
  finished: boolean;
  message: string;
  sensors: { gps: "waiting" | "on" | "denied" | "none"; accuracyM: number | null; motion: "waiting" | "on" | "denied" | "none"; awake: boolean };
  fix: { lat: number; lng: number; accuracyM: number; speed: number | null; heading: number | null; at: number } | null;
  trail: [number, number][][];
}

interface Saved {
  view: VerifyState;
  token: string;
  privateKey: string; // made for this session only
  seq: number;
  prevHash: string;
  queue: { payload: string; signature: string }[];
  startedAt: number;
  stoppingAt: number;
  lastSendAt: number;
}

const idle: VerifyState = {
  phase: "idle", sessionId: null, role: null, rideLinked: false, last: null, verified: 0, total: 0, queued: 0, next: null,
  proof: null, finished: false, message: "", sensors: { gps: "waiting", accuracyM: null, motion: "waiting", awake: false }, fix: null, trail: [],
};

let saved: Saved | null = null;
let loaded = false;
let view: VerifyState = idle;
const listeners = new Set<() => void>();
export const getVerifyState = () => view;
export function subscribeVerify(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
function publish(next: VerifyState) {
  view = next;
  listeners.forEach((fn) => fn());
}

async function load() {
  if (loaded) return;
  try {
    const raw = await AsyncStorage.getItem(STORE);
    saved = raw ? JSON.parse(raw) : null;
  } catch { saved = null; }
  loaded = true;
  if (saved) publish(saved.view);
}
async function save(patch: Partial<VerifyState> = {}) {
  if (!saved) return publish({ ...view, ...patch });
  saved.view = { ...saved.view, ...patch, queued: saved.queue.length };
  publish(saved.view);
  await AsyncStorage.setItem(STORE, JSON.stringify(saved));
}

/* One thing at a time: location wake-ups and taps can arrive together. */
let chain: Promise<unknown> = Promise.resolve();
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(async () => { await load(); return fn(); });
  chain = run.catch((e) => console.warn("[TapVerify]", e?.message ?? e));
  return run;
}

/* XMLHttpRequest, not fetch: its time limit is kept natively, so a hung request cannot stall
   background checks (JavaScript timers do not run there, and Android's default is no limit). */
function call(path: string, body?: unknown, token?: string) {
  return new Promise<{ status: number; ok: boolean; body: any }>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(body === undefined && !token ? "GET" : "POST", new URL(path, getApiUrl()).href);
    xhr.setRequestHeader("Content-Type", "application/json");
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.timeout = 15_000;
    xhr.onload = () => {
      let json: any = {};
      try { json = JSON.parse(xhr.responseText); } catch { /* empty answer */ }
      resolve({ status: xhr.status, ok: xhr.status >= 200 && xhr.status < 300, body: json });
    };
    xhr.onerror = xhr.ontimeout = () => reject(new Error("offline"));
    xhr.send(body === undefined ? null : JSON.stringify(body));
  });
}

async function stopSensors() {
  motion?.stop();
  if (await Location.hasStartedLocationUpdatesAsync(TASK).catch(() => false)) {
    await Location.stopLocationUpdatesAsync(TASK).catch(() => {});
  }
}

async function startSensors() {
  const hasMotion = motion!.start(MAX_RUN_MS);
  if (!(await Location.hasStartedLocationUpdatesAsync(TASK))) {
    await Location.startLocationUpdatesAsync(TASK, {
      accuracy: Location.Accuracy.High,
      timeInterval: 5000,
      distanceInterval: 0,
      pausesUpdatesAutomatically: false,
      foregroundService: {
        notificationTitle: "Tap to Verify is running",
        notificationBody: "Checks every 2 to 3 minutes. Open the app to stop.",
        notificationColor: "#00B14F",
      },
    });
  }
  return hasMotion;
}

/** End on this phone only (nothing more can be sent for this session). */
async function end(message: string, proof: any = null) {
  await stopSensors();
  if (saved) Object.assign(saved, { queue: [], privateKey: "", token: "" });
  // Nothing exact is kept on the phone once it is over.
  await save({ phase: "idle", next: null, proof, finished: true, message, sensors: idle.sensors, fix: null, trail: [] });
}

async function send() {
  const s = saved!;
  s.lastSendAt = Date.now();
  while (s.queue.length) {
    let r: Awaited<ReturnType<typeof call>>;
    try { r = await call("/api/verify-pulse", s.queue[0]); } catch { return; } // offline: try again later
    if (r.status === 429 || r.status >= 500) return;
    s.queue.shift();
    if (r.ok) {
      await save({
        last: r.body, verified: r.body.verifiedCount, total: r.body.verifiedCount + r.body.unverifiedCount,
        rideLinked: r.body.ride.linked, trail: r.body.path ? [...s.view.trail, r.body.path].slice(-30) : s.view.trail,
        message: s.view.phase === "stopping" ? s.view.message : "",
      });
      if (r.body.ride.over && s.view.phase === "running") await beginStop("Your ride is over. Sealing the proof.");
    } else if (["session_closed", "no_session", "session_full"].includes(r.body.code)) {
      return end(r.body.message || "This session has ended.");
    } else {
      await save({ message: r.body.message || "A check was refused" });
    }
  }
}

async function beginStop(message: string) {
  saved!.stoppingAt = Date.now();
  await save({ phase: "stopping", next: null, message });
}

/** Seal the session once every saved check has arrived. */
async function finish() {
  const s = saved!;
  if (s.queue.length) await send();
  if (s.view.phase !== "stopping") return;
  if (!s.queue.length) {
    try {
      const r = await call(`/api/verify/sessions/${s.view.sessionId}/stop`, {}, s.token);
      if (r.ok) return end("", r.body.proof);
      if (r.status < 500 && r.status !== 429) return end(r.body.message || "Could not finish the session");
    } catch { /* offline */ }
  }
  if (Date.now() - s.stoppingAt > GIVE_UP_SENDING_MS) return end("No connection. The server closes the session and emails what it received.");
  await save({ message: "Waiting for a connection to send the last checks." });
}

async function check(now: number) {
  const s = saved!;
  const fix = s.view.fix!;
  const reading = motion!.read();
  // Give the motion sensor a moment to collect before settling for none.
  if (reading.variance == null && now < s.view.next!.at + 30_000) return;
  const started = Date.now();
  let latencyMs: number | null = null;
  try { await call("/api/verify/ping"); latencyMs = Date.now() - started; } catch { /* offline */ }
  const payload = JSON.stringify({
    v: 1, sessionId: s.view.sessionId, seq: s.seq + 1, prevHash: s.prevHash, ts: Date.now(),
    lat: fix.lat, lng: fix.lng,
    speedKmh: fix.speed == null || fix.speed < 0 ? null : fix.speed * 3.6,
    heading: fix.heading == null || fix.heading < 0 || fix.heading > 360 ? null : fix.heading,
    accuracyM: fix.accuracyM, accelVar: reading.variance, accelPeak: reading.peak, latencyMs,
  });
  const signature = signPayload(s.privateKey, payload);
  s.seq += 1;
  s.prevHash = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, `${payload}.${signature}`);
  s.queue.push({ payload, signature });
  const intervalMs = 120_000 + Math.floor(Math.random() * 60_001);
  await save({ next: { at: Date.now() + intervalMs, intervalMs } });
  await send();
}

async function wake(locations: Location.LocationObject[]) {
  if (!saved || (saved.view.phase !== "running" && saved.view.phase !== "stopping")) return stopSensors();
  if (saved.view.phase === "stopping") return finish();
  const now = Date.now();
  if (now - saved.startedAt > MAX_RUN_MS) {
    await beginStop("Stopped after 12 hours.");
    return finish();
  }
  const l = locations[locations.length - 1];
  if (l) {
    const hasMotion = motion!.start(MAX_RUN_MS - (now - saved.startedAt)); // no-op while running
    const c = l.coords;
    await save({
      fix: { lat: c.latitude, lng: c.longitude, accuracyM: c.accuracy ?? 9999, speed: c.speed, heading: c.heading, at: l.timestamp },
      sensors: { gps: "on", accuracyM: c.accuracy == null ? null : Math.round(c.accuracy), motion: hasMotion ? "on" : "none", awake: false },
    });
  }
  const { fix, next } = saved.view;
  if (fix && next && now >= next.at && now - fix.at < 5 * 60_000) await check(now);
  else if (saved.queue.length && now - saved.lastSendAt > 30_000) await send();
  if ((saved.view.phase as VerifyState["phase"]) === "stopping") await finish(); // a check can end the ride
}

export function startVerify() {
  return locked(async () => {
    if (!backgroundVerifyAvailable || view.phase !== "idle") return;
    const token = await getAuthToken();
    if (!token) return;
    saved = null;
    publish({ ...idle, phase: "starting" });
    const fail = async (message: string) => {
      await AsyncStorage.removeItem(STORE);
      saved = null;
      publish({ ...idle, message });
    };
    const permission = await Location.getForegroundPermissionsAsync();
    if (!permission.granted) return fail("Allow location for this app, then tap the circle again.");
    const key = makeKey((n) => Crypto.getRandomBytes(n));
    let r: Awaited<ReturnType<typeof call>>;
    try {
      r = await call("/api/verify/sessions", { publicKey: key.publicKey, tzOffsetMin: new Date().getTimezoneOffset() }, token);
    } catch { return fail("You are offline. Go online to start."); }
    if (!r.ok) return fail(r.body.message || "Could not start");
    const now = Date.now();
    saved = {
      view: { ...idle, phase: "running", sessionId: r.body.sessionId, role: r.body.role, rideLinked: r.body.rideLinked, next: { at: now + 12_000, intervalMs: 12_000 } },
      token, privateKey: key.privateKey, seq: 0, prevHash: "0".repeat(64), queue: [], startedAt: now, stoppingAt: 0, lastSendAt: now,
    };
    await save();
    try {
      const hasMotion = await startSensors();
      await save({ sensors: { ...idle.sensors, motion: hasMotion ? "waiting" : "none" } });
    } catch {
      await call(`/api/verify/sessions/${r.body.sessionId}/stop`, {}, token).catch(() => {});
      await stopSensors();
      await fail("Checks could not start in the background. Allow location and try again.");
    }
  });
}

export function stopVerify() {
  return locked(async () => {
    if (!saved || saved.view.phase !== "running") return;
    await beginStop("");
    await finish();
  });
}

/** Stop and forget everything, so the next person on this phone sees nothing of it. */
export function signOutVerify() {
  return locked(async () => {
    if (saved?.view.phase === "running") { await beginStop(""); await finish(); }
    await stopSensors();
    await AsyncStorage.removeItem(STORE);
    saved = null;
    publish(idle);
  });
}

/** Called when the screen opens: restart what Android stopped, or finish what was left. */
export function resumeVerify() {
  return locked(async () => {
    if (!backgroundVerifyAvailable || !saved) return;
    if (saved.view.phase === "stopping") return finish();
    if (saved.view.phase === "running") await startSensors().catch(() => {});
  });
}

if (Platform.OS === "android") {
  TaskManager.defineTask(TASK, async ({ data, error }) => {
    if (error) return;
    await locked(() => wake((data as { locations?: Location.LocationObject[] })?.locations ?? []));
  });
  if (backgroundVerifyAvailable) void locked(async () => {});
}
