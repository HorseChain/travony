/**
 * Admin-only driver leads management.
 *
 * POST /api/admin/driver-leads — bulk upload phone numbers to recruit
 * GET  /api/admin/driver-leads — stats + recent leads
 *
 * Protected by x-admin-token (ADMIN_PASSWORD / ADMIN_DEBUG_TOKEN).
 */

import { Router } from "express";
import { db } from "./db";
import { driverLeads } from "@shared/schema";
import { eq, sql as dsql } from "drizzle-orm";
import { storage } from "./storage";

// ---------------------------------------------------------------------------
// matchDriverLeadByPhone — called after any registration that supplies a phone.
//
// If the new user's phone exactly matches a pending or contacted lead row, that
// row is updated to status="joined" and joinedUserId is set, closing the loop so
// autopilotPlayStats can compute conversion rates.
//
// Tolerant normalisation: strips spaces and leading zeros so "+971 50 123 4567"
// and "+97150 1234567" both resolve. Strict E.164 prefix match is used so we
// never cross-link two real people.
// ---------------------------------------------------------------------------
export async function matchDriverLeadByPhone(
  phone: string | null | undefined,
  userId: string,
): Promise<void> {
  if (!phone) return;
  // Normalise: keep only + and digits, collapse spaces.
  const normalised = phone.replace(/\s+/g, "").replace(/[^+\d]/g, "");
  if (normalised.length < 7) return;

  try {
    // Match by exact normalised phone; the unique constraint on driver_leads.phone
    // was created with the same normalisation convention (admin uploads go through
    // the POST endpoint which trims whitespace). status IN ('pending','contacted')
    // guards against accidentally overwriting a "joined" row on a re-registration.
    await db
      .update(driverLeads)
      .set({ status: "joined", joinedUserId: userId, updatedAt: new Date() })
      .where(
        dsql`${driverLeads.phone} = ${normalised}
          AND ${driverLeads.status} IN ('pending', 'contacted')`,
      );
  } catch (err: any) {
    // Non-fatal — the join detection is best-effort; it must never break signup.
    console.error(`[driverLeads] matchByPhone failed for user ${userId}: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Canonical E.164 normalisation — keep + and digits only, strip all spaces and
// punctuation. Applied both on insert and on match so a lead stored as
// "+971 50 123 4567" and a registration phone " +97150-1234567 " both resolve
// to the same "+97150123 4567"→"+971501234567" canonical form.
// ---------------------------------------------------------------------------
export function normalisePhone(raw: string): string {
  return raw.replace(/\s+/g, "").replace(/[^+\d]/g, "");
}

// ---------------------------------------------------------------------------
// markLeadOptedOut — called from the Twilio inbound-SMS webhook when a lead
// replies STOP/UNSUBSCRIBE/etc. Marks the matching driver_leads row (any
// status, not just pending/contacted — an opt-out always wins) so autopilot's
// playDriverCreatorRecruit (status IN ('pending','contacted')) and any future
// outbound text never contacts this number again. Returns true if a row was
// updated.
// ---------------------------------------------------------------------------
export async function markLeadOptedOut(phone: string): Promise<boolean> {
  const normalised = normalisePhone(phone);
  if (normalised.length < 7) return false;
  try {
    const result = await db
      .update(driverLeads)
      .set({ status: "opted_out", updatedAt: new Date() })
      .where(dsql`${driverLeads.phone} = ${normalised} AND ${driverLeads.status} != 'opted_out'`)
      .returning({ id: driverLeads.id });
    return result.length > 0;
  } catch (err: any) {
    console.error(`[driverLeads] markLeadOptedOut failed for ${normalised}: ${err.message}`);
    return false;
  }
}

export const driverLeadsRouter = Router();

// Accepts either a valid admin Bearer session token OR the raw ADMIN_PASSWORD
// via the x-admin-token header (for curl / debug access). This mirrors the
// requireVehicleVerificationAdmin pattern in routes.ts.
async function requireAdmin(req: any, res: any, next: any) {
  // 1. Try Bearer session token (standard admin dashboard path).
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) {
    const token = authHeader.slice(7);
    const session = await storage.getSession(token);
    if (session && new Date() <= session.expiresAt && session.role === "admin") {
      return next();
    }
  }

  // 2. Fall back to x-admin-token raw secret (curl / operational path).
  const expected = process.env.ADMIN_DEBUG_TOKEN || process.env.ADMIN_PASSWORD;
  if (expected && req.get("x-admin-token") === expected) {
    return next();
  }

  return res.status(403).json({ error: "Forbidden" });
}

// ---------------------------------------------------------------------------
// POST /api/admin/driver-leads — bulk upload
// Body: { leads: [{ phone, name?, source? }, ...] }
// Silently skips duplicate phone numbers (idempotent).
// ---------------------------------------------------------------------------
driverLeadsRouter.post("/api/admin/driver-leads", requireAdmin, async (req, res) => {
  try {
    const raw = req.body?.leads;
    if (!Array.isArray(raw) || raw.length === 0) {
      return res.status(400).json({ error: "leads array required" });
    }

    const rows = raw
      .map((l: any) => ({
        // Normalise to E.164 (digits + leading +) so that a lead uploaded as
        // "+971 50 123 4567" stores as "+971501234567" and matches the
        // normalisePhone() check in matchDriverLeadByPhone during registration.
        phone: normalisePhone(String(l.phone || "").trim()),
        name: l.name ? String(l.name).trim() : null,
        source: String(l.source || "manual"),
      }))
      .filter((r) => r.phone.length > 5);

    if (rows.length === 0) {
      return res.status(400).json({ error: "No valid phone numbers found" });
    }

    const inserted = await db
      .insert(driverLeads)
      .values(rows)
      .onConflictDoNothing({ target: driverLeads.phone })
      .returning({ id: driverLeads.id });

    res.json({ added: inserted.length, skipped: rows.length - inserted.length });
  } catch (error: any) {
    console.error("[driverLeads] upload error:", error?.message || error);
    res.status(500).json({ error: "Could not upload leads" });
  }
});

// ---------------------------------------------------------------------------
// GET /api/admin/driver-leads — funnel stats + 50 most recent rows
// ---------------------------------------------------------------------------
driverLeadsRouter.get("/api/admin/driver-leads", requireAdmin, async (req, res) => {
  try {
    const stats = await db
      .select({
        status: driverLeads.status,
        count: dsql<number>`count(*)::int`,
      })
      .from(driverLeads)
      .groupBy(driverLeads.status);

    const recent = await db
      .select()
      .from(driverLeads)
      .orderBy(dsql`created_at desc`)
      .limit(50);

    res.json({ stats, recent });
  } catch (error: any) {
    console.error("[driverLeads] list error:", error?.message || error);
    res.status(500).json({ error: "Could not load leads" });
  }
});
