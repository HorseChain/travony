/**
 * Direct messages between followers, the explore cards built from real data, and the spoken/typed
 * phrases that open them. Runs against the dev database and removes every row it creates.
 *
 *   npx tsx --test server/__tests__/direct-messages.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { eq, inArray, or } from "drizzle-orm";
import { db } from "../db";
import { users, userFollows, directMessages, notifications } from "@shared/schema";
import { sendMessage, getConversation, listThreads, unreadCount, DmError } from "../directMessages";
import { seatCardsFrom } from "../cityCircle";
import { keywordParse } from "../assistantRoutes";

const tag = `dmtest${Date.now()}`;
const made: string[] = [];
async function mk(label: string) {
  const [u] = await db.insert(users).values({ email: `${tag}-${label}@dm.test`, name: `${label} Tester` } as any).returning();
  made.push(u.id);
  return u.id;
}
const follow = (a: string, b: string) => db.insert(userFollows).values({ followerId: a, followingId: b });

after(async () => {
  if (made.length) {
    await db.delete(directMessages).where(or(inArray(directMessages.senderId, made), inArray(directMessages.recipientId, made)));
    await db.delete(userFollows).where(or(inArray(userFollows.followerId, made), inArray(userFollows.followingId, made)));
    await db.delete(notifications).where(inArray(notifications.userId, made));
    await db.delete(users).where(inArray(users.id, made));
  }
  process.exit(0);
});

test("strangers cannot message each other; a follow opens the door either way", async () => {
  const a = await mk("Ava"), b = await mk("Ben");
  await assert.rejects(sendMessage(a, b, "hi"), (e: any) => e instanceof DmError && e.status === 403);
  await follow(a, b);
  await sendMessage(a, b, "hi Ben");
  await sendMessage(b, a, "hi Ava"); // the followed person can reply
  const c = await getConversation(a, b);
  assert.deepEqual(c.messages.map((m) => m.body), ["hi Ben", "hi Ava"]);
});

test("only the two people can read a thread, and reading marks it read", async () => {
  const a = await mk("Cy"), b = await mk("Di"), spy = await mk("Eve");
  await follow(a, b);
  await sendMessage(a, b, "secret plan");
  assert.equal(await unreadCount(b), 1);
  assert.equal((await getConversation(spy, a)).messages.length, 0, "a third person sees nothing");
  assert.equal((await listThreads(spy)).threads.some((t) => t.lastBody === "secret plan"), false);
  const t = (await listThreads(b)).threads.find((x) => x.userId === a)!;
  assert.equal(t.unread, 1);
  await getConversation(b, a);
  assert.equal(await unreadCount(b), 0);
});

test("a new follower shows in the inbox before any message", async () => {
  const a = await mk("Fay"), b = await mk("Gus");
  await follow(a, b);
  const t = (await listThreads(b)).threads.find((x) => x.userId === a)!;
  assert.equal(t.newFollower, true);
  assert.equal(t.lastBody, null);
});

test("someone who is not followed back can send 3 messages, then must wait for a reply", async () => {
  const a = await mk("Hal"), b = await mk("Ivy");
  await follow(a, b);
  for (let i = 0; i < 3; i++) await sendMessage(a, b, `ping ${i}`);
  await assert.rejects(sendMessage(a, b, "ping 4"), (e: any) => e.status === 403);
  await sendMessage(b, a, "hello!");
  await sendMessage(a, b, "thanks");
});

test("empty, oversized and self messages are refused", async () => {
  const a = await mk("Jo"), b = await mk("Kit");
  await follow(a, b);
  await assert.rejects(sendMessage(a, b, "   "), (e: any) => e.status === 400);
  await assert.rejects(sendMessage(a, b, "x".repeat(501)), (e: any) => e.status === 400);
  await assert.rejects(sendMessage(a, a, "me"), (e: any) => e.status === 400);
});

test("seat cards group by destination, prefer real cars, and ignore far or full ones", () => {
  const rows = [
    { destName: "Dubai Mall", availableSeats: 1, lat: 25.21, lng: 55.27, isSimulated: false },
    { destName: "Dubai Mall", availableSeats: 2, lat: 25.22, lng: 55.28, isSimulated: false },
    { destName: "Al Nahda", availableSeats: 4, lat: 25.20, lng: 55.27, isSimulated: true },
    { destName: "Far Away", availableSeats: 3, lat: 26.5, lng: 56.5, isSimulated: false },
    { destName: "Full", availableSeats: 0, lat: 25.2, lng: 55.27, isSimulated: false },
  ];
  const cards = seatCardsFrom(rows, 25.2, 55.27);
  assert.deepEqual(cards.map((c) => c.title), ["1 seat to Dubai Mall", "4 seats to Al Nahda"]);
  assert.match(cards[0].sub, /^Shared car · .* 2 cars going · the cost is split$/);
  assert.match(cards[1].sub, /^Demo car/);
  assert.equal(cards[0].message, "Find me a seat on a moving vehicle to Dubai Mall");
  assert.equal(seatCardsFrom(rows.slice(3), 25.2, 55.27).length, 0);
});

test("typed or spoken phrases open messages, and a spoken message is only a draft", () => {
  assert.equal(keywordParse("Show my messages")?.intent, "messages");
  assert.equal(keywordParse("who followed me")?.intent, "messages");
  const m = keywordParse("message Sara I am five minutes away");
  assert.equal(m?.intent, "messages");
  assert.equal(m?.destination, "Sara");
  assert.equal(m?.draft, "I am five minutes away");
  assert.equal(keywordParse("find me a seat on a moving vehicle to Al Nahda")?.intent, "smart_relay");
  assert.equal(keywordParse("take me to the airport")?.intent !== "messages", true);
});
