import { Router, type Request, type Response } from "express";
import { publicTrackUrl } from "./trackLinks";
import { createHash, createHmac, createPrivateKey, createPublicKey, randomBytes, randomUUID, sign as edSign } from "crypto";
import { db } from "./db";
import { agentArrivalMoments, scheduledArrivals, agentBookings, agentWebhooks, agentWebhookDeliveries, apiKeys, rides, ridePosts, drivers, cities } from "@shared/schema";
import { eq, and, desc, gte, lte, sql, inArray } from "drizzle-orm";
import { requirePartner, getPlanTier } from "./partnerApi";
import {
  getQuote,
  createBrainRide,
  ensureUserByPhone,
  normalizePhone,
  EngagedRideError,
  type RideQuote,
  type FareEstimate,
} from "./bookingBrain";
import { cancelRideAsRider, RIDER_CANCELLABLE_STATUSES } from "./rideLifecycle";
import { detectRegionFromCoordinates, getRegionByCode } from "./regionService";
import { storage } from "./storage";
import { getAgoraViewerCount } from "./agoraStreaming";
import { latestStreamFrameTime, getLatestStreamFrame } from "./streamHighlights";

/**
 * Agent Gateway — Travony as a tool for external AIs.
 *
 * ChatGPT, Alexa, in-car assistants and other agents book rides through five
 * deterministic tools: list_service_types, get_quote, book_ride,
 * get_ride_status, cancel_ride. Exposed twice over the same core:
 *
 *   REST  /api/partner/v1/agent/*   (OpenAPI spec at .../openapi.json)
 *   MCP   POST /mcp                 (JSON-RPC 2.0, streamable-HTTP style)
 *
 * Invariants:
 *  - All money fields are server-derived (quote → book re-derives everything
 *    from pickup coords; the agent never supplies a fare).
 *  - Bookings are idempotent per (API key, Idempotency-Key) — a retried tool
 *    call replays the stored response instead of creating a second ride.
 *  - Every booking carries the acting agent's identity (X-Agent-Id).
 *  - Per-key daily spend caps (approximate USD, cap-enforcement only).
 *  - Ride status transitions push signed webhooks (HMAC, Stripe-style header)
 *    with durable retries.
 *  - Completed bookings have an Ed25519 server-signed receipt anyone can
 *    verify against GET .../public-key.
 */

// ---------------------------------------------------------------------------
// Spend caps — approximate USD conversion used ONLY to enforce abuse caps.
// Never surfaced as a price to riders or agents; real money stays in the
// ride's own currency, engine-computed.
// ---------------------------------------------------------------------------

const FX_TO_USD: Record<string, number> = {
  USD: 1, AED: 0.2723, SAR: 0.2667, BDT: 0.0091, PKR: 0.0036, INR: 0.012,
  MXN: 0.059, EUR: 1.1, GBP: 1.3, EGP: 0.021, NGN: 0.00065, KES: 0.0077,
};

function toUsdApprox(amount: number, currency: string): number {
  const rate = FX_TO_USD[currency?.toUpperCase?.() || ""] ?? 1; // unknown → conservative 1:1
  return amount * rate;
}

const DEFAULT_DAILY_SPEND_CAP_USD: Record<string, number> = {
  free: 50,
  starter: 500,
  growth: 5000,
};

function dailySpendCapUsd(key: { planTier: string }, overrideCap: string | null | undefined): number {
  if (overrideCap != null) {
    const n = Number(overrideCap);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return DEFAULT_DAILY_SPEND_CAP_USD[getPlanTier(key.planTier).id] ?? DEFAULT_DAILY_SPEND_CAP_USD.free;
}

// ---------------------------------------------------------------------------
// Receipt signing — deterministic Ed25519 keypair derived from SESSION_SECRET
// so it survives restarts/deploys without a new secret to manage. Publicly
// verifiable: anyone can check a receipt against GET .../public-key.
// ---------------------------------------------------------------------------

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function receiptKeys() {
  const seed = createHash("sha256")
    .update(`travony-agent-receipts:${process.env.SESSION_SECRET || "dev-only-seed"}`)
    .digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = createPublicKey(privateKey);
  return { privateKey, publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString() };
}

const RECEIPT_KEYS = receiptKeys();

/** Stable stringify: objects get sorted keys so signatures are reproducible. */
function canonicalJson(value: any): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function signReceipt(payload: Record<string, any>): { payload: any; canonical: string; signature: string; publicKey: string; algorithm: string } {
  const canonical = canonicalJson(payload);
  const signature = edSign(null, Buffer.from(canonical, "utf8"), RECEIPT_KEYS.privateKey).toString("base64");
  return {
    payload,
    canonical,
    signature,
    publicKey: RECEIPT_KEYS.publicKeyPem,
    algorithm: "Ed25519 over canonical JSON (sorted keys, UTF-8)",
  };
}

/** Sign a canonical-JSON string with the platform's published Ed25519 key. */
export function signCanonicalString(canonical: string): string {
  return edSign(null, Buffer.from(canonical, "utf8"), RECEIPT_KEYS.privateKey).toString("base64");
}
export const PLATFORM_PUBLIC_KEY_PEM = RECEIPT_KEYS.publicKeyPem;
export { canonicalJson };

/** Coarse place summary — first address segment only, no exact coordinates. */
export function coarsePlace(address: string | null | undefined): string {
  return String(address || "").split(",")[0].trim() || "Unknown";
}

// ---------------------------------------------------------------------------
// Core tool implementations (shared by REST + MCP)
// ---------------------------------------------------------------------------

function num(v: any): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function parsePoint(raw: any, label: string): { lat: number; lng: number; address?: string } {
  const lat = num(raw?.lat);
  const lng = num(raw?.lng);
  if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new ToolError("INVALID_COORDS", `${label} must include numeric lat/lng.`);
  }
  return { lat, lng, address: typeof raw?.address === "string" ? raw.address.slice(0, 200) : undefined };
}

export class ToolError extends Error {
  code: string;
  httpStatus: number;
  extra?: Record<string, any>;
  constructor(code: string, message: string, httpStatus = 400, extra?: Record<string, any>) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.extra = extra;
  }
}

function baseUrl(): string {
  const domain = process.env.REPLIT_DOMAINS?.split(",")[0] || process.env.REPLIT_DEV_DOMAIN;
  return domain ? `https://${domain}` : "https://travony.replit.app";
}

async function coreListServiceTypes(args: { lat: any; lng: any }) {
  const p = parsePoint(args, "location");
  const regionCode = detectRegionFromCoordinates(p.lat, p.lng);
  const region = await getRegionByCode(regionCode).catch(() => null);
  const quote = await getQuote({ lat: p.lat, lng: p.lng }, { lat: p.lat + 0.045, lng: p.lng }); // ~5km probe for indicative fares
  return {
    regionCode,
    currency: region?.currency || quote.currency,
    serviceTypes: quote.estimates.map((e) => ({
      id: e.id,
      type: e.type,
      label: e.label,
      indicativeFare5km: e.fare,
    })),
    note: "indicativeFare5km is an engine-computed sample fare for a ~5km trip at this location. Use get_quote for a real route.",
  };
}

async function coreGetQuote(args: { pickup: any; dropoff: any }) {
  const pickup = parsePoint(args?.pickup, "pickup");
  const dropoff = parsePoint(args?.dropoff, "dropoff");
  const quote = await getQuote(pickup, dropoff);
  return {
    regionCode: quote.regionCode,
    currency: quote.currency,
    distanceKm: Number(quote.distanceKm.toFixed(2)),
    durationMin: quote.durationMin,
    options: quote.estimates.map((e) => ({ serviceTypeId: e.id, type: e.type, label: e.label, fare: e.fare })),
    disclaimer: "Fares are engine-computed at booking time from the pickup region. Quotes are live estimates.",
  };
}

interface KeyCtx { keyId: string; ownerId: string; planTier: string }

/** How long a pending intent may sit before a retry is allowed to rebook. */
const INTENT_STALE_MS = 2 * 60_000;

function buildBookingResponse(ride: any, extras: {
  serviceTypeId?: string; serviceTypeLabel?: string; agentId: string; idempotencyKey: string;
  driver?: { name: string; car: string; plate: string | null; etaMin: number | null } | null;
}) {
  return {
    rideId: ride.id,
    status: ride.status,
    fare: Number(ride.estimatedFare),
    currency: ride.currency,
    distanceKm: Number(ride.distance),
    serviceTypeId: extras.serviceTypeId ?? ride.rideType ?? undefined,
    serviceTypeLabel: extras.serviceTypeLabel ?? undefined,
    pickupOtp: ride.pickupOtp ?? ride.otp ?? undefined,
    trackingUrl: publicTrackUrl(ride.shareToken),
    driver: extras.driver ?? null,
    agentId: extras.agentId,
    idempotencyKey: extras.idempotencyKey,
  };
}

/** How a booking differs from a plain point-to-point ride (e.g. a fixed-fare corridor seat). */
interface BookVariant {
  prepare(): Promise<{ quote: any; choice: FareEstimate }>;
  create(riderId: string, presetRideId: string, prep: { quote: any; choice: FareEstimate }): Promise<any>;
}

async function coreBookRide(key: KeyCtx, agentId: string, args: any, variant?: BookVariant) {
  const idempotencyKey = String(args?.idempotencyKey || "").trim();
  if (!idempotencyKey || idempotencyKey.length > 128) {
    throw new ToolError("IDEMPOTENCY_KEY_REQUIRED", "Provide idempotencyKey (<=128 chars, unique per booking attempt). Retries with the same key return the same booking.", 400);
  }
  const riderPhone = String(args?.riderPhone || "").replace(/[^0-9+]/g, "");
  if (riderPhone.replace(/[^0-9]/g, "").length < 8) {
    throw new ToolError("RIDER_PHONE_REQUIRED", "riderPhone (E.164, e.g. +9715...) is required — it identifies the rider the agent is booking for.", 400);
  }
  const pickup = variant ? ({ lat: 0, lng: 0 } as any) : parsePoint(args?.pickup, "pickup");
  const dropoff = variant ? ({ lat: 0, lng: 0 } as any) : parsePoint(args?.dropoff, "dropoff");
  const serviceTypeId = typeof args?.serviceTypeId === "string" ? args.serviceTypeId : undefined;

  const rider = await ensureUserByPhone(riderPhone, typeof args?.riderName === "string" ? args.riderName.slice(0, 80) : undefined, "agent");

  // Phase 1 — under a PER-KEY advisory lock (serializes ALL bookings for this
  // key, so the spend-cap check-and-reserve cannot race across concurrent
  // requests with distinct idempotency keys), either replay/recover an
  // existing booking or commit a spend-reserving intent row BEFORE any ride
  // is created. If the process dies between ride creation and phase 3, a
  // retry finds the pending intent and adopts the created ride instead of
  // booking a second one.
  const phase1 = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`agw-book:${key.keyId}`}))`);

    const [existing] = await tx
      .select()
      .from(agentBookings)
      .where(and(eq(agentBookings.keyId, key.keyId), eq(agentBookings.idempotencyKey, idempotencyKey)))
      .limit(1);

    if (existing?.status === "booked" && existing.responseJson) {
      return { kind: "replay" as const, response: existing.responseJson as any };
    }

    if (existing?.status === "pending") {
      // A previous attempt reserved this key but never finished. The intent
      // carries the PRE-GENERATED ride id that attempt would have used, so
      // recovery is exact: adopt only the ride with that id — never a ride
      // the rider booked through another channel.
      const [createdRide] = existing.rideId
        ? await db.select().from(rides).where(eq(rides.id, existing.rideId)).limit(1)
        : [undefined];
      if (createdRide) {
        const response = buildBookingResponse(createdRide, { agentId: existing.agentId, idempotencyKey });
        await tx.update(agentBookings)
          .set({ status: "booked", responseJson: response })
          .where(eq(agentBookings.id, existing.id));
        return { kind: "replay" as const, response };
      }
      if (Date.now() - existing.createdAt.getTime() < INTENT_STALE_MS) {
        throw new ToolError("BOOKING_IN_PROGRESS", "A booking with this idempotencyKey is still being processed. Retry in a few seconds.", 409);
      }
      // Stale crashed attempt whose ride was never created — rebook this row
      // (with a fresh preset ride id, assigned below).
    }

    // Server-authoritative quote — the agent never supplies money fields.
    let quote: any;
    let choice: FareEstimate;
    if (variant) {
      ({ quote, choice } = await variant.prepare());
    } else {
      quote = await getQuote(pickup, dropoff);
      if (!quote.estimates.length) {
        throw new ToolError("NO_SERVICE", "No service types available for this route.", 422);
      }
      choice = (serviceTypeId && quote.estimates.find((e: FareEstimate) => e.id === serviceTypeId)) || quote.estimates[0];
    }

    // Per-key daily spend cap (approximate USD, enforcement only). Pending
    // intents count toward spend, so a reservation can never be raced past.
    const [keyRow] = await tx.select().from(apiKeys).where(eq(apiKeys.id, key.keyId)).limit(1);
    const cap = dailySpendCapUsd(key, keyRow?.agentDailySpendCapUsd);
    const spendUsd = toUsdApprox(choice.fare, quote.currency);
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const [spentRow] = await tx
      .select({ total: sql<string>`COALESCE(SUM(${agentBookings.spendUsd}), 0)` })
      .from(agentBookings)
      .where(and(
        eq(agentBookings.keyId, key.keyId),
        gte(agentBookings.createdAt, dayStart),
        existing ? sql`${agentBookings.id} <> ${existing.id}` : sql`TRUE`,
      ));
    const spent = Number(spentRow?.total ?? 0);
    if (spent + spendUsd > cap) {
      throw new ToolError(
        "SPEND_CAP_EXCEEDED",
        `This booking (~$${spendUsd.toFixed(2)}) would exceed the key's daily agent spend cap of $${cap.toFixed(2)} (≈$${spent.toFixed(2)} used today, UTC). Caps are approximate USD for abuse prevention.`,
        429,
        { capUsd: cap, spentUsd: Number(spent.toFixed(2)) },
      );
    }

    // Pre-generate the ride id and persist it on the intent BEFORE the ride
    // exists — this is the exact correlation recovery relies on.
    const presetRideId = randomUUID();
    let intentId: string;
    if (existing) {
      await tx.update(agentBookings)
        .set({ agentId, riderUserId: rider.id, rideId: presetRideId, fare: String(choice.fare.toFixed(2)), currency: quote.currency, spendUsd: String(spendUsd.toFixed(2)), createdAt: new Date() })
        .where(eq(agentBookings.id, existing.id));
      intentId = existing.id;
    } else {
      const [intent] = await tx.insert(agentBookings).values({
        keyId: key.keyId,
        ownerId: key.ownerId,
        agentId,
        idempotencyKey,
        status: "pending",
        rideId: presetRideId,
        riderUserId: rider.id,
        fare: String(choice.fare.toFixed(2)),
        currency: quote.currency,
        spendUsd: String(spendUsd.toFixed(2)),
      }).returning({ id: agentBookings.id });
      intentId = intent.id;
    }
    return { kind: "book" as const, intentId, presetRideId, quote, choice };
  });

  if (phase1.kind === "replay") {
    return { ...phase1.response, replayed: true };
  }

  // Phase 2 — create the ride (createBrainRide manages its own transaction
  // and per-rider advisory lock).
  let result;
  try {
    result = variant
      ? await variant.create(rider.id, phase1.presetRideId, { quote: phase1.quote, choice: phase1.choice })
      : await createBrainRide({
          userId: rider.id,
          pickup: { ...pickup, address: pickup.address || `Pinned location (${pickup.lat.toFixed(4)}, ${pickup.lng.toFixed(4)})` },
          dropoff: { ...dropoff, address: dropoff.address || `Pinned location (${dropoff.lat.toFixed(4)}, ${dropoff.lng.toFixed(4)})` },
          choice: phase1.choice,
          quote: phase1.quote,
          paymentMethod: "cash",
          withShareToken: true,
          channel: "agent",
          presetRideId: phase1.presetRideId,
        });
  } catch (err) {
    // Booking failed before any ride existed — release the spend reservation.
    try {
      await db.delete(agentBookings)
        .where(and(eq(agentBookings.id, phase1.intentId), eq(agentBookings.status, "pending")));
    } catch (cleanupErr) {
      console.error("[AgentGateway] intent cleanup failed:", (cleanupErr as Error)?.message);
    }
    if (err instanceof EngagedRideError) {
      throw new ToolError("RIDER_ENGAGED", "This rider already has a ride in progress. Cancel or complete it first.", 409, { activeRideId: (err as any).ride?.id });
    }
    throw err;
  }

  // Phase 3 — persist the booking result on the intent row.
  const ride = result.ride;
  const response = buildBookingResponse(ride, {
    serviceTypeId: phase1.choice.id,
    serviceTypeLabel: phase1.choice.label,
    agentId,
    idempotencyKey,
    driver: result.driverInfo
      ? { name: result.driverInfo.name, car: result.driverInfo.carDesc, plate: result.driverInfo.plate ?? null, etaMin: result.matchedEtaMin ?? null }
      : null,
  });
  if (variant && (result as any).sponsorDiscountMinor) (response as any).sponsorDiscountMinor = (result as any).sponsorDiscountMinor;
  await db.update(agentBookings)
    .set({ status: "booked", responseJson: response }) // rideId already bound at intent time
    .where(eq(agentBookings.id, phase1.intentId));

  // Text the rider a tracking link so the human always knows an agent booked
  // for them (fire-and-forget; SMS failure never fails the booking).
  if (response.trackingUrl) {
    import("./twilioService")
      .then((m) => m.sendSmsMessage(normalizePhone(riderPhone), `Travony: a ride was booked for you${agentId !== "unknown" ? ` by ${agentId}` : ""}. Track it live: ${response.trackingUrl}`))
      .catch((e) => console.error("[AgentGateway] rider SMS failed:", e?.message || e));
  }

  return response;
}

async function requireOwnedBooking(key: KeyCtx, rideId: string) {
  const [booking] = await db
    .select()
    .from(agentBookings)
    .where(and(
      eq(agentBookings.keyId, key.keyId),
      eq(agentBookings.rideId, rideId),
      eq(agentBookings.status, "booked"),
    ))
    .limit(1);
  if (!booking) throw new ToolError("RIDE_NOT_FOUND", "No booking with this rideId under your API key.", 404);
  const [ride] = await db.select().from(rides).where(eq(rides.id, rideId)).limit(1);
  if (!ride) throw new ToolError("RIDE_NOT_FOUND", "Ride no longer exists.", 404);
  return { booking, ride };
}

async function coreRideStatus(key: KeyCtx, args: any) {
  const rideId = String(args?.rideId || "");
  const { booking, ride } = await requireOwnedBooking(key, rideId);

  let driver: any = null;
  if (ride.driverId) {
    try {
      const d = await storage.getDriver(ride.driverId);
      const du = d ? await storage.getUser(d.userId) : null;
      const vs = d ? await storage.getVehiclesByDriver(d.id) : [];
      const v = vs?.[0];
      driver = {
        name: du?.name || "Driver",
        car: v ? `${v.color ? v.color + " " : ""}${v.make} ${v.model}`.trim() : null,
        plate: v?.plateNumber || null,
        lat: d?.currentLat ? Number(d.currentLat) : null,
        lng: d?.currentLng ? Number(d.currentLng) : null,
      };
    } catch { /* driver info is best-effort */ }
  }

  const isPreTrip = ["pending", "accepted", "arriving"].includes(ride.status);
  return {
    rideId: ride.id,
    status: ride.status,
    fare: Number(ride.actualFare ?? ride.estimatedFare),
    currency: ride.currency,
    pickup: coarsePlace(ride.pickupAddress),
    dropoff: coarsePlace(ride.dropoffAddress),
    driver,
    pickupOtp: isPreTrip ? (ride as any).pickupOtp ?? (ride as any).otp ?? undefined : undefined,
    trackingUrl: publicTrackUrl(ride.shareToken),
    agentId: booking.agentId,
    createdAt: ride.createdAt,
    completedAt: (ride as any).completedAt ?? null,
    receiptAvailable: ride.status === "completed",
  };
}

const CANCELLABLE: readonly string[] = RIDER_CANCELLABLE_STATUSES;

async function coreCancelRide(key: KeyCtx, args: any) {
  const rideId = String(args?.rideId || "");
  await requireOwnedBooking(key, rideId); // authorization: this key booked this ride

  // Shared, atomic rider-cancellation path: the transition is conditioned on
  // the ride still being cancellable (a driver racing it to started/completed
  // wins), and all standard cancellation side effects + notifications fire.
  const result = await cancelRideAsRider(rideId);
  if (!result.ok) {
    if (result.reason === "already_cancelled") return { rideId, status: "cancelled", alreadyCancelled: true };
    if (result.reason === "not_found") throw new ToolError("NOT_FOUND", "Ride not found.", 404);
    throw new ToolError("NOT_CANCELLABLE", `Ride is '${result.status}' — only ${CANCELLABLE.join("/")} rides can be cancelled by the agent.`, 409);
  }
  return { rideId, status: "cancelled" };
}

async function coreGetReceipt(key: KeyCtx, args: any) {
  const rideId = String(args?.rideId || "");
  const { booking, ride } = await requireOwnedBooking(key, rideId);
  if (ride.status !== "completed") {
    throw new ToolError("NOT_COMPLETED", `Receipts exist only for completed rides (current status: '${ride.status}').`, 409);
  }
  return signReceipt({
    type: "travony.agent_booking.receipt",
    version: 1,
    rideId: ride.id,
    agentId: booking.agentId,
    idempotencyKey: booking.idempotencyKey,
    apiKeyId: booking.keyId,
    fare: Number(ride.actualFare ?? ride.estimatedFare),
    currency: ride.currency,
    distanceKm: Number(ride.distance),
    route: { from: coarsePlace(ride.pickupAddress), to: coarsePlace(ride.dropoffAddress) },
    requestedAt: ride.createdAt?.toISOString?.() ?? String(ride.createdAt),
    completedAt: (ride as any).completedAt ? new Date((ride as any).completedAt).toISOString() : new Date().toISOString(),
    blockchainHash: ride.blockchainHash ?? null,
  });
}

// ---------------------------------------------------------------------------
// Webhooks — signed status callbacks with durable retries
// ---------------------------------------------------------------------------

const RETRY_BACKOFF_MIN = [1, 5, 15, 60, 180]; // minutes; attempts beyond → failed
const MAX_ATTEMPTS = RETRY_BACKOFF_MIN.length + 1;

// --- SSRF guards -----------------------------------------------------------
// Webhook URLs are attacker-controlled input to a server-side fetch. We only
// allow https on the default port, reject userinfo, verify every resolved IP
// is public at DELIVERY time (not just registration, defeating DNS swaps),
// and never follow redirects (a public URL 302ing to an internal service).

function ipIsPrivate(ip: string): boolean {
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(v4)) {
    const [a, b] = v4.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224 // multicast + reserved
    );
  }
  const lower = ip.toLowerCase();
  return (
    lower === "::" || lower === "::1" ||
    lower.startsWith("fc") || lower.startsWith("fd") || // ULA fc00::/7
    lower.startsWith("fe8") || lower.startsWith("fe9") ||
    lower.startsWith("fea") || lower.startsWith("feb") || // link-local fe80::/10
    lower.startsWith("::ffff:") // any remaining mapped form we couldn't parse
  );
}

/** Syntactic checks at registration time. Throws ToolError when unsafe. */
export function assertWebhookUrlShape(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new ToolError("INVALID_URL", "url must be a valid https:// endpoint.", 400); }
  if (url.protocol !== "https:") throw new ToolError("INVALID_URL", "Webhook URLs must use https.", 400);
  if (url.username || url.password) throw new ToolError("INVALID_URL", "Webhook URLs must not embed credentials.", 400);
  if (url.port && url.port !== "443") throw new ToolError("INVALID_URL", "Webhook URLs must use the default https port (443).", 400);
  if (raw.length > 500) throw new ToolError("INVALID_URL", "Webhook URL too long (max 500 chars).", 400);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new ToolError("INVALID_URL", "Webhook URLs must resolve to a public host.", 400);
  }
  // IP-literal hosts are checked immediately; DNS names are re-checked at delivery.
  if (/^[\d.]+$/.test(host) || host.includes(":")) {
    if (ipIsPrivate(host)) throw new ToolError("INVALID_URL", "Webhook URLs must resolve to a public IP.", 400);
  }
  return url;
}

/** Resolve the hostname, require EVERY address to be public, and return the
 *  validated addresses so the caller can PIN the connection to one of them. */
async function resolvePublicAddresses(hostname: string): Promise<string[]> {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (/^[\d.]+$/.test(host) || host.includes(":")) {
    if (ipIsPrivate(host)) throw new Error("private IP");
    return [host];
  }
  const dns = await import("dns/promises");
  const addrs = await dns.lookup(host, { all: true, verbatim: true });
  if (!addrs.length) throw new Error("unresolvable host");
  for (const a of addrs) {
    if (ipIsPrivate(a.address)) throw new Error(`resolves to private IP ${a.address}`);
  }
  return addrs.map((a) => a.address);
}

export async function assertResolvesPublic(hostname: string): Promise<void> {
  await resolvePublicAddresses(hostname);
}

/**
 * SSRF-safe webhook POST: connects to a validated public IP directly (so a
 * DNS-rebinding swap between validation and connect cannot steer the request
 * to an internal address), while keeping full TLS certificate verification
 * against the ORIGINAL hostname via SNI + checkServerIdentity. Redirects are
 * never followed (https.request does not follow them; 3xx = failure).
 */
async function postWebhookPinned(urlStr: string, headers: Record<string, string>, body: string, timeoutMs = 10_000): Promise<{ status: number }> {
  const url = assertWebhookUrlShape(urlStr);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const [pinnedIp] = await resolvePublicAddresses(hostname);
  const https = await import("https");
  const tls = await import("tls");
  return await new Promise<{ status: number }>((resolve, reject) => {
    const req = https.request({
      host: pinnedIp,               // connect to the validated address, not DNS
      port: 443,
      path: `${url.pathname}${url.search}`,
      method: "POST",
      servername: hostname,         // SNI for the real host
      headers: { ...headers, Host: hostname, "Content-Length": Buffer.byteLength(body) },
      checkServerIdentity: (_host, cert) => tls.checkServerIdentity(hostname, cert), // cert must match the ORIGINAL hostname
      timeout: timeoutMs,
    }, (res) => {
      res.resume(); // drain; we only need the status
      res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { name: "AbortError" })));
    req.on("error", reject);
    req.end(body);
  });
}

export async function notifyAgentRideUpdate(rideId: string, statusOverride?: string): Promise<void> {
  try {
    const [booking] = await db.select().from(agentBookings).where(eq(agentBookings.rideId, rideId)).limit(1);
    if (!booking) return; // not an agent booking
    const hooks = await db
      .select()
      .from(agentWebhooks)
      .where(and(eq(agentWebhooks.keyId, booking.keyId), eq(agentWebhooks.isActive, true)));
    if (!hooks.length) return;

    const [ride] = await db.select().from(rides).where(eq(rides.id, rideId)).limit(1);
    if (!ride) return;
    const status = statusOverride || ride.status;
    const payload = {
      event: `ride.${status}`,
      rideId: ride.id,
      status,
      agentId: booking.agentId,
      idempotencyKey: booking.idempotencyKey,
      fare: Number(ride.actualFare ?? ride.estimatedFare),
      currency: ride.currency,
      trackingUrl: publicTrackUrl(ride.shareToken),
      occurredAt: new Date().toISOString(),
    };
    await db.insert(agentWebhookDeliveries).values(
      hooks.map((h) => ({ webhookId: h.id, rideId: ride.id, event: payload.event, payload })),
    );
    setImmediate(() => processWebhookDeliveries().catch(() => {}));
  } catch (err) {
    console.error("[AgentGateway] notify error:", (err as Error)?.message);
  }
}

let deliveryLoopStarted = false;
let processing = false;

export function startAgentWebhookWorker(): void {
  if (deliveryLoopStarted) return;
  deliveryLoopStarted = true;
  setInterval(() => processWebhookDeliveries().catch(() => {}), 60_000).unref?.();
}

export function kickWebhookDeliveries(): void {
  setImmediate(() => processWebhookDeliveries().catch(() => {}));
}

async function processWebhookDeliveries(): Promise<void> {
  if (processing) return;
  processing = true;
  try {
    const due = await db
      .select()
      .from(agentWebhookDeliveries)
      .where(and(eq(agentWebhookDeliveries.status, "pending"), lte(agentWebhookDeliveries.nextAttemptAt, new Date())))
      .orderBy(agentWebhookDeliveries.nextAttemptAt)
      .limit(20);
    if (!due.length) return;

    const hookIds = Array.from(new Set(due.map((d) => d.webhookId)));
    const hooks = await db.select().from(agentWebhooks).where(inArray(agentWebhooks.id, hookIds));
    const hookById = new Map(hooks.map((h) => [h.id, h]));

    for (const delivery of due) {
      const hook = hookById.get(delivery.webhookId);
      if (!hook || !hook.isActive) {
        await db.update(agentWebhookDeliveries).set({ status: "failed" }).where(eq(agentWebhookDeliveries.id, delivery.id));
        continue;
      }
      const body = JSON.stringify(delivery.payload);
      const t = Math.floor(Date.now() / 1000);
      const v1 = createHmac("sha256", hook.secret).update(`${t}.${body}`).digest("hex");
      let ok = false;
      let errMsg = "";
      try {
        // SSRF guard on every attempt: validate + resolve, then PIN the
        // connection to the validated IP (defeats DNS-rebinding TOCTOU).
        const res = await postWebhookPinned(hook.url, {
          "Content-Type": "application/json",
          "X-Travony-Event": delivery.event,
          "X-Travony-Signature": `t=${t},v1=${v1}`,
        }, body);
        ok = res.status >= 200 && res.status < 300;
        if (!ok) errMsg = res.status >= 300 && res.status < 400 ? "redirects not allowed" : `HTTP ${res.status}`;
      } catch (e: any) {
        errMsg = e?.name === "AbortError" ? "timeout" : String(e?.message || e).slice(0, 200);
      }

      if (ok) {
        await db.update(agentWebhookDeliveries)
          .set({ status: "delivered", deliveredAt: new Date(), attempts: delivery.attempts + 1 })
          .where(eq(agentWebhookDeliveries.id, delivery.id));
        await db.update(agentWebhooks)
          .set({ lastDeliveryAt: new Date(), failCount: 0, lastError: null })
          .where(eq(agentWebhooks.id, hook.id));
      } else {
        const attempts = delivery.attempts + 1;
        const exhausted = attempts >= MAX_ATTEMPTS;
        const backoffMin = RETRY_BACKOFF_MIN[Math.min(attempts - 1, RETRY_BACKOFF_MIN.length - 1)];
        await db.update(agentWebhookDeliveries)
          .set({
            attempts,
            status: exhausted ? "failed" : "pending",
            nextAttemptAt: new Date(Date.now() + backoffMin * 60_000),
          })
          .where(eq(agentWebhookDeliveries.id, delivery.id));
        await db.update(agentWebhooks)
          .set({ failCount: sql`${agentWebhooks.failCount} + 1`, lastError: errMsg })
          .where(eq(agentWebhooks.id, hook.id));
      }
    }
  } finally {
    processing = false;
  }
}

// ---------------------------------------------------------------------------
// REST router
// ---------------------------------------------------------------------------

function keyCtx(req: Request): KeyCtx {
  const k = req.apiKey!;
  return { keyId: k.keyId, ownerId: k.ownerId, planTier: k.planTier };
}

function agentIdOf(req: Request): string {
  const raw = req.headers["x-agent-id"] || (req.body && req.body.agentId);
  return String(raw || "unknown").slice(0, 120);
}

function sendToolError(res: Response, err: any) {
  if (err instanceof ToolError) {
    return res.status(err.httpStatus).json({ error: err.code, code: err.code, message: err.message, ...(err.extra || {}) });
  }
  console.error("[AgentGateway] error:", err);
  res.status(500).json({ error: "Internal error", code: "INTERNAL", message: "Something went wrong. Retry with the same idempotencyKey — bookings are idempotent." });
}

export const agentGatewayRouter = Router();
const base = "/api/partner/v1/agent";

agentGatewayRouter.get(`${base}/service-types`, requirePartner("pricing:read"), async (req, res) => {
  try { res.json(await coreListServiceTypes({ lat: req.query.lat, lng: req.query.lng })); }
  catch (err) { sendToolError(res, err); }
});

agentGatewayRouter.post(`${base}/quote`, requirePartner("pricing:read"), async (req, res) => {
  try { res.json(await coreGetQuote(req.body || {})); }
  catch (err) { sendToolError(res, err); }
});

agentGatewayRouter.post(`${base}/rides`, requirePartner("rides:write"), async (req, res) => {
  try {
    const args = { ...(req.body || {}), idempotencyKey: req.headers["idempotency-key"] || req.body?.idempotencyKey };
    const out = await coreBookRide(keyCtx(req), agentIdOf(req), args);
    res.status(out.replayed ? 200 : 201).json(out);
  } catch (err) { sendToolError(res, err); }
});

agentGatewayRouter.get(`${base}/live`, requirePartner("live:read"), async (req, res) => {
  try { res.json(await coreLiveNow({ city: req.query.city })); }
  catch (err) { sendToolError(res, err); }
});

agentGatewayRouter.get(`${base}/live/:streamId`, requirePartner("live:read"), async (req, res) => {
  try { res.json(await coreLiveLook({ streamId: req.params.streamId })); }
  catch (err) { sendToolError(res, err); }
});

agentGatewayRouter.get(`${base}/rides/:rideId`, requirePartner("rides:read"), async (req, res) => {
  try { res.json(await coreRideStatus(keyCtx(req), { rideId: req.params.rideId })); }
  catch (err) { sendToolError(res, err); }
});

agentGatewayRouter.post(`${base}/rides/:rideId/cancel`, requirePartner("rides:write"), async (req, res) => {
  try { res.json(await coreCancelRide(keyCtx(req), { rideId: req.params.rideId })); }
  catch (err) { sendToolError(res, err); }
});

agentGatewayRouter.get(`${base}/rides/:rideId/receipt`, requirePartner("rides:read"), async (req, res) => {
  try { res.json(await coreGetReceipt(keyCtx(req), { rideId: req.params.rideId })); }
  catch (err) { sendToolError(res, err); }
});

// Webhook registration — the secret is returned exactly once.
agentGatewayRouter.post(`${base}/webhooks`, requirePartner("rides:read"), async (req, res) => {
  try {
    const url = String(req.body?.url || "");
    const parsed = assertWebhookUrlShape(url);
    try {
      await assertResolvesPublic(parsed.hostname);
    } catch (e: any) {
      return res.status(400).json({ error: "INVALID_URL", code: "INVALID_URL", message: `Webhook host rejected: ${e?.message || "must resolve to a public IP"}.` });
    }
    const existing = await db.select().from(agentWebhooks)
      .where(and(eq(agentWebhooks.keyId, req.apiKey!.keyId), eq(agentWebhooks.isActive, true)));
    if (existing.length >= 3) {
      return res.status(409).json({ error: "TOO_MANY_WEBHOOKS", code: "TOO_MANY_WEBHOOKS", message: "Up to 3 active webhook endpoints per key. Delete one first." });
    }
    const secret = `whsec_${randomBytes(24).toString("hex")}`;
    const [hook] = await db.insert(agentWebhooks)
      .values({ keyId: req.apiKey!.keyId, url, secret })
      .returning();
    res.status(201).json({
      id: hook.id,
      url: hook.url,
      secret,
      warning: "Store this secret now — it is not shown again. Verify deliveries: signature header is 't=<unix>,v1=<hex>' where v1 = HMAC-SHA256(secret, `${t}.${rawBody}`).",
    });
  } catch (err) { sendToolError(res, err); }
});

agentGatewayRouter.get(`${base}/webhooks`, requirePartner("rides:read"), async (req, res) => {
  try {
    const hooks = await db.select().from(agentWebhooks).where(eq(agentWebhooks.keyId, req.apiKey!.keyId));
    res.json({
      webhooks: hooks.map((h) => ({
        id: h.id, url: h.url, isActive: h.isActive, failCount: h.failCount,
        lastDeliveryAt: h.lastDeliveryAt, lastError: h.lastError, createdAt: h.createdAt,
      })),
    });
  } catch (err) { sendToolError(res, err); }
});

agentGatewayRouter.delete(`${base}/webhooks/:id`, requirePartner("rides:read"), async (req, res) => {
  try {
    await db.update(agentWebhooks).set({ isActive: false })
      .where(and(eq(agentWebhooks.id, req.params.id), eq(agentWebhooks.keyId, req.apiKey!.keyId)));
    res.json({ success: true });
  } catch (err) { sendToolError(res, err); }
});

agentGatewayRouter.get(`${base}/public-key`, (_req, res) => {
  res.json({ algorithm: "Ed25519", publicKeyPem: RECEIPT_KEYS.publicKeyPem, canonicalization: "JSON with sorted object keys, UTF-8" });
});

// ---------------------------------------------------------------------------
// MCP tool definitions (shared with tools/list)
// ---------------------------------------------------------------------------

const POINT_SCHEMA = {
  type: "object",
  required: ["lat", "lng"],
  properties: {
    lat: { type: "number" },
    lng: { type: "number" },
    address: { type: "string", description: "Human-readable address shown to the driver (optional but recommended)" },
  },
};


// ---------------------------------------------------------------------------
// Live eyes — public live broadcasts as a tool for AI agents.
//
// Only streams that are already public (isLive, not ended) are visible, the
// same set the website lists. Location is a city name only, never coordinates,
// and driver identity is never returned. The "look" is the newest frame the
// broadcaster's phone uploaded, and only if it is fresh.
// ---------------------------------------------------------------------------

const LIVE_FRAME_MAX_AGE_MS = 90_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function kmBetween(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

async function liveStreamSummaries(): Promise<Array<{
  streamId: string; city: string | null; country: string | null; startedAt: string;
  viewerCount: number; watchUrl: string; latestFrameAgeSec: number | null; canLook: boolean;
}>> {
  const posts = await db
    .select({ id: ridePosts.id, userId: ridePosts.userId, cityName: ridePosts.cityName, createdAt: ridePosts.createdAt })
    .from(ridePosts)
    .where(and(eq(ridePosts.type, "stream"), eq(ridePosts.streamProvider, "agora"), eq(ridePosts.isLive, true), sql`${ridePosts.endedAt} IS NULL`))
    .orderBy(desc(ridePosts.createdAt))
    .limit(50);
  if (posts.length === 0) return [];

  const cityRows = await db.select().from(cities);
  const hostRows = await db
    .select({ userId: drivers.userId, lat: drivers.currentLat, lng: drivers.currentLng })
    .from(drivers)
    .where(inArray(drivers.userId, posts.map((p) => p.userId)));
  const hostPos = new Map(hostRows.map((h) => [h.userId, h]));

  const out = [];
  for (const p of posts) {
    let city: { name: string; country: string } | null = null;
    if (p.cityName) {
      const c = cityRows.find((r) => r.name === p.cityName);
      city = { name: p.cityName, country: String(c?.regionCode || "").split("-")[0] || "" };
    } else {
      const h = hostPos.get(p.userId);
      const lat = h ? parseFloat(String(h.lat)) : NaN;
      const lng = h ? parseFloat(String(h.lng)) : NaN;
      if (!isNaN(lat) && !isNaN(lng)) {
        let best = Infinity;
        for (const c of cityRows) {
          const d = kmBetween(lat, lng, parseFloat(String(c.centerLat)), parseFloat(String(c.centerLng)));
          const radius = parseFloat(String(c.radiusKm)) || 30;
          if (d <= radius && d < best) { best = d; city = { name: c.name, country: String(c.regionCode || "").split("-")[0] }; }
        }
      }
    }
    const frameAt = await latestStreamFrameTime(p.id);
    const ageMs = frameAt ? Date.now() - frameAt : null;
    out.push({
      streamId: p.id,
      city: city?.name ?? null,
      country: city?.country || null,
      startedAt: p.createdAt.toISOString(),
      viewerCount: getAgoraViewerCount(p.id),
      watchUrl: `${baseUrl()}/live/${p.id}`,
      latestFrameAgeSec: ageMs === null ? null : Math.round(ageMs / 1000),
      canLook: ageMs !== null && ageMs <= LIVE_FRAME_MAX_AGE_MS,
    });
  }
  return out;
}

async function coreLiveNow(args: { city?: any }) {
  const want = typeof args.city === "string" ? args.city.trim().toLowerCase().slice(0, 80) : "";
  let streams = await liveStreamSummaries();
  if (want) streams = streams.filter((s) => (s.city || "").toLowerCase() === want);
  return {
    count: streams.length,
    streams,
    note: streams.length === 0
      ? "Nobody is broadcasting live" + (want ? ` in ${args.city}` : "") + " right now. Drivers go live while they drive, so check again later."
      : "Call live_look with a streamId whose canLook is true to see its latest frame.",
  };
}

async function coreLiveLook(args: { streamId?: any }) {
  const id = typeof args.streamId === "string" ? args.streamId.trim() : "";
  if (!UUID_RE.test(id)) throw new ToolError("INVALID_STREAM", "streamId must be a streamId from live_now.");
  const live = (await liveStreamSummaries()).find((s) => s.streamId === id);
  if (!live) throw new ToolError("STREAM_NOT_LIVE", "That stream is not live any more. Call live_now for current streams.", 404);
  const frame = await getLatestStreamFrame(id);
  if (!frame || Date.now() - frame.capturedAt > LIVE_FRAME_MAX_AGE_MS) {
    throw new ToolError("NO_RECENT_FRAME", "This broadcast has no fresh frame right now. Try again in a few seconds or use watchUrl.", 404, { watchUrl: live.watchUrl });
  }
  return {
    streamId: id,
    city: live.city,
    country: live.country,
    capturedAt: new Date(frame.capturedAt).toISOString(),
    frameAgeSec: Math.round((Date.now() - frame.capturedAt) / 1000),
    viewerCount: live.viewerCount,
    watchUrl: live.watchUrl,
    note: "A still frame from a public live broadcast by a driver. Describe the scene; do not try to identify people.",
    image: { mimeType: "image/jpeg", base64: frame.buf.toString("base64") },
  };
}

// ---------------------------------------------------------------------------
// Milestone 3 tools: signed quote, arrival moments, corridor seats, live
// tracking, PQC receipt verification. All share the same booking, spend-cap and
// ledger services as the original tools. Money fields are never accepted.
// ---------------------------------------------------------------------------

const QUOTE_TTL_MS = 10 * 60_000;
const MAX_ACTIVE_ARRIVAL_MOMENTS = 20;

function round4(n: number): number { return Math.round(n * 1e4) / 1e4; }

async function coreQuoteVerified(args: { pickup: any; dropoff: any }) {
  const q = await coreGetQuote(args);
  const pickup = parsePoint(args.pickup, "pickup");
  const dropoff = parsePoint(args.dropoff, "dropoff");
  const issuedAt = new Date();
  const signed = signReceipt({
    type: "travony.quote",
    version: 1,
    quoteId: randomUUID(),
    regionCode: q.regionCode,
    currency: q.currency,
    distanceKm: q.distanceKm,
    durationMin: q.durationMin,
    options: q.options,
    pickup: { lat: round4(pickup.lat), lng: round4(pickup.lng) },
    dropoff: { lat: round4(dropoff.lat), lng: round4(dropoff.lng) },
    issuedAt: issuedAt.toISOString(),
    expiresAt: new Date(issuedAt.getTime() + QUOTE_TTL_MS).toISOString(),
  });
  return {
    ...q,
    signedQuote: signed,
    note: "signedQuote is Ed25519-signed proof of what the pricing engine quoted (verify with the key at /api/partner/v1/agent/public-key). It is a record, not a price lock: book_ride re-derives the fare on the server at booking time.",
  };
}

async function coreScheduleArrival(key: KeyCtx, agentId: string, args: any) {
  const { serverFeatureEnabled } = await import("./featureFlags");
  if (!serverFeatureEnabled("onTimeArrivals")) {
    throw new ToolError("FEATURE_OFF", "On-time arrivals are switched off on this server, so no driver would be dispatched. Nothing was scheduled.", 503);
  }
  const idempotencyKey = String(args?.idempotencyKey || "").trim();
  if (!idempotencyKey || idempotencyKey.length > 128) {
    throw new ToolError("IDEMPOTENCY_KEY_REQUIRED", "Provide idempotencyKey (<=128 chars). Retries with the same key return the same scheduled arrival.", 400);
  }
  const riderPhone = String(args?.riderPhone || "").replace(/[^0-9+]/g, "");
  if (riderPhone.replace(/[^0-9]/g, "").length < 8) throw new ToolError("RIDER_PHONE_REQUIRED", "riderPhone (E.164) is required.", 400);
  const pickup = parsePoint(args?.pickup, "pickup");
  const dest = parsePoint(args?.destination, "destination");
  const arriveAt = new Date(String(args?.arriveAtUtc || ""));
  if (isNaN(arriveAt.getTime())) throw new ToolError("INVALID_TIME", "arriveAtUtc must be an ISO-8601 time such as 2026-12-21T08:30:00Z.");
  if (arriveAt.getTime() < Date.now() + 20 * 60_000) throw new ToolError("TOO_SOON", "The arrival time must be at least 20 minutes from now.");
  if (arriveAt.getTime() > Date.now() + 7 * 24 * 3600_000) throw new ToolError("TOO_FAR", "The arrival time must be within the next 7 days.");
  const categories = ["mall", "university", "airport", "hotel", "other"];
  const category = categories.includes(args?.category) ? args.category : "other";
  const label = (typeof args?.label === "string" && args.label.trim() ? args.label.trim() : "Arrival booked by an agent").slice(0, 80);

  const [existingFirst] = await db.select().from(agentArrivalMoments)
    .where(and(eq(agentArrivalMoments.keyId, key.keyId), eq(agentArrivalMoments.idempotencyKey, idempotencyKey))).limit(1);
  const describe = (m: any, replayed: boolean) => ({
    momentId: m.id, arrivalId: m.arrivalId, arriveAtUtc: arriveAt.toISOString(), replayed,
    note: "A driver is dispatched a few minutes before the pickup time. The fare is computed on the server at dispatch. Use track_live_ride with the rideId once it exists (list it from the rider's tracking SMS).",
  });
  if (existingFirst) {
    const [sa] = await db.select().from(scheduledArrivals).where(eq(scheduledArrivals.id, existingFirst.arrivalId)).limit(1);
    return { ...describe(existingFirst, true), arriveAtUtc: sa?.arriveAtUtc?.toISOString() ?? arriveAt.toISOString(), rideId: sa?.lastRideId ?? null };
  }

  const quote = await getQuote(pickup, dest);
  if (!quote.estimates.length) throw new ToolError("NO_SERVICE", "No service available for this route.", 422);
  const estUsd = toUsdApprox(quote.estimates[0].fare, quote.currency);
  const rider = await ensureUserByPhone(riderPhone, typeof args?.riderName === "string" ? args.riderName.slice(0, 80) : undefined, "agent");

  const created = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`agw-book:${key.keyId}`}))`);
    const [again] = await tx.select().from(agentArrivalMoments)
      .where(and(eq(agentArrivalMoments.keyId, key.keyId), eq(agentArrivalMoments.idempotencyKey, idempotencyKey))).limit(1);
    if (again) return { moment: again, replayed: true };

    const activeRows = await tx.execute(sql`
      SELECT COUNT(*)::int AS n, COALESCE(SUM(m.est_spend_usd), 0) AS est
      FROM agent_arrival_moments m JOIN scheduled_arrivals s ON s.id = m.arrival_id
      WHERE m.key_id = ${key.keyId} AND s.status = 'active'`);
    const n = Number((activeRows.rows[0] as any)?.n ?? 0);
    const pendingEst = Number((activeRows.rows[0] as any)?.est ?? 0);
    if (n >= MAX_ACTIVE_ARRIVAL_MOMENTS) {
      throw new ToolError("TOO_MANY_SCHEDULED", `This key already has ${MAX_ACTIVE_ARRIVAL_MOMENTS} scheduled arrivals waiting. Wait for some to dispatch.`, 429);
    }
    const [keyRow] = await tx.select().from(apiKeys).where(eq(apiKeys.id, key.keyId)).limit(1);
    const cap = dailySpendCapUsd(key, keyRow?.agentDailySpendCapUsd);
    const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
    const [spentRow] = await tx.select({ total: sql<string>`COALESCE(SUM(${agentBookings.spendUsd}), 0)` })
      .from(agentBookings).where(and(eq(agentBookings.keyId, key.keyId), gte(agentBookings.createdAt, dayStart)));
    const spent = Number(spentRow?.total ?? 0);
    if (spent + pendingEst + estUsd > cap) {
      throw new ToolError("SPEND_CAP_EXCEEDED", `Scheduling this (~$${estUsd.toFixed(2)}) would exceed the key's daily agent spend cap of $${cap.toFixed(2)} once already-scheduled arrivals are counted.`, 429, { capUsd: cap });
    }
    const [arrival] = await tx.insert(scheduledArrivals).values({
      userId: rider.id, label, category,
      destAddress: dest.address || `Pinned location (${dest.lat.toFixed(4)}, ${dest.lng.toFixed(4)})`,
      destLat: String(dest.lat), destLng: String(dest.lng),
      pickupAddress: pickup.address || `Pinned location (${pickup.lat.toFixed(4)}, ${pickup.lng.toFixed(4)})`,
      pickupLat: String(pickup.lat), pickupLng: String(pickup.lng),
      mode: "once", arriveAtUtc: arriveAt,
      bufferMinutes: args?._moment?.bufferMinutes ?? 10, status: "active",
      ...(args?._moment ? { lockedFare: String(args._moment.fare.toFixed(2)), lockedCurrency: args._moment.currency, momentKind: args._moment.momentKind } : {}),
    } as any).returning({ id: scheduledArrivals.id });
    const [moment] = await tx.insert(agentArrivalMoments).values({
      keyId: key.keyId, ownerId: key.ownerId, agentId, idempotencyKey,
      arrivalId: arrival.id, riderUserId: rider.id, estSpendUsd: estUsd.toFixed(2),
    }).returning();
    return { moment, replayed: false };
  });
  return describe(created.moment, created.replayed);
}

/**
 * GMP-1 shape: plan from a hub id + deadline + origin, optionally scheduling it.
 * Calls with the original fields (pickup, destination, arriveAtUtc, ...) behave exactly as before.
 */
async function coreScheduleArrivalMoment(key: KeyCtx, agentId: string, args: any) {
  if (!args?.destination_entity_id) return coreScheduleArrival(key, agentId, args);
  const { planArrivalMoment, ArrivalMomentError } = await import("./arrivalMoment");
  let plan: Awaited<ReturnType<typeof planArrivalMoment>>;
  try {
    plan = await planArrivalMoment({
      destination_entity_id: args.destination_entity_id, deadline_iso8601: args.deadline_iso8601,
      origin_lat_lng: args.origin_lat_lng, buffer_profile: args.buffer_profile,
    });
  } catch (e: any) {
    if (e instanceof ArrivalMomentError) throw new ToolError(e.code, e.message, e.httpStatus);
    throw e;
  }
  const { _internal, ...visible } = plan;
  const riderPhone = args.rider_phone ?? args.riderPhone;
  const idem = args.idempotency_key ?? args.idempotencyKey;
  if (!riderPhone || !idem) return { ...visible, scheduled: false, note: "Plan only. Pass rider_phone and idempotency_key to schedule the ride and lock the fare." };
  const category = _internal.venue === "airport" ? "airport" : _internal.venue === "university" ? "university" : _internal.venue === "mall" ? "mall" : "other";
  const scheduled = await coreScheduleArrival(key, agentId, {
    pickup: { lat: _internal.origin.lat, lng: _internal.origin.lng },
    destination: { lat: _internal.dest.lat, lng: _internal.dest.lng, address: visible.destination.name },
    arriveAtUtc: visible.effective_deadline_iso8601,
    riderPhone, riderName: args.riderName ?? args.rider_name, idempotencyKey: idem, category,
    label: args.label ?? `Arrive at ${visible.destination.name}`,
    _moment: { bufferMinutes: _internal.bufferMinutes, fare: _internal.fare, currency: _internal.currency, momentKind: _internal.momentKind },
  });
  return { ...visible, locked_fare: { ...visible.locked_fare, locked: true }, scheduled: true, booking: scheduled };
}

/**
 * Called by the arrivals engine right after it creates a ride for a scheduled
 * arrival that an agent booked, so the partner is credited at settlement exactly
 * like any other agent booking. Idempotent.
 */
export async function attributeScheduledRideToPartner(arrivalId: string, rideId: string): Promise<void> {
  const [m] = await db.select().from(agentArrivalMoments).where(eq(agentArrivalMoments.arrivalId, arrivalId)).limit(1);
  if (!m) return;
  const [ride] = await db.select().from(rides).where(eq(rides.id, rideId)).limit(1);
  if (!ride) return;
  const fare = Number(ride.estimatedFare);
  await db.insert(agentBookings).values({
    keyId: m.keyId, ownerId: m.ownerId, agentId: m.agentId,
    idempotencyKey: `arrival:${m.id}:${m.idempotencyKey}`.slice(0, 128),
    status: "booked", rideId, riderUserId: m.riderUserId,
    fare: fare.toFixed(2), currency: String(ride.currency || "AED"), spendUsd: toUsdApprox(fare, String(ride.currency || "AED")).toFixed(2),
    responseJson: { rideId, status: ride.status, scheduledArrivalId: arrivalId, trackingUrl: publicTrackUrl(ride.shareToken) },
  }).onConflictDoNothing();
}

async function coreBookCorridorSeat(key: KeyCtx, agentId: string, args: any) {
  const corridorId = String(args?.corridorId || "").trim();
  const direction = args?.direction === "ba" ? "ba" : args?.direction === "ab" ? "ab" : null;
  if (!UUID_RE.test(corridorId)) throw new ToolError("INVALID_CORRIDOR", "corridorId must be an id from GET /api/corridors.");
  if (!direction) throw new ToolError("INVALID_DIRECTION", "direction must be 'ab' or 'ba'.");
  const { corridors } = await import("@shared/schema");
  const { isCorridorBookable, bookCorridorRide, CorridorBookingError } = await import("./corridors");
  const { toMinor } = await import("./settlement");
  const variant: BookVariant = {
    async prepare() {
      const [c] = await db.select().from(corridors).where(eq(corridors.id, corridorId)).limit(1);
      if (!c) throw new ToolError("CORRIDOR_NOT_FOUND", "Corridor not found.", 404);
      const ok = isCorridorBookable(c);
      if (!ok.ok) throw new ToolError("CORRIDOR_UNAVAILABLE", ok.reason || "Corridor unavailable.", 409);
      const fare = toMinor(c.fixedFare) / 100;
      return {
        quote: { regionCode: c.regionCode, currency: c.currency, distanceKm: 0, durationMin: 0, feePercent: 10, estimates: [] },
        choice: { id: "st-economy", type: "economy", label: c.name, fare } as FareEstimate,
      };
    },
    async create(riderId, presetRideId) {
      try {
        return await bookCorridorRide({ userId: riderId, corridorId, direction, channel: "agent", presetRideId });
      } catch (e: any) {
        if (e instanceof CorridorBookingError) throw new ToolError("CORRIDOR_UNAVAILABLE", e.message, e.status);
        throw e;
      }
    },
  };
  return coreBookRide(key, agentId, { ...args, idempotencyKey: args?.idempotencyKey }, variant);
}

async function coreTrackLive(key: KeyCtx, args: any) {
  const status = await coreRideStatus(key, args);
  const [ride] = await db.select().from(rides).where(eq(rides.id, status.rideId)).limit(1);
  const d = status.driver;
  let progress: any = null;
  if (ride && d && d.lat != null && d.lng != null) {
    const toPickupKm = kmBetween(d.lat, d.lng, Number(ride.pickupLat), Number(ride.pickupLng));
    const toDropoffKm = kmBetween(d.lat, d.lng, Number(ride.dropoffLat), Number(ride.dropoffLng));
    const heading = ["pending", "accepted", "arriving"].includes(ride.status) ? "pickup" : "dropoff";
    const km = heading === "pickup" ? toPickupKm : toDropoffKm;
    progress = { heading, distanceKm: Number(km.toFixed(2)), etaMin: Math.max(1, Math.round((km / 25) * 60)), driverPosition: { lat: round4(d.lat), lng: round4(d.lng) } };
  }
  return { ...status, live: progress, liveNote: progress ? "etaMin is a straight-line estimate at ~25 km/h." : "No driver position yet." };
}

async function coreVerifyPqc(key: KeyCtx, args: any) {
  const { verifyReceipt } = await import("./pqcLedger");
  const { ledgerEntries } = await import("@shared/schema");
  let input = { payload: args?.payload, signature: args?.signature, signing_key_id: args?.signing_key_id, hash: args?.hash };
  if (typeof args?.rideId === "string" && args.rideId) {
    await requireOwnedBooking(key, args.rideId);
    const [e] = await db.select().from(ledgerEntries).where(eq(ledgerEntries.rideId, args.rideId)).limit(1);
    if (!e) throw new ToolError("NOT_SETTLED_YET", "This ride has no ledger entry yet. Entries are written when a completed ride is settled.", 404);
    input = { payload: e.payload, signature: e.signature, signing_key_id: e.signingKeyId, hash: e.hash };
  } else if (!args?.payload) {
    throw new ToolError("INVALID_INPUT", "Pass rideId (a ride booked with this key) or a full receipt: payload, signature, signing_key_id.");
  }
  return verifyReceipt(input);
}

export const AGENT_TOOLS = [
  {
    name: "list_service_types",
    description: "List available Travony vehicle/service types at a location with indicative sample fares. Use get_quote for a real route price.",
    scope: "pricing:read",
    inputSchema: { type: "object", required: ["lat", "lng"], properties: { lat: { type: "number" }, lng: { type: "number" } } },
  },
  {
    name: "get_quote",
    description: "Get live engine-computed fares for a pickup→dropoff route across every available service type. Free, no booking created. Returns currency, distance and per-type fares (cheapest first).",
    scope: "pricing:read",
    inputSchema: { type: "object", required: ["pickup", "dropoff"], properties: { pickup: POINT_SCHEMA, dropoff: POINT_SCHEMA } },
  },
  {
    name: "book_ride",
    description: "Book a Travony ride for a rider identified by phone number. IDEMPOTENT: pass a unique idempotencyKey per booking attempt; retrying with the same key returns the original booking instead of double-booking. Fare is server-computed (cash, paid by the rider). Returns rideId, fare, pickup OTP and a live trackingUrl (also texted to the rider).",
    scope: "rides:write",
    inputSchema: {
      type: "object",
      required: ["pickup", "dropoff", "riderPhone", "idempotencyKey"],
      properties: {
        pickup: POINT_SCHEMA,
        dropoff: POINT_SCHEMA,
        riderPhone: { type: "string", description: "Rider's phone in E.164 (e.g. +971501234567). The phone IS the rider's account." },
        riderName: { type: "string" },
        serviceTypeId: { type: "string", description: "From get_quote options; defaults to the cheapest." },
        idempotencyKey: { type: "string", description: "Unique key per booking attempt (e.g. a UUID). Reuse on retries." },
      },
    },
  },
  {
    name: "get_ride_status",
    description: "Current status of a ride booked by this API key: pending/accepted/arriving/started/completed/cancelled, driver info and live tracking URL. Receipts become available when completed.",
    scope: "rides:read",
    inputSchema: { type: "object", required: ["rideId"], properties: { rideId: { type: "string" } } },
  },
  {
    name: "cancel_ride",
    description: "Cancel a ride booked by this API key (only while pending/accepted/arriving).",
    scope: "rides:write",
    inputSchema: { type: "object", required: ["rideId"], properties: { rideId: { type: "string" } } },
  },
  {
    name: "live_now",
    description: "List public Travony broadcasts that are live right now, optionally for one city. Each has a city, start time, viewer count, a watchUrl a human can open, and canLook (a fresh frame is available). Real drivers streaming real streets; the list is empty when nobody is live.",
    scope: "live:read",
    inputSchema: { type: "object", properties: { city: { type: "string", description: "Optional city name, e.g. Dubai." } } },
  },
  {
    name: "live_look",
    description: "Get the latest still frame (an image) from one live broadcast, so you can see what a place looks like right now. Use a streamId from live_now with canLook true. Frames are from public broadcasts; describe the scene and do not try to identify people.",
    scope: "live:read",
    inputSchema: { type: "object", required: ["streamId"], properties: { streamId: { type: "string" } } },
  },
  {
    name: "quote_verified_ride",
    description: "Like get_quote, plus an Ed25519-signed copy of what the pricing engine quoted (valid 10 minutes). The signature proves the numbers came from Travony; booking re-derives the fare on the server, so it is a record, not a price lock.",
    scope: "pricing:read",
    inputSchema: { type: "object", required: ["pickup", "dropoff"], properties: { pickup: POINT_SCHEMA, dropoff: POINT_SCHEMA } },
  },
  {
    name: "schedule_arrival_moment",
    description: "Work out when to be picked up so the rider ARRIVES by a deadline (airport, mosque, university, mall, office), and optionally schedule the ride. Pickup = deadline - (transit + venue buffer + walking buffer + variance buffer); every part is returned with how it was computed, plus latest_safe_pickup, a computed confidence_score with its inputs, and the fare in local currency. The variance buffer uses real completed-trip data when there are enough similar trips, otherwise a labelled default (variance_source: empirical_p95 or default_fallback). Live traffic and live airport congestion are NOT used. Two input shapes: (1) destination_entity_id + deadline_iso8601 + origin_lat_lng (+ buffer_profile) returns the plan; add rider_phone + idempotency_key to also schedule it and lock the fare. (2) The original shape (pickup, destination, arriveAtUtc, riderPhone, idempotencyKey) still works exactly as before. IDEMPOTENT via idempotencyKey; counts toward the key's daily spend cap. Deadline 20 minutes to 7 days away.",
    scope: "arrivals:write",
    inputSchema: {
      type: "object",
      anyOf: [
        { required: ["destination_entity_id", "deadline_iso8601", "origin_lat_lng"] },
        { required: ["pickup", "destination", "arriveAtUtc", "riderPhone", "idempotencyKey"] },
      ],
      properties: {
        destination_entity_id: { type: "string", description: "Travony hub id (airport, mosque, university, mall or coworking hub)." },
        deadline_iso8601: { type: "string", description: "When the rider must be there, ISO-8601 with offset, e.g. 2026-12-21T08:30:00+04:00. For a mosque with buffer_profile.prayer this is only used to pick the day." },
        origin_lat_lng: { description: "Where the rider is picked up: \"25.2,55.3\" or { lat, lng }.", anyOf: [{ type: "string" }, { type: "object", properties: { lat: { type: "number" }, lng: { type: "number" } } }] },
        buffer_profile: {
          description: "Venue profile. A string is the venue_type. An object can set venue_type (airport|mosque|university|mall|office), flight_type (domestic|international), baggage (boolean), airport_code (e.g. DXB), prayer (fajr|dhuhr|asr|maghrib|isha).",
          anyOf: [
            { type: "string", enum: ["airport", "mosque", "university", "mall", "office"] },
            { type: "object", properties: { venue_type: { type: "string", enum: ["airport", "mosque", "university", "mall", "office"] }, flight_type: { type: "string", enum: ["domestic", "international"] }, baggage: { type: "boolean" }, airport_code: { type: "string" }, prayer: { type: "string", enum: ["fajr", "dhuhr", "asr", "maghrib", "isha"] } } },
          ],
        },
        rider_phone: { type: "string", description: "Rider's phone in E.164. With idempotency_key, schedules the ride." },
        idempotency_key: { type: "string" },
        pickup: POINT_SCHEMA,
        destination: POINT_SCHEMA,
        arriveAtUtc: { type: "string", description: "ISO-8601 arrival deadline, e.g. 2026-12-21T08:30:00Z" },
        riderPhone: { type: "string", description: "Rider's phone in E.164." },
        riderName: { type: "string" },
        label: { type: "string" },
        category: { type: "string", enum: ["mall", "university", "airport", "hotel", "other"] },
        idempotencyKey: { type: "string" },
      },
    },
  },
  {
    name: "book_corridor_seat",
    description: "Book a seat on a fixed-fare corridor (e.g. airport to city). The fare is locked by the corridor, riders who share get a rebate automatically, and any funded sponsor voucher applies. IDEMPOTENT via idempotencyKey; counts toward the daily spend cap.",
    scope: "corridors:book",
    inputSchema: {
      type: "object",
      required: ["corridorId", "direction", "riderPhone", "idempotencyKey"],
      properties: {
        corridorId: { type: "string", description: "An id from GET /api/corridors." },
        direction: { type: "string", enum: ["ab", "ba"], description: "ab = endpoint A to B, ba = B to A." },
        riderPhone: { type: "string" },
        riderName: { type: "string" },
        idempotencyKey: { type: "string" },
      },
    },
  },
  {
    name: "track_live_ride",
    description: "Live status of a ride booked with this key: status, driver position, distance and a straight-line ETA to the next stop, and a public tracking link.",
    scope: "rides:read",
    inputSchema: { type: "object", required: ["rideId"], properties: { rideId: { type: "string" } } },
  },
  {
    name: "verify_pqc_receipt",
    description: "Check a Travony post-quantum ledger receipt: hash, ML-DSA-65 signature, signing key and chain position. Pass rideId for a ride booked with this key, or a full receipt (payload, signature, signing_key_id).",
    scope: "receipts:verify",
    inputSchema: {
      type: "object",
      properties: {
        rideId: { type: "string" },
        payload: { type: "object" },
        signature: { type: "string" },
        signing_key_id: { type: "string" },
        hash: { type: "string" },
      },
    },
  },
] as const;

export async function callAgentTool(key: KeyCtx, agentId: string, name: string, args: any): Promise<any> {
  switch (name) {
    case "list_service_types": return coreListServiceTypes(args || {});
    case "get_quote": return coreGetQuote(args || {});
    case "book_ride": return coreBookRide(key, agentId, args || {});
    case "get_ride_status": return coreRideStatus(key, args || {});
    case "cancel_ride": return coreCancelRide(key, args || {});
    case "live_now": return coreLiveNow(args || {});
    case "live_look": return coreLiveLook(args || {});
    case "quote_verified_ride": return coreQuoteVerified(args || {});
    case "schedule_arrival_moment": return coreScheduleArrivalMoment(key, agentId, args || {});
    case "book_corridor_seat": return coreBookCorridorSeat(key, agentId, args || {});
    case "track_live_ride": return coreTrackLive(key, args || {});
    case "verify_pqc_receipt": return coreVerifyPqc(key, args || {});
    default: throw new ToolError("UNKNOWN_TOOL", `Unknown tool '${name}'.`, 404);
  }
}

export function toolScope(name: string): string | null {
  const t = AGENT_TOOLS.find((t) => t.name === name);
  return t ? t.scope : null;
}

// ---------------------------------------------------------------------------
// Focused OpenAPI tool manifest (also linked from the developer portal)
// ---------------------------------------------------------------------------

agentGatewayRouter.get(`${base}/openapi.json`, (_req, res) => {
  res.json(buildAgentOpenApi());
});

function buildAgentOpenApi() {
  const server = `${baseUrl()}`;
  const err = (desc: string) => ({ description: desc, content: { "application/json": { schema: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } } } } } });
  return {
    openapi: "3.0.3",
    info: {
      title: "Travony Agent Gateway",
      version: "1.0.0",
      description:
        "Book Travony rides from any AI agent. Auth: X-API-Key header (get one at /developer, scopes pricing:read + rides:read + rides:write). Idempotent booking via Idempotency-Key. Identify your agent with X-Agent-Id. All fares are server-computed — never send money fields. MCP endpoint: POST " + server + "/api/mcp (also /mcp). Five more tools are MCP-only: quote_verified_ride (pricing:read), schedule_arrival_moment (arrivals:write), book_corridor_seat (corridors:book), track_live_ride (rides:read), verify_pqc_receipt (receipts:verify). Agents and partners can never set money fields. Earn 5% of completed-ride fares, sign up at /partners.",
    },
    "x-mcp-tools": AGENT_TOOLS.map((t) => ({ name: t.name, description: t.description, scope: toolScope(t.name), inputSchema: t.inputSchema })),
    servers: [{ url: server }],
    components: {
      securitySchemes: { ApiKeyAuth: { type: "apiKey", in: "header", name: "X-API-Key" } },
    },
    security: [{ ApiKeyAuth: [] }],
    paths: {
      [`${base}/service-types`]: {
        get: {
          operationId: "list_service_types",
          summary: "List service types at a location",
          parameters: [
            { name: "lat", in: "query", required: true, schema: { type: "number" } },
            { name: "lng", in: "query", required: true, schema: { type: "number" } },
          ],
          responses: { "200": { description: "Service types with indicative fares" }, "403": err("Missing pricing:read scope") },
        },
      },
      [`${base}/quote`]: {
        post: {
          operationId: "get_quote",
          summary: "Live fare quote for a route",
          requestBody: { required: true, content: { "application/json": { schema: AGENT_TOOLS[1].inputSchema as any } } },
          responses: { "200": { description: "Engine-computed fares, cheapest first" }, "403": err("Missing pricing:read scope") },
        },
      },
      [`${base}/rides`]: {
        post: {
          operationId: "book_ride",
          summary: "Book a ride (idempotent)",
          description: "Pass Idempotency-Key header (or body idempotencyKey). Retries return the original booking. X-Agent-Id identifies the acting agent.",
          parameters: [
            { name: "Idempotency-Key", in: "header", required: true, schema: { type: "string" } },
            { name: "X-Agent-Id", in: "header", required: false, schema: { type: "string" } },
          ],
          requestBody: { required: true, content: { "application/json": { schema: AGENT_TOOLS[2].inputSchema as any } } },
          responses: {
            "201": { description: "Ride booked — rideId, server-computed fare, pickup OTP, trackingUrl" },
            "200": { description: "Idempotent replay of an earlier booking (replayed: true)" },
            "409": err("Rider already has an active ride (RIDER_ENGAGED)"),
            "429": err("Daily spend cap or rate limit exceeded"),
          },
        },
      },
      [`${base}/rides/{rideId}`]: {
        get: {
          operationId: "get_ride_status",
          summary: "Ride status",
          parameters: [{ name: "rideId", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Status, driver, tracking URL" }, "404": err("Not booked by this key") },
        },
      },
      [`${base}/rides/{rideId}/cancel`]: {
        post: {
          operationId: "cancel_ride",
          summary: "Cancel a ride",
          parameters: [{ name: "rideId", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Cancelled" }, "409": err("No longer cancellable") },
        },
      },
      [`${base}/rides/{rideId}/receipt`]: {
        get: {
          operationId: "get_ride_receipt",
          summary: "Ed25519-signed receipt for a completed ride",
          parameters: [{ name: "rideId", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "payload + signature + publicKey (verify against /public-key)" }, "409": err("Ride not completed yet") },
        },
      },
      [`${base}/live`]: {
        get: {
          operationId: "live_now",
          summary: "Public broadcasts that are live right now",
          description: "Scope live:read. Optional ?city=Dubai. Returns streamId, city, viewerCount, watchUrl and canLook for each live broadcast. Empty when nobody is live.",
          parameters: [{ name: "city", in: "query", required: false, schema: { type: "string" } }],
          responses: { "200": { description: "Live streams" }, "403": err("Missing live:read scope") },
        },
      },
      [`${base}/live/{streamId}`]: {
        get: {
          operationId: "live_look",
          summary: "Latest still frame from one live broadcast",
          description: "Scope live:read. Returns image.base64 (JPEG), capture time and a watchUrl. 404 when the stream ended or has no fresh frame.",
          parameters: [{ name: "streamId", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Frame metadata and base64 JPEG" }, "404": err("Not live or no fresh frame") },
        },
      },
      [`${base}/webhooks`]: {
        post: {
          operationId: "register_webhook",
          summary: "Register a status-callback endpoint",
          description: "Ride status transitions (ride.accepted, ride.arriving, ride.started, ride.completed, ride.cancelled) POST to your https URL, signed with 'X-Travony-Signature: t=<unix>,v1=HMAC-SHA256(secret, t + \".\" + rawBody)'. Retried with backoff.",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["url"], properties: { url: { type: "string" } } } } } },
          responses: { "201": { description: "Webhook registered — secret shown once" } },
        },
        get: { operationId: "list_webhooks", summary: "List webhook endpoints", responses: { "200": { description: "Webhooks with delivery health" } } },
      },
    },
  };
}
