/**
 * Worldwide Arrival Planner ("Name the Moment") — T Ride's native match for
 * noderoad.net's GMP-1 arrival planning flow.
 *
 * Works anywhere in the world:
 * - Auto-detects GPS pickup + reverse-geocodes via /api/moment/reverse-geocode,
 *   with a manual worldwide pickup search fallback so denied GPS never blocks.
 * - Searches any airport or destination worldwide (/api/moment/places?worldwide=1)
 *   alongside nearby curated venues sorted by distance.
 * - Plans backwards via POST /api/moment/arrival-plan using the rider's timezone,
 *   shows the 4-part timing breakdown, local currency (or honest international
 *   USD estimate outside configured markets), and honest driver availability.
 * - Locks via POST /api/moment/arrival-book with silent 409 quote refresh.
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
import { useNavigation, useRoute, type RouteProp } from "@react-navigation/native";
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
import type { HomeStackParamList } from "@/navigation/HomeStackNavigator";

type VenueType = "airport" | "mall" | "university" | "mosque" | "office";

const VENUE_TYPES: { key: VenueType; label: string; icon: string }[] = [
  { key: "airport", label: "Airport", icon: "airplane-outline" },
  { key: "mall", label: "Mall", icon: "bag-handle-outline" },
  { key: "university", label: "University", icon: "school-outline" },
  { key: "mosque", label: "Mosque", icon: "moon-outline" },
  { key: "office", label: "Other place", icon: "business-outline" },
];

interface Point {
  lat: number;
  lng: number;
  address: string;
}

interface PlaceOption {
  id: string | null;
  name: string;
  type: string;
  lat: number;
  lng: number;
  distanceKm: number | null;
  source: "hub" | "worldwide";
}

interface ArrivalPlan {
  destination: {
    entity_id: string | null;
    name: string;
    venue_type: VenueType;
    lat: number;
    lng: number;
    source: "hub" | "worldwide";
  };
  effective_deadline_iso8601: string;
  recommended_pickup: string;
  latest_safe_pickup: string;
  parts: {
    transit: { minutes: number };
    venue_buffer: { minutes: number };
    walking_buffer: { minutes: number };
    variance_buffer: { minutes: number };
  };
  is_configured_region?: boolean;
  availability?: {
    drivers_nearby: number | null;
    status: "drivers_active" | "no_local_drivers_yet";
    note: string;
  };
  locked_fare: {
    amount: number;
    currency: string;
    locked: boolean;
  };
}

const pad = (n: number) => String(n).padStart(2, "0");
const fmtTime = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function dayOptions(): { key: string; label: string; date: Date }[] {
  const out: { key: string; label: string; date: Date }[] = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + i);
    const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const label =
      i === 0 ? "Today" : i === 1 ? "Tomorrow" : d.toLocaleDateString([], { weekday: "short", day: "numeric" });
    out.push({ key, label, date: d });
  }
  return out;
}

function defaultTime4h(): { dayKey: string; timeText: string } {
  const d = new Date(Date.now() + 4 * 3600_000);
  d.setMinutes(Math.ceil(d.getMinutes() / 5) * 5, 0, 0);
  return {
    dayKey: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    timeText: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  };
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
  const route = useRoute<RouteProp<HomeStackParamList, "NameTheMoment">>();
  const queryClient = useQueryClient();
  const { requireAuth } = useAuthGate();

  const initialKind = route.params?.initialKind;
  const days = useMemo(dayOptions, []);
  const defTime = useMemo(defaultTime4h, []);

  const [venueType, setVenueType] = useState<VenueType>(
    initialKind === "airport" ? "airport" : initialKind === "mosque" ? "mosque" : "mall"
  );
  const [internationalFlight, setInternationalFlight] = useState(true);
  const [hasBaggage, setHasBaggage] = useState(false);

  // Pickup state: auto-detected GPS with manual worldwide search fallback
  const [pickup, setPickup] = useState<Point | null>(null);
  const [pickupQuery, setPickupQuery] = useState("");
  const [pickupSuggestions, setPickupSuggestions] = useState<Point[]>([]);
  const [locating, setLocating] = useState(false);
  const pickupTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Destination state: nearby curated hubs + worldwide place search
  const [destQuery, setDestQuery] = useState("");
  const [destSuggestions, setDestSuggestions] = useState<PlaceOption[]>([]);
  const [nearbyPlaces, setNearbyPlaces] = useState<PlaceOption[]>([]);
  const [selectedDest, setSelectedDest] = useState<PlaceOption | null>(null);
  const destTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [dayKey, setDayKey] = useState(days.some((d) => d.key === defTime.dayKey) ? defTime.dayKey : days[0].key);
  const [timeText, setTimeText] = useState(defTime.timeText);

  const [plan, setPlan] = useState<ArrivalPlan | null>(null);
  const [breakdownOpen, setBreakdownOpen] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [booking, setBooking] = useState(false);
  const [booked, setBooked] = useState<ArrivalPlan | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Optional Forward-to-ride paste helper
  const [showPaste, setShowPaste] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [parsing, setParsing] = useState(false);
  const [checkNote, setCheckNote] = useState<string | null>(null);

  const { data: status } = useQuery<{ schedulingEnabled: boolean }>({
    queryKey: ["/api/moment/status"],
  });
  const off = status ? !status.schedulingEnabled : false;

  const resetPlan = useCallback(() => {
    setPlan(null);
    setBreakdownOpen(false);
    setError(null);
  }, []);

  const useMyLocation = useCallback(
    async (silent = false) => {
      setLocating(true);
      try {
        const { status: perm } = await Location.requestForegroundPermissionsAsync();
        if (perm !== "granted") {
          if (!silent) {
            setError("Location access was blocked. Search your pickup address or city above.");
          }
          return;
        }
        const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
        let address = "Current location";
        try {
          const rev: any = await apiRequest(
            `/api/moment/reverse-geocode?lat=${encodeURIComponent(pos.coords.latitude)}&lng=${encodeURIComponent(pos.coords.longitude)}`
          );
          if (rev?.address) address = rev.address;
        } catch {
          try {
            const r = (await Location.reverseGeocodeAsync(pos.coords))[0];
            if (r) address = [r.name || r.street, r.city].filter(Boolean).join(", ") || address;
          } catch {}
        }
        setPickup({ lat: pos.coords.latitude, lng: pos.coords.longitude, address });
        setPickupQuery(address);
        setPickupSuggestions([]);
        resetPlan();
      } catch {
        if (!silent) {
          setError("Could not read your GPS right now. Type your pickup address or city above.");
        }
      } finally {
        setLocating(false);
      }
    },
    [resetPlan]
  );

  useEffect(() => {
    useMyLocation(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load nearby curated places whenever venueType or pickup moves
  useEffect(() => {
    let alive = true;
    const near = pickup ? `&lat=${encodeURIComponent(pickup.lat)}&lng=${encodeURIComponent(pickup.lng)}` : "";
    apiRequest(`/api/moment/places?type=${encodeURIComponent(venueType)}${near}`)
      .then((res: any) => {
        if (alive) setNearbyPlaces(Array.isArray(res?.places) ? res.places.slice(0, 6) : []);
      })
      .catch(() => {
        if (alive) setNearbyPlaces([]);
      });
    return () => {
      alive = false;
    };
  }, [venueType, pickup?.lat, pickup?.lng]);

  const searchPickup = useCallback(
    (q: string) => {
      setPickupQuery(q);
      setPickup(null);
      resetPlan();
      if (pickupTimer.current) clearTimeout(pickupTimer.current);
      if (q.trim().length < 2) {
        setPickupSuggestions([]);
        return;
      }
      pickupTimer.current = setTimeout(async () => {
        try {
          const res: any = await apiRequest(`/api/moment/geocode?q=${encodeURIComponent(q.trim())}`);
          setPickupSuggestions(Array.isArray(res?.places) ? res.places : []);
        } catch {
          setPickupSuggestions([]);
        }
      }, 300);
    },
    [resetPlan]
  );

  const searchDest = useCallback(
    (q: string) => {
      setDestQuery(q);
      setSelectedDest(null);
      resetPlan();
      if (destTimer.current) clearTimeout(destTimer.current);
      if (q.trim().length < 2) {
        setDestSuggestions([]);
        return;
      }
      destTimer.current = setTimeout(async () => {
        try {
          const near = pickup ? `&lat=${encodeURIComponent(pickup.lat)}&lng=${encodeURIComponent(pickup.lng)}` : "";
          const res: any = await apiRequest(
            `/api/moment/places?worldwide=1&type=${encodeURIComponent(venueType)}&q=${encodeURIComponent(q.trim())}${near}`
          );
          setDestSuggestions(Array.isArray(res?.places) ? res.places.slice(0, 6) : []);
        } catch {
          setDestSuggestions([]);
        }
      }, 300);
    },
    [pickup, venueType, resetPlan]
  );

  const deadlineIso = useCallback((): string | null => {
    const t = parseTime(timeText);
    if (!t) return null;
    const day = days.find((d) => d.key === dayKey);
    if (!day) return null;
    const d = new Date(day.date);
    d.setHours(t.hh, t.mm, 0, 0);
    return d.toISOString();
  }, [timeText, dayKey, days]);

  const buildPayload = useCallback(() => {
    const dl = deadlineIso();
    const profile =
      venueType === "airport"
        ? { flight_type: internationalFlight ? "international" : "domestic", baggage: hasBaggage }
        : { venue_type: venueType };
    const payload: Record<string, any> = {
      deadline: dl,
      origin: pickup,
      tzOffsetMinutes: -new Date().getTimezoneOffset(),
      profile,
    };
    if (selectedDest?.id) {
      payload.destinationId = selectedDest.id;
    } else if (selectedDest) {
      payload.destination = {
        name: selectedDest.name,
        lat: selectedDest.lat,
        lng: selectedDest.lng,
        venue_type: venueType,
      };
    }
    return payload;
  }, [deadlineIso, venueType, internationalFlight, hasBaggage, pickup, selectedDest]);

  const doPlan = useCallback(async () => {
    setError(null);
    if (!pickup) return setError("Set or search your pickup location first.");
    if (!selectedDest) return setError("Choose a nearby place or search any place worldwide.");
    if (!parseTime(timeText)) return setError("Enter the time as HH:MM, for example 19:30.");
    setPlanning(true);
    try {
      const next: ArrivalPlan = await apiRequest("/api/moment/arrival-plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildPayload()),
      });
      setPlan(next);
    } catch (e) {
      setError(getErrorMessage(e));
    } finally {
      setPlanning(false);
    }
  }, [pickup, selectedDest, timeText, buildPayload]);

  const doBook = useCallback(async () => {
    if (!plan) return;
    if (!requireAuth()) return;
    setError(null);
    setBooking(true);
    try {
      const res: any = await apiRequest("/api/moment/arrival-book", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...buildPayload(), quotedFare: plan.locked_fare.amount }),
      });
      queryClient.invalidateQueries({ queryKey: ["/api/scheduled-arrivals"] });
      setBooked(res?.plan || plan);
    } catch (e: any) {
      if (e instanceof ApiError && e.statusCode === 409) {
        // Price moved: refresh the card quietly with the new quote
        try {
          const fresh: ArrivalPlan = await apiRequest("/api/moment/arrival-plan", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(buildPayload()),
          });
          setPlan(fresh);
        } catch {
          setError("The price changed. Tap Plan my pickup to refresh.");
        }
      } else {
        setError(getErrorMessage(e));
      }
    } finally {
      setBooking(false);
    }
  }, [plan, requireAuth, buildPayload, queryClient]);

  const doParse = useCallback(async () => {
    setError(null);
    if (pasteText.trim().length < 6) return setError("Paste the confirmation or invite text first.");
    setParsing(true);
    try {
      const res: any = await apiRequest("/api/moment/parse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: pasteText, tzOffsetMinutes: -new Date().getTimezoneOffset() }),
      });
      const d = res?.draft;
      resetPlan();
      if (d?.kind === "flight") setVenueType("airport");
      else if (d?.kind === "prayer") setVenueType("mosque");
      else if (d?.kind === "lecture") setVenueType("university");
      else if (d?.kind === "mall") setVenueType("mall");
      else if (d?.kind) setVenueType("office");
      let date = d?.localDate;
      let time = d?.localTime;
      if (d?.momentAtUtc) {
        const l = new Date(d.momentAtUtc);
        date = `${l.getFullYear()}-${pad(l.getMonth() + 1)}-${pad(l.getDate())}`;
        time = `${pad(l.getHours())}:${pad(l.getMinutes())}`;
      }
      if (date && days.some((x) => x.key === date)) setDayKey(date);
      if (time) setTimeText(time);
      if (d?.destinationText) searchDest(d.destinationText);
      setCheckNote("Check the filled details below before locking your pickup.");
    } catch (e) {
      setError(getErrorMessage(e));
    } finally {
      setParsing(false);
    }
  }, [pasteText, days, resetPlan, searchDest]);

  const green = Colors.travonyGreen;
  const inputStyle = [
    styles.input,
    { color: theme.text, borderColor: theme.border, backgroundColor: theme.backgroundDefault },
  ];
  const chip = (active: boolean) => [
    styles.chip,
    { backgroundColor: active ? green : theme.backgroundElevated, borderColor: active ? green : theme.border },
  ];
  const chipText = (active: boolean) => [
    styles.chipText,
    { color: active ? Colors.light.textOnPrimary : theme.text },
  ];

  if (booked) {
    return (
      <ThemedView style={[styles.container, styles.center]}>
        <Ionicons name="checkmark-circle" size={64} color={green} />
        <ThemedText style={styles.doneTitle}>Locked</ThemedText>
        <ThemedText style={[styles.doneText, { color: theme.textSecondary }]}>
          Pickup at {fmtTime(booked.recommended_pickup)} for {booked.locked_fare.currency}{" "}
          {booked.locked_fare.amount.toFixed(2)}. A driver will be sent ahead of time so you reach{" "}
          {booked.destination.name} on time.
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
        <ThemedText style={styles.title}>
          {venueType === "airport" ? "Airport run" : "Arrive on time"}
        </ThemedText>
        <ThemedText style={[styles.sub, { color: theme.textMuted }]}>
          Tell us where and when you need to arrive anywhere in the world. We work backwards to your pickup time and fixed price.
        </ThemedText>

        {off ? (
          <View style={[styles.banner, { borderColor: "#ffcf70", backgroundColor: "#ffcf7018" }]}>
            <ThemedText style={[styles.bannerText, { color: theme.text }]}>
              Scheduled arrivals are not switched on right now.
            </ThemedText>
          </View>
        ) : null}

        {checkNote ? (
          <View style={[styles.banner, { borderColor: "#ffcf70", backgroundColor: "#ffcf7018" }]}>
            <ThemedText style={[styles.bannerText, { color: theme.text }]}>{checkNote}</ThemedText>
          </View>
        ) : null}

        {/* Pickup location: auto-detected GPS + worldwide manual fallback */}
        <ThemedText style={styles.label}>Pickup location</ThemedText>
        <View style={styles.pickupRow}>
          <TextInput
            style={[...inputStyle, { flex: 1 }]}
            placeholder="Search your pickup address or city"
            placeholderTextColor={theme.textMuted}
            value={pickupQuery}
            onChangeText={searchPickup}
            autoCorrect={false}
          />
          <Pressable
            style={[styles.gpsBtn, { borderColor: theme.border, backgroundColor: theme.backgroundElevated }]}
            onPress={() => useMyLocation(false)}
            disabled={locating}
          >
            {locating ? (
              <ActivityIndicator size="small" color={green} />
            ) : (
              <ThemedText style={[styles.gpsBtnText, { color: theme.text }]}>Use GPS</ThemedText>
            )}
          </Pressable>
        </View>
        {pickupSuggestions.map((s, i) => (
          <Pressable
            key={`p-${s.lat}-${s.lng}-${i}`}
            style={[styles.suggestion, { borderColor: theme.border }]}
            onPress={() => {
              setPickup(s);
              setPickupQuery(s.address);
              setPickupSuggestions([]);
              resetPlan();
            }}
          >
            <Ionicons name="location-outline" size={16} color={theme.textMuted} />
            <ThemedText style={styles.suggestionText} numberOfLines={2}>
              {s.address}
            </ThemedText>
          </Pressable>
        ))}

        {/* Kind of place */}
        <ThemedText style={styles.label}>Kind of place</ThemedText>
        <View style={styles.row}>
          {VENUE_TYPES.map((v) => (
            <Pressable
              key={v.key}
              style={chip(venueType === v.key)}
              onPress={() => {
                setVenueType(v.key);
                setSelectedDest(null);
                setDestSuggestions([]);
                resetPlan();
              }}
            >
              <Ionicons
                name={v.icon as any}
                size={14}
                color={venueType === v.key ? Colors.light.textOnPrimary : theme.textMuted}
              />
              <ThemedText style={chipText(venueType === v.key)}>{v.label}</ThemedText>
            </Pressable>
          ))}
        </View>

        {/* Worldwide place search */}
        <ThemedText style={styles.label}>
          {venueType === "airport" ? "Search any airport worldwide" : "Search any place worldwide"}
        </ThemedText>
        <TextInput
          style={inputStyle}
          placeholder={
            venueType === "airport" ? "Type any airport name or city" : "Type any place, venue, or city"
          }
          placeholderTextColor={theme.textMuted}
          value={destQuery}
          onChangeText={searchDest}
          autoCorrect={false}
        />
        {selectedDest ? (
          <View style={[styles.pickedBar, { backgroundColor: green + "16", borderColor: green + "40" }]}>
            <ThemedText style={[styles.pickedText, { color: theme.text }]} numberOfLines={2}>
              Selected: {selectedDest.name}
            </ThemedText>
            <Pressable
              onPress={() => {
                setSelectedDest(null);
                setDestQuery("");
                resetPlan();
              }}
              hitSlop={8}
            >
              <Ionicons name="close-circle" size={18} color={theme.textMuted} />
            </Pressable>
          </View>
        ) : (
          destSuggestions.map((s, i) => (
            <Pressable
              key={`d-${s.lat}-${s.lng}-${i}`}
              style={[styles.suggestion, { borderColor: theme.border }]}
              onPress={() => {
                setSelectedDest(s);
                setDestQuery(s.name);
                setDestSuggestions([]);
                resetPlan();
              }}
            >
              <Ionicons name="location-outline" size={16} color={green} />
              <View style={{ flex: 1 }}>
                <ThemedText style={styles.suggestionText} numberOfLines={2}>
                  {s.name}
                </ThemedText>
                <ThemedText style={[styles.suggestionSub, { color: theme.textMuted }]}>
                  {s.distanceKm != null ? `${s.distanceKm} km · ` : ""}
                  {s.source === "hub" ? "Listed venue" : "Worldwide place"}
                </ThemedText>
              </View>
            </Pressable>
          ))
        )}

        {/* Nearby quick picks */}
        {!selectedDest && nearbyPlaces.length > 0 ? (
          <>
            <ThemedText style={[styles.hint, { color: theme.textMuted, marginTop: Spacing.sm }]}>
              Or tap a nearby {venueType === "airport" ? "airport" : "place"}:
            </ThemedText>
            <View style={[styles.row, { marginTop: Spacing.xs }]}>
              {nearbyPlaces.map((p) => (
                <Pressable
                  key={p.id || p.name}
                  style={chip(false)}
                  onPress={() => {
                    setSelectedDest(p);
                    setDestQuery(p.name);
                    setDestSuggestions([]);
                    resetPlan();
                  }}
                >
                  <ThemedText style={chipText(false)} numberOfLines={1}>
                    {p.name}
                    {p.distanceKm != null ? ` (${p.distanceKm} km)` : ""}
                  </ThemedText>
                </Pressable>
              ))}
            </View>
          </>
        ) : null}

        {/* Airport options */}
        {venueType === "airport" ? (
          <View style={{ marginTop: Spacing.md, gap: Spacing.sm }}>
            <View style={styles.row}>
              <Pressable
                style={chip(internationalFlight)}
                onPress={() => {
                  setInternationalFlight(true);
                  resetPlan();
                }}
              >
                <ThemedText style={chipText(internationalFlight)}>International</ThemedText>
              </Pressable>
              <Pressable
                style={chip(!internationalFlight)}
                onPress={() => {
                  setInternationalFlight(false);
                  resetPlan();
                }}
              >
                <ThemedText style={chipText(!internationalFlight)}>Domestic</ThemedText>
              </Pressable>
            </View>
            <Pressable
              style={styles.checkToggle}
              onPress={() => {
                setHasBaggage((b) => !b);
                resetPlan();
              }}
            >
              <Ionicons
                name={hasBaggage ? "checkbox" : "square-outline"}
                size={20}
                color={hasBaggage ? green : theme.textMuted}
              />
              <ThemedText style={{ color: theme.text }}>I have bags to check in</ThemedText>
            </Pressable>
          </View>
        ) : null}

        {/* Deadline day + time */}
        <ThemedText style={styles.label}>
          {venueType === "airport" ? "When does your flight leave?" : "When do you need to be there?"}
        </ThemedText>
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
          style={[...inputStyle, { marginTop: Spacing.sm }]}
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

        {error ? <ThemedText style={[styles.error, { color: Colors.light.error }]}>{error}</ThemedText> : null}

        <Pressable
          style={[styles.primary, { opacity: planning || off ? 0.6 : 1, marginTop: Spacing.lg }]}
          onPress={doPlan}
          disabled={planning || off}
        >
          {planning ? (
            <ActivityIndicator color={Colors.light.textOnPrimary} />
          ) : (
            <ThemedText style={styles.primaryText}>Plan my pickup</ThemedText>
          )}
        </Pressable>

        {/* Arrival Plan Card */}
        {plan ? (
          <View style={[styles.planCard, { backgroundColor: theme.backgroundElevated, borderColor: theme.border }]}>
            <ThemedText style={styles.planLead}>
              {venueType === "airport"
                ? `Your flight leaves at ${fmtTime(plan.effective_deadline_iso8601)}. We'll pick you up at ${fmtTime(plan.recommended_pickup)} so you reach ${plan.destination.name} without rushing.`
                : `You need to be at ${plan.destination.name} by ${fmtTime(plan.effective_deadline_iso8601)}. We'll pick you up at ${fmtTime(plan.recommended_pickup)} so you arrive on time.`}
            </ThemedText>
            <ThemedText style={styles.planFare}>
              {plan.locked_fare.currency} {plan.locked_fare.amount.toFixed(2)}
            </ThemedText>
            <ThemedText style={[styles.hint, { color: theme.textMuted }]}>
              {plan.locked_fare.amount === 0
                ? "Complimentary Prayer Ride — Have a blessed prayer."
                : plan.is_configured_region === false
                  ? "International estimate in USD. Local rates are not set for this country yet."
                  : "Fixed price. It won't change after you lock it."}
            </ThemedText>
            {plan.availability?.status === "no_local_drivers_yet" ? (
              <ThemedText style={[styles.hint, { color: theme.textMuted, marginTop: 6 }]}>
                {plan.availability.note}
              </ThemedText>
            ) : null}

            <Pressable
              onPress={() => setBreakdownOpen((v) => !v)}
              style={[styles.breakdownToggle, { borderTopColor: theme.border }]}
            >
              <ThemedText style={[styles.breakdownTitle, { color: green }]}>See timing breakdown</ThemedText>
              <Ionicons name={breakdownOpen ? "chevron-up" : "chevron-down"} size={16} color={green} />
            </Pressable>

            {breakdownOpen ? (
              <View style={styles.breakdownList}>
                <View style={styles.breakdownRow}>
                  <ThemedText style={{ color: theme.textSecondary }}>Transit time</ThemedText>
                  <ThemedText style={styles.breakdownVal}>{plan.parts.transit.minutes} min</ThemedText>
                </View>
                <View style={styles.breakdownRow}>
                  <ThemedText style={{ color: theme.textSecondary }}>
                    {plan.destination.venue_type === "mosque" ? "Wudu & parking buffer" : "Venue buffer"}
                  </ThemedText>
                  <ThemedText style={styles.breakdownVal}>{plan.parts.venue_buffer.minutes} min</ThemedText>
                </View>
                <View style={styles.breakdownRow}>
                  <ThemedText style={{ color: theme.textSecondary }}>Walking buffer</ThemedText>
                  <ThemedText style={styles.breakdownVal}>{plan.parts.walking_buffer.minutes} min</ThemedText>
                </View>
                <View style={styles.breakdownRow}>
                  <ThemedText style={{ color: theme.textSecondary }}>Traffic buffer</ThemedText>
                  <ThemedText style={styles.breakdownVal}>{plan.parts.variance_buffer.minutes} min</ThemedText>
                </View>
                <View style={styles.breakdownRow}>
                  <ThemedText style={{ color: theme.textSecondary }}>Latest safe pickup</ThemedText>
                  <ThemedText style={styles.breakdownVal}>{fmtTime(plan.latest_safe_pickup)}</ThemedText>
                </View>
              </View>
            ) : null}

            <Pressable
              style={[styles.primary, { marginTop: Spacing.md, opacity: booking ? 0.6 : 1 }]}
              onPress={doBook}
              disabled={booking}
            >
              {booking ? (
                <ActivityIndicator color={Colors.light.textOnPrimary} />
              ) : (
                <ThemedText style={styles.primaryText}>Lock This Pickup & Price</ThemedText>
              )}
            </Pressable>
          </View>
        ) : null}

        {/* Optional Forward-to-ride paste helper */}
        <Pressable onPress={() => setShowPaste((v) => !v)} style={{ marginTop: Spacing.xl }}>
          <ThemedText style={[styles.hint, { color: green }]}>
            {showPaste ? "Hide confirmation paste" : "Have a flight or calendar invite? Paste it to fill the form"}
          </ThemedText>
        </Pressable>
        {showPaste ? (
          <View style={{ marginTop: Spacing.sm, gap: Spacing.sm }}>
            <TextInput
              style={[...inputStyle, { minHeight: 80, textAlignVertical: "top" }]}
              multiline
              placeholder="Paste flight confirmation or invite text..."
              placeholderTextColor={theme.textMuted}
              value={pasteText}
              onChangeText={setPasteText}
            />
            <Pressable
              style={[styles.secondaryBtn, { borderColor: theme.border, opacity: parsing ? 0.6 : 1 }]}
              onPress={doParse}
              disabled={parsing}
            >
              <ThemedText style={{ color: theme.text, ...Typography.smallBold }}>
                {parsing ? "Reading…" : "Fill from text"}
              </ThemedText>
            </Pressable>
          </View>
        ) : null}
      </KeyboardAwareScrollViewCompat>
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  center: { alignItems: "center", justifyContent: "center", padding: Spacing.xl, gap: Spacing.md },
  title: { ...Typography.h2, marginBottom: Spacing.xs },
  sub: { ...Typography.small, marginBottom: Spacing.md },
  label: { ...Typography.labelBold, marginTop: Spacing.md, marginBottom: Spacing.xs },
  hint: { ...Typography.small },
  row: { flexDirection: "row", flexWrap: "wrap", gap: Spacing.xs },
  dayRow: { gap: Spacing.xs, paddingVertical: 2 },
  pickupRow: { flexDirection: "row", gap: Spacing.sm, alignItems: "center" },
  gpsBtn: {
    height: 46,
    paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  gpsBtnText: { ...Typography.smallBold },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.full,
    borderWidth: 1,
  },
  chipText: { ...Typography.smallBold },
  input: {
    height: 46,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    paddingHorizontal: Spacing.md,
    ...Typography.body,
  },
  suggestion: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    paddingVertical: Spacing.sm,
    paddingHorizontal: Spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  suggestionText: { ...Typography.small, flex: 1 },
  suggestionSub: { ...Typography.caption },
  pickedBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: Spacing.sm,
    marginTop: Spacing.xs,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
  },
  pickedText: { ...Typography.smallBold, flex: 1 },
  checkToggle: { flexDirection: "row", alignItems: "center", gap: Spacing.sm },
  banner: {
    padding: Spacing.md,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    marginBottom: Spacing.sm,
  },
  bannerText: { ...Typography.small },
  error: { ...Typography.small, marginTop: Spacing.sm },
  primary: {
    height: 50,
    borderRadius: BorderRadius.full,
    backgroundColor: Colors.travonyGreen,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryText: { ...Typography.bodyBold, color: Colors.light.textOnPrimary },
  secondaryBtn: {
    height: 42,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  planCard: {
    marginTop: Spacing.lg,
    padding: Spacing.lg,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
  },
  planLead: { ...Typography.body, marginBottom: Spacing.sm },
  planFare: { fontSize: 28, fontWeight: "700", letterSpacing: -0.5, marginBottom: 4 },
  breakdownToggle: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: Spacing.md,
    paddingTop: Spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  breakdownTitle: { ...Typography.smallBold },
  breakdownList: { marginTop: Spacing.sm, gap: 6 },
  breakdownRow: { flexDirection: "row", justifyContent: "space-between" },
  breakdownVal: { ...Typography.smallBold },
  doneTitle: { ...Typography.h2 },
  doneText: { ...Typography.body, textAlign: "center" },
});
