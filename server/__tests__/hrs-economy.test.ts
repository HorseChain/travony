/**
 * HRS in-app economy: live earnings, ride rewards, caps, idempotency, deposit
 * intents and cash-out guards. Runs against the dev database and cleans up.
 *
 *   ENABLE_FEATURES=hrs npx tsx --test server/__tests__/hrs-economy.test.ts
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db";
import {
  users, drivers, rides, ridePosts, hrsAccounts, hrsLedger, hrsDepositIntents, hrsWithdrawals, hrsSettings,
} from "@shared/schema";
import {
  awardLiveStream, awardRideCompletion, createDepositIntent, verifyDeposit, requestWithdrawal,
  setSetting, getSettings, HrsError, MICRO, SETTING_DEFAULTS,
} from "../hrsEconomy";
import { initializeHrs } from "../hrsToken";

const tag = `h${Date.now()}`;
let n = 0;
const made = { users: [] as string[], drivers: [] as string[], rides: [] as string[], posts: [] as string[] };
let originalSettings: Record<string, string> = {};

async function mkUser(label: string) {
  const [u] = await db.insert(users).values({ email: `${tag}-${label}-${++n}@hrs.test`, name: `${tag} ${label}` } as any).returning();
  made.users.push(u.id);
  return u;
}
async function mkDriver() {
  const u = await mkUser("driver");
  const [d] = await db.insert(drivers).values({ userId: u.id, status: "approved" } as any).returning();
  made.drivers.push(d.id);
  return { user: u, driver: d };
}
async function mkRide(customerId: string, driverId: string, opts: { startedMinAgo?: number; status?: string; fare?: string } = {}) {
  const [r] = await db.insert(rides).values({
    customerId, driverId, pickupAddress: "a", pickupLat: "25.1", pickupLng: "55.1",
    dropoffAddress: "b", dropoffLat: "25.2", dropoffLng: "55.2", status: (opts.status || "completed") as any,
    estimatedFare: opts.fare ?? "20.00", actualFare: opts.fare ?? "20.00", regionCode: "AE", currency: "AED" as any,
    startedAt: new Date(Date.now() - (opts.startedMinAgo ?? 10) * 60_000), completedAt: new Date(),
  } as any).returning();
  made.rides.push(r.id);
  return r;
}
async function mkPost(userId: string, rideId: string | null, minAgo: number) {
  const [p] = await db.insert(ridePosts).values({
    userId, rideId, type: "stream", streamProvider: "agora", isLive: true,
    createdAt: new Date(Date.now() - minAgo * 60_000),
  } as any).returning();
  made.posts.push(p.id);
  return p;
}
const bal = async (userId: string) => ((await db.select().from(hrsAccounts).where(eq(hrsAccounts.userId, userId)))[0]?.balanceMicro ?? 0) / MICRO;

before(async () => {
  assert.ok(process.env.ENABLE_FEATURES?.includes("hrs"), "run with ENABLE_FEATURES=hrs");
  await initializeHrs();
  originalSettings = Object.fromEntries((await db.select().from(hrsSettings)).map((r) => [r.key, r.value]));
  await db.delete(hrsSettings);
  await setSetting("dailyBudgetHrs", 1_000_000);
});

after(async () => {
  await db.delete(hrsSettings);
  for (const [key, value] of Object.entries(originalSettings)) await db.insert(hrsSettings).values({ key, value });
  if (made.users.length) {
    await db.delete(hrsWithdrawals).where(inArray(hrsWithdrawals.userId, made.users));
    await db.delete(hrsDepositIntents).where(inArray(hrsDepositIntents.userId, made.users));
    await db.delete(hrsLedger).where(inArray(hrsLedger.userId, made.users));
    await db.delete(hrsAccounts).where(inArray(hrsAccounts.userId, made.users));
  }
  if (made.posts.length) await db.delete(ridePosts).where(inArray(ridePosts.id, made.posts));
  if (made.rides.length) await db.delete(rides).where(inArray(rides.id, made.rides));
  if (made.drivers.length) await db.delete(drivers).where(inArray(drivers.id, made.drivers));
  if (made.users.length) await db.delete(users).where(inArray(users.id, made.users));
});

test("live earnings: paid once per stream, per real minute, with viewers", async () => {
  const rider = await mkUser("rider");
  const { user, driver } = await mkDriver();
  const ride = await mkRide(rider.id, driver.id, { startedMinAgo: 12 });
  const post = await mkPost(user.id, ride.id, 10);

  const first = await awardLiveStream(post as any, new Date(), 2);
  assert.ok(first.paidMicro >= 9 * MICRO && first.paidMicro <= 10 * MICRO, `paid ${first.paidMicro}`);
  const again = await awardLiveStream(post as any, new Date(), 2);
  assert.equal(again.paidMicro, 0);
  assert.equal(again.reason, "already_paid");
  assert.ok((await bal(user.id)) >= 9);

  const quiet = await mkPost(user.id, ride.id, 10);
  assert.equal((await awardLiveStream(quiet as any, new Date(), 0)).reason, "no_viewers");
});

test("live earnings: no ride, wrong host, self ride, too short and cancelled all pay nothing", async () => {
  const rider = await mkUser("rider");
  const { user, driver } = await mkDriver();
  const other = await mkUser("other");
  const ride = await mkRide(rider.id, driver.id);

  const noRide = await mkPost(user.id, null, 10);
  assert.equal((await awardLiveStream(noRide as any, new Date(), 3)).reason, "no_ride");

  const wrongHost = await mkPost(other.id, ride.id, 10);
  assert.equal((await awardLiveStream(wrongHost as any, new Date(), 3)).reason, "not_the_driver");

  const selfRide = await mkRide(user.id, driver.id);
  const selfPost = await mkPost(user.id, selfRide.id, 10);
  assert.equal((await awardLiveStream(selfPost as any, new Date(), 3)).reason, "self_ride");

  const short = await mkPost(user.id, ride.id, 1);
  assert.equal((await awardLiveStream(short as any, new Date(), 3)).reason, "too_short");

  const cancelled = await mkRide(rider.id, driver.id, { status: "cancelled" });
  const cPost = await mkPost(user.id, cancelled.id, 10);
  assert.equal((await awardLiveStream(cPost as any, new Date(), 3)).reason, "ride_not_moving");
  assert.equal(await bal(user.id), 0);
});

test("live earnings respect the daily cap per driver", async () => {
  await setSetting("liveDailyCapHrs", 5);
  try {
    const rider = await mkUser("rider");
    const { user, driver } = await mkDriver();
    const r1 = await mkRide(rider.id, driver.id, { startedMinAgo: 30 });
    const p1 = await mkPost(user.id, r1.id, 20);
    const p2 = await mkPost(user.id, r1.id, 20);
    assert.equal((await awardLiveStream(p1 as any, new Date(), 1)).paidMicro, 5 * MICRO);
    const second = await awardLiveStream(p2 as any, new Date(), 1);
    assert.equal(second.paidMicro, 0);
    assert.equal(second.reason, "daily_limit");
    assert.equal(await bal(user.id), 5);
  } finally {
    await setSetting("liveDailyCapHrs", SETTING_DEFAULTS.liveDailyCapHrs);
  }
});

test("ride rewards: rider and driver paid once, concurrent calls pay once, free and self rides pay nothing", async () => {
  const rider = await mkUser("rider");
  const { user: driverUser, driver } = await mkDriver();
  const ride = await mkRide(rider.id, driver.id);
  await Promise.all([awardRideCompletion(ride.id), awardRideCompletion(ride.id), awardRideCompletion(ride.id)]);
  assert.equal(await bal(rider.id), 2);
  assert.equal(await bal(driverUser.id), 2);

  // Same rider + driver again the same day: not rewarded (pair limit).
  const ride2 = await mkRide(rider.id, driver.id);
  await awardRideCompletion(ride2.id);
  assert.equal(await bal(rider.id), 2);

  // Free ride and self ride.
  const free = await mkRide((await mkUser("r2")).id, driver.id, { fare: "0.00" });
  await awardRideCompletion(free.id);
  const selfRide = await mkRide(driverUser.id, driver.id);
  await awardRideCompletion(selfRide.id);
  assert.equal(await bal(driverUser.id), 2);
});

test("ride rewards stop at the daily ride limit", async () => {
  const rider = await mkUser("rider");
  for (let i = 0; i < 4; i++) {
    const { driver } = await mkDriver();
    const ride = await mkRide(rider.id, driver.id);
    await awardRideCompletion(ride.id);
  }
  assert.equal(await bal(rider.id), 6); // 3 rewarded rides x 2 HRS
});

test("the global daily budget stops all rewards", async () => {
  await setSetting("dailyBudgetHrs", 0);
  try {
    const rider = await mkUser("rider");
    const { user, driver } = await mkDriver();
    const ride = await mkRide(rider.id, driver.id);
    await awardRideCompletion(ride.id);
    assert.equal(await bal(rider.id), 0);
    assert.equal(await bal(user.id), 0);
  } finally {
    await setSetting("dailyBudgetHrs", 1_000_000);
  }
});

test("deposits stay closed until a rate is set, then intents get unique exact amounts", async () => {
  const u = await mkUser("payer");
  await assert.rejects(() => createDepositIntent(u.id, 100), (e: any) => e instanceof HrsError && e.code === "deposits_closed");
  await setSetting("rateAedPerHrs", 0.02);
  try {
    await assert.rejects(() => createDepositIntent(u.id, 1), (e: any) => e instanceof HrsError && e.code === "amount");
    const a = await createDepositIntent(u.id, 100);
    const b = await createDepositIntent((await mkUser("payer2")).id, 100);
    assert.notEqual(a.amountHrs, b.amountHrs, "open intents never share an amount");
    assert.ok(Number(a.amountHrs) >= 100 && Number(a.amountHrs) < 100.01);
    assert.equal(a.creditAed, Math.round(Number(a.amountHrs) * 0.02 * 100) / 100);
    // A made-up transaction can never credit anything.
    await assert.rejects(() => verifyDeposit(u.id, a.intentId, "0x" + "ab".repeat(32)));
    await assert.rejects(() => verifyDeposit(u.id, a.intentId, "not-a-hash"), (e: any) => e.code === "bad_tx");
    // Another account cannot verify this intent.
    const thief = await mkUser("thief");
    await assert.rejects(() => verifyDeposit(thief.id, a.intentId, "0x" + "cd".repeat(32)), (e: any) => e.code === "not_found");
    const [row] = await db.select().from(hrsDepositIntents).where(eq(hrsDepositIntents.id, a.intentId));
    assert.equal(row.status, "pending");
  } finally {
    await db.delete(hrsSettings).where(eq(hrsSettings.key, "rateAedPerHrs"));
  }
});

test("cash-out needs a linked wallet and enough balance, and never over-debits", async () => {
  const u = await mkUser("cash");
  await assert.rejects(() => requestWithdrawal(u.id, 100), (e: any) => e.code === "no_wallet");
  await db.update(users).set({ ethWalletAddress: "0x000000000000000000000000000000000000dEaD" } as any).where(eq(users.id, u.id));
  await assert.rejects(() => requestWithdrawal(u.id, 5), (e: any) => e.code === "min");
  await assert.rejects(() => requestWithdrawal(u.id, 100), (e: any) => ["balance", "unavailable"].includes(e.code));
  assert.equal(await bal(u.id), 0);
  assert.equal((await getSettings()).minWithdrawHrs, 50);
});
