/**
 * GMP-1 zone compliance (Stage 3).
 *
 * Zones are sets of H3 cells with an admin-entered ruleset: permit required, minimum and maximum fare
 * per km, insurance required, and an `enforced` flag. Nothing here is pre-filled: Travony ships with no
 * zones, so every trip behaves exactly as before until an admin creates and enforces one.
 *
 * Checks for a trip whose pickup is inside an enforced zone:
 *   - permit: a permit hash is on file for the driver (global or for that zone) and not expired.
 *     Only the sha256 of the permit number is stored.
 *   - tariff: fare per km is inside the zone's min/max.
 *   - insurance: a bind request to the configured insurer endpoint succeeds.
 * Insurance needs an insurer endpoint (INSURER_BIND_URL). Without one, a zone that requires insurance
 * cannot be enforced: the admin API refuses to switch it on and evaluation ignores such a zone.
 *
 * The result (inputs, reasons, pass/fail) is signed and stored by tripKernel.ensureAttestation.
 */
import { eq, and, or, isNull, gt, sql } from "drizzle-orm";
import { latLngToCell, isValidCell, getResolution } from "h3-js";
import { db } from "./db";
import { complianceZones, driverPermits, insuranceBindings } from "@shared/schema";
import { sha256Hex, haversineKm } from "./gmpCommon";

export type Zone = typeof complianceZones.$inferSelect;

export function insurerConfigured(): boolean {
  return !!(process.env.INSURER_BIND_URL || "").trim();
}

export function insurerStatus() {
  const configured = insurerConfigured();
  return {
    configured,
    message: configured
      ? "An insurer endpoint is configured. Zones that require insurance can be enforced."
      : "No insurer endpoint is configured (INSURER_BIND_URL). Zones that require insurance cannot be enforced until one is set; they are ignored at dispatch.",
  };
}

/** A zone only counts when it is switched on AND everything it needs is available. */
export function effectivelyEnforced(zone: Pick<Zone, "enforced" | "insuranceRequired">, insurerOn = insurerConfigured()): boolean {
  return zone.enforced && !(zone.insuranceRequired && !insurerOn);
}

export function permitHash(permitNumber: string): string {
  return sha256Hex(permitNumber.trim().toUpperCase());
}

export function zoneCovers(zone: Pick<Zone, "h3Cells" | "h3Resolution">, lat: number, lng: number): boolean {
  return zone.h3Cells.includes(latLngToCell(lat, lng, zone.h3Resolution));
}

export function validateCells(cells: unknown): { ok: true; cells: string[]; resolution: number } | { ok: false; error: string } {
  if (!Array.isArray(cells) || !cells.length) return { ok: false, error: "h3 cells must be a non-empty list." };
  if (cells.length > 5000) return { ok: false, error: "Too many cells (max 5000)." };
  const list = Array.from(new Set(cells.map(String)));
  if (!list.every((c) => isValidCell(c))) return { ok: false, error: "One or more H3 cells are invalid." };
  const res = getResolution(list[0]);
  if (!list.every((c) => getResolution(c) === res)) return { ok: false, error: "All cells must have the same H3 resolution." };
  return { ok: true, cells: list, resolution: res };
}

// ---------------------------------------------------------------------------
// Pure rule evaluation
// ---------------------------------------------------------------------------

export interface ZoneFacts {
  fareMinor: number;
  currency: string | null;
  distanceKm: number;
  driverId: string | null;
  hasPermit: boolean;
  insurance: { status: "bound" | "refused" | "error" | "not_checked"; reference?: string | null; detail?: string } | null;
}

export interface ZoneVerdict { pass: boolean; reasons: string[]; inputs: Record<string, any> }

export function evaluateZoneRules(zone: Pick<Zone, "id" | "name" | "permitRequired" | "minFarePerKm" | "maxFarePerKm" | "currency" | "insuranceRequired"> & { minTariffMinor?: number | null; maxTariffMinor?: number | null }, f: ZoneFacts): ZoneVerdict {
  const reasons: string[] = [];
  const inputs: Record<string, any> = { zone_id: zone.id, zone_name: zone.name };
  let pass = true;
  const fail = (msg: string) => { pass = false; reasons.push(msg); };

  // Whole-trip tariff in minor units: min_tariff <= fare <= max_tariff.
  if (zone.minTariffMinor != null || zone.maxTariffMinor != null) {
    if (zone.currency && f.currency && zone.currency !== f.currency) {
      fail(`Tariff is set in ${zone.currency} but the trip is in ${f.currency}, so it cannot be checked.`);
    } else {
      inputs.fare_minor = f.fareMinor; inputs.min_tariff_minor = zone.minTariffMinor ?? null; inputs.max_tariff_minor = zone.maxTariffMinor ?? null;
      if (zone.minTariffMinor != null && f.fareMinor < zone.minTariffMinor) fail(`Fare ${f.fareMinor} is below the zone minimum tariff ${zone.minTariffMinor}.`);
      else if (zone.maxTariffMinor != null && f.fareMinor > zone.maxTariffMinor) fail(`Fare ${f.fareMinor} is above the zone maximum tariff ${zone.maxTariffMinor}.`);
      else reasons.push(`Fare ${f.fareMinor} is inside the zone tariff.`);
    }
  }
  const hasTariff = zone.minFarePerKm != null || zone.maxFarePerKm != null;
  if (hasTariff) {
    if (zone.currency && f.currency && zone.currency !== f.currency) {
      fail(`Tariff is set in ${zone.currency} but the trip is in ${f.currency}, so it cannot be checked.`);
    } else if (!(f.distanceKm > 0)) {
      fail("Trip distance is unknown, so the tariff cannot be checked.");
    } else {
      const perKm = Math.round((f.fareMinor / 100 / f.distanceKm) * 100) / 100;
      inputs.fare_per_km = perKm; inputs.min_fare_per_km = zone.minFarePerKm; inputs.max_fare_per_km = zone.maxFarePerKm;
      if (zone.minFarePerKm != null && perKm < Number(zone.minFarePerKm)) fail(`Fare per km ${perKm} is below the zone minimum ${zone.minFarePerKm}.`);
      else if (zone.maxFarePerKm != null && perKm > Number(zone.maxFarePerKm)) fail(`Fare per km ${perKm} is above the zone maximum ${zone.maxFarePerKm}.`);
      else reasons.push(`Fare per km ${perKm} is inside the zone limits.`);
    }
  }
  if (zone.permitRequired) {
    if (!f.driverId) reasons.push("Permit is checked when a driver is matched.");
    else if (f.hasPermit) { inputs.permit_on_file = true; reasons.push("Permit hash is on file for this driver."); }
    else { inputs.permit_on_file = false; fail("No valid permit hash is on file for this driver in this zone."); }
  }
  if (zone.insuranceRequired) {
    if (!f.driverId) reasons.push("Insurance is bound when a driver is matched.");
    else if (f.insurance?.status === "bound") { inputs.insurance_reference = f.insurance.reference ?? null; reasons.push("Insurance bound."); }
    else fail(`Insurance was not bound (${f.insurance?.status ?? "not_checked"}${f.insurance?.detail ? `: ${f.insurance.detail}` : ""}).`);
  }
  return { pass, reasons, inputs };
}

// ---------------------------------------------------------------------------
// Insurer
// ---------------------------------------------------------------------------

async function bindInsurance(ride: any, driverId: string, zone: Zone) {
  const [existing] = await db.select().from(insuranceBindings).where(eq(insuranceBindings.tripId, ride.id)).limit(1);
  if (existing?.status === "bound") return { status: "bound" as const, reference: existing.reference };
  const url = (process.env.INSURER_BIND_URL || "").trim();
  if (!url) return { status: "error" as const, detail: "no insurer endpoint configured" };
  let status: "bound" | "refused" | "error" = "error";
  let reference: string | null = null;
  let response: any = null;
  let detail = "";
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (process.env.INSURER_API_KEY) headers.Authorization = `Bearer ${process.env.INSURER_API_KEY}`;
    const res = await fetch(url, {
      method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        trip_id: ride.id, zone_id: zone.id, driver_ref: sha256Hex(`driver:${driverId}`).slice(0, 32),
        fare_minor: Math.round(Number(ride.estimatedFare ?? 0) * 100), currency: ride.currency,
        distance_km: Number(ride.distance ?? 0), requested_at: new Date().toISOString(),
      }),
    });
    response = await res.json().catch(() => null);
    if (res.ok && response && (response.status === "bound" || response.bound === true)) { status = "bound"; reference = String(response.reference ?? response.policy_id ?? "") || null; }
    else if (res.ok || res.status === 402 || res.status === 403 || res.status === 422) { status = "refused"; detail = `insurer answered ${res.status}`; }
    else detail = `insurer answered ${res.status}`;
  } catch (e: any) {
    detail = String(e?.message || e).slice(0, 120);
  }
  await db.insert(insuranceBindings).values({ tripId: ride.id, status, reference, response }).onConflictDoUpdate({
    target: insuranceBindings.tripId, set: { status, reference, response },
  });
  return { status, reference, detail };
}

// ---------------------------------------------------------------------------
// Hook used by the trip kernel
// ---------------------------------------------------------------------------

export async function enforcedZonesAt(lat: number, lng: number): Promise<Zone[]> {
  const insurerOn = insurerConfigured();
  const zones = await db.select().from(complianceZones).where(eq(complianceZones.enforced, true));
  return zones.filter((z) => effectivelyEnforced(z, insurerOn) && zoneCovers(z, lat, lng));
}

async function hasPermit(driverId: string, zoneId: string): Promise<boolean> {
  const rows = await db.select({ id: driverPermits.id }).from(driverPermits).where(and(
    eq(driverPermits.driverId, driverId),
    or(isNull(driverPermits.zoneId), eq(driverPermits.zoneId, zoneId)),
    or(isNull(driverPermits.expiresAt), gt(driverPermits.expiresAt, new Date())),
  )).limit(1);
  return rows.length > 0;
}

/**
 * True only when an enforced zone covers this pickup AND requires both a permit and insurance, which means
 * no driver can be matched without both. Anything else is not a "licensed and insured" claim we can make.
 */
export async function licensedInsuredAt(lat: number, lng: number): Promise<boolean> {
  try {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
    const zones = await enforcedZonesAt(lat, lng);
    return zones.some((z) => z.permitRequired && z.insuranceRequired);
  } catch { return false; }
}

/** Returns null when no enforced zone covers the pickup (the default adapter then signs). */
export async function evaluateZoneCompliance(ride: any, driverId: string | null) {
  const lat = Number(ride.pickupLat), lng = Number(ride.pickupLng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const zones = await enforcedZonesAt(lat, lng);
  if (!zones.length) return null;

  const distanceKm = Number(ride.distance) > 0 ? Number(ride.distance)
    : haversineKm(lat, lng, Number(ride.dropoffLat), Number(ride.dropoffLng));
  const fareMinor = Math.round(Number(ride.estimatedFare ?? 0) * 100);
  const verdicts: { zone: Zone; v: ZoneVerdict }[] = [];
  for (const zone of zones) {
    const insurance = zone.insuranceRequired && driverId ? await bindInsurance(ride, driverId, zone) : null;
    const v = evaluateZoneRules(zone, {
      fareMinor, currency: ride.currency ?? null, distanceKm, driverId,
      hasPermit: driverId && zone.permitRequired ? await hasPermit(driverId, zone.id) : false,
      insurance,
    });
    verdicts.push({ zone, v });
  }
  const failed = verdicts.find((x) => !x.v.pass);
  const first = failed ?? verdicts[0];
  return {
    adapter: "zone" as const,
    result: (failed ? "fail" : "pass") as "pass" | "fail",
    zoneId: first.zone.id,
    inputs: { h3_cell: latLngToCell(lat, lng, first.zone.h3Resolution), zones: verdicts.map((x) => x.v.inputs), distance_km: Math.round(distanceKm * 100) / 100 },
    reasons: verdicts.flatMap((x) => x.v.reasons.map((r) => `${x.zone.name}: ${r}`)),
  };
}

/** Used by accept paths: false + message when an enforced zone refuses this driver. */
export async function driverMayTakeRide(ride: any, driverId: string): Promise<{ allowed: true } | { allowed: false; message: string; reasons: string[] }> {
  try {
    const { ensureAttestation } = await import("./tripKernel");
    const att = await ensureAttestation(ride, driverId, { retryFailed: true });
    if (att.result === "pass") return { allowed: true };
    const reasons = Array.isArray(att.reasons) ? (att.reasons as string[]) : [];
    return { allowed: false, message: `This ride is in a regulated zone and you do not meet its rules: ${reasons.filter((r) => /No valid|below|above|not bound|cannot be checked/.test(r)).join(" ") || "compliance check failed"}`, reasons };
  } catch (e: any) {
    console.error("[ZoneCompliance] gate error (allowing):", e?.message || e);
    return { allowed: true }; // a broken checker must never stop unregulated dispatch
  }
}
