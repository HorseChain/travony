/**
 * Self-serve partner portal backend (/partners).
 *
 *   sign up → generate an API key (existing POST /api/api-keys) → see usage →
 *   see the commission balance → add a payout account (Stripe Connect) →
 *   fund prepaid voucher pools.
 *
 * Commission is NOT created here. It comes from the settlement engine: a
 * completed ride booked with the key writes ride_settlements.partner_minor (the
 * 5% of the 90/5/5 split). This file only reads that, subtracts payouts, and
 * moves money out once a Stripe Connect account is confirmed. Until then the
 * balance simply accrues and is shown as such.
 */
import { Router, type Request, type Response } from "express";
import { and, eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "crypto";
import { db } from "./db";
import { apiKeys, partnerAccounts, partnerPayouts, voucherPools, corridors, partnerHubs, users } from "@shared/schema";
import { storage } from "./storage";
import { getUsageSummary } from "./partnerApi";
import { getUncachableStripeClient } from "./stripeClient";
import { currencyForPoint, createPool, fundPool, poolSummary, VoucherError } from "./vouchers";
import { publicSiteUrl } from "./trackLinks";
import { renderPartnersPage } from "./partnerPages";

export const partnerPortalRouter = Router();

export const MIN_PAYOUT_MINOR = 1000;
export const PORTAL_KEY_SCOPES = ["pricing:read", "rides:read", "rides:write", "corridors:book", "arrivals:write", "receipts:verify", "live:read"];

export async function sessionUser(req: Request): Promise<{ userId: string; role: string } | null> {
  const h = req.headers.authorization;
  if (!h?.startsWith("Bearer ")) return null;
  const s = await storage.getSession(h.slice(7));
  if (!s || new Date() > s.expiresAt) return null;
  return { userId: s.userId, role: s.role };
}

async function requireUser(req: Request, res: Response) {
  const u = await sessionUser(req);
  if (!u) { res.status(401).json({ error: "Sign in first" }); return null; }
  return u;
}

// ---------------------------------------------------------------------------
// Commission balance (derived — never stored, so it cannot drift)
// ---------------------------------------------------------------------------

export async function commissionBalances(userId: string) {
  const earned = await db.execute(sql`
    SELECT s.currency, COALESCE(SUM(s.partner_minor), 0)::int AS earned_minor, COUNT(*)::int AS rides
    FROM ride_settlements s JOIN api_keys k ON k.id = s.partner_key_id
    WHERE k.owner_id = ${userId} AND s.partner_minor > 0
    GROUP BY s.currency`);
  const out = await db.execute(sql`
    SELECT currency,
      COALESCE(SUM(amount_minor) FILTER (WHERE status = 'paid'), 0)::int AS paid_minor,
      COALESCE(SUM(amount_minor) FILTER (WHERE status = 'requested'), 0)::int AS held_minor
    FROM partner_payouts WHERE user_id = ${userId} GROUP BY currency`);
  const payoutBy: Record<string, { paid: number; held: number }> = {};
  for (const r of out.rows as any[]) payoutBy[r.currency] = { paid: r.paid_minor, held: r.held_minor };
  return (earned.rows as any[]).map((r) => {
    const p = payoutBy[r.currency] || { paid: 0, held: 0 };
    return {
      currency: r.currency as string,
      ridesCredited: r.rides as number,
      earnedMinor: r.earned_minor as number,
      paidOutMinor: p.paid,
      pendingPayoutMinor: p.held,
      availableMinor: r.earned_minor - p.paid - p.held,
    };
  });
}

async function perKeyCommission(userId: string) {
  const rows = await db.execute(sql`
    SELECT s.partner_key_id AS key_id, s.currency, COALESCE(SUM(s.partner_minor), 0)::int AS earned_minor, COUNT(*)::int AS rides
    FROM ride_settlements s JOIN api_keys k ON k.id = s.partner_key_id
    WHERE k.owner_id = ${userId} AND s.partner_minor > 0 GROUP BY s.partner_key_id, s.currency`);
  const m: Record<string, { currency: string; earnedMinor: number; rides: number }[]> = {};
  for (const r of rows.rows as any[]) (m[r.key_id] ||= []).push({ currency: r.currency, earnedMinor: r.earned_minor, rides: r.rides });
  return m;
}

// ---------------------------------------------------------------------------
// Payouts (Stripe Connect)
// ---------------------------------------------------------------------------

export async function requestPayout(userId: string, currency: string): Promise<{ payoutId: string; amountMinor: number; status: string }> {
  const [acct] = await db.select().from(partnerAccounts).where(eq(partnerAccounts.userId, userId)).limit(1);
  if (!acct || acct.connectStatus !== "enabled" || !acct.stripeConnectAccountId) {
    throw new VoucherError("Payouts start once your Stripe payout account is confirmed. Until then your commission keeps accruing here.", 409);
  }
  const cur = currency.toUpperCase();
  // Hold the amount first (under a per-partner lock) so two requests can never pay the same balance twice.
  const hold = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`partner-payout:${userId}`}))`);
    const bal = (await commissionBalances(userId)).find((b) => b.currency === cur);
    const available = bal?.availableMinor ?? 0;
    if (available < MIN_PAYOUT_MINOR) throw new VoucherError(`The minimum payout is ${(MIN_PAYOUT_MINOR / 100).toFixed(2)} ${cur}. Available: ${(available / 100).toFixed(2)}.`, 409);
    const [row] = await tx.insert(partnerPayouts).values({
      userId, currency: cur, amountMinor: available, status: "requested",
      idempotencyKey: `payout:${userId}:${cur}:${randomUUID()}`,
    }).returning();
    return row;
  });
  try {
    const stripe = await getUncachableStripeClient();
    const transfer = await stripe.transfers.create(
      { amount: hold.amountMinor, currency: cur.toLowerCase(), destination: acct.stripeConnectAccountId!, metadata: { payoutId: hold.id, userId } },
      { idempotencyKey: hold.idempotencyKey },
    );
    await db.update(partnerPayouts).set({ status: "paid", stripeTransferId: transfer.id }).where(eq(partnerPayouts.id, hold.id));
    return { payoutId: hold.id, amountMinor: hold.amountMinor, status: "paid" };
  } catch (e: any) {
    await db.update(partnerPayouts).set({ status: "failed", failureReason: String(e?.message || e).slice(0, 300) }).where(eq(partnerPayouts.id, hold.id));
    throw new VoucherError(`The transfer failed and your balance was not touched: ${String(e?.message || e).slice(0, 200)}`, 502);
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

partnerPortalRouter.get("/partners", (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(renderPartnersPage());
});

partnerPortalRouter.post("/api/partners/signup", async (req, res) => {
  const u = await requireUser(req, res); if (!u) return;
  const displayName = String(req.body?.displayName || "").trim().slice(0, 80);
  const contactEmail = String(req.body?.contactEmail || "").trim().slice(0, 120);
  if (!displayName) return res.status(400).json({ error: "Tell us your name or company" });
  if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) return res.status(400).json({ error: "That email doesn't look right" });
  const [row] = await db.insert(partnerAccounts)
    .values({ userId: u.userId, displayName, contactEmail: contactEmail || null })
    .onConflictDoUpdate({ target: partnerAccounts.userId, set: { displayName, contactEmail: contactEmail || null } })
    .returning();
  res.json({ account: { id: row.id, displayName: row.displayName, connectStatus: row.connectStatus } });
});

partnerPortalRouter.get("/api/partners/me", async (req, res) => {
  try {
    const u = await requireUser(req, res); if (!u) return;
    const [acct] = await db.select().from(partnerAccounts).where(eq(partnerAccounts.userId, u.userId)).limit(1);
    if (!acct) return res.json({ account: null });
    const keys = await db.select().from(apiKeys).where(eq(apiKeys.ownerId, u.userId));
    const commission = await perKeyCommission(u.userId);
    const keyRows = [];
    for (const k of keys) {
      const usage = await getUsageSummary(k.id, k.planTier).catch(() => null);
      keyRows.push({
        id: k.id, name: k.name, keyPrefix: k.keyPrefix, scopes: k.scopes, planTier: k.planTier, isActive: k.isActive,
        lastUsedAt: k.lastUsedAt, createdAt: k.createdAt, usage, commission: commission[k.id] || [],
      });
    }
    const pools = await db.select({ id: voucherPools.id }).from(voucherPools).where(eq(voucherPools.sponsorUserId, u.userId));
    const poolRows = [];
    for (const p of pools) poolRows.push(await poolSummary(p.id));
    const payouts = await db.select().from(partnerPayouts).where(eq(partnerPayouts.userId, u.userId));
    res.json({
      account: { id: acct.id, displayName: acct.displayName, contactEmail: acct.contactEmail, connectStatus: acct.connectStatus },
      keys: keyRows,
      commission: await commissionBalances(u.userId),
      commissionRule: "You earn 5% of the fare on every COMPLETED ride booked with your key. Cancelled rides earn nothing.",
      payoutNote: acct.connectStatus === "enabled"
        ? "Your payout account is confirmed. Request a payout when your balance reaches the minimum."
        : "Payouts start once your Stripe payout account is confirmed. Until then your commission keeps accruing and is shown here.",
      minPayoutMinor: MIN_PAYOUT_MINOR,
      payouts: payouts.map((p) => ({ id: p.id, currency: p.currency, amountMinor: p.amountMinor, status: p.status, createdAt: p.createdAt })),
      pools: poolRows,
      suggestedScopes: PORTAL_KEY_SCOPES,
    });
  } catch (e: any) {
    console.error("[Partners] me error:", e?.message || e);
    res.status(500).json({ error: "Couldn't load your partner account" });
  }
});

partnerPortalRouter.post("/api/partners/connect/onboard", async (req, res) => {
  const u = await requireUser(req, res); if (!u) return;
  const [acct] = await db.select().from(partnerAccounts).where(eq(partnerAccounts.userId, u.userId)).limit(1);
  if (!acct) return res.status(409).json({ error: "Create your partner account first" });
  try {
    const stripe = await getUncachableStripeClient();
    let accountId = acct.stripeConnectAccountId;
    if (!accountId) {
      const created = await stripe.accounts.create({
        type: "express",
        email: acct.contactEmail || undefined,
        capabilities: { transfers: { requested: true } },
        metadata: { partnerUserId: u.userId },
      });
      accountId = created.id;
      await db.update(partnerAccounts).set({ stripeConnectAccountId: accountId, connectStatus: "pending" }).where(eq(partnerAccounts.id, acct.id));
    }
    const site = publicSiteUrl();
    const link = await stripe.accountLinks.create({
      account: accountId, type: "account_onboarding",
      refresh_url: `${site}/partners?connect=refresh`, return_url: `${site}/partners?connect=return`,
    });
    res.json({ url: link.url });
  } catch (e: any) {
    console.error("[Partners] connect onboarding failed:", e?.message || e);
    res.status(503).json({
      error: "Stripe payout setup isn't available yet. Your commission keeps accruing and nothing is lost.",
      detail: String(e?.message || e).slice(0, 200),
    });
  }
});

partnerPortalRouter.get("/api/partners/connect/status", async (req, res) => {
  const u = await requireUser(req, res); if (!u) return;
  const [acct] = await db.select().from(partnerAccounts).where(eq(partnerAccounts.userId, u.userId)).limit(1);
  if (!acct?.stripeConnectAccountId) return res.json({ connectStatus: acct?.connectStatus || "none" });
  try {
    const stripe = await getUncachableStripeClient();
    const a = await stripe.accounts.retrieve(acct.stripeConnectAccountId);
    const enabled = a.capabilities?.transfers === "active";
    const status = enabled ? "enabled" : "pending";
    if (status !== acct.connectStatus) await db.update(partnerAccounts).set({ connectStatus: status }).where(eq(partnerAccounts.id, acct.id));
    res.json({ connectStatus: status });
  } catch (e: any) {
    res.status(503).json({ error: "Couldn't reach Stripe right now", connectStatus: acct.connectStatus });
  }
});

partnerPortalRouter.post("/api/partners/payouts", async (req, res) => {
  const u = await requireUser(req, res); if (!u) return;
  try {
    const out = await requestPayout(u.userId, String(req.body?.currency || "AED"));
    res.json(out);
  } catch (e: any) {
    if (e instanceof VoucherError) return res.status(e.status).json({ error: e.message });
    console.error("[Partners] payout error:", e?.message || e);
    res.status(500).json({ error: "Payout failed" });
  }
});

// ---- Voucher pools --------------------------------------------------------

partnerPortalRouter.post("/api/partners/pools", async (req, res) => {
  const u = await requireUser(req, res); if (!u) return;
  try {
    const discountMinor = Math.round(Number(req.body?.discountMinor));
    const name = String(req.body?.name || "").trim();
    let corridorId: string | null = null, hubId: string | null = null, currency = "";
    if (req.body?.hubId) {
      const [h] = await db.select().from(partnerHubs).where(and(eq(partnerHubs.id, String(req.body.hubId)), eq(partnerHubs.ownerUserId, u.userId))).limit(1);
      if (!h) return res.status(404).json({ error: "Hub not found" });
      hubId = h.id;
      currency = await currencyForPoint(Number(h.lat), Number(h.lng));
    } else if (req.body?.corridorId) {
      const [c] = await db.select().from(corridors).where(eq(corridors.id, String(req.body.corridorId))).limit(1);
      if (!c) return res.status(404).json({ error: "Corridor not found" });
      corridorId = c.id; currency = c.currency.toUpperCase();
    } else {
      return res.status(400).json({ error: "Pick a corridor or one of your hubs" });
    }
    const pool = await createPool({ sponsorUserId: u.userId, name: name || "Voucher pool", currency, discountMinor, corridorId, hubId });
    res.status(201).json({ pool: await poolSummary(pool.id) });
  } catch (e: any) {
    if (e instanceof VoucherError) return res.status(e.status).json({ error: e.message });
    console.error("[Partners] create pool error:", e?.message || e);
    res.status(500).json({ error: "Couldn't create the pool" });
  }
});

partnerPortalRouter.post("/api/partners/pools/:id/fund", async (req, res) => {
  const u = await requireUser(req, res); if (!u) return;
  const [pool] = await db.select().from(voucherPools).where(and(eq(voucherPools.id, req.params.id), eq(voucherPools.sponsorUserId, u.userId))).limit(1);
  if (!pool) return res.status(404).json({ error: "Pool not found" });
  const amountMinor = Math.round(Number(req.body?.amountMinor));
  if (!Number.isInteger(amountMinor) || amountMinor < 1000 || amountMinor > 1_000_000) {
    return res.status(400).json({ error: "Fund between 10.00 and 10,000.00" });
  }
  try {
    const stripe = await getUncachableStripeClient();
    const site = publicSiteUrl();
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [{ quantity: 1, price_data: { currency: pool.currency.toLowerCase(), unit_amount: amountMinor, product_data: { name: `Prepaid ride vouchers: ${pool.name}` } } }],
      metadata: { kind: "voucher_funding", poolId: pool.id },
      success_url: `${site}/partners?funded=1`, cancel_url: `${site}/partners`,
    });
    res.json({ url: session.url });
  } catch (e: any) {
    console.error("[Partners] funding checkout failed:", e?.message || e);
    res.status(503).json({ error: "Card payment isn't available right now. Nothing was charged." });
  }
});

partnerPortalRouter.post("/api/partners/pools/:id/status", async (req, res) => {
  const u = await requireUser(req, res); if (!u) return;
  const status = req.body?.status === "paused" ? "paused" : "active";
  const r = await db.update(voucherPools).set({ status })
    .where(and(eq(voucherPools.id, req.params.id), eq(voucherPools.sponsorUserId, u.userId))).returning({ id: voucherPools.id });
  if (!r.length) return res.status(404).json({ error: "Pool not found" });
  res.json({ ok: true, status });
});

// Manual funding after a bank transfer (admin only). `reference` makes it idempotent.
partnerPortalRouter.post("/api/admin/voucher-pools/:id/fund", async (req, res) => {
  const u = await requireUser(req, res); if (!u) return;
  if (u.role !== "admin") return res.status(403).json({ error: "Admin access required" });
  try {
    const reference = String(req.body?.reference || "").trim();
    if (!reference) return res.status(400).json({ error: "reference is required (it makes retries safe)" });
    const out = await fundPool(req.params.id, Math.round(Number(req.body?.amountMinor)), `admin:${reference}`.slice(0, 160), "admin");
    res.json({ ...out, pool: await poolSummary(req.params.id) });
  } catch (e: any) {
    if (e instanceof VoucherError) return res.status(e.status).json({ error: e.message });
    res.status(500).json({ error: "Funding failed" });
  }
});

/** Called from the signature-verified Stripe webhook. Idempotent on the session id. */
export async function handleVoucherFundingSession(session: any): Promise<void> {
  if (session?.metadata?.kind !== "voucher_funding" || session.payment_status !== "paid") return;
  const poolId = String(session.metadata.poolId || "");
  const [pool] = await db.select().from(voucherPools).where(eq(voucherPools.id, poolId)).limit(1);
  if (!pool) { console.error("[Vouchers] funding for unknown pool", poolId); return; }
  if (String(session.currency || "").toUpperCase() !== pool.currency) {
    console.error("[Vouchers] funding currency mismatch for pool", poolId);
    return;
  }
  await fundPool(poolId, Number(session.amount_total), `stripe:${session.id}`, "stripe");
}
