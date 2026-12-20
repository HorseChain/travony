/**
 * Offline-first trip checkpoints for T Driver.
 *
 * The phone keeps the real start/end GPS fix and timestamp, signs each one with
 * a device-held Ed25519 key, and queues it locally. Whenever the network is
 * back the queue is uploaded and the server verifies every signature. A tunnel
 * or dead zone therefore never blocks starting, completing or being paid for a
 * ride: status changes made offline are queued too and replayed in order.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import * as Crypto from "expo-crypto";
import * as Location from "expo-location";
import { ed25519 } from "@noble/curves/ed25519";
import { apiRequest, ApiError } from "@/lib/query-client";

const KEY_STORE = "travony.device.ed25519.v1";
const KEY_REGISTERED = "travony.device.registered.v1";
const QUEUE_KEY = "travony.trip.queue.v1";
const SEQ_PREFIX = "travony.trip.seq.";
const MAX_QUEUE = 500;

type QueuedCheckpoint = {
  type: "checkpoint";
  rideId: string;
  seq: number;
  kind: "start" | "point" | "end";
  lat: number;
  lng: number;
  deviceTs: number;
  signatureHex: string;
  publicKeyHex: string;
};

type QueuedStatus = {
  type: "status";
  rideId: string;
  status: string;
  deviceIso: string;
};

type QueueItem = QueuedCheckpoint | QueuedStatus;

const toHex = (b: Uint8Array) => Array.from(b).map((x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));

async function getPrivateKey(): Promise<Uint8Array> {
  const existing = await SecureStore.getItemAsync(KEY_STORE);
  if (existing && /^[0-9a-f]{64}$/.test(existing)) return fromHex(existing);
  const fresh = Crypto.getRandomBytes(32);
  await SecureStore.setItemAsync(KEY_STORE, toHex(fresh));
  return fresh;
}

async function readQueue(): Promise<QueueItem[]> {
  try {
    const raw = await AsyncStorage.getItem(QUEUE_KEY);
    return raw ? (JSON.parse(raw) as QueueItem[]) : [];
  } catch {
    return [];
  }
}

async function writeQueue(items: QueueItem[]): Promise<void> {
  await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(items.slice(-MAX_QUEUE)));
}

// Serialise queue edits so a flush and a new checkpoint never overwrite each other.
let chain: Promise<unknown> = Promise.resolve();
function withQueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => undefined);
  return next;
}

/** Must match the server's checkpointMessage() byte for byte. */
function checkpointMessage(p: { rideId: string; seq: number; kind: string; lat: number; lng: number; deviceTs: number }): string {
  return `travony.cp/1|${p.rideId}|${p.seq}|${p.kind}|${p.lat.toFixed(6)}|${p.lng.toFixed(6)}|${p.deviceTs}`;
}

async function nextSeq(rideId: string): Promise<number> {
  const raw = await AsyncStorage.getItem(SEQ_PREFIX + rideId);
  const n = raw ? parseInt(raw, 10) + 1 : 0;
  await AsyncStorage.setItem(SEQ_PREFIX + rideId, String(n));
  return n;
}

async function currentFix(): Promise<{ lat: number; lng: number } | null> {
  try {
    const perm = await Location.getForegroundPermissionsAsync();
    if (!perm.granted) return null;
    const last = await Location.getLastKnownPositionAsync({ maxAge: 60_000 });
    if (last) return { lat: last.coords.latitude, lng: last.coords.longitude };
    const cur = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
    return { lat: cur.coords.latitude, lng: cur.coords.longitude };
  } catch {
    return null;
  }
}

/**
 * Sign and queue a checkpoint using the phone's own clock and GPS. Never
 * throws and never waits on the network: a failure here must not block a ride.
 */
export async function recordCheckpoint(rideId: string, kind: "start" | "point" | "end"): Promise<void> {
  try {
    const fix = await currentFix();
    if (!fix) return;
    const deviceTs = Date.now();
    const priv = await getPrivateKey();
    const publicKeyHex = toHex(ed25519.getPublicKey(priv));
    await withQueue(async () => {
      const seq = await nextSeq(rideId);
      const msg = checkpointMessage({ rideId, seq, kind, lat: fix.lat, lng: fix.lng, deviceTs });
      const signatureHex = toHex(ed25519.sign(new TextEncoder().encode(msg), priv));
      const q = await readQueue();
      q.push({ type: "checkpoint", rideId, seq, kind, lat: fix.lat, lng: fix.lng, deviceTs, signatureHex, publicKeyHex });
      await writeQueue(q);
    });
  } catch (e) {
    console.warn("[checkpoints] record failed:", (e as Error)?.message);
  }
}

/** Keep a status change (started / completed) to replay once the phone is back online. */
export async function queueStatusUpdate(rideId: string, status: string): Promise<void> {
  await withQueue(async () => {
    const q = await readQueue();
    q.push({ type: "status", rideId, status, deviceIso: new Date().toISOString() });
    await writeQueue(q);
  });
}

export async function pendingQueueCount(): Promise<number> {
  return (await readQueue()).length;
}

async function ensureDeviceKeyRegistered(force = false): Promise<void> {
  if (!force && (await AsyncStorage.getItem(KEY_REGISTERED)) === "1") return;
  const priv = await getPrivateKey();
  await apiRequest("/api/driver/device-key", {
    method: "POST",
    body: JSON.stringify({ publicKeyHex: toHex(ed25519.getPublicKey(priv)) }),
    headers: { "Content-Type": "application/json" },
  });
  await AsyncStorage.setItem(KEY_REGISTERED, "1");
}

const isNetworkError = (e: unknown) => e instanceof ApiError && e.code === "NETWORK_ERROR";

let flushing = false;

/**
 * Upload everything queued, oldest first. Stops quietly on the first network
 * error and tries again next time. Status updates go before checkpoints so the
 * ride is completed (and paid) as soon as the phone reconnects.
 */
export async function flushTripQueue(): Promise<void> {
  if (flushing) return;
  flushing = true;
  try {
    const snapshot = await readQueue();
    if (snapshot.length === 0) return;
    const done = new Set<QueueItem>();

    for (const item of snapshot.filter((i): i is QueuedStatus => i.type === "status")) {
      try {
        await apiRequest(`/api/rides/${item.rideId}`, {
          method: "PATCH",
          body: JSON.stringify({
            status: item.status,
            ...(item.status === "completed" ? { completedAt: item.deviceIso } : {}),
            ...(item.status === "started" || item.status === "in_progress" ? { startedAt: item.deviceIso } : {}),
          }),
          headers: { "Content-Type": "application/json" },
        });
        done.add(item);
      } catch (e) {
        if (isNetworkError(e)) break;
        // 4xx: the server already moved past this step (or refused it) — drop it.
        if (e instanceof ApiError && e.statusCode >= 400 && e.statusCode < 500) done.add(item);
        else break;
      }
    }

    const byRide = new Map<string, QueuedCheckpoint[]>();
    for (const item of snapshot) {
      if (item.type === "checkpoint") byRide.set(item.rideId, [...(byRide.get(item.rideId) || []), item]);
    }
    for (const [rideId, items] of byRide) {
      try {
        await ensureDeviceKeyRegistered();
        let res = await apiRequest(`/api/rides/${rideId}/checkpoints`, {
          method: "POST",
          body: JSON.stringify({ checkpoints: items.map(({ type: _t, rideId: _r, ...rest }) => rest) }),
          headers: { "Content-Type": "application/json" },
        });
        if (res?.results?.some((r: any) => r.reason === "unknown_device_key")) {
          await ensureDeviceKeyRegistered(true);
          res = await apiRequest(`/api/rides/${rideId}/checkpoints`, {
            method: "POST",
            body: JSON.stringify({ checkpoints: items.map(({ type: _t, rideId: _r, ...rest }) => rest) }),
            headers: { "Content-Type": "application/json" },
          });
        }
        for (const it of items) done.add(it); // accepted, duplicate or rejected: nothing more to retry
      } catch (e) {
        if (isNetworkError(e)) break;
        if (e instanceof ApiError && e.statusCode >= 400 && e.statusCode < 500) items.forEach((it) => done.add(it));
      }
    }

    if (done.size > 0) {
      await withQueue(async () => {
        const current = await readQueue();
        const key = (i: QueueItem) => (i.type === "status" ? `s|${i.rideId}|${i.status}|${i.deviceIso}` : `c|${i.rideId}|${i.seq}`);
        const finished = new Set(Array.from(done).map(key));
        await writeQueue(current.filter((i) => !finished.has(key(i))));
      });
    }
  } finally {
    flushing = false;
  }
}
