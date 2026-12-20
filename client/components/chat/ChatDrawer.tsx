import React, { useEffect, useState } from "react";
import { View, StyleSheet, Modal, Pressable, ScrollView, Alert, Platform, Image } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Ionicons from "@expo/vector-icons/Ionicons";
import Animated, { FadeIn, FadeOut, SlideInLeft, SlideOutLeft } from "react-native-reanimated";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { ThemedText } from "@/components/ThemedText";
import { useTheme } from "@/hooks/useTheme";
import { useAuth } from "@/hooks/useAuth";
import { apiRequest } from "@/lib/query-client";
import { Spacing, BorderRadius, Typography } from "@/constants/theme";

export interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: string;
}

export interface DrawerDestination {
  key: "trips" | "wallet" | "live" | "rewards" | "profile" | "help";
}

interface ChatDrawerProps {
  visible: boolean;
  onClose: () => void;
  activeConversationId: string | null;
  onNewChat: () => void;
  onOpenConversation: (id: string) => void;
  onNavigate: (key: DrawerDestination["key"]) => void;
  onSignIn: () => void;
}

const DESTINATIONS: { key: DrawerDestination["key"]; icon: keyof typeof Ionicons.glyphMap; label: string }[] = [
  { key: "trips", icon: "time-outline", label: "My trips" },
  { key: "wallet", icon: "wallet-outline", label: "Wallet" },
  { key: "live", icon: "radio-outline", label: "Live & Network" },
  { key: "rewards", icon: "gift-outline", label: "Rewards" },
  { key: "profile", icon: "person-circle-outline", label: "Profile & settings" },
  { key: "help", icon: "help-buoy-outline", label: "Help" },
];

export const CONVERSATIONS_KEY = "/api/assistant/conversations";

export default function ChatDrawer({
  visible,
  onClose,
  activeConversationId,
  onNewChat,
  onOpenConversation,
  onNavigate,
  onSignIn,
}: ChatDrawerProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { user, isAuthenticated } = useAuth();
  const queryClient = useQueryClient();

  // Keep the Modal mounted just long enough to play the slide-out animation.
  const [mounted, setMounted] = useState(visible);
  useEffect(() => {
    if (visible) {
      setMounted(true);
      return;
    }
    const t = setTimeout(() => setMounted(false), 220);
    return () => clearTimeout(t);
  }, [visible]);

  const { data } = useQuery<{ conversations: ConversationSummary[] }>({
    queryKey: [CONVERSATIONS_KEY],
    enabled: isAuthenticated && visible,
    staleTime: 0,
  });
  const conversations = data?.conversations ?? [];

  const confirmDelete = (c: ConversationSummary) => {
    const doDelete = async () => {
      try {
        await apiRequest(`/api/assistant/conversations/${c.id}`, { method: "DELETE" });
        queryClient.invalidateQueries({ queryKey: [CONVERSATIONS_KEY] });
        if (c.id === activeConversationId) onNewChat();
      } catch (err: any) {
        const msg = err?.message || "Couldn't delete that chat. Please try again.";
        if (Platform.OS === "web") window.alert(msg);
        else Alert.alert("Couldn't delete chat", msg);
      }
    };
    if (Platform.OS === "web") {
      if (window.confirm(`Delete "${c.title}"?`)) doDelete();
      return;
    }
    Alert.alert("Delete this chat?", c.title, [
      { text: "Cancel", style: "cancel" },
      { text: "Delete", style: "destructive", onPress: doDelete },
    ]);
  };

  if (!mounted) return null;

  const initial = (user?.name || "T").trim().charAt(0).toUpperCase();

  return (
    <Modal visible transparent animationType="none" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.overlay}>
        {visible ? (
          <>
            <Animated.View
              entering={FadeIn.duration(180)}
              exiting={FadeOut.duration(160)}
              style={StyleSheet.absoluteFillObject}
            >
              <Pressable
                style={styles.backdrop}
                onPress={onClose}
                accessibilityRole="button"
                accessibilityLabel="Close menu"
              />
            </Animated.View>
            <Animated.View
              entering={SlideInLeft.duration(240)}
              exiting={SlideOutLeft.duration(200)}
              style={[
                styles.panel,
                {
                  backgroundColor: theme.backgroundElevated,
                  paddingTop: insets.top + Spacing.lg,
                  paddingBottom: insets.bottom + Spacing.md,
                },
              ]}
            >
              <View style={styles.brandRow}>
                <View style={[styles.brandDot, { backgroundColor: theme.primary }]} />
                <ThemedText style={styles.brandText}>Travony</ThemedText>
              </View>

              <Pressable
                onPress={() => {
                  onClose();
                  onNewChat();
                }}
                accessibilityRole="button"
                accessibilityLabel="Start a new chat"
                style={({ pressed }) => [
                  styles.newChat,
                  { backgroundColor: theme.primary, opacity: pressed ? 0.85 : 1 },
                ]}
              >
                <Ionicons name="add" size={20} color={theme.textOnPrimary} />
                <ThemedText style={[styles.newChatText, { color: theme.textOnPrimary }]}>New chat</ThemedText>
              </Pressable>

              <ScrollView style={styles.scroll} showsVerticalScrollIndicator={false}>
                {isAuthenticated ? (
                  <>
                    <ThemedText style={[styles.sectionHeader, { color: theme.textMuted }]}>Recent</ThemedText>
                    {conversations.length === 0 ? (
                      <ThemedText style={[styles.emptyText, { color: theme.textMuted }]}>
                        Your chats will show up here.
                      </ThemedText>
                    ) : (
                      conversations.map((c) => {
                        const active = c.id === activeConversationId;
                        return (
                          <Pressable
                            key={c.id}
                            onPress={() => {
                              onClose();
                              onOpenConversation(c.id);
                            }}
                            onLongPress={() => confirmDelete(c)}
                            accessibilityRole="button"
                            accessibilityLabel={`Open chat: ${c.title}`}
                            accessibilityHint="Long press to delete"
                            style={({ pressed }) => [
                              styles.convRow,
                              {
                                backgroundColor: active ? theme.primary + "18" : "transparent",
                                opacity: pressed ? 0.7 : 1,
                              },
                            ]}
                          >
                            <ThemedText style={styles.convTitle} numberOfLines={1}>
                              {c.title}
                            </ThemedText>
                            {Platform.OS === "web" ? (
                              <Pressable
                                onPress={() => confirmDelete(c)}
                                hitSlop={8}
                                accessibilityLabel={`Delete chat: ${c.title}`}
                              >
                                <Ionicons name="trash-outline" size={16} color={theme.textMuted} />
                              </Pressable>
                            ) : null}
                          </Pressable>
                        );
                      })
                    )}
                  </>
                ) : null}

                <View style={[styles.divider, { backgroundColor: theme.border }]} />

                {DESTINATIONS.map((d) => (
                  <Pressable
                    key={d.key}
                    onPress={() => {
                      onClose();
                      onNavigate(d.key);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={d.label}
                    style={({ pressed }) => [styles.navRow, { opacity: pressed ? 0.7 : 1 }]}
                  >
                    <Ionicons name={d.icon} size={22} color={theme.text} />
                    <ThemedText style={styles.navLabel}>{d.label}</ThemedText>
                  </Pressable>
                ))}
              </ScrollView>

              <View style={[styles.footer, { borderTopColor: theme.border }]}>
                {isAuthenticated ? (
                  <Pressable
                    onPress={() => {
                      onClose();
                      onNavigate("profile");
                    }}
                    style={styles.footerRow}
                    accessibilityRole="button"
                    accessibilityLabel="Open your profile"
                  >
                    {user?.avatar ? (
                      <Image source={{ uri: user.avatar }} style={styles.avatar} />
                    ) : (
                      <View style={[styles.avatar, { backgroundColor: theme.primary + "22" }]}>
                        <ThemedText style={[styles.avatarText, { color: theme.primary }]}>{initial}</ThemedText>
                      </View>
                    )}
                    <ThemedText style={styles.footerName} numberOfLines={1}>
                      {user?.name || "Your profile"}
                    </ThemedText>
                  </Pressable>
                ) : (
                  <Pressable
                    onPress={() => {
                      onClose();
                      onSignIn();
                    }}
                    style={({ pressed }) => [
                      styles.signIn,
                      { borderColor: theme.border, opacity: pressed ? 0.8 : 1 },
                    ]}
                    accessibilityRole="button"
                  >
                    <ThemedText style={styles.signInText}>Sign in or sign up</ThemedText>
                  </Pressable>
                )}
              </View>
            </Animated.View>
          </>
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, flexDirection: "row" },
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.45)" },
  panel: {
    width: "84%",
    maxWidth: 340,
    height: "100%",
    paddingHorizontal: Spacing.lg,
  },
  brandRow: { flexDirection: "row", alignItems: "center", gap: Spacing.sm, marginBottom: Spacing.lg },
  brandDot: { width: 10, height: 10, borderRadius: 5 },
  brandText: { ...Typography.h3Heavy, letterSpacing: -0.4 },
  newChat: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    minHeight: 48,
    borderRadius: BorderRadius.full,
    marginBottom: Spacing.md,
  },
  newChatText: { ...Typography.labelBold },
  scroll: { flex: 1 },
  sectionHeader: {
    ...Typography.small,
    textTransform: "uppercase",
    letterSpacing: 0.6,
    marginTop: Spacing.md,
    marginBottom: Spacing.xs,
  },
  emptyText: { ...Typography.small, paddingVertical: Spacing.sm },
  convRow: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 44,
    paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.md,
    gap: Spacing.sm,
  },
  convTitle: { ...Typography.body, flex: 1 },
  divider: { height: StyleSheet.hairlineWidth, marginVertical: Spacing.md },
  navRow: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 48,
    gap: Spacing.md,
    paddingHorizontal: Spacing.md,
  },
  navLabel: { ...Typography.body },
  footer: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: Spacing.md },
  footerRow: { flexDirection: "row", alignItems: "center", gap: Spacing.md, minHeight: 48 },
  avatar: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center" },
  avatarText: { ...Typography.labelBold },
  footerName: { ...Typography.bodyLargeBold, flex: 1 },
  signIn: {
    minHeight: 48,
    borderRadius: BorderRadius.full,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  signInText: { ...Typography.labelBold },
});
