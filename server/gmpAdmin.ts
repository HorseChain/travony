/**
 * GMP-1 admin API (admin session required): zones, driver permits, road closures, insurer status,
 * compliance results and Fare Guardian decisions. Nothing is pre-filled; an admin enters every rule.
 */
import { Router, type Request, type Response } from "express";
import { desc, eq, sql } from "drizzle-orm";
import { gridDisk, latLngToCell } from "h3-js";
import { db } from "./db";
import { complianceZones, driverPermits, roadClosures, fareGuardianDecisions, complianceAttestations, users, drivers } from "@shared/schema";
import { requireAdminSession } from "./gmpCommon";
import { insurerStatus, effectivelyEnforced, insurerConfigured, permitHash, validateCells } from "./zoneCompliance";
import { runFareGuardian } from "./fareGuardian";

export const gmpAdminRouter = Router();
const A = "/api/admin/gmp";

function bad(res: Response, message: string, status = 400) { return res.status(status).json({ message }); }

function cellsFromBody(b: any): { cells: string[]; resolution: number } | string {
  if (Array.isArray(b?.h3_cells)) {
    const v = validateCells(b.h3_cells);
    return v.ok ? { cells: v.cells, resolution: v.resolution } : v.error;
  }
  const lat = Number(b?.center?.lat), lng = Number(b?.center?.lng);
  const res = Number(b?.h3_resolution ?? 7), rings = Number(b?.radius_rings ?? 2);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return "Give h3_cells, or a center {lat, lng} with radius_rings.";
  if (!Number.isInteger(res) || res < 4 || res > 10) return "h3_resolution must be between 4 and 10.";
  if (!Number.isInteger(rings) || rings < 0 || rings > 25) return "radius_rings must be between 0 and 25.";
  return { cells: gridDisk(latLngToCell(lat, lng, res), rings), resolution: res };
}

function decimalOrNull(v: any): string | null | "invalid" {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n.toFixed(2) : "invalid";
}

function minorOrNull(v: any): number | null | "invalid" {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : "invalid";
}

function describeZone(z: typeof complianceZones.$inferSelect) {
  const insurerOn = insurerConfigured();
  const effective = effectivelyEnforced(z, insurerOn);
  return {
    id: z.id, name: z.name, h3_resolution: z.h3Resolution, cell_count: z.h3Cells.length,
    permit_required: z.permitRequired, min_tariff: z.minTariffMinor, max_tariff: z.maxTariffMinor, min_fare_per_km: z.minFarePerKm, max_fare_per_km: z.maxFarePerKm, currency: z.currency,
    insurance_required: z.insuranceRequired, enforced: z.enforced, effectively_enforced: effective, source_note: z.sourceNote,
    warning: z.enforced && z.insuranceRequired && !insurerOn
      ? "Insurance is required here but no insurer endpoint is configured, so this zone is NOT being enforced."
      : null,
    updated_at: z.updatedAt,
  };
}

gmpAdminRouter.get(`${A}/insurer`, requireAdminSession, (_req, res) => res.json(insurerStatus()));

// ----- zones -----
gmpAdminRouter.get(`${A}/zones`, requireAdminSession, async (_req, res) => {
  const rows = await db.select().from(complianceZones).orderBy(desc(complianceZones.createdAt));
  res.json({ insurer: insurerStatus(), zones: rows.map(describeZone) });
});

gmpAdminRouter.post(`${A}/zones`, requireAdminSession, async (req: Request, res: Response) => {
  try {
    const b = req.body || {};
    const name = String(b.name || "").trim().slice(0, 120);
    if (!name) return bad(res, "name is required.");
    const c = cellsFromBody(b);
    if (typeof c === "string") return bad(res, c);
    const min = decimalOrNull(b.min_fare_per_km), max = decimalOrNull(b.max_fare_per_km);
    if (min === "invalid" || max === "invalid") return bad(res, "Fare per km limits must be numbers of 0 or more.");
    if (min != null && max != null && Number(min) > Number(max)) return bad(res, "Minimum fare per km cannot be above the maximum.");
    const minT = minorOrNull(b.min_tariff), maxT = minorOrNull(b.max_tariff);
    if (minT === "invalid" || maxT === "invalid") return bad(res, "min_tariff and max_tariff are whole numbers in minor units (for example fils), 0 or more.");
    if (minT != null && maxT != null && minT > maxT) return bad(res, "min_tariff cannot be above max_tariff.");
    if ((min != null || max != null || minT != null || maxT != null) && !b.currency) return bad(res, "currency is required when a fare limit is set.");
    const insuranceRequired = b.insurance_required === true;
    const enforced = b.enforced === true;
    if (enforced && insuranceRequired && !insurerConfigured()) {
      return bad(res, "This zone requires insurance, but no insurer endpoint is configured (INSURER_BIND_URL). It cannot be enforced yet. Save it unenforced, or configure the insurer first.", 409);
    }
    const [z] = await db.insert(complianceZones).values({
      name, h3Resolution: c.resolution, h3Cells: c.cells, permitRequired: b.permit_required === true,
      minFarePerKm: min, maxFarePerKm: max, minTariffMinor: minT, maxTariffMinor: maxT, currency: b.currency ? String(b.currency).toUpperCase().slice(0, 8) : null,
      insuranceRequired, enforced, sourceNote: b.source_note ? String(b.source_note).slice(0, 500) : null,
    }).returning();
    res.status(201).json(describeZone(z));
  } catch (e: any) { bad(res, e?.message || "Could not create the zone", 500); }
});

gmpAdminRouter.patch(`${A}/zones/:id`, requireAdminSession, async (req: Request, res: Response) => {
  try {
    const [z] = await db.select().from(complianceZones).where(eq(complianceZones.id, req.params.id)).limit(1);
    if (!z) return bad(res, "Zone not found.", 404);
    const b = req.body || {};
    const set: Record<string, any> = { updatedAt: new Date() };
    if (b.name !== undefined) set.name = String(b.name).trim().slice(0, 120);
    if (b.permit_required !== undefined) set.permitRequired = b.permit_required === true;
    if (b.insurance_required !== undefined) set.insuranceRequired = b.insurance_required === true;
    if (b.enforced !== undefined) set.enforced = b.enforced === true;
    if (b.source_note !== undefined) set.sourceNote = b.source_note ? String(b.source_note).slice(0, 500) : null;
    if (b.currency !== undefined) set.currency = b.currency ? String(b.currency).toUpperCase().slice(0, 8) : null;
    for (const [k, col] of [["min_fare_per_km", "minFarePerKm"], ["max_fare_per_km", "maxFarePerKm"]] as const) {
      if (b[k] !== undefined) { const v = decimalOrNull(b[k]); if (v === "invalid") return bad(res, "Fare per km limits must be numbers of 0 or more."); set[col] = v; }
    }
    for (const [k, col] of [["min_tariff", "minTariffMinor"], ["max_tariff", "maxTariffMinor"]] as const) {
      if (b[k] !== undefined) { const v = minorOrNull(b[k]); if (v === "invalid") return bad(res, "min_tariff and max_tariff are whole numbers in minor units, 0 or more."); set[col] = v; }
    }
    const next = { ...z, ...set };
    if (next.minTariffMinor != null && next.maxTariffMinor != null && next.minTariffMinor > next.maxTariffMinor) return bad(res, "min_tariff cannot be above max_tariff.");
    if (next.minFarePerKm != null && next.maxFarePerKm != null && Number(next.minFarePerKm) > Number(next.maxFarePerKm)) return bad(res, "Minimum fare per km cannot be above the maximum.");
    if ((next.minFarePerKm != null || next.maxFarePerKm != null || next.minTariffMinor != null || next.maxTariffMinor != null) && !next.currency) return bad(res, "currency is required when a fare limit is set.");
    if (next.enforced && next.insuranceRequired && !insurerConfigured()) {
      return bad(res, "This zone requires insurance, but no insurer endpoint is configured (INSURER_BIND_URL). It cannot be enforced yet.", 409);
    }
    const [u] = await db.update(complianceZones).set(set).where(eq(complianceZones.id, z.id)).returning();
    res.json(describeZone(u));
  } catch (e: any) { bad(res, e?.message || "Could not update the zone", 500); }
});

gmpAdminRouter.delete(`${A}/zones/:id`, requireAdminSession, async (req, res) => {
  await db.delete(complianceZones).where(eq(complianceZones.id, req.params.id));
  res.json({ ok: true });
});

// ----- permits (only the hash is stored) -----
gmpAdminRouter.post(`${A}/permits`, requireAdminSession, async (req: Request, res: Response) => {
  try {
    const b = req.body || {};
    const number = String(b.permit_number || "").trim();
    if (number.length < 3) return bad(res, "permit_number is required.");
    let driverId = b.driver_id ? String(b.driver_id) : "";
    if (!driverId && b.driver_phone) {
      const digits = String(b.driver_phone).replace(/[^0-9]/g, "");
      const rows = await db.execute(sql`SELECT d.id FROM drivers d JOIN users u ON u.id = d.user_id WHERE regexp_replace(COALESCE(u.phone,''), '[^0-9]', '', 'g') = ${digits} LIMIT 1`);
      driverId = (rows.rows[0] as any)?.id || "";
    }
    if (!driverId) return bad(res, "Give driver_id or the phone of an existing driver.", 404);
    const [d] = await db.select({ id: drivers.id }).from(drivers).where(eq(drivers.id, driverId)).limit(1);
    if (!d) return bad(res, "Driver not found.", 404);
    const expiresAt = b.expires_at ? new Date(b.expires_at) : null;
    if (expiresAt && isNaN(expiresAt.getTime())) return bad(res, "expires_at must be a date.");
    const [p] = await db.insert(driverPermits).values({ driverId, zoneId: b.zone_id || null, permitHash: permitHash(number), expiresAt }).returning();
    res.status(201).json({ id: p.id, driver_id: driverId, zone_id: p.zoneId, permit_hash: p.permitHash, expires_at: p.expiresAt, note: "Only the hash is stored; the permit number is not kept." });
  } catch (e: any) { bad(res, e?.message || "Could not save the permit", 500); }
});

gmpAdminRouter.get(`${A}/permits`, requireAdminSession, async (req, res) => {
  const rows = await db.select().from(driverPermits).orderBy(desc(driverPermits.createdAt)).limit(100);
  res.json({ permits: rows.map((p) => ({ id: p.id, driver_id: p.driverId, zone_id: p.zoneId, permit_hash: p.permitHash.slice(0, 12) + "…", expires_at: p.expiresAt })) });
});
gmpAdminRouter.delete(`${A}/permits/:id`, requireAdminSession, async (req, res) => {
  await db.delete(driverPermits).where(eq(driverPermits.id, req.params.id));
  res.json({ ok: true });
});

// ----- road closures (admin-entered only; there is no feed) -----
gmpAdminRouter.get(`${A}/closures`, requireAdminSession, async (_req, res) => {
  const rows = await db.select().from(roadClosures).orderBy(desc(roadClosures.startsAt)).limit(100);
  res.json({ closures: rows.map((c) => ({ id: c.id, cell_count: c.h3Cells.length, starts_at: c.startsAt, ends_at: c.endsAt, note: c.note })) });
});
gmpAdminRouter.post(`${A}/closures`, requireAdminSession, async (req: Request, res: Response) => {
  const b = req.body || {};
  const c = cellsFromBody(b);
  if (typeof c === "string") return bad(res, c);
  const startsAt = new Date(b.starts_at), endsAt = new Date(b.ends_at);
  if (isNaN(startsAt.getTime()) || isNaN(endsAt.getTime()) || endsAt <= startsAt) return bad(res, "starts_at and ends_at must be dates, and the end must be after the start.");
  const [row] = await db.insert(roadClosures).values({
    h3Cells: c.cells, h3Resolution: c.resolution, startsAt, endsAt, note: b.note ? String(b.note).slice(0, 300) : null, verifiedBy: (req as any).adminUserId,
  }).returning();
  res.status(201).json({ id: row.id, cell_count: c.cells.length });
});
gmpAdminRouter.delete(`${A}/closures/:id`, requireAdminSession, async (req, res) => {
  await db.delete(roadClosures).where(eq(roadClosures.id, req.params.id));
  res.json({ ok: true });
});

// ----- compliance results and Fare Guardian -----
gmpAdminRouter.get(`${A}/attestations`, requireAdminSession, async (req, res) => {
  const failedOnly = req.query.result === "fail";
  const rows = await db.select().from(complianceAttestations)
    .where(failedOnly ? eq(complianceAttestations.result, "fail") : sql`adapter = 'zone'`)
    .orderBy(desc(complianceAttestations.createdAt)).limit(50);
  res.json({ attestations: rows.map((a) => ({ id: a.id, trip_id: a.tripId, driver_id: a.driverId, zone_id: a.zoneId, adapter: a.adapter, result: a.result, reasons: a.reasons, inputs: a.inputs, created_at: a.createdAt })) });
});

gmpAdminRouter.get(`${A}/fare-guardian`, requireAdminSession, async (_req, res) => {
  const rows = await db.select().from(fareGuardianDecisions).orderBy(desc(fareGuardianDecisions.createdAt)).limit(50);
  res.json({ decisions: rows.map((d) => ({ id: d.id, trip_id: d.tripId, decision: d.decision, refund_minor: d.refundMinor, currency: d.currency, inputs: d.inputs, reasons: d.reasons, created_at: d.createdAt })) });
});

gmpAdminRouter.post(`${A}/fare-guardian/:rideId/run`, requireAdminSession, async (req, res) => {
  try { res.json(await runFareGuardian(req.params.rideId)); }
  catch (e: any) { bad(res, e?.message || "Fare Guardian failed", 500); }
});
