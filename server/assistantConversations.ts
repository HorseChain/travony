import { Router } from "express";
import { and, desc, eq, asc } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";
import { assistantConversations, assistantMessages } from "@shared/schema";

// ============================================================================
// Assistant conversations — saved chat threads, owned by exactly one user.
//
// Rules:
//   - Every read/write is scoped to the signed-in user's id. A conversation id
//     that belongs to someone else behaves exactly like one that doesn't exist.
//   - Cards are stored with the message, but when a chat is reopened only cards
//     that cannot go stale are returned. Quotes, balances and stream lists are
//     dropped so an old Confirm button or an old number is never shown as live.
// ============================================================================

const router = Router();

const TITLE_MAX = 60;
const LIST_LIMIT = 50;
// Card types that stay true when a chat is reopened later.
const DURABLE_CARD_TYPES = new Set(["live_ride", "seat_trip", "action"]);

export function titleFromText(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "New chat";
  return clean.length > TITLE_MAX ? `${clean.slice(0, TITLE_MAX - 1).trimEnd()}…` : clean;
}

export function durableCards(cards: unknown): any[] {
  if (!Array.isArray(cards)) return [];
  return cards.filter((c) => c && typeof c === "object" && DURABLE_CARD_TYPES.has((c as any).type));
}

async function sessionUserId(req: any): Promise<string | null> {
  const token = req.headers.authorization?.split(" ")[1] || "";
  if (!token) return null;
  const session = await storage.getSession(token);
  if (!session || new Date() > session.expiresAt) return null;
  return session.userId;
}

/** Returns the conversation only if it belongs to userId. */
export async function getOwnedConversation(userId: string, conversationId: string) {
  const [conv] = await db
    .select()
    .from(assistantConversations)
    .where(and(eq(assistantConversations.id, conversationId), eq(assistantConversations.userId, userId)))
    .limit(1);
  return conv || null;
}

/**
 * Persist one user→assistant exchange. Creates the conversation when no id is
 * given. Returns null (and never throws) when the id is not the user's own, so
 * a forged id can't write into someone else's chat.
 */
export async function saveTurn(
  userId: string,
  conversationId: string | null | undefined,
  userText: string,
  assistantText: string,
  cards: any[]
): Promise<string | null> {
  let convId = conversationId || null;
  if (convId) {
    const owned = await getOwnedConversation(userId, convId);
    if (!owned) return null;
  } else {
    const [created] = await db
      .insert(assistantConversations)
      .values({ userId, title: titleFromText(userText) })
      .returning({ id: assistantConversations.id });
    convId = created.id;
  }
  const now = new Date();
  await db.insert(assistantMessages).values([
    { conversationId: convId, role: "user", text: userText, createdAt: now },
    {
      conversationId: convId,
      role: "assistant",
      text: assistantText,
      cards: cards.length ? cards : null,
      createdAt: new Date(now.getTime() + 1),
    },
  ]);
  await db
    .update(assistantConversations)
    .set({ updatedAt: now })
    .where(eq(assistantConversations.id, convId));
  return convId;
}

router.get("/api/assistant/conversations", async (req: any, res) => {
  try {
    const userId = await sessionUserId(req);
    if (!userId) return res.status(401).json({ message: "Authentication required" });
    const rows = await db
      .select({
        id: assistantConversations.id,
        title: assistantConversations.title,
        updatedAt: assistantConversations.updatedAt,
      })
      .from(assistantConversations)
      .where(eq(assistantConversations.userId, userId))
      .orderBy(desc(assistantConversations.updatedAt))
      .limit(LIST_LIMIT);
    res.json({ conversations: rows });
  } catch (error: any) {
    console.error("[assistant] list conversations failed:", error);
    res.status(500).json({ message: "Couldn't load your chats" });
  }
});

router.get("/api/assistant/conversations/:id", async (req: any, res) => {
  try {
    const userId = await sessionUserId(req);
    if (!userId) return res.status(401).json({ message: "Authentication required" });
    const conv = await getOwnedConversation(userId, req.params.id);
    if (!conv) return res.status(404).json({ message: "Chat not found" });
    const rows = await db
      .select()
      .from(assistantMessages)
      .where(eq(assistantMessages.conversationId, conv.id))
      .orderBy(asc(assistantMessages.createdAt))
      .limit(500);
    res.json({
      id: conv.id,
      title: conv.title,
      messages: rows.map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        cards: durableCards(m.cards),
      })),
    });
  } catch (error: any) {
    console.error("[assistant] open conversation failed:", error);
    res.status(500).json({ message: "Couldn't open that chat" });
  }
});

router.patch("/api/assistant/conversations/:id", async (req: any, res) => {
  try {
    const userId = await sessionUserId(req);
    if (!userId) return res.status(401).json({ message: "Authentication required" });
    const title = typeof req.body?.title === "string" ? titleFromText(req.body.title) : "";
    if (!title || title === "New chat") return res.status(400).json({ message: "A title is required" });
    const updated = await db
      .update(assistantConversations)
      .set({ title })
      .where(and(eq(assistantConversations.id, req.params.id), eq(assistantConversations.userId, userId)))
      .returning({ id: assistantConversations.id });
    if (!updated.length) return res.status(404).json({ message: "Chat not found" });
    res.json({ ok: true, title });
  } catch (error: any) {
    console.error("[assistant] rename conversation failed:", error);
    res.status(500).json({ message: "Couldn't rename that chat" });
  }
});

router.delete("/api/assistant/conversations/:id", async (req: any, res) => {
  try {
    const userId = await sessionUserId(req);
    if (!userId) return res.status(401).json({ message: "Authentication required" });
    const deleted = await db
      .delete(assistantConversations)
      .where(and(eq(assistantConversations.id, req.params.id), eq(assistantConversations.userId, userId)))
      .returning({ id: assistantConversations.id });
    if (!deleted.length) return res.status(404).json({ message: "Chat not found" });
    res.json({ ok: true });
  } catch (error: any) {
    console.error("[assistant] delete conversation failed:", error);
    res.status(500).json({ message: "Couldn't delete that chat" });
  }
});

export { router as conversationsRouter };
