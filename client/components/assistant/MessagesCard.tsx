/**
 * Direct messages with people who follow you (or whom you follow), inside the chat.
 * The server decides who can message whom; this card only lists threads and shows one conversation.
 * A message spoken to the assistant arrives here as a draft in the box: the person checks it and taps Send.
 */
import React, { useState } from "react";
import { View, StyleSheet, Pressable, TextInput, ActivityIndicator, Image } from "react-native";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ThemedText } from "@/components/ThemedText";
import { useTheme } from "@/hooks/useTheme";
import { useLiteMode, litePollMs } from "@/hooks/useLiteMode";
import { apiRequest } from "@/lib/query-client";
import { Spacing, BorderRadius, Typography } from "@/constants/theme";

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

export interface MessagesCardData {
  type: "messages";
  threads: DmThread[];
  unread: number;
  openUserId: string | null;
  openName: string | null;
  draft: string | null;
}

interface Conversation {
  with: { userId: string; name: string; avatar: string | null };
  canSend: boolean;
  messages: { id: string; body: string; mine: boolean; at: string }[];
}

function Avatar({ uri, name }: { uri: string | null; name: string }) {
  const { theme } = useTheme();
  if (uri && /^https?:\/\//.test(uri)) return <Image source={{ uri }} style={styles.avatar} accessibilityIgnoresInvertColors />;
  return (
    <View style={[styles.avatar, styles.avatarFallback, { backgroundColor: theme.backgroundSecondary }]}>
      <ThemedText style={styles.avatarLetter}>{(name || "?").trim().charAt(0).toUpperCase()}</ThemedText>
    </View>
  );
}

function Thread({ person, draft, onBack }: { person: { userId: string; name: string; avatar: string | null }; draft: string; onBack: () => void }) {
  const { theme } = useTheme();
  const { liteMode } = useLiteMode();
  const qc = useQueryClient();
  const [text, setText] = useState(draft);
  const [error, setError] = useState<string | null>(null);
  const key = `/api/dm/with/${person.userId}`;
  const convo = useQuery<Conversation>({ queryKey: [key], refetchInterval: litePollMs(8000, liteMode), refetchIntervalInBackground: false });
  const send = useMutation({
    mutationFn: (body: string) =>
      apiRequest(key, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body }) }),
    onSuccess: () => { setText(""); setError(null); qc.invalidateQueries({ queryKey: [key] }); qc.invalidateQueries({ queryKey: ["/api/dm/threads"] }); },
    onError: (e: any) => setError(e?.message || "Could not send"),
  });
  const canSend = convo.data ? convo.data.canSend : true;

  return (
    <View>
      <View style={[styles.head, { borderBottomColor: theme.border }]}>
        <Pressable onPress={onBack} accessibilityRole="button" accessibilityLabel="Back to messages" style={styles.back}>
          <Ionicons name="chevron-back" size={22} color={theme.text} />
        </Pressable>
        <Avatar uri={person.avatar} name={person.name} />
        <ThemedText style={styles.headName} numberOfLines={1}>{person.name}</ThemedText>
      </View>
      <View style={styles.log}>
        {convo.isLoading ? <ActivityIndicator color={theme.primary} /> : null}
        {convo.data && convo.data.messages.length === 0 ? (
          <ThemedText style={{ color: theme.textMuted }}>Say hi to {person.name.split(/\s+/)[0]}.</ThemedText>
        ) : null}
        {convo.data?.messages.slice(-12).map((m) => (
          <View key={m.id} style={[styles.bubble, m.mine ? { alignSelf: "flex-end", backgroundColor: theme.primary } : { alignSelf: "flex-start", backgroundColor: theme.backgroundSecondary }]}>
            <ThemedText style={{ color: m.mine ? "#fff" : theme.text }}>{m.body}</ThemedText>
          </View>
        ))}
      </View>
      {canSend ? (
        <View style={[styles.form, { borderTopColor: theme.border }]}>
          <TextInput
            value={text}
            onChangeText={setText}
            placeholder="Write a message"
            placeholderTextColor={theme.textMuted}
            maxLength={500}
            accessibilityLabel={`Message to ${person.name}`}
            style={[styles.input, { borderColor: theme.border, color: theme.text }]}
            onSubmitEditing={() => text.trim() && send.mutate(text.trim())}
            returnKeyType="send"
          />
          <Pressable
            onPress={() => text.trim() && send.mutate(text.trim())}
            disabled={send.isPending || !text.trim()}
            accessibilityRole="button"
            accessibilityLabel="Send message"
            style={[styles.sendBtn, { backgroundColor: theme.primary, opacity: send.isPending || !text.trim() ? 0.45 : 1 }]}
          >
            <ThemedText style={styles.sendText}>Send</ThemedText>
          </Pressable>
        </View>
      ) : (
        <ThemedText style={[styles.note, { color: theme.textMuted }]}>You can message people who follow you or whom you follow.</ThemedText>
      )}
      {error ? <ThemedText style={[styles.note, { color: theme.error }]}>{error}</ThemedText> : null}
    </View>
  );
}

export function MessagesCard({ card }: { card: MessagesCardData }) {
  const { theme } = useTheme();
  const { liteMode } = useLiteMode();
  const initial = card.openUserId ? card.threads.find((t) => t.userId === card.openUserId) : null;
  const [open, setOpen] = useState<{ userId: string; name: string; avatar: string | null } | null>(
    initial ? { userId: initial.userId, name: initial.name, avatar: initial.avatar } : null,
  );
  const list = useQuery<{ threads: DmThread[]; unread: number }>({
    queryKey: ["/api/dm/threads"],
    enabled: !open,
    initialData: { threads: card.threads, unread: card.unread },
    staleTime: 5000,
    refetchInterval: litePollMs(10000, liteMode),
    refetchIntervalInBackground: false,
  });

  return (
    <View style={[styles.card, { backgroundColor: theme.backgroundElevated, borderColor: theme.border }]}>
      {open ? (
        <Thread person={open} draft={card.draft && card.openUserId === open.userId ? card.draft : ""} onBack={() => setOpen(null)} />
      ) : list.data.threads.length === 0 ? (
        <ThemedText style={[styles.note, { color: theme.textMuted }]}>No messages yet. When someone follows you, they appear here so you can say hi.</ThemedText>
      ) : (
        list.data.threads.map((t) => (
          <Pressable
            key={t.userId}
            onPress={() => setOpen({ userId: t.userId, name: t.name, avatar: t.avatar })}
            accessibilityRole="button"
            accessibilityLabel={`${t.name}. ${t.newFollower ? "Followed you" : t.lastBody || ""}${t.unread ? `. ${t.unread} unread` : ""}`}
            style={({ pressed }) => [styles.row, { opacity: pressed ? 0.8 : 1 }]}
          >
            <Avatar uri={t.avatar} name={t.name} />
            <View style={styles.rowText}>
              <ThemedText style={styles.rowName} numberOfLines={1}>{t.name}</ThemedText>
              <ThemedText style={[styles.rowSub, { color: theme.textMuted }]} numberOfLines={1}>
                {t.newFollower ? "Followed you · say hi" : `${t.lastFromMe ? "You: " : ""}${t.lastBody || ""}`}
              </ThemedText>
            </View>
            {t.unread > 0 ? (
              <View style={[styles.badge, { backgroundColor: theme.primary }]}>
                <ThemedText style={styles.badgeText}>{t.unread}</ThemedText>
              </View>
            ) : null}
          </Pressable>
        ))
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: BorderRadius.lg, borderWidth: StyleSheet.hairlineWidth, marginTop: Spacing.md, overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center", gap: Spacing.md, minHeight: 56, paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm },
  rowText: { flex: 1, minWidth: 0 },
  rowName: { ...Typography.bodyBold },
  rowSub: { ...Typography.small },
  avatar: { width: 36, height: 36, borderRadius: 18 },
  avatarFallback: { alignItems: "center", justifyContent: "center" },
  avatarLetter: { ...Typography.bodyBold },
  badge: { minWidth: 22, height: 22, borderRadius: 11, paddingHorizontal: 7, alignItems: "center", justifyContent: "center" },
  badgeText: { color: "#fff", fontSize: 12, fontWeight: "800" },
  head: { flexDirection: "row", alignItems: "center", gap: Spacing.sm, paddingHorizontal: Spacing.xs, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { width: 48, height: 48, alignItems: "center", justifyContent: "center" },
  headName: { ...Typography.bodyBold, flex: 1 },
  log: { padding: Spacing.md, gap: Spacing.xs },
  bubble: { maxWidth: "82%", borderRadius: BorderRadius.lg, paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm },
  form: { flexDirection: "row", gap: Spacing.sm, padding: Spacing.sm, borderTopWidth: StyleSheet.hairlineWidth },
  input: { flex: 1, minHeight: 48, borderWidth: 1, borderRadius: 24, paddingHorizontal: Spacing.lg, ...Typography.body },
  sendBtn: { minWidth: 72, minHeight: 48, borderRadius: 24, alignItems: "center", justifyContent: "center", paddingHorizontal: Spacing.md },
  sendText: { color: "#fff", fontWeight: "700" },
  note: { ...Typography.small, padding: Spacing.md },
});
