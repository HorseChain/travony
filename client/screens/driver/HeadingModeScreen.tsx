import React, { useEffect, useMemo, useRef, useState } from "react";
import { View, StyleSheet, Pressable, ActivityIndicator, Animated } from "react-native";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Location from "expo-location";

import { ThemedText } from "@/components/ThemedText";
import { ThemedView } from "@/components/ThemedView";
import { KeyboardAwareScrollViewCompat } from "@/components/KeyboardAwareScrollViewCompat";
import RideMap from "@/components/RideMap";
import LiteTripView from "@/components/LiteTripView";
import { useTheme } from "@/hooks/useTheme";
import { useLiteMode, litePollMs } from "@/hooks/useLiteMode";
import { Spacing, BorderRadius } from "@/constants/theme";
import { seatPost, haversineM, mmss, useSeatEnabled, type HeadingStatus, type SeatNode } from "@/lib/seatApi";

const STATUS_KEY = "/api/seat/heading/status";
const LAST_DEST_KEY = "@travony_heading_dest";

export default function HeadingModeScreen() {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { liteMode } = useLiteMode();
  const qc = useQueryClient();
  const enabled = useSeatEnabled();

  const [here, setHere] = useState<{ lat: number; lng: number } | null>(null);
  const [destId, setDestId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const flash = useRef(new Animated.Value(0)).current;

  const { data: status } = useQuery<HeadingStatus>({ queryKey: [STATUS_KEY], enabled, refetchInterval: (q) => litePollMs(q.state.data?.active ? 3000 : 15000, liteMode) });
  const { data: nodes } = useQuery<SeatNode[]>({ queryKey: ["/api/seat/nodes"], enabled });
  const active = status?.active === true;

  // Current position, and (while heading mode is on) a location update every ~5 s.
  useEffect(() => {
    if (!enabled) return;
    let sub: Location.LocationSubscription | null = null;
    let last = 0;
    (async () => {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (!perm.granted) { setError("Location is needed to share your seats."); return; }
      sub = await Location.watchPositionAsync({ accuracy: Location.Accuracy.Balanced, distanceInterval: 15, timeInterval: 4000 }, (p) => {
        setHere({ lat: p.coords.latitude, lng: p.coords.longitude });
        if (!active || Date.now() - last < 4500) return;
        last = Date.now();
        seatPost("/api/seat/heading/location", { lat: p.coords.latitude, lng: p.coords.longitude, headingDeg: p.coords.heading ?? undefined, speedKmh: p.coords.speed != null && p.coords.speed >= 0 ? p.coords.speed * 3.6 : undefined }).catch(() => undefined);
      });
    })();
    return () => { sub?.remove(); };
  }, [enabled, active]);

  useEffect(() => { AsyncStorage.getItem(LAST_DEST_KEY).then((v) => v && setDestId(v)).catch(() => undefined); }, []);

  const choices = useMemo(() => {
    if (!here || !nodes) return [];
    return nodes.map((n) => ({ n, d: haversineM(here, n.coords) })).filter((x) => x.d >= 2000).sort((a, b) => a.d - b.d).slice(0, 6);
  }, [here, nodes]);
  const chosen = choices.find((c) => c.n.node_id === destId)?.n ?? choices[0]?.n ?? null;

  const start = useMutation({
    mutationFn: async () => {
      if (!here || !chosen) throw new Error("Waiting for your location");
      return seatPost("/api/seat/heading/start", { origin: here, destNodeId: chosen.node_id });
    },
    onSuccess: () => { setError(null); if (chosen) AsyncStorage.setItem(LAST_DEST_KEY, chosen.node_id).catch(() => undefined); qc.invalidateQueries({ queryKey: [STATUS_KEY] }); },
    onError: (e: any) => setError(e?.message || "Could not start"),
  });
  const stop = useMutation({
    mutationFn: () => seatPost("/api/seat/heading/stop"),
    onSuccess: () => { setError(null); qc.invalidateQueries({ queryKey: [STATUS_KEY] }); },
    onError: (e: any) => setError(e?.message || "Could not stop"),
  });

  useEffect(() => {
    if (!status?.flash) return;
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(flash, { toValue: 1, duration: 250, useNativeDriver: true }),
      Animated.timing(flash, { toValue: 0, duration: 250, useNativeDriver: true }),
    ]), { iterations: 6 });
    loop.start();
    return () => loop.stop();
  }, [status?.flash?.booking_id, flash]);

  const wrapStyle = { paddingTop: Spacing.lg, paddingBottom: insets.bottom + Spacing["4xl"], paddingHorizontal: Spacing.lg, gap: Spacing.md };

  if (!enabled) {
    return (
      <ThemedView style={styles.fill}>
        <View style={[wrapStyle, { alignItems: "center", paddingTop: Spacing["5xl"] }]}>
          <Ionicons name="car-outline" size={48} color={theme.textSecondary} />
          <ThemedText type="h3">Heading Mode is not switched on yet</ThemedText>
        </View>
      </ThemedView>
    );
  }

  const nextStop = status?.stops?.[0];
  return (
    <ThemedView style={styles.fill}>
      <KeyboardAwareScrollViewCompat contentContainerStyle={wrapStyle}>
        <ThemedText type="h2" accessibilityRole="header">Heading Mode</ThemedText>

        {status && status.licensed === false && !active ? (
          <View style={[styles.card, { backgroundColor: theme.card, borderColor: theme.border }]}>
            <Ionicons name="shield-checkmark-outline" size={24} color={theme.textSecondary} />
            <ThemedText>Seat sharing is for fleet drivers with a verified licence. Ask the Travony team to verify yours, then come back here.</ThemedText>
          </View>
        ) : null}

        {!active ? (
          <>
            <ThemedText style={{ color: theme.textSecondary }}>Turn it on while you drive somewhere you are going anyway. Riders join along your route at safe pickup bays and you add no more than 3 minutes of detour.</ThemedText>
            {!here && !error ? <ActivityIndicator color={theme.primary} /> : null}
            {choices.length ? <ThemedText type="h4">Heading to</ThemedText> : null}
            {choices.map(({ n, d }) => (
              <Pressable key={n.node_id} onPress={() => setDestId(n.node_id)} accessibilityRole="button" accessibilityLabel={`Heading to ${n.name}`}
                style={[styles.dest, { backgroundColor: chosen?.node_id === n.node_id ? theme.backgroundDefault : theme.card, borderColor: chosen?.node_id === n.node_id ? theme.primary : theme.border }]}>
                <Ionicons name="navigate-outline" size={20} color={theme.text} />
                <ThemedText style={{ flex: 1 }}>{n.name}</ThemedText>
                <ThemedText type="small" style={{ color: theme.textSecondary }}>{(d / 1000).toFixed(1)} km</ThemedText>
              </Pressable>
            ))}
            {here && nodes && !choices.length ? <ThemedText style={{ color: theme.textSecondary }}>No known destination bays are 2 km or more from you. Heading Mode currently covers Sharjah and Dubai.</ThemedText> : null}
            <Pressable onPress={() => start.mutate()} disabled={start.isPending || !chosen} accessibilityRole="button" accessibilityLabel="Turn on Heading Mode"
              style={[styles.primary, { backgroundColor: chosen ? theme.primary : theme.border }]}>
              {start.isPending ? <ActivityIndicator color="#fff" /> : <ThemedText style={styles.primaryText}>{chosen ? `Turn on Heading Mode to ${chosen.name}` : "Turn on Heading Mode"}</ThemedText>}
            </Pressable>
          </>
        ) : (
          <>
            <View style={[styles.card, { backgroundColor: theme.card, borderColor: theme.primary }]}>
              <View style={[styles.dot, { backgroundColor: theme.primary }]} />
              <View style={{ flex: 1 }}>
                <ThemedText type="h4">On · heading to {status?.dest_name}</ThemedText>
                <ThemedText type="small" style={{ color: theme.textSecondary }}>
                  Seats free {status?.seats?.free_now}/{status?.seats?.total}{status?.seats?.freeing_soon ? ` · ${status.seats.freeing_soon} freeing soon` : ""} · detour {Math.round((status?.detour?.used_sec ?? 0))}/{status?.detour?.budget_sec} s
                </ThemedText>
              </View>
            </View>
            {status?.route_source === "straight_line" ? <ThemedText type="small" style={{ color: theme.textSecondary }}>Road routing was unavailable, so riders are matched along a straight line to your destination.</ThemedText> : null}

            {liteMode ? (
              <LiteTripView pickupAddress="Your position" dropoffAddress={status?.dest_name} statusTitle={nextStop ? `${nextStop.type === "PICKUP" ? "Pick up" : "Drop off"} at ${nextStop.node_name}` : "Driving your route"} statusSubtitle={nextStop ? `in ${mmss(nextStop.eta_sec)}` : "No riders yet"} height={200} />
            ) : status?.vehicle ? (
              <View style={styles.mapBox}>
                <RideMap
                  height={240}
                  interactive={false}
                  driverLocation={{ lat: status.vehicle.lat, lng: status.vehicle.lng, heading: status.vehicle.heading_deg } as any}
                  driverHeading={status.vehicle.heading_deg}
                  pickupLocation={nextStop?.lat != null ? ({ lat: nextStop.lat, lng: nextStop.lng!, address: nextStop.node_name } as any) : null}
                  routeCoordinates={(status.route ?? []).map(([latitude, longitude]) => ({ latitude, longitude }))}
                  showDriverMarker
                  showUserLocation={false}
                />
                {status.flash ? <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: status.flash.color_hex, opacity: flash }]} /> : null}
              </View>
            ) : null}

            <ThemedText type="h4">Upcoming stops</ThemedText>
            {status?.stops?.length ? status.stops.map((s) => (
              <View key={s.booking_id + s.type} style={[styles.card, { backgroundColor: theme.card, borderColor: theme.border }]}>
                <View style={[styles.swatch, { backgroundColor: s.color_hex }]} accessibilityLabel={`Rider colour ${s.color_hex}`} />
                <View style={{ flex: 1 }}>
                  <ThemedText type="h4">{s.type === "PICKUP" ? "Pick up" : "Drop off"} · {s.node_name}</ThemedText>
                  <ThemedText type="small" style={{ color: theme.textSecondary }}>
                    In {mmss(s.eta_sec)} · {s.seats} seat{s.seats > 1 ? "s" : ""} · seat {s.seat_index}{s.type === "PICKUP" ? ` · wait up to ${s.wait_limit_sec} s` : ""}
                  </ThemedText>
                </View>
              </View>
            )) : <ThemedText style={{ color: theme.textSecondary }}>No riders yet. Keep driving, seats are offered along your route.</ThemedText>}

            <Pressable onPress={() => stop.mutate()} disabled={stop.isPending} accessibilityRole="button" accessibilityLabel="Turn off Heading Mode" style={[styles.secondary, { borderColor: theme.border }]}>
              {stop.isPending ? <ActivityIndicator color={theme.text} /> : <ThemedText style={{ fontWeight: "600" }}>Turn off Heading Mode</ThemedText>}
            </Pressable>
          </>
        )}
        {error ? <ThemedText style={{ color: theme.error }}>{error}</ThemedText> : null}
      </KeyboardAwareScrollViewCompat>
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  card: { flexDirection: "row", alignItems: "center", gap: Spacing.md, padding: Spacing.md, borderRadius: BorderRadius.md, borderWidth: 1 },
  dest: { flexDirection: "row", alignItems: "center", gap: Spacing.md, minHeight: 48, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.sm, borderWidth: 1 },
  mapBox: { borderRadius: BorderRadius.md, overflow: "hidden" },
  dot: { width: 14, height: 14, borderRadius: 7 },
  swatch: { width: 44, height: 44, borderRadius: BorderRadius.sm },
  primary: { minHeight: 52, borderRadius: BorderRadius.md, alignItems: "center", justifyContent: "center", paddingHorizontal: Spacing.lg },
  primaryText: { color: "#fff", fontWeight: "700", textAlign: "center" },
  secondary: { minHeight: 48, borderRadius: BorderRadius.sm, borderWidth: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: Spacing.lg },
});
