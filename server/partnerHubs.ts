/**
 * Organisation hubs: any hotel, clinic, office or venue enters an address and gets
 *   - a public booking page   noderoad.net/hub/<slug>   (guests book with no install)
 *   - a printable QR standee  noderoad.net/hub/<slug>/standee
 *   - an optional fare subsidy (a prepaid voucher pool the organisation funds)
 *   - signed Proof-of-Trip receipts for expense audits.
 *
 * Separate from the OpenClaw hub network (`hubs` table). Booking goes through the
 * normal link-channel booking route, so fares, regions and fees stay server-derived;
 * a hub only fixes the pickup point and attaches the subsidy.
 */
import { Router } from "express";
import { and, desc, eq, gte, lte, sql } from "drizzle-orm";
import { randomBytes, verify as edVerify, createPublicKey } from "crypto";
import QRCode from "qrcode";
import { db } from "./db";
import { partnerHubs, partnerHubRides, rides, ledgerEntries, voucherPools, voucherRedemptions, type PartnerHub } from "@shared/schema";
import { sessionUser } from "./partnerPortal";
import { currencyForPoint, createPool, poolSummary, reserveVoucherForRide, poolAvailableMinor, VoucherError } from "./vouchers";
import { searchPlaces } from "./bookingBrain";
import { publicSiteUrl } from "./trackLinks";
import { canonicalJson, signCanonicalString, PLATFORM_PUBLIC_KEY_PEM, coarsePlace } from "./agentGateway";
import { toMinor, minorToDecimal } from "./settlement";
import { renderHubPartnerPage, renderStandeePage } from "./partnerPages";

export const partnerHubRouter = Router();

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;

export function slugify(name: string): string {
  const base = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30).replace(/-+$/, "");
  return base.length >= 2 ? base : "hub";
}

export async function findActiveHub(slug: string): Promise<PartnerHub | null> {
  if (!SLUG_RE.test(slug)) return null;
  const [h] = await db.select().from(partnerHubs).where(and(eq(partnerHubs.slug, slug), eq(partnerHubs.isActive, true))).limit(1);
  return h || null;
}

/** Public hub details for the booking page (no owner info). */
export async function loadPublicHub(slug: string) {
  const h = await findActiveHub(slug);
  if (!h) return null;
  let discountMinor = 0;
  let currency: string | null = null;
  if (h.subsidyPoolId) {
    const [p] = await db.select().from(voucherPools).where(eq(voucherPools.id, h.subsidyPoolId)).limit(1);
    // Only advertise a subsidy that can actually be honoured right now.
    if (p && p.status === "active" && poolAvailableMinor(p) >= p.discountMinor + Math.round(p.discountMinor * 0.05)) {
      discountMinor = p.discountMinor; currency = p.currency;
    }
  }
  return { slug: h.slug, name: h.name, address: h.address, lat: Number(h.lat), lng: Number(h.lng), discountMinor, currency };
}

/**
 * Link a freshly booked ride to its hub and, under the subsidy rules, reserve the
 * sponsor discount. Rules: one subsidised ride per guest per 24 hours at a hub; a
 * discount never exceeds half the fare; the pool pays only if the ride completes.
 * Returns the discount reserved (0 when none applies).
 */
export async function attachRideToHub(hub: PartnerHub, ride: any, guestUserId: string): Promise<number> {
  const priorRows = await db.execute(sql`
    SELECT 1 FROM partner_hub_rides h JOIN voucher_redemptions v ON v.ride_id = h.ride_id
    WHERE h.hub_id = ${hub.id} AND h.guest_user_id = ${guestUserId} AND v.status <> 'released'
      AND h.created_at > now() - interval '24 hours' LIMIT 1`);
  await db.insert(partnerHubRides).values({ hubId: hub.id, rideId: ride.id, guestUserId }).onConflictDoNothing();
  if (!hub.subsidyPoolId || priorRows.rows.length > 0) return 0;
  const v = await reserveVoucherForRide({
    rideId: ride.id, fareMinor: toMinor(ride.estimatedFare), currency: String(ride.currency || "AED"), hubId: hub.id,
  });
  return v?.discountMinor ?? 0;
}

// ---------------------------------------------------------------------------
// Proof-of-Trip receipts
// ---------------------------------------------------------------------------

export async function buildHubReceipts(hub: PartnerHub, range: { from?: Date; to?: Date } = {}) {
  const conds = [eq(partnerHubRides.hubId, hub.id), eq(rides.status, "completed")];
  if (range.from) conds.push(gte(rides.completedAt, range.from));
  if (range.to) conds.push(lte(rides.completedAt, range.to));
  const rows = await db.select({ ride: rides }).from(partnerHubRides)
    .innerJoin(rides, eq(rides.id, partnerHubRides.rideId))
    .where(and(...conds)).orderBy(desc(rides.completedAt)).limit(1000);
  const out = [];
  for (const { ride } of rows) {
    const [entry] = await db.select().from(ledgerEntries).where(eq(ledgerEntries.rideId, ride.id)).limit(1);
    const [red] = await db.select().from(voucherRedemptions)
      .where(and(eq(voucherRedemptions.rideId, ride.id), eq(voucherRedemptions.status, "settled"))).limit(1);
    const fareMinor = toMinor(ride.actualFare || ride.estimatedFare);
    const discountMinor = red?.settledDiscountMinor ?? 0;
    const payload = {
      type: "travony.hub.proof_of_trip",
      version: 1,
      hub: { slug: hub.slug, name: hub.name },
      rideId: ride.id,
      completedAt: ride.completedAt ? new Date(ride.completedAt).toISOString() : null,
      from: hub.name,
      to: coarsePlace(ride.dropoffAddress),
      distanceKm: Number(Number(ride.distance).toFixed(2)),
      currency: String(ride.currency || "AED"),
      fare: minorToDecimal(fareMinor),
      sponsorDiscount: minorToDecimal(discountMinor),
      riderPaid: minorToDecimal(fareMinor - discountMinor),
      ledger: entry ? { seq: entry.seq, hash: entry.hash, signingKeyId: entry.signingKeyId, algorithm: "ML-DSA-65" } : null,
    };
    out.push({ payload, signature: signCanonicalString(canonicalJson(payload)), algorithm: "Ed25519 over canonical JSON (sorted keys, UTF-8)" });
  }
  return out;
}

function csvCell(v: any): string {
  const s = String(v ?? "");
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; // neutralise spreadsheet formulas
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function receiptsToCsv(receipts: Awaited<ReturnType<typeof buildHubReceipts>>): string {
  const head = ["completed_at", "ride_id", "from", "to", "currency", "fare", "sponsor_discount", "rider_paid", "ledger_seq", "ledger_hash", "signature_ed25519"];
  const lines = [head.join(",")];
  for (const r of receipts) {
    const p = r.payload;
    lines.push([p.completedAt, p.rideId, p.from, p.to, p.currency, p.fare, p.sponsorDiscount, p.riderPaid, p.ledger?.seq ?? "", p.ledger?.hash ?? "", r.signature].map(csvCell).join(","));
  }
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

partnerHubRouter.get("/hub-partner", (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(renderHubPartnerPage());
});

function hubUrls(slug: string) {
  const site = publicSiteUrl();
  return { bookingUrl: `${site}/hub/${slug}`, qrUrl: `${site}/hub/${slug}/qr.svg`, standeeUrl: `${site}/hub/${slug}/standee` };
}

partnerHubRouter.post("/api/hub-partner/hubs", async (req, res) => {
  const u = await sessionUser(req);
  if (!u) return res.status(401).json({ error: "Sign in first" });
  try {
    const name = String(req.body?.name || "").trim().slice(0, 80);
    const addressIn = String(req.body?.address || "").trim().slice(0, 300);
    if (name.length < 2) return res.status(400).json({ error: "Enter your organisation's name" });
    if (addressIn.length < 4) return res.status(400).json({ error: "Enter the address guests will be picked up at" });
    const mine = await db.select({ id: partnerHubs.id }).from(partnerHubs).where(eq(partnerHubs.ownerUserId, u.userId));
    if (mine.length >= 20) return res.status(429).json({ error: "You've reached the limit of 20 hubs" });

    let lat = Number(req.body?.lat), lng = Number(req.body?.lng), address = addressIn;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      const found = await searchPlaces(addressIn, undefined, 1);
      if (!found.length) return res.status(422).json({ error: "We couldn't find that address. Add the street, area and city." });
      ({ lat, lng } = found[0]); address = found[0].address || addressIn;
    }
    const discountMinor = Math.round(Number(req.body?.subsidyDiscountMinor || 0));

    let hub: PartnerHub | undefined;
    const base = slugify(name);
    for (let i = 0; i < 6 && !hub; i++) {
      const slug = i === 0 ? base : `${base}-${randomBytes(2).toString("hex")}`;
      const ins = await db.insert(partnerHubs).values({
        ownerUserId: u.userId, slug, name, address, lat: String(lat), lng: String(lng),
      }).onConflictDoNothing().returning();
      hub = ins[0];
    }
    if (!hub) return res.status(500).json({ error: "Couldn't reserve a link, please try again" });

    let pool = null;
    if (discountMinor > 0) {
      const currency = await currencyForPoint(lat, lng);
      const p = await createPool({ sponsorUserId: u.userId, name: `${name} guest rides`, currency, discountMinor, hubId: hub.id });
      await db.update(partnerHubs).set({ subsidyPoolId: p.id }).where(eq(partnerHubs.id, hub.id));
      pool = await poolSummary(p.id);
    }
    res.status(201).json({
      hub: { id: hub.id, slug: hub.slug, name: hub.name, address: hub.address },
      ...hubUrls(hub.slug), pool,
      subsidyNote: pool ? "The discount only applies once you fund the pool from /partners. It is paid only for rides that complete." : null,
    });
  } catch (e: any) {
    if (e instanceof VoucherError) return res.status(e.status).json({ error: e.message });
    console.error("[Hub] create error:", e?.message || e);
    res.status(500).json({ error: "Couldn't create the hub" });
  }
});

partnerHubRouter.get("/api/hub-partner/hubs", async (req, res) => {
  const u = await sessionUser(req);
  if (!u) return res.status(401).json({ error: "Sign in first" });
  const hubs = await db.select().from(partnerHubs).where(eq(partnerHubs.ownerUserId, u.userId)).orderBy(desc(partnerHubs.createdAt));
  const out = [];
  for (const h of hubs) {
    const counts = await db.execute(sql`
      SELECT COUNT(*)::int AS booked, COUNT(*) FILTER (WHERE r.status = 'completed')::int AS completed
      FROM partner_hub_rides p JOIN rides r ON r.id = p.ride_id WHERE p.hub_id = ${h.id}`);
    out.push({
      id: h.id, slug: h.slug, name: h.name, address: h.address, isActive: h.isActive,
      ...hubUrls(h.slug),
      ridesBooked: (counts.rows[0] as any)?.booked ?? 0, ridesCompleted: (counts.rows[0] as any)?.completed ?? 0,
      pool: h.subsidyPoolId ? await poolSummary(h.subsidyPoolId) : null,
    });
  }
  res.json({ hubs: out });
});

partnerHubRouter.post("/api/hub-partner/hubs/:id/active", async (req, res) => {
  const u = await sessionUser(req);
  if (!u) return res.status(401).json({ error: "Sign in first" });
  const r = await db.update(partnerHubs).set({ isActive: req.body?.isActive !== false })
    .where(and(eq(partnerHubs.id, req.params.id), eq(partnerHubs.ownerUserId, u.userId))).returning({ id: partnerHubs.id });
  if (!r.length) return res.status(404).json({ error: "Hub not found" });
  res.json({ ok: true });
});

partnerHubRouter.get("/api/hub-partner/hubs/:id/receipts", async (req, res) => {
  const u = await sessionUser(req);
  if (!u) return res.status(401).json({ error: "Sign in first" });
  const [hub] = await db.select().from(partnerHubs).where(and(eq(partnerHubs.id, req.params.id), eq(partnerHubs.ownerUserId, u.userId))).limit(1);
  if (!hub) return res.status(404).json({ error: "Hub not found" });
  const from = req.query.from ? new Date(String(req.query.from)) : undefined;
  const to = req.query.to ? new Date(String(req.query.to)) : undefined;
  if ((from && isNaN(from.getTime())) || (to && isNaN(to.getTime()))) return res.status(400).json({ error: "from/to must be dates" });
  const receipts = await buildHubReceipts(hub, { from, to });
  if (req.query.format === "csv") {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="travony-${hub.slug}-proof-of-trip.csv"`);
    return res.send(receiptsToCsv(receipts));
  }
  res.json({ hub: { slug: hub.slug, name: hub.name }, count: receipts.length, publicKey: PLATFORM_PUBLIC_KEY_PEM, receipts });
});

// Anyone holding a receipt can check it was issued by Travony and not edited.
partnerHubRouter.post("/api/hub-receipts/verify", (req, res) => {
  const payload = req.body?.payload, signature = req.body?.signature;
  if (!payload || typeof payload !== "object" || typeof signature !== "string") return res.status(400).json({ valid: false, error: "payload and signature are required" });
  try {
    const ok = edVerify(null, Buffer.from(canonicalJson(payload), "utf8"), createPublicKey(PLATFORM_PUBLIC_KEY_PEM), Buffer.from(signature, "base64"));
    res.json({ valid: ok, signedBy: "Travony platform Ed25519 key", publicKey: PLATFORM_PUBLIC_KEY_PEM });
  } catch {
    res.json({ valid: false });
  }
});

// ---- Public: details, QR, printable standee --------------------------------

partnerHubRouter.get("/api/hub-public/:slug", async (req, res) => {
  const h = await loadPublicHub(String(req.params.slug));
  if (!h) return res.status(404).json({ error: "Hub not found" });
  res.json(h);
});

async function qrSvg(slug: string): Promise<string> {
  return QRCode.toString(`${publicSiteUrl()}/hub/${slug}`, { type: "svg", margin: 1, errorCorrectionLevel: "M", width: 480 });
}

partnerHubRouter.get("/hub/:slug/qr.svg", async (req, res) => {
  const h = await findActiveHub(String(req.params.slug));
  if (!h) return res.status(404).send("Not found");
  res.setHeader("Content-Type", "image/svg+xml");
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.send(await qrSvg(h.slug));
});

partnerHubRouter.get("/hub/:slug/standee", async (req, res) => {
  const h = await findActiveHub(String(req.params.slug));
  if (!h) return res.status(404).send("Not found");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(renderStandeePage({ name: h.name, address: h.address, url: `${publicSiteUrl()}/hub/${h.slug}`, qrSvg: await qrSvg(h.slug) }));
});
