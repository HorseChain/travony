/**
 * The rider chat home: one "Book a ride" card plus live cards about the rider's city
 * (messages from followers, open seats in shared cars, who is live, places to go).
 * Everything comes from GET /api/city/circle, which only returns counts and public items
 * and rounds the location to about 1 km. Tapping a card sends the same words to the chat that
 * typing or speaking would, so every card is also reachable by voice.
 */
import React from "react";
import { View, StyleSheet, Pressable, ScrollView } from "react-native";
import Animated, { FadeInDown } from "react-native-reanimated";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useQuery } from "@tanstack/react-query";
import { ThemedText } from "@/components/ThemedText";
import { CW1Pill } from "@/components/cw1/CW1";
import { useTheme } from "@/hooks/useTheme";
import { useLiteMode, litePollMs } from "@/hooks/useLiteMode";
import { Spacing, BorderRadius, Typography } from "@/constants/theme";

export interface ExploreCard {
  id: string;
  kind: "seat" | "live" | "messages" | "place";
  icon: string;
  title: string;
  sub: string;
  badge?: number;
  message?: string;
  action?: "live";
  demo?: boolean;
}

export interface CityCircleData {
  city: { name: string; slug: string; status: "open" | "opening" } | null;
  place?: string | null;
  message?: string;
  circle?: { hereNow: number; driversNear: number; summary: string };
  cards?: ExploreCard[];
  note?: string | null;
}

/** Locations are rounded to 2 decimals (~1 km) so the query key is stable and nothing exact leaves the phone. */
export function useHomeDeck(location: { lat: number; lng: number } | null) {
  const { liteMode } = useLiteMode();
  const lat = location ? Math.round(location.lat * 100) / 100 : null;
  const lng = location ? Math.round(location.lng * 100) / 100 : null;
  return useQuery<CityCircleData>({
    queryKey: [`/api/city/circle?lat=${lat}&lng=${lng}`],
    enabled: lat != null && lng != null,
    staleTime: 10000,
    refetchInterval: litePollMs(20000, liteMode),
    refetchIntervalInBackground: false,
  });
}

export type MomentAct = "airport" | "prayer" | "arrive";

export function HomeDeck({
  data,
  bookSubtitle,
  voiceReady,
  disabled,
  onBook,
  onCard,
  onMoment,
}: {
  data: CityCircleData | undefined;
  bookSubtitle: string;
  voiceReady: boolean;
  disabled?: boolean;
  onBook: () => void;
  onCard: (card: ExploreCard) => void;
  onMoment: (act: MomentAct) => void;
}) {
  const { theme, isDark } = useTheme();
  const cards = data?.cards ?? [];
  const bookBg = isDark ? "#FFFFFF" : "#111111";
  const bookInk = isDark ? "#111111" : "#FFFFFF";

  return (
    <View style={styles.deck}>
      <Pressable
        onPress={onBook}
        accessibilityRole="button"
        accessibilityLabel={`Book a ride. ${bookSubtitle}`}
        style={({ pressed }) => [styles.book, { backgroundColor: bookBg, opacity: pressed ? 0.9 : 1, transform: [{ scale: pressed ? 0.985 : 1 }] }]}
      >
        <View style={[styles.bookIcon, { backgroundColor: bookInk + "22" }]}>
          <Ionicons name="car-outline" size={26} color={bookInk} />
        </View>
        <View style={styles.bookText}>
          <ThemedText style={[styles.bookTitle, { color: bookInk }]}>Book a ride</ThemedText>
          <ThemedText numberOfLines={1} style={[styles.bookSub, { color: bookInk, opacity: 0.72 }]}>{bookSubtitle}</ThemedText>
        </View>
        {voiceReady ? (
          <View style={[styles.bookMic, { backgroundColor: theme.primary }]}>
            <Ionicons name="mic" size={22} color="#fff" />
          </View>
        ) : null}
      </Pressable>

      {data?.city || data?.message ? (
        <View style={styles.head}>
          <View style={[styles.dot, { backgroundColor: theme.primary }]} />
          <ThemedText style={[styles.headText, { color: theme.textSecondary }]} numberOfLines={1}>
            {data.city ? `${data.city.name} near you` : "Travony is not in your city yet. You are early."}
          </ThemedText>
          {data.circle && data.circle.hereNow > 1 ? (
            <ThemedText style={[styles.headNow, { color: theme.textMuted }]}>{data.circle.hereNow} here now</ThemedText>
          ) : null}
        </View>
      ) : null}

      {cards.map((c, i) => {
        const live = c.kind === "live";
        const tint = live ? "#E5484D" : theme.primary;
        return (
          <Animated.View key={c.id} entering={FadeInDown.duration(260).delay(i * 60)}>
            <Pressable
              disabled={disabled && c.kind !== "live"}
              onPress={() => onCard(c)}
              accessibilityRole="button"
              accessibilityLabel={`${c.title}. ${c.sub}`}
              style={({ pressed }) => [
                styles.card,
                { borderColor: theme.border, backgroundColor: theme.backgroundElevated, opacity: disabled && c.kind !== "live" ? 0.5 : pressed ? 0.85 : 1 },
              ]}
            >
              <View style={[styles.cardIcon, { backgroundColor: tint + "22" }]}>
                <Ionicons name={c.icon as any} size={22} color={tint} />
              </View>
              <View style={styles.cardText}>
                <ThemedText style={styles.cardTitle} numberOfLines={1}>{c.title}</ThemedText>
                <ThemedText style={[styles.cardSub, { color: theme.textMuted }]} numberOfLines={2}>{c.sub}</ThemedText>
              </View>
              {c.badge ? (
                <View style={[styles.badge, { backgroundColor: theme.primary }]}>
                  <ThemedText style={styles.badgeText}>{c.badge}</ThemedText>
                </View>
              ) : (
                <Ionicons name="chevron-forward" size={18} color={theme.textMuted} />
              )}
            </Pressable>
          </Animated.View>
        );
      })}

      {cards.length < 2 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.moments}>
          <CW1Pill title="Airport run" disabled={disabled} onPress={() => onMoment("airport")} />
          <CW1Pill title="Prayer ride" disabled={disabled} onPress={() => onMoment("prayer")} />
          <CW1Pill title="Arrive on time" disabled={disabled} onPress={() => onMoment("arrive")} />
        </ScrollView>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  deck: { alignSelf: "stretch", marginTop: Spacing.lg, gap: Spacing.sm },
  book: { flexDirection: "row", alignItems: "center", gap: Spacing.md, minHeight: 72, padding: Spacing.md, borderRadius: 20 },
  bookIcon: { width: 44, height: 44, borderRadius: 14, alignItems: "center", justifyContent: "center" },
  bookText: { flex: 1, minWidth: 0 },
  bookTitle: { ...Typography.bodyBold, fontSize: 17 },
  bookSub: { ...Typography.small },
  bookMic: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" },
  head: { flexDirection: "row", alignItems: "center", gap: Spacing.sm, marginTop: Spacing.xs, paddingHorizontal: Spacing.xs },
  dot: { width: 8, height: 8, borderRadius: 4 },
  headText: { ...Typography.captionBold, flex: 1 },
  headNow: { ...Typography.caption },
  card: { flexDirection: "row", alignItems: "center", gap: Spacing.md, minHeight: 60, paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm, borderRadius: BorderRadius.lg, borderWidth: 1 },
  cardIcon: { width: 40, height: 40, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  cardText: { flex: 1, minWidth: 0 },
  cardTitle: { ...Typography.bodyBold },
  cardSub: { ...Typography.small },
  badge: { minWidth: 22, height: 22, borderRadius: 11, paddingHorizontal: 7, alignItems: "center", justifyContent: "center" },
  badgeText: { color: "#fff", fontSize: 12, fontWeight: "800" },
  moments: { gap: Spacing.sm, paddingVertical: 2 },
});
