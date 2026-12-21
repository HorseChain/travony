import { Router } from "express";
import { randomInt } from "crypto";
import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";
import {
  drivers,
  hrsAccounts,
  hrsDepositIntents,
  hrsLedger,
  hrsSettings,
  hrsWithdrawals,
  rides,
  users,
  walletTransactions,
} from "@shared/schema";
import { hrsEnabled } from "./featureFlags";
import {
  getHrsTransfersInTx,
  getPlatformAddress,
  getPlatformEthBalance,
  getPlatformHrsBalance,
  isValidEthAddress,
  sendHrsPayout,
  HRS_CONTRACT_ADDRESS,
} from "./hrsToken";
import { getRegionByCode } from "./regionService";

// ============================================================================
// HRS in-app economy.
//
// Every balance is whole micro-HRS (1 HRS = 1,000,000), so no float ever
// touches a token amount. Earning is paid only for real, verified activity and
// is idempotent (UNIQUE user+kind+ref on hrs_ledger). On-chain transfers only
// happen when a person deposits or withdraws, because each transfer costs ETH
// gas from the platform wallet.
//
//   - Pay:     rider sends an exact, uniquely tagged amount of HRS to the
//              platform wallet; the mined receipt is verified; the normal
//              wallet is credited at the owner-set rate. Rides then pay from
//              the wallet exactly as before (settlement is untouched).
//   - Earn:    drivers are paid per live minute while moving on a real ride
//              with at least one viewer; paid once when the stream ends.
//   - Rewards: a flat bonus for a real completed, paid ride (rider + driver).
//   - Cash out: atomic debit, on-chain send, automatic refund if it fails.
// ============================================================================

export const MICRO = 1_000_000;
const GULF_OFFSET_MS = 4 * 60 * 60 * 1000;
const REWARD_KINDS = ["live_earn", "ride_reward_rider", "ride_reward_driver"];
const BUDGET_LOCK = 894217311;
const MIN_CONFIRMATIONS = 3;

export const SETTING_DEFAULTS = {
  liveHrsPerMinute: 1,
  liveMinMinutes: 2,
  liveMaxMinutesPerStream: 60,
  liveDailyCapHrs: 120,
  rideRewardRiderHrs: 2,
  rideRewardDriverHrs: 2,
  rideRewardsPerDay: 3,
  dailyBudgetHrs: 5000,
  minWithdrawHrs: 50,
  withdrawDailyCapHrs: 1000,
  minDepositHrs: 10,
  maxDepositHrs: 100000,
  minPlatformEth: 0.003,
  // AED per 1 HRS. 0 means "not set": deposits stay closed until the owner sets it.
  rateAedPerHrs: 0,
} as const;
export type SettingKey = keyof typeof SETTING_DEFAULTS;

export const toMicro = (hrs: number) => Math.round(hrs * MICRO);
export const fromMicro = (m: number) => m / MICRO;
const fmt = (m: number) => Math.round((m / MICRO) * 1e6) / 1e6;

function dayStart(now = new Date()): Date {
  const shifted = now.getTime() + GULF_OFFSET_MS;
  return new Date(Math.floor(shifted / 86_400_000) * 86_400_000 - GULF_OFFSET_MS);
}

export async function getSettings(): Promise<Record<SettingKey, number>> {
  const rows = await db.select().from(hrsSettings);
  const out: Record<string, number> = { ...SETTING_DEFAULTS };
  for (const r of rows) {
    if (r.key in SETTING_DEFAULTS) {
      const n = Number(r.value);
      if (Number.isFinite(n) && n >= 0) out[r.key] = n;
    }
  }
  return out as Record<SettingKey, number>;
}

export async function setSetting(key: string, value: number): Promise<void> {
  if (!(key in SETTING_DEFAULTS)) throw new Error("Unknown setting");
  if (!Number.isFinite(value) || value < 0) throw new Error("Value must be zero or more");
  await db
    .insert(hrsSettings)
    .values({ key, value: String(value) })
    .onConflictDoUpdate({ target: hrsSettings.key, set: { value: String(value), updatedAt: new Date() } });
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function creditInTx(
  tx: Tx,
  userId: string,
  kind: string,
  refId: string,
  amountMicro: number,
  meta?: object
): Promise<boolean> {
  const ins = await tx
    .insert(hrsLedger)
    .values({ userId, kind, refId, amountMicro, meta: meta ? JSON.stringify(meta) : null })
    .onConflictDoNothing()
    .returning({ id: hrsLedger.id });
  if (!ins.length) return false;
  const earned = REWARD_KINDS.includes(kind) ? amountMicro : 0;
  await tx
    .insert(hrsAccounts)
    .values({ userId, balanceMicro: amountMicro, lifetimeEarnedMicro: earned })
    .onConflictDoUpdate({
      target: hrsAccounts.userId,
      set: {
        balanceMicro: sql`${hrsAccounts.balanceMicro} + ${amountMicro}`,
        lifetimeEarnedMicro: sql`${hrsAccounts.lifetimeEarnedMicro} + ${earned}`,
        updatedAt: new Date(),
      },
    });
  return true;
}

async function sumToday(tx: Tx | typeof db, kinds: string[], userId?: string): Promise<number> {
  const rows = await tx
    .select({ total: sql<string>`COALESCE(SUM(${hrsLedger.amountMicro}), 0)` })
    .from(hrsLedger)
    .where(
      and(
        inArray(hrsLedger.kind, kinds),
        gte(hrsLedger.createdAt, dayStart()),
        userId ? eq(hrsLedger.userId, userId) : undefined
      )
    );
  return Number(rows[0]?.total ?? 0);
}

async function countToday(tx: Tx | typeof db, kind: string, userId: string): Promise<number> {
  const rows = await tx
    .select({ n: sql<string>`COUNT(*)` })
    .from(hrsLedger)
    .where(and(eq(hrsLedger.kind, kind), eq(hrsLedger.userId, userId), gte(hrsLedger.createdAt, dayStart())));
  return Number(rows[0]?.n ?? 0);
}

/** Pay a reward under the per-user daily cap and the global daily budget. */
async function payReward(
  userId: string,
  kind: string,
  refId: string,
  wantedMicro: number,
  opts: { userDailyCapMicro?: number; userDailyCount?: number; meta?: object },
  settings: Record<SettingKey, number>
): Promise<{ paidMicro: number; reason?: string }> {
  if (wantedMicro <= 0) return { paidMicro: 0, reason: "nothing_to_pay" };
  return db.transaction(async (tx) => {
    // One lock serializes reward payouts so caps and the budget cannot be
    // overshot by concurrent completions.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${BUDGET_LOCK})`);
    let amount = wantedMicro;
    if (opts.userDailyCapMicro !== undefined) {
      const used = await sumToday(tx, [kind], userId);
      amount = Math.min(amount, Math.max(0, opts.userDailyCapMicro - used));
    }
    if (opts.userDailyCount !== undefined) {
      const n = await countToday(tx, kind, userId);
      if (n >= opts.userDailyCount) return { paidMicro: 0, reason: "daily_limit" };
    }
    const budgetUsed = await sumToday(tx, REWARD_KINDS);
    amount = Math.min(amount, Math.max(0, toMicro(settings.dailyBudgetHrs) - budgetUsed));
    if (amount <= 0) return { paidMicro: 0, reason: "daily_limit" };
    const ok = await creditInTx(tx, userId, kind, refId, amount, opts.meta);
    return ok ? { paidMicro: amount } : { paidMicro: 0, reason: "already_paid" };
  });
}

// ---------------------------------------------------------------------------
// Earn: live streaming
// ---------------------------------------------------------------------------
export async function awardLiveStream(
  post: { id: string; userId: string; rideId: string | null; createdAt: Date },
  endedAt: Date,
  peakViewers: number
): Promise<{ paidMicro: number; reason?: string }> {
  if (!hrsEnabled()) return { paidMicro: 0, reason: "off" };
  if (!post.rideId) return { paidMicro: 0, reason: "no_ride" };
  const settings = await getSettings();

  const [ride] = await db.select().from(rides).where(eq(rides.id, post.rideId));
  if (!ride || !ride.startedAt || !["started", "in_progress", "completed"].includes(ride.status)) {
    return { paidMicro: 0, reason: "ride_not_moving" };
  }
  if (!ride.driverId) return { paidMicro: 0, reason: "no_driver" };
  const [drv] = await db.select({ userId: drivers.userId }).from(drivers).where(eq(drivers.id, ride.driverId));
  if (!drv || drv.userId !== post.userId) return { paidMicro: 0, reason: "not_the_driver" };
  if (ride.customerId === post.userId) return { paidMicro: 0, reason: "self_ride" };
  if (peakViewers < 1) return { paidMicro: 0, reason: "no_viewers" };

  const from = Math.max(post.createdAt.getTime(), new Date(ride.startedAt).getTime());
  const to = Math.min(endedAt.getTime(), ride.completedAt ? new Date(ride.completedAt).getTime() : endedAt.getTime());
  const rawMinutes = Math.floor((to - from) / 60_000);
  if (rawMinutes < settings.liveMinMinutes) return { paidMicro: 0, reason: "too_short" };
  const minutes = Math.min(rawMinutes, settings.liveMaxMinutesPerStream);

  const wanted = toMicro(minutes * settings.liveHrsPerMinute);
  return payReward(
    post.userId,
    "live_earn",
    post.id,
    wanted,
    { userDailyCapMicro: toMicro(settings.liveDailyCapHrs), meta: { minutes, viewers: peakViewers } },
    settings
  );
}

// ---------------------------------------------------------------------------
// Rewards: real completed, paid rides
// ---------------------------------------------------------------------------
export async function awardRideCompletion(rideId: string): Promise<void> {
  if (!hrsEnabled()) return;
  const settings = await getSettings();
  const [ride] = await db.select().from(rides).where(eq(rides.id, rideId));
  if (!ride || ride.status !== "completed" || !ride.driverId) return;
  const fare = parseFloat(String(ride.actualFare ?? ride.estimatedFare ?? "0"));
  if (!(fare > 0)) return; // free (prayer) rides earn nothing
  const [drv] = await db.select({ userId: drivers.userId }).from(drivers).where(eq(drivers.id, ride.driverId));
  if (!drv?.userId || drv.userId === ride.customerId) return;

  // Same rider + driver pair: only the first ride of the day is rewarded.
  const pair = await db.execute(sql`
    SELECT 1 FROM ${hrsLedger} l JOIN ${rides} r ON r.id = l.ref_id
    WHERE l.kind = 'ride_reward_rider' AND r.customer_id = ${ride.customerId}
      AND r.driver_id = ${ride.driverId} AND l.ref_id <> ${ride.id}
      AND l.created_at >= ${dayStart()} LIMIT 1`);
  if ((pair as any).rows?.length) return;

  await payReward(
    ride.customerId,
    "ride_reward_rider",
    ride.id,
    toMicro(settings.rideRewardRiderHrs),
    { userDailyCount: settings.rideRewardsPerDay },
    settings
  );
  await payReward(
    drv.userId,
    "ride_reward_driver",
    ride.id,
    toMicro(settings.rideRewardDriverHrs),
    { userDailyCount: settings.rideRewardsPerDay },
    settings
  );
}

// ---------------------------------------------------------------------------
// Pay: HRS deposit -> wallet
// ---------------------------------------------------------------------------
export class HrsError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

async function walletCurrencyIsAed(userId: string): Promise<boolean> {
  const user = await storage.getUser(userId);
  const region = await getRegionByCode(user?.regionCode || "AE").catch(() => null);
  return (region?.currency || "AED") === "AED";
}

export async function createDepositIntent(userId: string, hrs: number) {
  const settings = await getSettings();
  if (!(settings.rateAedPerHrs > 0)) {
    throw new HrsError(503, "deposits_closed", "HRS top-ups are not open yet.");
  }
  if (!getPlatformAddress()) throw new HrsError(503, "unavailable", "HRS top-ups are temporarily unavailable.");
  if (!(await walletCurrencyIsAed(userId))) {
    throw new HrsError(400, "region", "HRS top-ups are only available for wallets in AED for now.");
  }
  if (!Number.isFinite(hrs) || hrs < settings.minDepositHrs || hrs > settings.maxDepositHrs) {
    throw new HrsError(400, "amount", `Top up between ${settings.minDepositHrs} and ${settings.maxDepositHrs} HRS.`);
  }
  await db
    .update(hrsDepositIntents)
    .set({ status: "expired" })
    .where(and(eq(hrsDepositIntents.status, "pending"), lt(hrsDepositIntents.expiresAt, new Date())));
  const open = await db
    .select({ id: hrsDepositIntents.id })
    .from(hrsDepositIntents)
    .where(and(eq(hrsDepositIntents.userId, userId), eq(hrsDepositIntents.status, "pending")));
  if (open.length >= 3) throw new HrsError(429, "too_many", "You already have open top-ups. Finish or wait for them to expire.");

  const base = Math.floor(hrs) * MICRO;
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
  for (let i = 0; i < 6; i++) {
    const amountMicro = base + randomInt(1, 10_000); // up to 0.009999 HRS of tag
    const creditAed = Math.round(fromMicro(amountMicro) * settings.rateAedPerHrs * 100) / 100;
    if (creditAed <= 0) throw new HrsError(400, "amount", "That amount is too small.");
    try {
      const [intent] = await db
        .insert(hrsDepositIntents)
        .values({
          userId,
          amountMicro,
          rateAedPerHrs: String(settings.rateAedPerHrs),
          creditAed: creditAed.toFixed(2),
          expiresAt,
        })
        .returning();
      return {
        intentId: intent.id,
        amountHrs: fmt(amountMicro).toFixed(6),
        creditAed,
        rateAedPerHrs: settings.rateAedPerHrs,
        platformAddress: getPlatformAddress(),
        contractAddress: HRS_CONTRACT_ADDRESS,
        network: "Ethereum",
        expiresAt: expiresAt.toISOString(),
      };
    } catch (e: any) {
      if (e?.code === "23505") continue; // tag collided with another open top-up
      throw e;
    }
  }
  throw new HrsError(503, "busy", "Please try again in a moment.");
}

export async function verifyDeposit(userId: string, intentId: string, txHash: string) {
  const [intent] = await db
    .select()
    .from(hrsDepositIntents)
    .where(and(eq(hrsDepositIntents.id, intentId), eq(hrsDepositIntents.userId, userId)));
  if (!intent) throw new HrsError(404, "not_found", "Top-up not found.");
  if (intent.status === "credited") return { credited: true, creditAed: Number(intent.creditAed), already: true };

  const hash = txHash.trim().toLowerCase();
  const info = await getHrsTransfersInTx(hash);
  if (info.error && !info.found) throw new HrsError(400, "bad_tx", info.error);
  if (!info.found) throw new HrsError(202, "not_found_yet", "That transaction is not on the network yet. Try again in a minute.");
  if (!info.success) throw new HrsError(400, "failed_tx", "That transaction failed on the network.");
  if (info.confirmations < MIN_CONFIRMATIONS) {
    throw new HrsError(202, "confirming", `Almost there: waiting for network confirmations (${info.confirmations}/${MIN_CONFIRMATIONS}).`);
  }
  const platform = (getPlatformAddress() || "").toLowerCase();
  const match = info.transfers.find((t) => t.to === platform && t.valueMicro === intent.amountMicro);
  if (!match) {
    throw new HrsError(400, "no_match", "No transfer of exactly the requested amount to Travony was found in that transaction.");
  }
  const t = (info.blockTime ?? 0) * 1000;
  if (t < intent.createdAt.getTime() - 60_000 || t > intent.expiresAt.getTime() + 5 * 60_000) {
    throw new HrsError(400, "too_old", "That transfer was not made during this top-up window.");
  }

  try {
    const credit = Number(intent.creditAed);
    await db.transaction(async (tx) => {
      const claimed = await tx
        .update(hrsDepositIntents)
        .set({ status: "credited", txHash: hash, creditedAt: new Date() })
        .where(and(eq(hrsDepositIntents.id, intent.id), inArray(hrsDepositIntents.status, ["pending", "expired"])))
        .returning({ id: hrsDepositIntents.id });
      if (!claimed.length) throw new HrsError(409, "already", "This top-up was already used.");
      await tx
        .update(users)
        .set({ walletBalance: sql`${users.walletBalance} + ${credit.toFixed(2)}` })
        .where(eq(users.id, userId));
      await tx.insert(walletTransactions).values({
        userId,
        type: "wallet_topup",
        amount: credit.toFixed(2),
        currency: "AED",
        status: "completed",
        description: `Top-up with ${fmt(intent.amountMicro)} HRS`,
        metadata: JSON.stringify({ source: "hrs", txHash: hash, rateAedPerHrs: intent.rateAedPerHrs }),
        completedAt: new Date(),
      } as any);
    });
    return { credited: true, creditAed: credit, txHash: hash };
  } catch (e: any) {
    if (e?.code === "23505") throw new HrsError(409, "already", "That transaction was already used.");
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Cash out
// ---------------------------------------------------------------------------
export async function requestWithdrawal(userId: string, hrs: number) {
  const settings = await getSettings();
  const user = await storage.getUser(userId);
  const address = ((user as any)?.ethWalletAddress || "").trim();
  if (!address || !isValidEthAddress(address)) {
    throw new HrsError(400, "no_wallet", "Link your Ethereum wallet address first.");
  }
  if (!Number.isFinite(hrs) || hrs < settings.minWithdrawHrs) {
    throw new HrsError(400, "min", `The minimum cash-out is ${settings.minWithdrawHrs} HRS.`);
  }
  const amountMicro = toMicro(hrs);
  const takenToday = Math.abs(await sumToday(db, ["withdraw"], userId));
  if (takenToday + amountMicro > toMicro(settings.withdrawDailyCapHrs)) {
    throw new HrsError(400, "daily", `The daily cash-out limit is ${settings.withdrawDailyCapHrs} HRS.`);
  }
  if (!getPlatformAddress()) throw new HrsError(503, "unavailable", "Cash-outs are temporarily unavailable.");
  const [eth, hrsBal] = await Promise.all([getPlatformEthBalance(), getPlatformHrsBalance()]);
  if (eth === null || eth < settings.minPlatformEth || !hrsBal.success || Number(hrsBal.balance) < hrs) {
    throw new HrsError(503, "unavailable", "Cash-outs are temporarily unavailable. Your balance is safe.");
  }

  let withdrawalId = "";
  try {
    await db.transaction(async (tx) => {
      const debited = await tx
        .update(hrsAccounts)
        .set({ balanceMicro: sql`${hrsAccounts.balanceMicro} - ${amountMicro}`, updatedAt: new Date() })
        .where(and(eq(hrsAccounts.userId, userId), gte(hrsAccounts.balanceMicro, amountMicro)))
        .returning({ id: hrsAccounts.userId });
      if (!debited.length) throw new HrsError(400, "balance", "Your HRS balance is too low.");
      const [w] = await tx
        .insert(hrsWithdrawals)
        .values({ userId, address, amountMicro })
        .returning({ id: hrsWithdrawals.id });
      withdrawalId = w.id;
      await tx.insert(hrsLedger).values({ userId, kind: "withdraw", refId: w.id, amountMicro: -amountMicro });
    });
  } catch (e: any) {
    if (e?.code === "23505") throw new HrsError(409, "open", "You already have a cash-out in progress.");
    throw e;
  }

  // The on-chain send takes a while; run it in the background and let the app
  // poll. A failed send refunds the balance in one transaction.
  void (async () => {
    try {
      const r = await sendHrsPayout(address, fromMicro(amountMicro));
      if (!r.success) throw new Error(r.message);
      await db
        .update(hrsWithdrawals)
        .set({ status: "sent", txHash: r.txHash ?? null, updatedAt: new Date() })
        .where(eq(hrsWithdrawals.id, withdrawalId));
    } catch (e: any) {
      console.error("[HRS] withdrawal failed, refunding:", e?.message || e);
      await db.transaction(async (tx) => {
        const upd = await tx
          .update(hrsWithdrawals)
          .set({ status: "failed", error: String(e?.message || e).slice(0, 300), updatedAt: new Date() })
          .where(and(eq(hrsWithdrawals.id, withdrawalId), eq(hrsWithdrawals.status, "pending")))
          .returning({ id: hrsWithdrawals.id });
        if (upd.length) await creditInTx(tx, userId, "withdraw_refund", withdrawalId, amountMicro);
      }).catch((err) => console.error("[HRS] refund failed:", err?.message || err));
    }
  })();

  return { withdrawalId, status: "pending", amountHrs: fromMicro(amountMicro), address };
}

// ---------------------------------------------------------------------------
// Overview for the apps
// ---------------------------------------------------------------------------
export async function getOverview(userId: string) {
  const settings = await getSettings();
  const [acct] = await db.select().from(hrsAccounts).where(eq(hrsAccounts.userId, userId));
  const user = await storage.getUser(userId);
  const [ledger, deposits, withdrawals, earnedToday] = await Promise.all([
    db.select().from(hrsLedger).where(eq(hrsLedger.userId, userId)).orderBy(desc(hrsLedger.createdAt)).limit(30),
    db
      .select()
      .from(hrsDepositIntents)
      .where(and(eq(hrsDepositIntents.userId, userId), eq(hrsDepositIntents.status, "credited")))
      .orderBy(desc(hrsDepositIntents.createdAt))
      .limit(10),
    db.select().from(hrsWithdrawals).where(eq(hrsWithdrawals.userId, userId)).orderBy(desc(hrsWithdrawals.createdAt)).limit(10),
    sumToday(db, REWARD_KINDS, userId),
  ]);
  const withdrawStatus = new Map(withdrawals.map((w) => [w.id, w]));
  const history = [
    ...ledger.map((l) => ({
      id: l.id,
      kind: l.kind,
      amountHrs: fmt(l.amountMicro),
      at: l.createdAt,
      status: l.kind === "withdraw" ? withdrawStatus.get(l.refId)?.status ?? "sent" : "done",
      txHash: l.kind === "withdraw" ? withdrawStatus.get(l.refId)?.txHash ?? null : null,
    })),
    ...deposits.map((d) => ({
      id: d.id,
      kind: "deposit",
      amountHrs: fmt(d.amountMicro),
      creditAed: Number(d.creditAed),
      at: d.creditedAt ?? d.createdAt,
      status: "done",
      txHash: d.txHash,
    })),
  ].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

  return {
    enabled: true,
    balanceHrs: fmt(acct?.balanceMicro ?? 0),
    lifetimeEarnedHrs: fmt(acct?.lifetimeEarnedMicro ?? 0),
    earnedTodayHrs: fmt(earnedToday),
    linkedAddress: (user as any)?.ethWalletAddress || null,
    deposits: {
      open: settings.rateAedPerHrs > 0 && !!getPlatformAddress(),
      rateAedPerHrs: settings.rateAedPerHrs > 0 ? settings.rateAedPerHrs : null,
      minHrs: settings.minDepositHrs,
      maxHrs: settings.maxDepositHrs,
    },
    cashOut: { minHrs: settings.minWithdrawHrs, dailyCapHrs: settings.withdrawDailyCapHrs },
    rules: {
      livePerMinuteHrs: settings.liveHrsPerMinute,
      liveMinMinutes: settings.liveMinMinutes,
      liveDailyCapHrs: settings.liveDailyCapHrs,
      riderRideRewardHrs: settings.rideRewardRiderHrs,
      driverRideRewardHrs: settings.rideRewardDriverHrs,
      rewardedRidesPerDay: settings.rideRewardsPerDay,
    },
    pendingWithdrawal: withdrawals.find((w) => w.status === "pending")?.id ?? null,
    history: history.slice(0, 30),
  };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
export const hrsRouter = Router();

async function sessionOf(req: any) {
  const token = req.headers.authorization?.split(" ")[1] || "";
  if (!token) return null;
  const s = await storage.getSession(token);
  if (!s || new Date() > s.expiresAt) return null;
  return s;
}

async function requireUser(req: any, res: any): Promise<string | null> {
  if (!hrsEnabled()) {
    res.status(404).json({ enabled: false, message: "HRS is not switched on." });
    return null;
  }
  const s = await sessionOf(req);
  if (!s) {
    res.status(401).json({ message: "Sign in first" });
    return null;
  }
  const user = await storage.getUser(s.userId);
  if (!user || user.isGuest) {
    res.status(401).json({ message: "Sign in first" });
    return null;
  }
  return user.id;
}

function fail(res: any, e: any) {
  if (e instanceof HrsError) return res.status(e.status).json({ code: e.code, message: e.message });
  console.error("[HRS] route error:", e?.message || e);
  return res.status(500).json({ message: "Something went wrong. Please try again." });
}

hrsRouter.get("/api/hrs/me", async (req, res) => {
  if (!hrsEnabled()) return res.json({ enabled: false });
  try {
    const userId = await requireUser(req, res);
    if (!userId) return;
    res.json(await getOverview(userId));
  } catch (e) {
    fail(res, e);
  }
});

hrsRouter.post("/api/hrs/deposit", async (req, res) => {
  try {
    const userId = await requireUser(req, res);
    if (!userId) return;
    res.json(await createDepositIntent(userId, Number(req.body?.amountHrs)));
  } catch (e) {
    fail(res, e);
  }
});

hrsRouter.post("/api/hrs/deposit/verify", async (req, res) => {
  try {
    const userId = await requireUser(req, res);
    if (!userId) return;
    const { intentId, txHash } = req.body || {};
    if (typeof intentId !== "string" || typeof txHash !== "string") {
      return res.status(400).json({ message: "intentId and txHash are required" });
    }
    res.json(await verifyDeposit(userId, intentId, txHash));
  } catch (e) {
    fail(res, e);
  }
});

hrsRouter.post("/api/hrs/withdraw", async (req, res) => {
  try {
    const userId = await requireUser(req, res);
    if (!userId) return;
    res.json(await requestWithdrawal(userId, Number(req.body?.amountHrs)));
  } catch (e) {
    fail(res, e);
  }
});

// What a driver earned from one stream (shown when Go Live ends).
hrsRouter.get("/api/hrs/live-earnings/:postId", async (req, res) => {
  if (!hrsEnabled()) return res.json({ enabled: false, earnedHrs: 0 });
  try {
    const userId = await requireUser(req, res);
    if (!userId) return;
    const [row] = await db
      .select()
      .from(hrsLedger)
      .where(and(eq(hrsLedger.userId, userId), eq(hrsLedger.kind, "live_earn"), eq(hrsLedger.refId, req.params.postId)));
    res.json({ enabled: true, earnedHrs: row ? fmt(row.amountMicro) : 0 });
  } catch (e) {
    fail(res, e);
  }
});

// ---- admin ----
async function requireAdminSession(req: any, res: any): Promise<boolean> {
  const s = await sessionOf(req);
  if (!s) {
    res.status(401).json({ message: "Authentication required" });
    return false;
  }
  if ((s as any).role !== "admin") {
    res.status(403).json({ message: "Admin access required" });
    return false;
  }
  return true;
}

hrsRouter.get("/api/admin/hrs/overview", async (req, res) => {
  try {
    if (!(await requireAdminSession(req, res))) return;
    const [settings, platform, budgetUsed, pending] = await Promise.all([
      getSettings(),
      getPlatformHrsBalance(),
      sumToday(db, REWARD_KINDS),
      db.select().from(hrsWithdrawals).where(eq(hrsWithdrawals.status, "pending")),
    ]);
    res.json({
      enabled: hrsEnabled(),
      settings,
      platform: { address: platform.address, hrs: platform.balance, eth: platform.ethBalance },
      rewardsPaidTodayHrs: fmt(budgetUsed),
      pendingWithdrawals: pending.map((w) => ({ id: w.id, userId: w.userId, amountHrs: fmt(w.amountMicro), createdAt: w.createdAt })),
    });
  } catch (e) {
    fail(res, e);
  }
});

hrsRouter.put("/api/admin/hrs/settings", async (req, res) => {
  try {
    if (!(await requireAdminSession(req, res))) return;
    const { key, value } = req.body || {};
    await setSetting(String(key), Number(value));
    res.json({ ok: true, settings: await getSettings() });
  } catch (e: any) {
    if (e?.message === "Unknown setting" || e?.message === "Value must be zero or more") {
      return res.status(400).json({ message: e.message });
    }
    fail(res, e);
  }
});
