import React, { useEffect, useState } from "react";
import { View, StyleSheet, Modal, Pressable, ScrollView, Alert, Platform, Image } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Ionicons from "@expo/vector-icons/Ionicons";
import Animated, { FadeIn, FadeOut, SlideInLeft, SlideOutLeft } from "react-native-reanimated";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import AsyncStorage from "@react-native-async-storage/async-storage";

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
  /** Open the live ride screen for the current ride. */
  onOpenRide?: (rideId: string) => void;
  /** Auto-detected readable location shown quietly in the drawer. */
  locationLabel?: string | null;
}

export interface CurrentRide {
  id: string;
  status: string;
  pickupAddress: string;
  dropoffAddress: string;
  stops: Array<{ address: string }>;
  fare: string | null;
  currency: string;
  paymentMethod?: string | null;
  driverName: string | null;
  vehicle: string | null;
  receipt?: {
    currency: string;
    grossAmount: string;
    driverAmount: string;
    driverPercent: number;
    refundAmount: string | null;
  } | null;
}

const CURRENT_RIDE_KEY = "/api/me/current-ride";
const DISMISSED_RIDE_KEY = "travonyDismissedRide";
const LIVE_STATUSES = ["pending", "accepted", "arriving", "in_progress", "started"];
const RIDE_STATUS_LABEL: Record<string, string> = {
  pending: "Finding your driver…",
  accepted: "Driver on the way",
  arriving: "Driver arriving",
  in_progress: "On the road",
  started: "On the road",
  completed: "Trip completed",
  cancelled: "Cancelled",
};

const DESTINATIONS: { key: DrawerDestination["key"]; icon: keyof typeof Ionicons.glyphMap; label: string }[] = [
  { key: "trips", icon: "shield-checkmark-outline", label: "Verified trips" },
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
  onOpenRide,
  locationLabel,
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

  // The rider's current trip: live while it is being arranged or under way,
  // and still shown (with the fare) after the driver completes it.
  const { data: currentData } = useQuery<{ ride: CurrentRide | null }>({
    queryKey: [CURRENT_RIDE_KEY],
    enabled: isAuthenticated && visible,
    staleTime: 0,
    refetchInterval: visible ? 8000 : false,
  });
  const [dismissedRide, setDismissedRide] = useState<string | null>(null);
  useEffect(() => {
    AsyncStorage.getItem(DISMISSED_RIDE_KEY)
      .then((v) => setDismissedRide(v))
      .catch(() => {});
  }, [visible]);
  const currentRide = currentData?.ride ?? null;
  const rideIsLive = !!currentRide && LIVE_STATUSES.includes(currentRide.status);
  const showRide = !!currentRide && (rideIsLive || currentRide.id !== dismissedRide);
  const dismissRide = () => {
    if (!currentRide) return;
    setDismissedRide(currentRide.id);
    AsyncStorage.setItem(DISMISSED_RIDE_KEY, currentRide.id).catch(() => {});
  };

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

              {locationLabel ? (
                <View style={styles.locRow}>
                  <Ionicons name="location-outline" size={14} color={theme.primary} />
                  <ThemedText style={[styles.locText, { color: theme.textMuted }]} numberOfLines={1}>
                    {locationLabel}
                  </ThemedText>
                </View>
              ) : null}

              {isAuthenticated && showRide && currentRide ? (
                <Pressable
                  onPress={() => {
                    if (rideIsLive && onOpenRide) {
                      onClose();
                      onOpenRide(currentRide.id);
                    }
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`${rideIsLive ? "Current ride" : "Last ride"}: ${
                    RIDE_STATUS_LABEL[currentRide.status] || currentRide.status
                  }`}
                  style={[styles.rideCard, { backgroundColor: theme.backgroundDefault, borderColor: theme.border }]}
                >
                  <ThemedText style={[styles.sectionHeader, { color: theme.textMuted, marginTop: 0 }]}>
                    {rideIsLive ? "Current ride" : "Last ride"}
                  </ThemedText>
                  <ThemedText
                    style={[
                      styles.rideStatus,
                      currentRide.status === "completed" ? { color: theme.primary } : null,
                    ]}
                  >
                    {RIDE_STATUS_LABEL[currentRide.status] || currentRide.status}
                  </ThemedText>
                  <ThemedText style={[styles.rideLine, { color: theme.textMuted }]} numberOfLines={2}>
                    To {currentRide.dropoffAddress}
                    {currentRide.stops?.length
                      ? ` · ${currentRide.stops.length} ${currentRide.stops.length === 1 ? "stop" : "stops"}`
                      : ""}
                  </ThemedText>
                  {currentRide.driverName ? (
                    <ThemedText style={[styles.rideLine, { color: theme.textMuted }]} numberOfLines={1}>
                      Driver: {currentRide.driverName}
                      {currentRide.vehicle ? ` · ${currentRide.vehicle}` : ""}
                    </ThemedText>
                  ) : null}
                  {currentRide.fare && (currentRide.status === "completed" || rideIsLive) ? (
                    <ThemedText style={styles.rideFare}>
                      {currentRide.status === "completed" ? "" : "Est. "}
                      {currentRide.currency} {Number(currentRide.fare).toFixed(2)}
                    </ThemedText>
                  ) : null}
                  {currentRide.receipt ? (
                    <View style={{ marginTop: 4 }}>
                      <ThemedText style={[styles.rideLine, { color: theme.primary }]}>
                        Verified Receipt • {currentRide.receipt.driverPercent}% Paid to Driver ({currentRide.receipt.currency} {currentRide.receipt.driverAmount})
                      </ThemedText>
                      {currentRide.receipt.refundAmount ? (
                        <ThemedText style={[styles.rideLine, { color: theme.primary }]}>
                          Route was longer than planned — refunded {currentRide.receipt.currency} {currentRide.receipt.refundAmount}.
                        </ThemedText>
                      ) : null}
                    </View>
                  ) : null}
                  {!rideIsLive ? (
                    <Pressable
                      onPress={dismissRide}
                      accessibilityRole="button"
                      accessibilityLabel="Dismiss"
                      style={[styles.rideDismiss, { borderColor: theme.border }]}
                    >
                      <ThemedText style={styles.rideDismissText}>Dismiss</ThemedText>
                    </Pressable>
                  ) : null}
                </Pressable>
              ) : null}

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
  locRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: Spacing.xs,
    marginBottom: Spacing.sm,
  },
  locText: { ...Typography.small, flex: 1 },
  scroll: { flex: 1 },
  rideCard: { borderWidth: 1, borderRadius: BorderRadius.lg, padding: Spacing.md, marginBottom: Spacing.sm },
  rideStatus: { ...Typography.bodyLargeBold, marginTop: 2 },
  rideLine: { ...Typography.small, marginTop: 2 },
  rideFare: { ...Typography.h3Heavy, marginTop: Spacing.xs },
  rideDismiss: {
    marginTop: Spacing.sm,
    minHeight: 38,
    borderRadius: BorderRadius.full,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  rideDismissText: { ...Typography.labelBold },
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
