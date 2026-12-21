/**
 * GMP-1 federation API: three small versioned endpoints for outside systems
 * (hotel kiosks, AI agents, other apps). Same partner API keys, scopes, plan
 * quotas and per-minute rate limits as the rest of the partner API.
 *
 *   POST /api/v1/intent/quote       (pricing:read)  fare + split + 60 s single-use lock
 *   POST /api/v1/dispatch/book      (rides:write)   book against a valid quote
 *   POST /api/v1/webhooks/subscribe (rides:read)    signed trip.* events with retries
 *   GET  /api/v1/trips/:id          (rides:read)    state, chain check and Merkle proof link
 *
 * Every path is also served without the /api prefix (/v1/...).
 *
 * Booking goes through createBrainRide, the single booking path every other
 * channel uses. A ride booked here carries its quote row, which is how the
 * settlement engine knows an integrator is on the trip (7% treasury / 3%
 * integrator instead of 10% treasury).
 */
import { Router, type Request, type Response } from "express";
import { randomBytes, randomUUID } from "crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "./db";
import { agentWebhooks, agentWebhookDeliveries, tripQuotes, tripEvents, merkleLeaves, rides } from "@shared/schema";
import { requirePartner } from "./partnerApi";
import { computeSplit, toMinor, minorToDecimal } from "./settlement";
import * as brain from "./bookingBrain";
import { assertWebhookUrlShape, assertResolvesPublic, kickWebhookDeliveries, ToolError } from "./agentGateway";
import { canonicalJson, signCanonicalString } from "./gmpCommon";
import { onTripEvent, syncTripState, verifyTripChain } from "./tripKernel";
import { publicTrackUrl } from "./trackLinks";

export const QUOTE_LOCK_SECONDS = 60;
export const FEDERATION_EVENTS = ["trip.state_changed", "trip.telemetry", "trip.arrival"] as const;

export const federationRouter = Router();

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export function splitBreakdown(fareMinor: number, feePercent: number) {
  const s = computeSplit(fareMinor, feePercent, false, { integrator: true });
  return {
    fare_minor: s.grossMinor,
    driver_minor: s.driverMinor,
    treasury_minor: s.platformMinor,
    integrator_minor: s.partnerMinor,
    fee_bps: s.feeBps,
    integrator_bps: s.partnerBps,
    tips: "Tips are paid 100% to the driver and are never part of the fee base.",
  };
}

export function quoteIsUsable(q: { consumedAt: Date | null; expiresAt: Date }, now = new Date()): "ok" | "used" | "expired" {
  if (q.consumedAt) return "used";
  if (q.expiresAt.getTime() <= now.getTime()) return "expired";
  return "ok";
}

function parsePoint(v: any, name: string): { lat: number; lng: number; address?: string } {
  const lat = Number(v?.lat), lng = Number(v?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new ToolError("INVALID_POINT", `${name} must be { lat, lng } in decimal degrees.`, 400);
  }
  return { lat, lng, address: typeof v?.address === "string" ? v.address.slice(0, 200) : undefined };
}

function sendError(res: Response, err: any) {
  if (err instanceof ToolError) return res.status(err.httpStatus).json({ error: err.code, code: err.code, message: err.message, ...(err.extra || {}) });
  console.error("[Federation] error:", err?.message || err);
  res.status(500).json({ error: "INTERNAL", code: "INTERNAL", message: "Something went wrong." });
}

// ---------------------------------------------------------------------------
// Quote
// ---------------------------------------------------------------------------

export async function createQuote(keyId: string, body: any) {
  const pickup = parsePoint(body?.pickup, "pickup");
  const dropoff = parsePoint(body?.dropoff, "dropoff");
  const quote = await brain.getQuote(pickup, dropoff);
  if (!quote.estimates.length) throw new ToolError("NO_SERVICE", "No service types available for this route.", 422);
  const wanted = typeof body?.service_type_id === "string" ? body.service_type_id : undefined;
  const choice = (wanted && quote.estimates.find((e) => e.id === wanted)) || quote.estimates[0];
  if (wanted && choice.id !== wanted) throw new ToolError("UNKNOWN_SERVICE_TYPE", "service_type_id is not offered for this route.", 422);
  const fareMinor = toMinor(choice.fare);
  const breakdown = splitBreakdown(fareMinor, quote.feePercent);
  const expiresAt = new Date(Date.now() + QUOTE_LOCK_SECONDS * 1000);
  const id = randomUUID();
  const snapshot = {
    breakdown,
    choice: { id: choice.id, type: choice.type, label: choice.label },
    region_code: quote.regionCode, fee_percent: quote.feePercent, distance_km: quote.distanceKm, duration_min: quote.durationMin,
    pickup_address: pickup.address ?? null, dropoff_address: dropoff.address ?? null,
  };
  const signed = {
    quote_id: id, key_id: keyId, fare_minor: fareMinor, currency: quote.currency, service_type_id: choice.id,
    pickup: { lat: pickup.lat, lng: pickup.lng }, dropoff: { lat: dropoff.lat, lng: dropoff.lng }, expires_at: expiresAt.toISOString(),
  };
  const signature = signCanonicalString(canonicalJson(signed));
  await db.insert(tripQuotes).values({
    id, keyId, pickupLat: String(pickup.lat), pickupLng: String(pickup.lng), dropoffLat: String(dropoff.lat), dropoffLng: String(dropoff.lng),
    serviceTypeId: choice.id, fareMinor, currency: quote.currency, split: snapshot, expiresAt, signature,
  });
  return {
    quote_id: id,
    expires_at: expiresAt.toISOString(),
    lock_seconds: QUOTE_LOCK_SECONDS,
    single_use: true,
    fare: { amount: minorToDecimal(fareMinor), minor: fareMinor, currency: quote.currency },
    service_type: { id: choice.id, label: choice.label },
    distance_km: Math.round(quote.distanceKm * 10) / 10,
    duration_min: quote.durationMin,
    split: breakdown,
    signature: { algorithm: "Ed25519 over canonical JSON (sorted keys)", over: signed, value: signature },
  };
}

federationRouter.post(["/api/v1/intent/quote", "/v1/intent/quote"], requirePartner("pricing:read"), async (req: Request, res: Response) => {
  try { res.json(await createQuote(req.apiKey!.keyId, req.body)); }
  catch (err) { sendError(res, err); }
});

// ---------------------------------------------------------------------------
// Book
// ---------------------------------------------------------------------------

export async function bookFromQuote(keyId: string, body: any) {
  const quoteId = String(body?.quote_id || "");
  const idem = String(body?.idempotency_key || "").trim();
  if (!quoteId) throw new ToolError("QUOTE_REQUIRED", "quote_id is required (from POST /v1/intent/quote).", 400);
  if (!idem || idem.length > 128) throw new ToolError("IDEMPOTENCY_KEY_REQUIRED", "idempotency_key (<=128 chars) is required.", 400);
  const riderPhone = String(body?.rider?.phone || "").replace(/[^0-9+]/g, "");
  if (riderPhone.replace(/[^0-9]/g, "").length < 8) throw new ToolError("RIDER_PHONE_REQUIRED", "rider.phone (E.164) is required.", 400);

  const [q] = await db.select().from(tripQuotes).where(and(eq(tripQuotes.id, quoteId), eq(tripQuotes.keyId, keyId))).limit(1);
  if (!q) throw new ToolError("QUOTE_NOT_FOUND", "No such quote for this API key.", 404);

  // A retry with the same idempotency key returns the same booking.
  if (q.consumedAt && q.idempotencyKey === idem && q.rideId) {
    const [existing] = await db.select().from(rides).where(eq(rides.id, q.rideId)).limit(1);
    if (existing) return { ...(await describeTrip(existing, q)), replayed: true };
  }
  const state = quoteIsUsable(q);
  if (state === "expired") throw new ToolError("QUOTE_EXPIRED", `The ${QUOTE_LOCK_SECONDS}-second price lock ended. Request a new quote.`, 410);
  if (state === "used") throw new ToolError("QUOTE_ALREADY_USED", "This quote was already booked. Each quote can be used once.", 409, { rideId: q.rideId });

  // Atomic single-use claim: only one concurrent request can flip consumed_at.
  const presetRideId = randomUUID();
  const claimed = await db.update(tripQuotes)
    .set({ consumedAt: new Date(), rideId: presetRideId, integratorKeyId: keyId, idempotencyKey: idem })
    .where(and(eq(tripQuotes.id, quoteId), sql`${tripQuotes.consumedAt} IS NULL`, sql`${tripQuotes.expiresAt} > now()`))
    .returning();
  if (!claimed.length) {
    const [again] = await db.select().from(tripQuotes).where(eq(tripQuotes.id, quoteId)).limit(1);
    if (again && quoteIsUsable(again) === "expired") throw new ToolError("QUOTE_EXPIRED", `The ${QUOTE_LOCK_SECONDS}-second price lock ended. Request a new quote.`, 410);
    throw new ToolError("QUOTE_ALREADY_USED", "This quote was already booked. Each quote can be used once.", 409);
  }

  const snap: any = q.split;
  const pickup = { lat: Number(q.pickupLat), lng: Number(q.pickupLng), address: snap.pickup_address || `Pinned location (${Number(q.pickupLat).toFixed(4)}, ${Number(q.pickupLng).toFixed(4)})` };
  const dropoff = { lat: Number(q.dropoffLat), lng: Number(q.dropoffLng), address: snap.dropoff_address || `Pinned location (${Number(q.dropoffLat).toFixed(4)}, ${Number(q.dropoffLng).toFixed(4)})` };
  try {
    const rider = await brain.ensureUserByPhone(riderPhone, typeof body?.rider?.name === "string" ? body.rider.name.slice(0, 80) : undefined, "federation");
    const result = await brain.createBrainRide({
      userId: rider.id,
      pickup, dropoff,
      choice: { id: snap.choice.id, type: snap.choice.type, label: snap.choice.label, fare: q.fareMinor / 100 },
      quote: { regionCode: snap.region_code, currency: q.currency, feePercent: snap.fee_percent, distanceKm: snap.distance_km, durationMin: snap.duration_min },
      paymentMethod: "cash",
      withShareToken: true,
      channel: "federation",
      presetRideId,
    });
    await syncTripState(result.ride.id).catch(() => {});
    return { ...(await describeTrip(result.ride, q)), replayed: false };
  } catch (err: any) {
    // Booking never produced a ride: give the quote back if its lock has not run out.
    await db.update(tripQuotes).set({ consumedAt: null, rideId: null, integratorKeyId: null, idempotencyKey: null })
      .where(and(eq(tripQuotes.id, quoteId), sql`${tripQuotes.expiresAt} > now()`)).catch(() => {});
    if (err instanceof brain.EngagedRideError) throw new ToolError("RIDER_ENGAGED", "This rider already has a ride in progress.", 409);
    throw err;
  }
}

async function describeTrip(ride: any, q: { fareMinor: number; currency: string; split: any }) {
  const [last] = await db.select().from(tripEvents).where(eq(tripEvents.tripId, ride.id)).orderBy(sql`seq DESC`).limit(1);
  return {
    trip_id: ride.id,
    state: last?.newState ?? "INTENT_CREATED",
    ride_status: ride.status,
    fare: { amount: minorToDecimal(q.fareMinor), minor: q.fareMinor, currency: q.currency },
    split: (q.split as any)?.breakdown,
    pickup_otp: ride.pickupOtp ?? ride.otp ?? undefined,
    tracking_url: publicTrackUrl(ride.shareToken),
  };
}

federationRouter.post(["/api/v1/dispatch/book", "/v1/dispatch/book"], requirePartner("rides:write"), async (req: Request, res: Response) => {
  try { res.status(201).json(await bookFromQuote(req.apiKey!.keyId, req.body)); }
  catch (err) { sendError(res, err); }
});

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

federationRouter.post(["/api/v1/webhooks/subscribe", "/v1/webhooks/subscribe"], requirePartner("rides:read"), async (req: Request, res: Response) => {
  try {
    const url = String(req.body?.url || "");
    const parsed = assertWebhookUrlShape(url);
    try { await assertResolvesPublic(parsed.hostname); }
    catch (e: any) { throw new ToolError("INVALID_URL", `Webhook host rejected: ${e?.message || "must resolve to a public IP"}.`, 400); }
    const events: string[] = Array.isArray(req.body?.events) && req.body.events.length ? req.body.events.map(String) : [...FEDERATION_EVENTS];
    const bad = events.filter((e) => !(FEDERATION_EVENTS as readonly string[]).includes(e));
    if (bad.length) throw new ToolError("INVALID_EVENTS", `Unknown events: ${bad.join(", ")}. Choose from ${FEDERATION_EVENTS.join(", ")}.`, 400);
    const keyId = req.apiKey!.keyId;
    const existing = await db.select().from(agentWebhooks).where(and(eq(agentWebhooks.keyId, keyId), eq(agentWebhooks.isActive, true)));
    if (existing.length >= 3) throw new ToolError("TOO_MANY_WEBHOOKS", "Up to 3 active webhook endpoints per key. Delete one first.", 409);
    const secret = `whsec_${randomBytes(24).toString("hex")}`;
    const [hook] = await db.insert(agentWebhooks).values({ keyId, url, secret, events }).returning();
    res.status(201).json({
      id: hook.id, url: hook.url, events, secret,
      warning: "Store this secret now; it is not shown again. Each delivery has X-Travony-Signature: t=<unix>,v1=<hex> where v1 = HMAC-SHA256(secret, `${t}.${rawBody}`). Failed deliveries retry after 1, 5, 15, 60 and 180 minutes. trip.state_changed bodies also carry the platform's Ed25519 signature of the chained event.",
    });
  } catch (err) { sendError(res, err); }
});

async function queueTripEvent(tripId: string, event: string, payload: Record<string, any>) {
  const [quote] = await db.select({ keyId: tripQuotes.integratorKeyId }).from(tripQuotes).where(eq(tripQuotes.rideId, tripId)).limit(1);
  if (!quote?.keyId) return; // not a federation trip
  const hooks = await db.select().from(agentWebhooks).where(and(eq(agentWebhooks.keyId, quote.keyId), eq(agentWebhooks.isActive, true)));
  const targets = hooks.filter((h) => (h.events ?? []).includes(event));
  if (!targets.length) return;
  await db.insert(agentWebhookDeliveries).values(targets.map((h) => ({ webhookId: h.id, rideId: tripId, event, payload })));
  kickWebhookDeliveries();
}

// Kernel events -> trip.state_changed (+ trip.arrival).
onTripEvent((ev) => {
  (async () => {
    const [row] = await db.select().from(tripEvents).where(and(eq(tripEvents.tripId, ev.tripId), eq(tripEvents.seq, ev.seq))).limit(1);
    if (!row) return;
    const base = {
      trip_id: ev.tripId, seq: ev.seq, prev_state: ev.prevState, new_state: ev.newState, timestamp_utc: ev.at.toISOString(),
      event_hash: row.eventHash, prev_state_hash: row.prevStateHash, platform_signature: row.signature,
    };
    await queueTripEvent(ev.tripId, "trip.state_changed", { event: "trip.state_changed", ...base });
    if (ev.newState === "DRIVER_ARRIVED") await queueTripEvent(ev.tripId, "trip.arrival", { event: "trip.arrival", trip_id: ev.tripId, timestamp_utc: ev.at.toISOString(), event_hash: row.eventHash });
  })().catch((e) => console.error("[Federation] webhook queue failed:", e?.message || e));
});

const lastTelemetry = new Map<string, number>();
/** Called from the telemetry route; sends at most one trip.telemetry per trip every 30 s, positions rounded to ~11 m. */
export function emitTripTelemetry(tripId: string, lat: number, lng: number, speed?: number): void {
  const now = Date.now();
  if (now - (lastTelemetry.get(tripId) ?? 0) < 30_000) return;
  lastTelemetry.set(tripId, now);
  if (lastTelemetry.size > 5000) for (const [k, t] of lastTelemetry) if (now - t > 600_000) lastTelemetry.delete(k);
  queueTripEvent(tripId, "trip.telemetry", {
    event: "trip.telemetry", trip_id: tripId, timestamp_utc: new Date(now).toISOString(),
    lat: Math.round(lat * 1e4) / 1e4, lng: Math.round(lng * 1e4) / 1e4, ...(Number.isFinite(speed) ? { speed_kmh: speed } : {}),
  }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Trip lookup (only trips this key booked)
// ---------------------------------------------------------------------------

federationRouter.get(["/api/v1/trips/:id", "/v1/trips/:id"], requirePartner("rides:read"), async (req: Request, res: Response) => {
  try {
    const [q] = await db.select().from(tripQuotes).where(and(eq(tripQuotes.rideId, req.params.id), eq(tripQuotes.integratorKeyId, req.apiKey!.keyId))).limit(1);
    if (!q) throw new ToolError("TRIP_NOT_FOUND", "No trip with that id was booked by this API key.", 404);
    const [ride] = await db.select().from(rides).where(eq(rides.id, req.params.id)).limit(1);
    const events = await db.select().from(tripEvents).where(eq(tripEvents.tripId, req.params.id)).orderBy(tripEvents.seq);
    const verdict = await verifyTripChain(req.params.id);
    const settled = events.find((e) => e.newState === "SETTLED_FINAL");
    const ledgerSeq = (settled?.payload as any)?.ledger_seq;
    let proof: any = null;
    if (ledgerSeq) {
      const [leaf] = await db.select({ b: merkleLeaves.batchNo }).from(merkleLeaves).where(eq(merkleLeaves.ledgerSeq, ledgerSeq)).limit(1);
      proof = { ledger_seq: ledgerSeq, batched: !!leaf, proof_url: `/api/merkle/proof/${ledgerSeq}`, verify_url: `/api/merkle/verify` };
    }
    res.json({
      trip_id: req.params.id, state: events[events.length - 1]?.newState ?? null, ride_status: ride?.status,
      chain: { ok: verdict.ok, events: verdict.events, head_hash: verdict.head_hash },
      events: events.map((e) => ({ seq: e.seq, new_state: e.newState, timestamp_utc: e.timestampUtc.toISOString(), event_hash: e.eventHash, inferred: !!(e.payload as any)?.inferred })),
      settlement_proof: proof,
    });
  } catch (err) { sendError(res, err); }
});
