/**
 * Dedicated-driver service contracts.
 *
 * A customer pays a flat, fixed fee (agreed off-platform, logged here by an
 * admin) for a driver to complete a defined block of real rides for real
 * riders. This is a plain service purchase — like hiring a contracted
 * driver for a week — not an investment: the customer never receives money
 * back, and no profit share or return is ever computed or paid out here.
 *
 * What this module gives the customer in exchange for "formally logged":
 *   - every ride the driver completes while the contract is open is recorded
 *     against it automatically (no manual tally, no disputes about count);
 *   - a public, read-only status page (no login) showing contract progress
 *     and a live/verifiable tracking link for every ride in it, reusing the
 *     same public track-link mechanism (`/track/<token>`) the rest of the
 *     app already relies on for ride verification.
 *
 * Attachment happens on the SAME completed-ride transition that triggers
 * settlement (see routes.ts), so a ride only ever counts once it is really
 * finished — never from a client-supplied status.
 */
import { Router } from "express";
import { randomBytes } from "crypto";
import { and, desc, eq } from "drizzle-orm";
import { db } from "./db";
import { driverContracts, driverContractRides, rides, drivers, vehicles, users, type DriverContract } from "@shared/schema";
import { storage } from "./storage";
import { publicTrackUrl, publicSiteUrl } from "./trackLinks";
import { coarsePlace } from "./agentGateway";

export const driverContractRouter = Router();

const TOKEN_BYTES = 16;

function newPublicToken(): string {
  return `dc_${randomBytes(TOKEN_BYTES).toString("hex")}`;
}

// ---------------------------------------------------------------------------
// Admin auth — same dual Bearer-session / x-admin-token pattern used by every
// other admin-only router in this codebase (see driverLeadsRoutes.ts).
// ---------------------------------------------------------------------------
async function requireAdmin(req: any, res: any, next: any) {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) {
    const session = await storage.getSession(authHeader.slice(7));
    if (session && new Date() <= session.expiresAt && session.role === "admin") {
      req.userId = session.userId;
      return next();
    }
  }
  const expected = process.env.ADMIN_DEBUG_TOKEN || process.env.ADMIN_PASSWORD;
  if (expected && req.get("x-admin-token") === expected) {
    const operationalAdmin = await storage.getUserByEmail("admin@travony.com");
    req.userId = operationalAdmin?.id || null;
    return next();
  }
  return res.status(403).json({ error: "Forbidden" });
}

export async function createContract(params: {
  driverId: string;
  createdByAdminId: string;
  customerName: string;
  customerPhone?: string | null;
  totalRides: number;
  flatFeeAmount: number;
  currency?: string;
  notes?: string | null;
}): Promise<DriverContract> {
  const driver = await storage.getDriver(params.driverId);
  if (!driver) throw new ContractError(404, "Driver not found");

  const totalRides = Math.round(Number(params.totalRides));
  if (!Number.isFinite(totalRides) || totalRides < 1 || totalRides > 1000) {
    throw new ContractError(400, "totalRides must be a whole number between 1 and 1000");
  }
  const flatFeeAmount = Number(params.flatFeeAmount);
  if (!Number.isFinite(flatFeeAmount) || flatFeeAmount <= 0) {
    throw new ContractError(400, "flatFeeAmount must be a positive number");
  }
  const customerName = String(params.customerName || "").trim().slice(0, 120);
  if (customerName.length < 2) throw new ContractError(400, "customerName is required");

  let publicToken = newPublicToken();
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await db.select({ id: driverContracts.id }).from(driverContracts).where(eq(driverContracts.publicToken, publicToken)).limit(1);
    if (!existing.length) break;
    publicToken = newPublicToken();
  }

  const [contract] = await db.insert(driverContracts).values({
    driverId: params.driverId,
    createdByAdminId: params.createdByAdminId,
    customerName,
    customerPhone: params.customerPhone ? String(params.customerPhone).trim().slice(0, 32) : null,
    totalRides,
    flatFeeAmount: flatFeeAmount.toFixed(2),
    currency: (params.currency || "AED").toUpperCase().slice(0, 6),
    notes: params.notes ? String(params.notes).trim().slice(0, 1000) : null,
    publicToken,
  }).returning();

  return contract;
}

export function contractPublicUrl(token: string): string {
  return `${publicSiteUrl()}/contract/${token}`;
}

export class ContractError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Called from the ride-completion gate (routes.ts), once per ride, fire-and-
 * forget. If this driver has an open contract still short of its target, the
 * just-completed ride counts toward it. A ride counts toward at most one
 * contract (unique rideId), so a driver can't double-count the same ride if
 * two contracts briefly overlap.
 */
export async function attachCompletedRideIfContracted(driverId: string | null | undefined, rideId: string): Promise<void> {
  if (!driverId) return;
  const [open] = await db.select().from(driverContracts)
    .where(and(eq(driverContracts.driverId, driverId), eq(driverContracts.status, "active")))
    .orderBy(driverContracts.createdAt)
    .limit(1);
  if (!open) return;

  const inserted = await db.insert(driverContractRides)
    .values({ contractId: open.id, rideId })
    .onConflictDoNothing()
    .returning({ id: driverContractRides.id });
  if (!inserted.length) return; // ride already attributed elsewhere

  const newCount = open.completedRides + 1;
  const reachedTarget = newCount >= open.totalRides;
  await db.update(driverContracts)
    .set({
      completedRides: newCount,
      status: reachedTarget ? "completed" : "active",
      completedAt: reachedTarget ? new Date() : null,
    })
    .where(eq(driverContracts.id, open.id));
}

// ---------------------------------------------------------------------------
// Admin routes — create, list, detail, cancel
// ---------------------------------------------------------------------------

driverContractRouter.post("/api/admin/driver-contracts", requireAdmin, async (req: any, res) => {
  try {
    const driverPhone = req.body?.driverPhone ? String(req.body.driverPhone).trim() : null;
    let driverId = req.body?.driverId ? String(req.body.driverId) : null;
    if (!driverId && driverPhone) {
      const user = await storage.getUserByPhone(driverPhone);
      const driver = user ? await storage.getDriverByUserId(user.id) : null;
      if (!driver) return res.status(404).json({ error: "No driver found with that phone number" });
      driverId = driver.id;
    }
    if (!driverId) return res.status(400).json({ error: "driverId or driverPhone is required" });

    const contract = await createContract({
      driverId,
      createdByAdminId: req.userId,
      customerName: req.body?.customerName,
      customerPhone: req.body?.customerPhone,
      totalRides: req.body?.totalRides,
      flatFeeAmount: req.body?.flatFeeAmount,
      currency: req.body?.currency,
      notes: req.body?.notes,
    });
    const publicUrl = contractPublicUrl(contract.publicToken);
    if (contract.customerPhone) {
      import("./twilioService")
        .then((m) => m.sendSmsMessage(contract.customerPhone!, `Travony: your driver contract is active (${contract.totalRides} rides). Track progress any time: ${publicUrl}`))
        .catch((e) => console.error("[DriverContracts] customer SMS failed:", e?.message || e));
    }
    res.status(201).json({ contract, publicUrl });
  } catch (err: any) {
    if (err instanceof ContractError) return res.status(err.status).json({ error: err.message });
    console.error("[DriverContracts] create failed:", err?.message || err);
    res.status(500).json({ error: "Could not create contract" });
  }
});

driverContractRouter.get("/api/admin/driver-contracts", requireAdmin, async (_req, res) => {
  try {
    const rows = await db.select().from(driverContracts).orderBy(desc(driverContracts.createdAt)).limit(100);
    const out = [];
    for (const c of rows) {
      const driver = await storage.getDriver(c.driverId);
      const driverUser = driver ? await storage.getUser(driver.userId) : null;
      out.push({ ...c, driverName: driverUser?.name || "Unknown driver", publicUrl: contractPublicUrl(c.publicToken) });
    }
    res.json({ contracts: out });
  } catch (err: any) {
    console.error("[DriverContracts] list failed:", err?.message || err);
    res.status(500).json({ error: "Could not load contracts" });
  }
});

driverContractRouter.post("/api/admin/driver-contracts/:id/cancel", requireAdmin, async (req, res) => {
  try {
    const updated = await db.update(driverContracts)
      .set({ status: "cancelled", cancelledAt: new Date() })
      .where(and(eq(driverContracts.id, req.params.id), eq(driverContracts.status, "active")))
      .returning({ id: driverContracts.id });
    if (!updated.length) return res.status(404).json({ error: "No active contract with that id" });
    res.json({ ok: true });
  } catch (err: any) {
    console.error("[DriverContracts] cancel failed:", err?.message || err);
    res.status(500).json({ error: "Could not cancel contract" });
  }
});

// ---------------------------------------------------------------------------
// Public status page + JSON
// ---------------------------------------------------------------------------

async function loadContractForPublic(token: string) {
  const [contract] = await db.select().from(driverContracts).where(eq(driverContracts.publicToken, token)).limit(1);
  if (!contract) return null;

  const driver = await storage.getDriver(contract.driverId);
  const driverUser = driver ? await storage.getUser(driver.userId) : null;
  const driverVehicles = driver ? await storage.getVehiclesByDriver(driver.id) : [];
  const vehicle = driverVehicles?.[0];

  const linkedRides = await db.select({ ride: rides, linkedAt: driverContractRides.createdAt })
    .from(driverContractRides)
    .innerJoin(rides, eq(rides.id, driverContractRides.rideId))
    .where(eq(driverContractRides.contractId, contract.id))
    .orderBy(desc(driverContractRides.createdAt));

  return {
    contract: {
      status: contract.status,
      totalRides: contract.totalRides,
      completedRides: contract.completedRides,
      customerName: contract.customerName,
      createdAt: contract.createdAt,
      completedAt: contract.completedAt,
    },
    driver: driver ? {
      name: driverUser?.name || "Driver",
      car: vehicle ? `${vehicle.color ? vehicle.color + " " : ""}${vehicle.make} ${vehicle.model}`.trim() : null,
      rating: driver.rating ? Number(driver.rating) : null,
    } : null,
    rides: linkedRides.map(({ ride, linkedAt }) => ({
      rideId: ride.id,
      status: ride.status,
      from: coarsePlace(ride.pickupAddress),
      to: coarsePlace(ride.dropoffAddress),
      completedAt: ride.completedAt,
      linkedAt,
      trackingUrl: publicTrackUrl(ride.shareToken),
    })),
  };
}

driverContractRouter.get("/api/contracts/:token", async (req, res) => {
  try {
    const data = await loadContractForPublic(String(req.params.token || ""));
    if (!data) return res.status(404).json({ error: "Contract not found" });
    res.json(data);
  } catch (err: any) {
    console.error("[DriverContracts] public lookup failed:", err?.message || err);
    res.status(500).json({ error: "Lookup failed" });
  }
});

driverContractRouter.get("/contract/:token", async (req, res) => {
  const token = String(req.params.token || "");
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(token)) return res.status(404).send("Not found");
  const data = await loadContractForPublic(token).catch(() => null);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  if (!data) return res.status(404).send(renderContractPage(null));
  res.send(renderContractPage(data));
});

function statusLabel(status: string): string {
  if (status === "completed") return "Completed";
  if (status === "cancelled") return "Cancelled";
  return "In progress";
}

function rideStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    pending: "Pending", accepted: "Accepted", arriving: "Driver arriving", started: "On the way",
    in_progress: "In progress", completed: "Completed", cancelled: "Cancelled",
  };
  return labels[status] || status;
}

function renderContractPage(data: Awaited<ReturnType<typeof loadContractForPublic>>): string {
  if (!data) {
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Contract not found — Travony</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{background:#101317;color:#f2f4f6;font-family:Arial,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}</style>
</head><body><p>This contract link isn't valid.</p></body></html>`;
  }

  const pct = Math.min(100, Math.round((data.contract.completedRides / data.contract.totalRides) * 100));
  const rideRows = data.rides.length
    ? data.rides.map((r) => `
      <div class="ride-row">
        <div>
          <div class="ride-route">${esc(r.from)} → ${esc(r.to)}</div>
          <div class="ride-meta">${r.completedAt ? new Date(r.completedAt).toLocaleString() : "In progress"} · ${esc(rideStatusLabel(r.status))}</div>
        </div>
        ${r.trackingUrl ? `<a class="track-link" href="${esc(r.trackingUrl)}" target="_blank" rel="noopener">View ride</a>` : ""}
      </div>`).join("")
    : `<p class="empty">No rides completed yet under this contract.</p>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Driver contract status — Travony</title>
<meta name="description" content="Public, verifiable status of a Travony dedicated-driver service contract.">
<style>
:root{--bg:#101317;--panel:#181c22;--line:#2a3038;--text:#f2f4f6;--dim:#9aa3ad;--amber:#ffb020;--green:#37d67a}
*{margin:0;padding:0;box-sizing:border-box}
body{background:var(--bg);color:var(--text);font-family:"Helvetica Neue","Segoe UI",Arial,sans-serif;min-height:100vh}
.wrap{max-width:520px;margin:0 auto;padding:24px 16px 60px}
header{display:flex;align-items:center;gap:10px;margin-bottom:22px}
.logo{width:32px;height:32px;border-radius:8px;background:var(--amber);display:flex;align-items:center;justify-content:center;font-weight:800;color:#101317}
.brand{font-size:18px;font-weight:700}
h1{font-size:20px;margin-bottom:4px}
.sub{color:var(--dim);font-size:13px;margin-bottom:20px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:20px;margin-bottom:16px}
.status-badge{display:inline-block;font-size:12px;font-weight:700;padding:4px 10px;border-radius:99px;background:rgba(55,214,122,.15);color:var(--green)}
.progress-label{display:flex;justify-content:space-between;font-size:13px;color:var(--dim);margin:14px 0 6px}
.bar{height:8px;border-radius:99px;background:var(--line);overflow:hidden}
.bar-fill{height:100%;background:var(--amber);border-radius:99px}
.driver-row{display:flex;justify-content:space-between;font-size:14px;margin-top:14px}
.ride-row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid var(--line)}
.ride-row:last-child{border-bottom:none}
.ride-route{font-size:14px;font-weight:600}
.ride-meta{font-size:12px;color:var(--dim);margin-top:2px}
.track-link{font-size:12px;color:var(--amber);text-decoration:none;white-space:nowrap}
.empty{color:var(--dim);font-size:13px;padding:10px 0}
footer{color:var(--dim);font-size:11px;text-align:center;margin-top:24px}
</style>
</head>
<body>
<div class="wrap">
  <header><div class="logo">T</div><div class="brand">Travony</div></header>
  <h1>Dedicated-driver contract</h1>
  <div class="sub">For ${esc(data.contract.customerName)} · formally logged on Travony</div>

  <div class="card">
    <span class="status-badge">${esc(statusLabel(data.contract.status))}</span>
    <div class="progress-label"><span>${data.contract.completedRides} of ${data.contract.totalRides} rides completed</span><span>${pct}%</span></div>
    <div class="bar"><div class="bar-fill" style="width:${pct}%"></div></div>
    ${data.driver ? `<div class="driver-row"><span>Driver</span><span>${esc(data.driver.name)}${data.driver.car ? " · " + esc(data.driver.car) : ""}${data.driver.rating ? " · ★" + data.driver.rating.toFixed(1) : ""}</span></div>` : ""}
  </div>

  <div class="card">
    <h2 style="font-size:15px;margin-bottom:8px;">Rides completed under this contract</h2>
    ${rideRows}
  </div>

  <footer>This page is a read-only, public verification of real completed rides. No payment or payout is shown or processed here.</footer>
</div>
</body>
</html>`;
}

function esc(s: string): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}
