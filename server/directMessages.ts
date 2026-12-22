/**
 * Direct messages between followers.
 *
 * Rules:
 *  - two people can message each other when at least one of them follows the other;
 *  - only the sender and the recipient can read a message (every query is scoped to the caller);
 *  - a person who does not follow back can be sent at most 3 messages in a row until they reply;
 *  - 20 messages a minute per sender, 500 characters each;
 *  - a new follow shows up in the followed person's inbox as "followed you" so they can say hi first.
 * Nothing here moves money or shares location.
 */
import { Router, type Request, type Response, type NextFunction } from "express";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "./db";
import { directMessages, userFollows, users } from "@shared/schema";
import { storage } from "./storage";
import { bumpWindow } from "./scheduledArrivals";
import { notifyUser } from "./notificationService";

export const directMessagesRouter = Router();

export const DM_MAX_LEN = 500;
const UNANSWERED_LIMIT = 3;

export class DmError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

export interface DmThread {
  userId: string;
  name: string;
  avatar: string | null;
  lastBody: string | null;
  lastAt: string | null;
  lastFromMe: boolean;
  unread: number;
  newFollower: boolean;
}

export async function isFollowEitherWay(a: string, b: string): Promise<{ aFollowsB: boolean; bFollowsA: boolean }> {
  const rows = await db.select({ f: userFollows.followerId, t: userFollows.followingId }).from(userFollows)
    .where(or(
      and(eq(userFollows.followerId, a), eq(userFollows.followingId, b)),
      and(eq(userFollows.followerId, b), eq(userFollows.followingId, a)),
    ));
  return { aFollowsB: rows.some((r) => r.f === a), bFollowsA: rows.some((r) => r.f === b) };
}

export async function listThreads(userId: string): Promise<{ threads: DmThread[]; unread: number }> {
  const recent = await db.select().from(directMessages)
    .where(or(eq(directMessages.senderId, userId), eq(directMessages.recipientId, userId)))
    .orderBy(desc(directMessages.createdAt)).limit(300);

  const byOther = new Map<string, { last: typeof recent[number]; unread: number }>();
  for (const m of recent) {
    const other = m.senderId === userId ? m.recipientId : m.senderId;
    const entry = byOther.get(other) ?? { last: m, unread: 0 };
    if (m.recipientId === userId && !m.readAt) entry.unread += 1;
    byOther.set(other, entry);
  }

  const followers = await db.select({ id: userFollows.followerId, at: userFollows.createdAt }).from(userFollows)
    .where(eq(userFollows.followingId, userId)).orderBy(desc(userFollows.createdAt)).limit(10);
  const newFollowers = followers.filter((f) => !byOther.has(f.id));

  const ids = [...byOther.keys(), ...newFollowers.map((f) => f.id)];
  if (ids.length === 0) return { threads: [], unread: 0 };
  const people = await db.select({ id: users.id, name: users.name, avatar: users.avatar }).from(users).where(inArray(users.id, ids));
  const person = new Map(people.map((p) => [p.id, p]));

  const threads: DmThread[] = [];
  for (const [other, e] of byOther) {
    const p = person.get(other);
    if (!p) continue;
    threads.push({
      userId: other, name: p.name || "Traveller", avatar: p.avatar ?? null,
      lastBody: e.last.body, lastAt: e.last.createdAt.toISOString(), lastFromMe: e.last.senderId === userId,
      unread: e.unread, newFollower: false,
    });
  }
  for (const f of newFollowers) {
    const p = person.get(f.id);
    if (!p) continue;
    threads.push({ userId: f.id, name: p.name || "Traveller", avatar: p.avatar ?? null, lastBody: null, lastAt: f.at.toISOString(), lastFromMe: false, unread: 0, newFollower: true });
  }
  threads.sort((a, b) => (b.unread > 0 ? 1 : 0) - (a.unread > 0 ? 1 : 0) || String(b.lastAt).localeCompare(String(a.lastAt)));
  return { threads: threads.slice(0, 20), unread: threads.reduce((n, t) => n + t.unread, 0) };
}

export async function unreadCount(userId: string): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(directMessages)
    .where(and(eq(directMessages.recipientId, userId), isNull(directMessages.readAt)));
  return Number(r?.n ?? 0);
}

export async function getConversation(userId: string, otherId: string) {
  const [other] = await db.select({ id: users.id, name: users.name, avatar: users.avatar }).from(users).where(eq(users.id, otherId));
  if (!other) throw new DmError("That person was not found", 404);
  const msgs = await db.select().from(directMessages)
    .where(or(
      and(eq(directMessages.senderId, userId), eq(directMessages.recipientId, otherId)),
      and(eq(directMessages.senderId, otherId), eq(directMessages.recipientId, userId)),
    )).orderBy(desc(directMessages.createdAt)).limit(60);
  // Opening the conversation marks what the other person sent as read.
  await db.update(directMessages).set({ readAt: new Date() })
    .where(and(eq(directMessages.senderId, otherId), eq(directMessages.recipientId, userId), isNull(directMessages.readAt)));
  const rel = await isFollowEitherWay(userId, otherId);
  return {
    with: { userId: other.id, name: other.name || "Traveller", avatar: other.avatar ?? null },
    canSend: rel.aFollowsB || rel.bFollowsA,
    messages: msgs.reverse().map((m) => ({ id: m.id, body: m.body, mine: m.senderId === userId, at: m.createdAt.toISOString() })),
  };
}

export async function sendMessage(senderId: string, recipientId: string, rawBody: unknown) {
  const body = typeof rawBody === "string" ? rawBody.trim() : "";
  if (!body) throw new DmError("Write a message first", 400);
  if (body.length > DM_MAX_LEN) throw new DmError(`Messages can be up to ${DM_MAX_LEN} characters`, 400);
  if (senderId === recipientId) throw new DmError("You cannot message yourself", 400);
  if (!bumpWindow(`dm:${senderId}`, 20, 60_000)) throw new DmError("You are sending messages too fast. Wait a moment.", 429);

  const [recipient] = await db.select({ id: users.id }).from(users).where(eq(users.id, recipientId));
  if (!recipient) throw new DmError("That person was not found", 404);
  const rel = await isFollowEitherWay(senderId, recipientId);
  if (!rel.aFollowsB && !rel.bFollowsA) throw new DmError("You can message people who follow you or whom you follow", 403);

  // Someone who does not follow back is protected from a flood: 3 messages, then wait for a reply.
  if (!rel.bFollowsA) {
    const [lastReply] = await db.select({ at: directMessages.createdAt }).from(directMessages)
      .where(and(eq(directMessages.senderId, recipientId), eq(directMessages.recipientId, senderId)))
      .orderBy(desc(directMessages.createdAt)).limit(1);
    const sentSince = await db.select({ n: sql<number>`count(*)::int` }).from(directMessages)
      .where(and(
        eq(directMessages.senderId, senderId), eq(directMessages.recipientId, recipientId),
        lastReply ? sql`${directMessages.createdAt} > ${lastReply.at}` : sql`true`,
      ));
    if (Number(sentSince[0]?.n ?? 0) >= UNANSWERED_LIMIT) throw new DmError("Wait for them to reply before sending more", 403);
  }

  const [row] = await db.insert(directMessages).values({ senderId, recipientId, body }).returning();
  const [sender] = await db.select({ name: users.name }).from(users).where(eq(users.id, senderId));
  notifyUser({
    userId: recipientId, kind: "social.direct_message",
    title: `${sender?.name || "Someone"} sent you a message`,
    body: body.length > 80 ? body.slice(0, 77) + "..." : body,
    urgency: "normal", dedupeKey: `dm:${senderId}:${recipientId}`, dedupeWindowHours: 1,
    data: { fromUserId: senderId },
  }).catch(() => {});
  return { id: row.id, body: row.body, mine: true, at: row.createdAt.toISOString() };
}

/** Tells a person someone followed them, so they can open the inbox and say hi. */
export function notifyNewFollower(followerId: string, followedId: string, followerName: string) {
  notifyUser({
    userId: followedId, kind: "social.followed",
    title: `${followerName} followed you`,
    body: "Open your messages to say hi.",
    urgency: "normal", dedupeKey: `followed:${followerId}:${followedId}`, dedupeWindowHours: 24,
    data: { followerId },
  }).catch(() => {});
}

async function requireUser(req: Request, res: Response, next: NextFunction) {
  try {
    const h = req.headers.authorization;
    const s = h?.startsWith("Bearer ") ? await storage.getSession(h.slice(7)) : undefined;
    if (!s || new Date() > s.expiresAt) return res.status(401).json({ message: "Sign in to see your messages" });
    const account = await storage.getUser(s.userId);
    if (!account || account.isGuest) return res.status(401).json({ message: "Create a free account to use messages" });
    (req as any).dmUserId = s.userId;
    next();
  } catch { res.status(500).json({ message: "Auth check failed" }); }
}

function fail(res: Response, e: any) {
  if (e instanceof DmError) return res.status(e.status).json({ message: e.message });
  console.error("[dm] failed:", e?.message || e);
  res.status(500).json({ message: "Messages are unavailable right now" });
}

directMessagesRouter.get("/api/dm/threads", requireUser, async (req, res) => {
  try { res.json(await listThreads((req as any).dmUserId)); } catch (e) { fail(res, e); }
});
directMessagesRouter.get("/api/dm/unread", requireUser, async (req, res) => {
  try { res.json({ unread: await unreadCount((req as any).dmUserId) }); } catch (e) { fail(res, e); }
});
directMessagesRouter.get("/api/dm/with/:userId", requireUser, async (req, res) => {
  try { res.json(await getConversation((req as any).dmUserId, String(req.params.userId))); } catch (e) { fail(res, e); }
});
directMessagesRouter.post("/api/dm/with/:userId", requireUser, async (req, res) => {
  try { res.json(await sendMessage((req as any).dmUserId, String(req.params.userId), req.body?.body)); } catch (e) { fail(res, e); }
});
