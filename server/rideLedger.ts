/**
 * Public Ride Ledger — every real, completed Travony ride as a signed,
 * hash-chained, privacy-safe entry anyone can verify.
 *
 * What is public: sequence number, an opaque entry id, completion time (rounded
 * to 10 min), country region, distance (0.1 km), fare, platform fee, driver share.
 * What is never public: names, contacts, addresses, coordinates, ride ids.
 *
 * Honesty rules:
 *  - Seeded demo rides (review rider/driver) and test/demo accounts are excluded.
 *  - Each entry is Ed25519-signed (the same published key as agent receipts) and
 *    chained to the previous entry's hash. This is tamper-EVIDENT, not an
 *    on-chain record; the page says so.
 */
import { Router } from "express";
import { createHash } from "crypto";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { canonicalJson, signCanonicalString, PLATFORM_PUBLIC_KEY_PEM } from "./agentGateway";

export const rideLedgerRouter = Router();

const REVIEW_RIDER_EMAIL = "review-rider@travony.com";
const REVIEW_DRIVER_EMAIL = "review-driver@travony.com";
const CACHE_MS = 60_000;
const ROUND_MS = 10 * 60 * 1000;

type LedgerEntry = {
  payload: Record<string, any>;
  hash: string;
  signature: string;
};

let cache: { at: number; entries: LedgerEntry[] } | null = null;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

async function buildLedger(): Promise<LedgerEntry[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.entries;

  const rows = await db.execute(sql`
    SELECT r.id, r.completed_at, r.region_code, r.currency, r.distance,
           COALESCE(r.actual_fare, r.estimated_fare, 0) AS fare,
           r.platform_fee AS platform_fee,
           r.driver_earnings AS driver_earnings
    FROM rides r
    JOIN users c ON c.id = r.customer_id
    LEFT JOIN drivers d ON d.id = r.driver_id
    LEFT JOIN users du ON du.id = d.user_id
    WHERE r.status = 'completed'
      AND r.completed_at IS NOT NULL
      AND r.id NOT LIKE 'test-%'
      AND c.email IS DISTINCT FROM ${REVIEW_RIDER_EMAIL}
      AND (du.email IS NULL OR du.email <> ${REVIEW_DRIVER_EMAIL})
      AND COALESCE(c.name, '') NOT ILIKE '%test%'
      AND COALESCE(c.name, '') NOT ILIKE 'demo%'
      AND COALESCE(du.name, '') NOT ILIKE '%test%'
      AND COALESCE(du.name, '') NOT ILIKE 'demo%'
    ORDER BY r.completed_at ASC, r.id ASC
  `);

  const entries: LedgerEntry[] = [];
  let prevHash = "0".repeat(64); // genesis
  let seq = 0;
  for (const r of rows.rows as any[]) {
    seq++;
    const t = Math.round(new Date(r.completed_at).getTime() / ROUND_MS) * ROUND_MS;
    const fare = Number(r.fare);
    // Some older rides never had the split stored; show that honestly as null.
    const hasSplit = r.platform_fee !== null && r.driver_earnings !== null;
    const platformFee = hasSplit ? Number(r.platform_fee) : null;
    const driverShare = hasSplit ? Number(r.driver_earnings) : null;
    const payload = {
      type: "travony.ride.entry",
      version: 1,
      seq,
      entryId: sha256(`travony-ledger:${r.id}`).slice(0, 16),
      completedAt: new Date(t).toISOString(),
      region: String(r.region_code || "AE"),
      currency: String(r.currency || "AED"),
      distanceKm: Math.round(Number(r.distance || 0) * 10) / 10,
      fare: Math.round(fare * 100) / 100,
      platformFee: platformFee === null ? null : Math.round(platformFee * 100) / 100,
      driverShare: driverShare === null ? null : Math.round(driverShare * 100) / 100,
      free: fare === 0,
      prevHash,
    };
    const canonical = canonicalJson(payload);
    const hash = sha256(canonical);
    entries.push({ payload, hash, signature: signCanonicalString(canonical) });
    prevHash = hash;
  }
  cache = { at: Date.now(), entries };
  return entries;
}

/** Real completed rides (demo, review and test rides excluded) — the number the homepage gate uses. */
export async function realCompletedRideCount(): Promise<number> {
  return (await buildLedger()).length;
}

rideLedgerRouter.get("/api/ledger", async (req, res) => {
  try {
    const entries = await buildLedger();
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit || "50"), 10) || 50));
    const before = parseInt(String(req.query.before || ""), 10);
    const pool = Number.isFinite(before) ? entries.filter((e) => e.payload.seq < before) : entries;
    const page = pool.slice(-limit).reverse();

    const totals: Record<string, { rides: number; fare: number; platformFee: number; driverShare: number; km: number; splitFare: number; noSplit: number }> = {};
    let freeRides = 0;
    for (const e of entries) {
      const p = e.payload;
      const t = (totals[p.currency] ||= { rides: 0, fare: 0, platformFee: 0, driverShare: 0, km: 0, splitFare: 0, noSplit: 0 });
      t.rides++; t.fare += p.fare; t.km += p.distanceKm;
      if (p.platformFee === null || p.driverShare === null) {
        if (!p.free) t.noSplit++;
      } else {
        t.platformFee += p.platformFee; t.driverShare += p.driverShare; t.splitFare += p.fare;
      }
      if (p.free) freeRides++;
    }
    for (const t of Object.values(totals)) {
      for (const k of Object.keys(t) as (keyof typeof t)[]) t[k] = Math.round(t[k] * 100) / 100;
    }

    res.setHeader("Cache-Control", "public, max-age=30");
    res.json({
      count: entries.length,
      freeRides,
      headHash: entries.length ? entries[entries.length - 1].hash : null,
      totals,
      entries: page.map((e) => ({ ...e.payload, hash: e.hash, signature: e.signature })),
      verify: {
        algorithm: "Ed25519 over canonical JSON (keys sorted, UTF-8); hash = SHA-256 of that same canonical JSON; each entry's prevHash is the previous entry's hash (seq 1 uses 64 zeros).",
        publicKeyUrl: "/api/ledger/public-key",
      },
      excludes: "Seeded demo rides, test rides and test accounts. Names, contacts, addresses and coordinates are never published.",
    });
  } catch (err: any) {
    console.error("[Ledger] error:", err?.message || err);
    res.status(500).json({ error: "Ledger unavailable" });
  }
});

rideLedgerRouter.get("/api/ledger/public-key", (_req, res) => {
  res.type("text/plain").send(PLATFORM_PUBLIC_KEY_PEM);
});
