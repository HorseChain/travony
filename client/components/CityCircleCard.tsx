/**
 * City Circle card for the rider chat home. Shows the rider's Travony city, how many people are
 * here right now, drivers near them, public live broadcasts, and a few real places to go.
 * Counts only: the server rounds the location to about 1 km and never returns anyone's details.
 */
import React from "react";
import { View, StyleSheet, Pressable } from "react-native";
import Animated, { FadeInDown } from "react-native-reanimated";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useQuery } from "@tanstack/react-query";
import { ThemedText } from "@/components/ThemedText";
import { useTheme } from "@/hooks/useTheme";
import { useLiteMode, litePollMs } from "@/hooks/useLiteMode";
import { Spacing, BorderRadius, Typography } from "@/constants/theme";

export interface CityCircleData {
  city: { name: string; slug: string; status: "open" | "opening" } | null;
  place?: string | null;
  message?: string;
  circle?: {
    hereNow: number;
    driversNear: number;
    live: { name: string; avatar: string | null; postId: string; viewers: number }[];
    riders24h: number | null;
    summary: string;
  };
  places?: { id: string; name: string; type: string; typeLabel: string; distanceKm: number; message: string }[];
  note?: string | null;
}

/** Locations are rounded to 2 decimals (~1 km) so the query key is stable and nothing exact leaves the phone. */
export function useCityCircle(location: { lat: number; lng: number } | null) {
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

export function CityCircleCard({
  data,
  disabled,
  onPlace,
  onLive,
}: {
  data: CityCircleData | undefined;
  disabled?: boolean;
  onPlace: (message: string) => void;
  onLive: () => void;
}) {
  const { theme } = useTheme();
  if (!data) return null;

  if (!data.city) {
    if (!data.message) return null;
    return (
      <Animated.View entering={FadeInDown.duration(260)} style={[styles.card, { borderColor: theme.border }]}>
        <View style={styles.head}>
          <View style={[styles.dot, { backgroundColor: theme.primary }]} />
          <ThemedText style={styles.title}>You are early</ThemedText>
        </View>
        <ThemedText style={[styles.summary, { color: theme.textSecondary }]}>{data.message}</ThemedText>
      </Animated.View>
    );
  }

  const c = data.circle!;
  return (
    <Animated.View entering={FadeInDown.duration(260)} style={[styles.card, { borderColor: theme.border }]}>
      <View style={styles.head}>
        <View style={[styles.dot, { backgroundColor: theme.primary }]} />
        <ThemedText style={styles.title}>{data.city.name} circle</ThemedText>
        <ThemedText style={[styles.here, { color: theme.textMuted }]}>{c.hereNow} here now</ThemedText>
      </View>
      <ThemedText style={[styles.summary, { color: theme.textSecondary }]}>{c.summary}</ThemedText>

      {c.live.slice(0, 2).map((l) => (
        <Pressable
          key={l.postId}
          onPress={onLive}
          accessibilityRole="button"
          accessibilityLabel={`${l.name} is live. Open live broadcasts`}
          style={({ pressed }) => [styles.liveRow, { borderColor: theme.border, opacity: pressed ? 0.8 : 1 }]}
        >
          <Ionicons name="radio-outline" size={18} color={theme.primary} />
          <ThemedText style={styles.liveName} numberOfLines={1}>{l.name}</ThemedText>
          <ThemedText style={[styles.liveMeta, { color: theme.primary }]}>
            {l.viewers ? `Live · ${l.viewers} watching` : "Live · Watch"}
          </ThemedText>
        </Pressable>
      ))}

      {data.places && data.places.length > 0 ? (
        <View style={styles.places}>
          {data.places.map((p) => (
            <Pressable
              key={p.id}
              disabled={disabled}
              onPress={() => onPlace(p.message)}
              accessibilityRole="button"
              accessibilityLabel={`Go to ${p.name}, ${p.distanceKm} kilometres away`}
              style={({ pressed }) => [styles.place, { borderColor: theme.border, opacity: disabled ? 0.4 : pressed ? 0.8 : 1 }]}
            >
              <ThemedText style={styles.placeName} numberOfLines={1}>{p.name}</ThemedText>
              <ThemedText style={[styles.placeMeta, { color: theme.textMuted }]}>
                {p.typeLabel} · {p.distanceKm} km
              </ThemedText>
            </Pressable>
          ))}
        </View>
      ) : null}

      {data.note ? <ThemedText style={[styles.note, { color: theme.textMuted }]}>{data.note}</ThemedText> : null}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  card: { alignSelf: "stretch", marginTop: Spacing.lg, borderWidth: 1, borderRadius: BorderRadius.lg, padding: Spacing.md },
  head: { flexDirection: "row", alignItems: "center", gap: Spacing.sm },
  dot: { width: 8, height: 8, borderRadius: 4 },
  title: { ...Typography.bodyBold, flex: 1 },
  here: { ...Typography.caption },
  summary: { ...Typography.small, marginTop: 4 },
  liveRow: {
    flexDirection: "row", alignItems: "center", gap: Spacing.sm, minHeight: 48, marginTop: Spacing.sm,
    paddingHorizontal: Spacing.md, borderWidth: 1, borderRadius: BorderRadius.md,
  },
  liveName: { ...Typography.small, flex: 1, fontWeight: "600" },
  liveMeta: { ...Typography.captionBold },
  places: { flexDirection: "row", flexWrap: "wrap", gap: Spacing.sm, marginTop: Spacing.sm },
  place: { minHeight: 48, justifyContent: "center", paddingHorizontal: Spacing.md, borderWidth: 1, borderRadius: BorderRadius.lg, maxWidth: "100%" },
  placeName: { ...Typography.small, fontWeight: "600" },
  placeMeta: { ...Typography.caption },
  note: { ...Typography.caption, marginTop: Spacing.sm },
});
