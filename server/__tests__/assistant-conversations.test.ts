/**
 * Saved-chat storage: ownership isolation, title, stale-card stripping, and
 * the multi-card / follow-up shape of an assistant turn. Runs against the dev
 * database and removes every row it creates.
 *
 *   npx tsx --test server/__tests__/assistant-conversations.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { randomBytes } from "crypto";
import { eq, inArray } from "drizzle-orm";
import type { AddressInfo } from "net";
import { db } from "../db";
import { users, sessions, assistantConversations, assistantInteractions } from "@shared/schema";
import { conversationsRouter, saveTurn, durableCards, titleFromText } from "../assistantConversations";

const tag = `ac${Date.now()}`;
const madeUsers: string[] = [];

async function mkUserWithSession(label: string) {
  const [u] = await db.insert(users).values({ email: `${tag}-${label}@chat.test`, name: `${tag} ${label}` } as any).returning();
  madeUsers.push(u.id);
  const token = randomBytes(16).toString("hex");
  await db.insert(sessions).values({ userId: u.id, token, role: "customer", expiresAt: new Date(Date.now() + 3600_000) } as any);
  return { user: u, token };
}

const app = express();
app.use(express.json());
app.use(conversationsRouter);
const server = app.listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const call = (token: string, path: string, init: any = {}) =>
  fetch(base + path, {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(init.headers || {}) },
  });

after(async () => {
  server.close();
  await new Promise((r) => setTimeout(r, 500)); // fire-and-forget interaction logging
  if (madeUsers.length) {
    await db.delete(assistantInteractions).where(inArray(assistantInteractions.userId, madeUsers));
    await db.delete(assistantConversations).where(inArray(assistantConversations.userId, madeUsers));
    await db.delete(sessions).where(inArray(sessions.userId, madeUsers));
    await db.delete(users).where(inArray(users.id, madeUsers));
  }
});

test("titles are trimmed and capped", () => {
  assert.equal(titleFromText("   "), "New chat");
  assert.ok(titleFromText("x".repeat(200)).length <= 60);
  assert.equal(titleFromText("Take  me   home"), "Take me home");
});

test("only durable cards survive reopening a chat", () => {
  const cards = [
    { type: "booking", fare: 40, confirmPayload: {} },
    { type: "wallet", balance: "12.00" },
    { type: "live_ride", rideId: "r1" },
    { type: "action", action: "open_wallet", label: "Open" },
  ];
  assert.deepEqual(durableCards(cards).map((c) => c.type), ["live_ride", "action"]);
  assert.deepEqual(durableCards(null), []);
});

test("a user can list and open their own chat, with stale cards stripped", async () => {
  const a = await mkUserWithSession("a");
  const id = await saveTurn(a.user.id, null, "Show my wallet", "Here's your wallet:", [
    { type: "wallet", balance: "99.00" },
    { type: "live_ride", rideId: "r9" },
  ]);
  assert.ok(id);
  const list = await (await call(a.token, "/api/assistant/conversations")).json();
  assert.equal(list.conversations.length, 1);
  assert.equal(list.conversations[0].title, "Show my wallet");
  const open = await (await call(a.token, `/api/assistant/conversations/${id}`)).json();
  assert.equal(open.messages.length, 2);
  assert.equal(open.messages[0].role, "user");
  assert.deepEqual(open.messages[1].cards.map((c: any) => c.type), ["live_ride"]);
});

test("another user cannot read, rename, delete or write into the chat", async () => {
  const a = await mkUserWithSession("owner");
  const b = await mkUserWithSession("intruder");
  const id = (await saveTurn(a.user.id, null, "private plans", "ok", []))!;

  assert.equal((await call(b.token, `/api/assistant/conversations/${id}`)).status, 404);
  assert.equal((await call(b.token, `/api/assistant/conversations/${id}`, { method: "PATCH", body: JSON.stringify({ title: "hax" }) })).status, 404);
  assert.equal((await call(b.token, `/api/assistant/conversations/${id}`, { method: "DELETE" })).status, 404);
  assert.equal(await saveTurn(b.user.id, id, "injected", "x", []), null);

  const list = await (await call(b.token, "/api/assistant/conversations")).json();
  assert.equal(list.conversations.length, 0);
  const still = await (await call(a.token, `/api/assistant/conversations/${id}`)).json();
  assert.equal(still.messages.length, 2);
});

test("rename and delete work for the owner; signed-out is rejected", async () => {
  const a = await mkUserWithSession("rd");
  const id = (await saveTurn(a.user.id, null, "first", "reply", []))!;
  const r = await call(a.token, `/api/assistant/conversations/${id}`, { method: "PATCH", body: JSON.stringify({ title: "Airport plan" }) });
  assert.equal(r.status, 200);
  const list = await (await call(a.token, "/api/assistant/conversations")).json();
  assert.equal(list.conversations[0].title, "Airport plan");
  assert.equal((await call(a.token, `/api/assistant/conversations/${id}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(a.token, `/api/assistant/conversations/${id}`)).status, 404);
  assert.equal((await fetch(base + "/api/assistant/conversations")).status, 401);
});

test("new chat actions are understood without a language model", async () => {
  const { keywordParse } = await import("../assistantRoutes");
  const intent = (t: string) => keywordParse(t)?.intent;
  assert.equal(intent("Who is live now"), "live_now");
  assert.equal(intent("go live"), "go_live");
  assert.equal(intent("show my rewards"), "rewards");
  assert.equal(intent("open my settings"), "open_settings");
  assert.equal(intent("I need customer support"), "open_help");
  assert.equal(intent("show my wallet"), "wallet");
  // A destination that happens to contain "live" is still a ride.
  assert.equal(intent("take me to Live Nation arena"), "book_ride");
});

test("one message can answer two read-only questions with two cards", async () => {
  const { runAssistantTurn } = await import("../assistantRoutes");
  const a = await mkUserWithSession("multi");
  const r = await runAssistantTurn(a.user.id, { text: "show my wallet and who is live", pickup: null });
  assert.deepEqual(r.cards.map((c: any) => c.type).sort(), ["live", "wallet"]);
  assert.ok(r.followUps.length <= 3);
  // A booking-type request never combines with a lookup.
  const solo = await runAssistantTurn(a.user.id, { text: "show my wallet", pickup: null });
  assert.equal(solo.cards.length, 1);
});
