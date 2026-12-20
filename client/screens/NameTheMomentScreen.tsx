/**
 * Name the Moment — T Ride's version of the noderoad.net planner.
 *
 * The rider names the moment they must be at the door (flight, lecture, hotel,
 * mall, prayer). The server works back to a pickup time and returns ONE locked
 * fare. Nothing is calculated on the phone: times, fare and currency all come
 * from POST /api/moment/plan, and booking re-plans on the server and rejects a
 * fare that does not match what was shown.
 *
 * Forward-to-ride: pasted flight / hotel / calendar text only fills the form.
 * The rider must check the details and tick the confirmation box. The fare is
 * never read from pasted text.
 *
 * Traffic is a time-of-day estimate, not a live feed, and the screen says so.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  View,
  StyleSheet,
  Pressable,
  TextInput,
  ActivityIndicator,
  ScrollView,
  Alert,
  Platform,
} from "react-native";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useNavigation } from "@react-navigation/native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as Location from "expo-location";

import { ThemedText } from "@/components/ThemedText";
import { ThemedView } from "@/components/ThemedView";
import { KeyboardAwareScrollViewCompat } from "@/components/KeyboardAwareScrollViewCompat";
import { useTheme } from "@/hooks/useTheme";
import { useTabBarInset } from "@/hooks/useTabBarInset";
import { useAuthGate } from "@/hooks/useAuthGate";
import { Typography, Spacing, BorderRadius, Colors } from "@/constants/theme";
import { apiRequest, ApiError, getErrorMessage } from "@/lib/query-client";

type Kind = "flight" | "lecture" | "hotel" | "mall" | "prayer";

const KINDS: { kind: Kind; label: string; icon: string; hint: string }[] = [
  { kind: "flight", label: "Flight", icon: "airplane-outline", hint: "Flight departure time" },
  { kind: "lecture", label: "Lecture", icon: "school-outline", hint: "When the lecture starts" },
  { kind: "hotel", label: "Hotel", icon: "bed-outline", hint: "When you must arrive" },
  { kind: "mall", label: "Mall", icon: "bag-handle-outline", hint: "When you must arrive" },
  { kind: "prayer", label: "Prayer", icon: "moon-outline", hint: "Prayer time (adhan). We add wudu time." },
];

interface Point { lat: number; lng: number; address: string }
interface Airport { code: string; name: string; minutes: number }
interface MomentStatus { schedulingEnabled: boolean; airports: Airport[] }
interface Plan {
  kind: Kind;
  momentAt: string;
  doorAt: string;
  pickupAt: string;
  dispatchAt: string;
  dest: Point;
  pickup: Point;
  distanceKm: number;
  fare: number;
  currency: string;
  fareNote: string;
  explain: string[];
  trafficNote: string;
}
interface Draft {
  kind: Kind | null;
  destinationText: string | null;
  airportCode: string | null;
  localDate: string | null;
  localTime: string | null;
  momentAtUtc: string | null;
  notes: string[];
}

const pad = (n: number) => String(n).padStart(2, "0");
const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function dayOptions(): { key: string; label: string; date: Date }[] {
  const out: { key: string; label: string; date: Date }[] = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + i);
    const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const label = i === 0 ? "Today" : i === 1 ? "Tomorrow" : d.toLocaleDateString([], { weekday: "short", day: "numeric" });
    out.push({ key, label, date: d });
  }
  return out;
}

function parseTime(text: string): { hh: number; mm: number } | null {
  const m = text.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hh = +m[1];
  const mm = +m[2];
  if (hh > 23 || mm > 59) return null;
  return { hh, mm };
}

export default function NameTheMomentScreen() {
  const { theme } = useTheme();
  const tabBarInset = useTabBarInset();
  const navigation = useNavigation<any>();
  const queryClient = useQueryClient();
  const { requireAuth } = useAuthGate();

  const days = useMemo(dayOptions, []);
  const [kind, setKind] = useState<Kind>("hotel");
  const [airport, setAirport] = useState<string | null>(null);
  const [dayKey, setDayKey] = useState(days[0].key);
  const [timeText, setTimeText] = useState("");
  const [destQuery, setDestQuery] = useState("");
  const [dest, setDest] = useState<Point | null>(null);
  const [suggestions, setSuggestions] = useState<Point[]>([]);
  const [pickup, setPickup] = useState<Point | null>(null);
  const [locating, setLocating] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [booking, setBooking] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [booked, setBooked] = useState<Plan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pasteText, setPasteText] = useState("");
  const [parsing, setParsing] = useState(false);
  const [checkNote, setCheckNote] = useState<string | null>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { data: status } = useQuery<MomentStatus>({ queryKey: ["/api/moment/status"] });
  const off = status ? !status.schedulingEnabled : false;

  const resetPlan = useCallback(() => {
    setPlan(null);
    setConfirmed(false);
  }, []);

  const useMyLocation = useCallback(async () => {
    setLocating(true);
    try {
      const { status: perm } = await Location.requestForegroundPermissionsAsync();
      if (perm !== "granted") {
        Alert.alert("Location needed", "Allow location access so we know where to pick you up.");
        return;
      }
      const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
      let address = "My location";
      try {
        const r = (await Location.reverseGeocodeAsync(pos.coords))[0];
        if (r) address = [r.name || r.street, r.city].filter(Boolean).join(", ") || address;
      } catch {}
      setPickup({ lat: pos.coords.latitude, lng: pos.coords.longitude, address });
      resetPlan();
    } catch {
      Alert.alert("Location error", "We couldn't get your location. Please try again.");
    } finally {
      setLocating(false);
    }
  }, [resetPlan]);

  useEffect(() => {
    useMyLocation();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Destination autocomplete (same place search the web planner uses).
  const searchPlaces = useCallback(
    (q: string) => {
      setDestQuery(q);
      setDest(null);
      resetPlan();
      if (searchTimer.current) clearTimeout(searchTimer.current);
      if (q.trim().length < 3) {
        setSuggestions([]);
        return;
      }
      searchTimer.current = setTimeout(async () => {
        try {
          const near = pickup ? `&lat=${pickup.lat}&lng=${pickup.lng}` : "";
          const list = await apiRequest(`/api/ridelink/places?q=${encodeURIComponent(q.trim())}${near}`);
          setSuggestions(Array.isArray(list) ? list : []);
        } catch {
          setSuggestions([]);
        }
      }, 350);
    },
    [pickup, resetPlan],
  );

  const momentIso = useCallback((): string | null => {
    const t = parseTime(timeText);
    if (!t) return null;
    const day = days.find((d) => d.key === dayKey);
    if (!day) return null;
    const d = new Date(day.date);
    d.setHours(t.hh, t.mm, 0, 0);
    return d.toISOString();
  }, [timeText, dayKey, days]);

  const body = useCallback(
    () => ({
      kind,
      momentAt: momentIso(),
      airportCode: kind === "flight" ? airport : null,
      pickup,
      dest: kind === "flight" ? null : dest,
      tzOffsetMinutes: -new Date().getTimezoneOffset(),
    }),
    [kind, momentIso, airport, pickup, dest],
  );

  const doPlan = useCallback(async () => {
    setError(null);
    if (!parseTime(timeText)) return setError("Enter the time as HH:MM, for example 19:30.");
    if (!pickup) return setError("Set your pickup location first.");
    if (kind === "flight" ? !airport : !dest) {
      return setError(kind === "flight" ? "Choose your departure airport." : "Pick the place from the list so we have its exact location.");
    }
    setPlanning(true);
    try {
      setPlan(await apiRequest("/api/moment/plan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body()) }));
      setConfirmed(false);
    } catch (e) {
      setError(getErrorMessage(e));
    } finally {
      setPlanning(false);
    }
  }, [timeText, pickup, kind, airport, dest, body]);

  const doBook = useCallback(async () => {
    if (!plan) return;
    if (!requireAuth()) return;
    if (!confirmed) return setError("Tick the box to confirm the details are correct.");
    setError(null);
    setBooking(true);
    try {
      await apiRequest("/api/moment/book", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body(), quotedFare: plan.fare }),
      });
      queryClient.invalidateQueries({ queryKey: ["/api/scheduled-arrivals"] });
      setBooked(plan);
    } catch (e: any) {
      if (e instanceof ApiError && e.statusCode === 409) {
        // The fare moved. Show the new one and make the rider confirm again.
        try {
          setPlan(await apiRequest("/api/moment/plan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body()) }));
        } catch {}
        setConfirmed(false);
        setError("The fare changed. Check the new fare and confirm again.");
      } else {
        setError(getErrorMessage(e));
      }
    } finally {
      setBooking(false);
    }
  }, [plan, requireAuth, confirmed, body, queryClient]);

  // Forward-to-ride: fills the form only. The rider still checks and confirms.
  const doParse = useCallback(async () => {
    setError(null);
    if (pasteText.trim().length < 6) return setError("Paste the confirmation or invite text first.");
    setParsing(true);
    try {
      const res = await apiRequest("/api/moment/parse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: pasteText, tzOffsetMinutes: -new Date().getTimezoneOffset() }),
      });
      const d: Draft = res.draft;
      resetPlan();
      if (d.kind) setKind(d.kind);
      if (d.airportCode && status?.airports.some((a) => a.code === d.airportCode)) setAirport(d.airportCode);
      let date = d.localDate;
      let time = d.localTime;
      if (d.momentAtUtc) {
        const l = new Date(d.momentAtUtc);
        date = `${l.getFullYear()}-${pad(l.getMonth() + 1)}-${pad(l.getDate())}`;
        time = `${pad(l.getHours())}:${pad(l.getMinutes())}`;
      }
      if (date && days.some((x) => x.key === date)) setDayKey(date);
      if (time) setTimeText(time);
      if (d.destinationText && d.kind !== "flight") searchPlaces(d.destinationText);
      setCheckNote(`Check these details before you continue. ${(d.notes || []).join(" ")} Nothing is booked until you confirm.`);
    } catch (e) {
      setError(getErrorMessage(e));
    } finally {
      setParsing(false);
    }
  }, [pasteText, status, days, resetPlan, searchPlaces]);

  const kindCfg = KINDS.find((k) => k.kind === kind)!;
  const green = Colors.travonyGreen;
  const inputStyle = [styles.input, { color: theme.text, borderColor: theme.border, backgroundColor: theme.backgroundDefault }];
  const chip = (active: boolean) => [
    styles.chip,
    { backgroundColor: active ? green : theme.backgroundElevated, borderColor: active ? green : theme.border },
  ];
  const chipText = (active: boolean) => [styles.chipText, { color: active ? Colors.light.textOnPrimary : theme.text }];

  if (booked) {
    return (
      <ThemedView style={[styles.container, styles.center]}>
        <Ionicons name="checkmark-circle" size={64} color={green} />
        <ThemedText style={styles.doneTitle}>Booked</ThemedText>
        <ThemedText style={[styles.doneText, { color: theme.textSecondary }]}>
          Fare locked at {booked.currency} {booked.fare.toFixed(2)}. A driver is sent at {fmtTime(booked.dispatchAt)} for a{" "}
          {fmtTime(booked.pickupAt)} pickup, so you are at the door by {fmtTime(booked.doorAt)}. You pay the driver in cash.
        </ThemedText>
        <Pressable style={[styles.primary, { alignSelf: "stretch" }]} onPress={() => navigation.goBack()}>
          <ThemedText style={styles.primaryText}>Done</ThemedText>
        </Pressable>
      </ThemedView>
    );
  }

  return (
    <ThemedView style={styles.container}>
      <KeyboardAwareScrollViewCompat
        contentContainerStyle={{ padding: Spacing.lg, paddingBottom: tabBarInset + Spacing.xl }}
        scrollIndicatorInsets={{ bottom: tabBarInset }}
        keyboardShouldPersistTaps="handled"
      >
        <ThemedText style={styles.title}>Name the moment</ThemedText>
        <ThemedText style={[styles.sub, { color: theme.textMuted }]}>
          Tell us when you must be there. We plan the pickup backwards, price it once and lock the fare before a driver is sent.
        </ThemedText>

        {off ? (
          <View style={[styles.banner, { borderColor: "#ffcf70", backgroundColor: "#ffcf7018" }]}>
            <ThemedText style={[styles.bannerText, { color: theme.text }]}>
              Scheduled arrivals are not switched on yet, so planning is unavailable right now.
            </ThemedText>
          </View>
        ) : null}

        {checkNote ? (
          <View style={[styles.banner, { borderColor: "#ffcf70", backgroundColor: "#ffcf7018" }]}>
            <ThemedText style={[styles.bannerText, { color: theme.text }]}>{checkNote}</ThemedText>
          </View>
        ) : null}

        <ThemedText style={styles.label}>What is the moment?</ThemedText>
        <View style={styles.row}>
          {KINDS.map((k) => (
            <Pressable
              key={k.kind}
              style={chip(kind === k.kind)}
              onPress={() => {
                setKind(k.kind);
                resetPlan();
              }}
              accessibilityRole="button"
              accessibilityLabel={k.label}
            >
              <Ionicons name={k.icon as any} size={14} color={kind === k.kind ? Colors.light.textOnPrimary : theme.textMuted} />
              <ThemedText style={chipText(kind === k.kind)}>{k.label}</ThemedText>
            </Pressable>
          ))}
        </View>

        {kind === "flight" ? (
          <>
            <ThemedText style={styles.label}>Departure airport</ThemedText>
            <View style={styles.row}>
              {(status?.airports || []).map((a) => (
                <Pressable
                  key={a.code}
                  style={chip(airport === a.code)}
                  onPress={() => {
                    setAirport(a.code);
                    resetPlan();
                  }}
                >
                  <ThemedText style={chipText(airport === a.code)}>{a.code}</ThemedText>
                </Pressable>
              ))}
            </View>
            {airport ? (
              <ThemedText style={[styles.hint, { color: theme.textMuted }]}>
                {status?.airports.find((a) => a.code === airport)?.name}. Typical advice: be at the terminal{" "}
                {Math.round((status?.airports.find((a) => a.code === airport)?.minutes || 180) / 60 * 10) / 10}h before departure. Check your airline.
              </ThemedText>
            ) : null}
          </>
        ) : (
          <>
            <ThemedText style={styles.label}>Where must you be?</ThemedText>
            <TextInput
              style={inputStyle}
              placeholder="Hotel, mall, campus or mosque"
              placeholderTextColor={theme.textMuted}
              value={destQuery}
              onChangeText={searchPlaces}
              autoCorrect={false}
            />
            {dest ? (
              <ThemedText style={[styles.hint, { color: green }]} numberOfLines={2}>Selected: {dest.address}</ThemedText>
            ) : (
              suggestions.map((s, i) => (
                <Pressable
                  key={`${s.lat}-${s.lng}-${i}`}
                  style={[styles.suggestion, { borderColor: theme.border }]}
                  onPress={() => {
                    setDest(s);
                    setDestQuery(s.address.split(",")[0]);
                    setSuggestions([]);
                    resetPlan();
                  }}
                >
                  <Ionicons name="location-outline" size={16} color={theme.textMuted} />
                  <ThemedText style={styles.suggestionText} numberOfLines={2}>{s.address}</ThemedText>
                </Pressable>
              ))
            )}
          </>
        )}

        <ThemedText style={styles.label}>{kindCfg.hint}</ThemedText>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.dayRow}>
          {days.map((d) => (
            <Pressable
              key={d.key}
              style={chip(dayKey === d.key)}
              onPress={() => {
                setDayKey(d.key);
                resetPlan();
              }}
            >
              <ThemedText style={chipText(dayKey === d.key)}>{d.label}</ThemedText>
            </Pressable>
          ))}
        </ScrollView>
        <TextInput
          style={[inputStyle, { marginTop: Spacing.sm }]}
          placeholder="Time, 24h, e.g. 19:30"
          placeholderTextColor={theme.textMuted}
          value={timeText}
          onChangeText={(t) => {
            setTimeText(t);
            resetPlan();
          }}
          keyboardType={Platform.OS === "web" ? undefined : "numbers-and-punctuation"}
          maxLength={5}
        />

        <ThemedText style={styles.label}>Pickup</ThemedText>
        <Pressable
          style={[styles.pickupRow, { borderColor: pickup ? green : theme.border }]}
          onPress={useMyLocation}
          disabled={locating}
        >
          {locating ? <ActivityIndicator size="small" color={green} /> : <Ionicons name="navigate-outline" size={18} color={pickup ? green : theme.textMuted} />}
          <ThemedText style={{ flex: 1, color: pickup ? theme.text : theme.textMuted }} numberOfLines={1}>
            {pickup ? pickup.address : "Use my current location"}
          </ThemedText>
        </Pressable>

        <Pressable
          style={[styles.primary, { opacity: planning || off ? 0.5 : 1, marginTop: Spacing.lg }]}
          onPress={doPlan}
          disabled={planning || off}
        >
          {planning ? <ActivityIndicator size="small" color={Colors.light.textOnPrimary} /> : <ThemedText style={styles.primaryText}>Plan my pickup</ThemedText>}
        </Pressable>

        {error ? (
          <View style={[styles.banner, { borderColor: Colors.light.error, backgroundColor: `${Colors.light.error}18` }]}>
            <ThemedText style={[styles.bannerText, { color: theme.text }]}>{error}</ThemedText>
          </View>
        ) : null}

        {plan ? (
          <View style={[styles.planCard, { backgroundColor: theme.backgroundElevated, borderColor: theme.border }]}>
            {(
              [
                ["Driver moves", plan.dispatchAt, false],
                ["Pickup", plan.pickupAt, false],
                ["At the door", plan.doorAt, true],
                ["Your moment", plan.momentAt, false],
              ] as [string, string, boolean][]
            ).map(([label, iso, hi], i, arr) => (
              <View key={label} style={styles.tlRow}>
                <View style={styles.tlRail}>
                  <View style={[styles.tlDot, { backgroundColor: hi ? green : theme.border, borderColor: green }]} />
                  {i < arr.length - 1 ? <View style={[styles.tlLine, { backgroundColor: green }]} /> : null}
                </View>
                <ThemedText style={[styles.tlLabel, { color: theme.textSecondary }]}>{label}</ThemedText>
                <ThemedText style={[styles.tlTime, hi ? { color: green } : null]}>{fmtTime(iso)}</ThemedText>
              </View>
            ))}

            <View style={[styles.fareBox, { borderColor: `${green}70`, backgroundColor: `${green}14` }]}>
              <ThemedText style={[styles.fareAmt, { color: green }]}>{plan.currency} {plan.fare.toFixed(2)}</ThemedText>
              <ThemedText style={[styles.fareNote, { color: theme.textMuted }]}>{plan.fareNote}</ThemedText>
            </View>

            {[...plan.explain, plan.trafficNote, `Drive from ${plan.pickup.address.split(",")[0]} to ${plan.dest.address.split(",")[0]}: ${plan.distanceKm} km.`].map((t) => (
              <ThemedText key={t} style={[styles.explain, { color: theme.textMuted }]}>· {t}</ThemedText>
            ))}

            <Pressable style={styles.confirmRow} onPress={() => setConfirmed((c) => !c)} accessibilityRole="checkbox" accessibilityState={{ checked: confirmed }}>
              <Ionicons name={confirmed ? "checkbox" : "square-outline"} size={22} color={confirmed ? green : theme.textMuted} />
              <ThemedText style={[styles.confirmText, { color: theme.text }]}>
                These details are correct. I understand the fare is locked at the amount shown and I pay the driver in cash.
              </ThemedText>
            </Pressable>

            <Pressable
              style={[styles.primary, { opacity: booking || !confirmed ? 0.5 : 1 }]}
              onPress={doBook}
              disabled={booking || !confirmed}
            >
              {booking ? <ActivityIndicator size="small" color={Colors.light.textOnPrimary} /> : <ThemedText style={styles.primaryText}>Lock fare and book</ThemedText>}
            </Pressable>
          </View>
        ) : null}

        <View style={[styles.forward, { backgroundColor: theme.backgroundElevated, borderColor: theme.border }]}>
          <ThemedText style={styles.forwardTitle}>Forward to ride</ThemedText>
          <ThemedText style={[styles.hint, { color: theme.textMuted }]}>
            Paste a flight confirmation, hotel booking or calendar invite. We read the details into the form above. You check them and confirm. The fare is never taken from what you paste.
          </ThemedText>
          <TextInput
            style={[inputStyle, { height: 110, paddingTop: Spacing.sm, textAlignVertical: "top" }]}
            placeholder="Paste the confirmation here"
            placeholderTextColor={theme.textMuted}
            value={pasteText}
            onChangeText={setPasteText}
            multiline
          />
          <Pressable style={[styles.secondary, { borderColor: theme.border, opacity: parsing ? 0.5 : 1 }]} onPress={doParse} disabled={parsing}>
            {parsing ? <ActivityIndicator size="small" color={green} /> : <ThemedText style={{ color: theme.text }}>Read it into the form</ThemedText>}
          </Pressable>
        </View>
      </KeyboardAwareScrollViewCompat>
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  center: { alignItems: "center", justifyContent: "center", padding: Spacing.xl, gap: Spacing.md },
  title: { ...Typography.h2, marginBottom: Spacing.xs },
  sub: { ...Typography.small, marginBottom: Spacing.lg },
  label: { ...Typography.smallBold, marginTop: Spacing.lg, marginBottom: Spacing.sm },
  hint: { ...Typography.small, marginTop: Spacing.xs },
  row: { flexDirection: "row", flexWrap: "wrap", gap: Spacing.sm },
  dayRow: { gap: Spacing.sm },
  chip: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm, borderRadius: BorderRadius.full, borderWidth: 1 },
  chipText: { ...Typography.smallBold },
  input: { height: Spacing.inputHeight, borderWidth: 1, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, ...Typography.body },
  suggestion: { flexDirection: "row", alignItems: "center", gap: Spacing.sm, paddingVertical: Spacing.sm, borderBottomWidth: StyleSheet.hairlineWidth },
  suggestionText: { ...Typography.small, flex: 1 },
  pickupRow: { flexDirection: "row", alignItems: "center", gap: Spacing.sm, borderWidth: 1, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, height: Spacing.inputHeight },
  primary: { height: Spacing.buttonHeight, borderRadius: BorderRadius.md, backgroundColor: Colors.travonyGreen, alignItems: "center", justifyContent: "center", flexDirection: "row", gap: Spacing.sm },
  primaryText: { ...Typography.bodyBold, color: Colors.light.textOnPrimary },
  secondary: { height: 44, borderRadius: BorderRadius.md, borderWidth: 1, alignItems: "center", justifyContent: "center", marginTop: Spacing.sm },
  banner: { borderWidth: 1, borderRadius: BorderRadius.md, padding: Spacing.md, marginTop: Spacing.md },
  bannerText: { ...Typography.small },
  planCard: { borderWidth: 1, borderRadius: BorderRadius.lg, padding: Spacing.lg, marginTop: Spacing.lg },
  tlRow: { flexDirection: "row", alignItems: "center", minHeight: 34 },
  tlRail: { width: 22, alignItems: "center", alignSelf: "stretch" },
  tlDot: { width: 12, height: 12, borderRadius: 6, borderWidth: 2, marginTop: 11 },
  tlLine: { width: 2, flex: 1, marginTop: 2, opacity: 0.6 },
  tlLabel: { ...Typography.small, flex: 1, marginLeft: Spacing.sm },
  tlTime: { ...Typography.bodyBold },
  fareBox: { borderWidth: 1, borderRadius: BorderRadius.md, padding: Spacing.md, marginVertical: Spacing.md },
  fareAmt: { ...Typography.h3 },
  fareNote: { ...Typography.small, marginTop: 2 },
  explain: { ...Typography.small, marginBottom: 2 },
  confirmRow: { flexDirection: "row", gap: Spacing.sm, alignItems: "flex-start", marginVertical: Spacing.md },
  confirmText: { ...Typography.small, flex: 1 },
  forward: { borderWidth: 1, borderRadius: BorderRadius.lg, padding: Spacing.lg, marginTop: Spacing.xl },
  forwardTitle: { ...Typography.bodyBold, marginBottom: Spacing.xs },
  doneTitle: { ...Typography.h2 },
  doneText: { ...Typography.body, textAlign: "center" },
});
