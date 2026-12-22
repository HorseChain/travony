import { useState, useRef, useEffect } from "react";
import { View, StyleSheet, Pressable, Alert, Linking, Platform, ScrollView } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useBottomTabBarHeight } from "@react-navigation/bottom-tabs";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useNavigation, useRoute, RouteProp } from "@react-navigation/native";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
  withSpring,
} from "react-native-reanimated";

import { ThemedView } from "@/components/ThemedView";
import { ThemedText } from "@/components/ThemedText";
import { RideChat } from "@/components/RideChat";
import { useRideMessages } from "@/hooks/useRideMessages";
import { GoLiveInAppButton } from "@/components/RideSocial";
import { SafetyBookmarkButton } from "@/components/SafetyBookmarkButton";
import { useAuth } from "@/hooks/useAuth";
import { useTheme } from "@/hooks/useTheme";
import { Colors, Spacing, Typography, BorderRadius } from "@/constants/theme";
import { apiRequest } from "@/lib/query-client";
import type { DriverHomeStackParamList } from "@/navigation/driver/DriverHomeStackNavigator";
import { MapView, Marker, mapsAvailable } from "@/components/NativeMaps";
import WebViewMap from "@/components/WebViewMap";
import LiteTripView from "@/components/LiteTripView";
import { RideTermsCard, hasRideTerms } from "@/components/driver/RideTermsCard";
import { recordCheckpoint, queueStatusUpdate, flushTripQueue } from "@/lib/tripCheckpoints";
import { ApiError } from "@/lib/query-client";
import { useLiteMode, litePollMs } from "@/hooks/useLiteMode";
import { getDefaultCurrencyForRegion } from "@shared/regionDetect";

type NavigationProp = NativeStackNavigationProp<DriverHomeStackParamList>;
type RouteProps = RouteProp<DriverHomeStackParamList, "DriverActiveRide">;

interface Ride {
  id: string;
  status: string;
  pickupAddress: string;
  dropoffAddress: string;
  /** JSON text: extra stops between pickup and drop-off, in order. */
  stops?: string | null;
  pickupLat: string | number;
  pickupLng: string | number;
  dropoffLat: string | number;
  dropoffLng: string | number;
  estimatedFare: string;
  actualFare?: string;
  paymentMethod?: string;
  otp?: string;
  isShared?: boolean;
  poolGroupId?: string | null;
  currency?: string | null;
  corridorName?: string | null;
  arrivalDeadline?: string | null;
  hubType?: string | null;
  lockedDriverPayout?: string | null;
  corridorRebate?: string | null;
  amountDue?: string | null;
  // Rider's live device GPS while waiting (accepted/arriving only) — sent
  // directly by the rider's phone, no "drop a pin" message needed.
  riderLiveLat?: string | number | null;
  riderLiveLng?: string | number | null;
  riderLiveUpdatedAt?: string | null;
  customer?: {
    name: string;
    phone?: string;
    avatar?: string;
  };
}

const ACTIVE_LEG_STATES = ["accepted", "arriving", "started", "in_progress"];

type RideStatus = "accepted" | "arriving" | "started" | "in_progress" | "completed";

const STATUS_STEPS: { key: string; label: string }[] = [
  { key: "accepted", label: "Accepted" },
  { key: "arriving", label: "Arrived" },
  { key: "started", label: "Ride Started" },
  { key: "completed", label: "Completed" },
];

function getStepIndex(status: string): number {
  switch (status) {
    case "accepted": return 0;
    case "arriving": return 1;
    case "started": return 2;
    case "in_progress": return 2;
    case "completed": return 3;
    default: return 0;
  }
}

function StatusProgressStrip({ status }: { status: string }) {
  const { theme } = useTheme();
  const currentStep = getStepIndex(status);
  return (
    <View style={progressStyles.container}>
      {STATUS_STEPS.map((step, index) => {
        const done = index <= currentStep;
        const isActive = index === currentStep;
        return (
          <View key={step.key} style={progressStyles.stepWrapper}>
            <View
              style={[
                progressStyles.dot,
                {
                  backgroundColor: done ? Colors.travonyGreen : theme.border,
                  borderColor: isActive ? Colors.travonyGreen : "transparent",
                  borderWidth: isActive ? 2 : 0,
                },
              ]}
            />
            <ThemedText
              style={[
                progressStyles.label,
                { color: done ? Colors.travonyGreen : theme.textMuted },
              ]}
            >
              {step.label}
            </ThemedText>
            {index < STATUS_STEPS.length - 1 ? (
              <View
                style={[
                  progressStyles.line,
                  { backgroundColor: index < currentStep ? Colors.travonyGreen : theme.border },
                ]}
              />
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

const progressStyles = StyleSheet.create({
  container: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    marginBottom: Spacing.xl,
    paddingHorizontal: Spacing.xs,
  },
  stepWrapper: {
    alignItems: "center",
    flex: 1,
    position: "relative",
  },
  dot: {
    width: 14,
    height: 14,
    borderRadius: 7,
    marginBottom: 4,
  },
  label: {
    ...Typography.small,
    textAlign: "center",
    ...Typography.micro,
  },
  line: {
    position: "absolute",
    top: 6,
    left: "55%",
    right: "-55%",
    height: 2,
    zIndex: -1,
  },
});

export default function DriverActiveRideScreen() {
  const insets = useSafeAreaInsets();
  const tabBarHeight = useBottomTabBarHeight();
  const { theme, isDark } = useTheme();
  const navigation = useNavigation<NavigationProp>();
  const route = useRoute<RouteProps>();
  const queryClient = useQueryClient();
  const mapRef = useRef<any>(null);
  // Tracks which ride+phase has already auto-opened Google/Apple Maps, so a
  // transition only ever launches navigation once (polling re-renders the
  // same status repeatedly and must not re-fire it).
  const autoNavigatedRef = useRef<Set<string>>(new Set());

  const { rideId } = route.params || {};
  const validRideId = typeof rideId === "string" ? rideId : "";
  const { user } = useAuth();
  const { liteMode } = useLiteMode();

  const [chatVisible, setChatVisible] = useState(false);
  // Status changed while the phone was offline: shown immediately, replayed to
  // the server by the checkpoint queue as soon as a connection returns.
  const [offlineStatus, setOfflineStatus] = useState<string | null>(null);
  const [showEarningsFlash, setShowEarningsFlash] = useState(false);
  const [postRideFare, setPostRideFare] = useState("");
  // Card and wallet rides: the driver is credited only once the rider's money arrives.
  const [postRideUnpaid, setPostRideUnpaid] = useState(false);
  const [todayTotal, setTodayTotal] = useState("");
  const [rideTruthScore, setRideTruthScore] = useState<number | null>(null);
  const earningsOpacity = useSharedValue(0);
  const earningsTranslate = useSharedValue(20);

  const { data: ride, isLoading } = useQuery<Ride>({
    queryKey: ["/api/rides", validRideId],
    refetchInterval: litePollMs(5000, liteMode),
    enabled: !!validRideId,
  });

  const poolGroupId = ride?.isShared ? ride?.poolGroupId : null;
  const { data: poolLegs } = useQuery<Ride[]>({
    queryKey: ["/api/rides/shared", poolGroupId, "legs"],
    refetchInterval: litePollMs(5000, liteMode),
    enabled: !!poolGroupId,
  });

  const sharedLegs = poolGroupId && poolLegs ? poolLegs : [];
  const isSharedTrip = sharedLegs.length > 1;
  const currentLegIndex = isSharedTrip
    ? sharedLegs.findIndex((l) => l.id === validRideId)
    : -1;
  const remainingLegs = isSharedTrip
    ? sharedLegs.filter((l) => l.id !== validRideId && ACTIVE_LEG_STATES.includes(l.status))
    : [];
  const nextLeg = remainingLegs[0] || null;

  const { unreadCount, markRead } = useRideMessages({
    rideId: validRideId,
    myUserId: user?.id,
    active: !!validRideId && ride?.status !== "completed",
    chatOpen: chatVisible,
    senderLabel: "your rider",
  });

  const updateStatusMutation = useMutation({
    mutationFn: async (status: RideStatus) => {
      const updates: any = { status };
      if (status === "started" || status === "in_progress") {
        updates.startedAt = new Date().toISOString();
        recordCheckpoint(validRideId, "start").catch(() => {});
      } else if (status === "completed") {
        updates.completedAt = new Date().toISOString();
        recordCheckpoint(validRideId, "end").catch(() => {});
      }
      try {
        const res = await apiRequest(`/api/rides/${validRideId}`, {
          method: "PATCH",
          body: JSON.stringify(updates),
          headers: { "Content-Type": "application/json" },
        });
        setOfflineStatus(null);
        // Online again: push any earlier checkpoints that were waiting.
        flushTripQueue().catch(() => {});
        return res;
      } catch (e) {
        // A tunnel or dead zone must never block starting or finishing a ride.
        if (e instanceof ApiError && e.code === "NETWORK_ERROR" && (status === "started" || status === "completed")) {
          await queueStatusUpdate(validRideId, status);
          setOfflineStatus(status);
          Alert.alert("Saved on your phone", "No signal right now. The trip is recorded and will sync automatically when you are back online.");
          return { ...(ride as any), status };
        }
        throw e;
      }
    },
    onSuccess: async (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/rides", validRideId] });
      if (poolGroupId) {
        queryClient.invalidateQueries({ queryKey: ["/api/rides/shared", poolGroupId, "legs"] });
      }
      if (data.status === "completed") {
        // Shared trip: hand off to the next rider's leg instead of ending the
        // whole trip, so no co-rider leg is ever left stranded.
        if (isSharedTrip && nextLeg) {
          Alert.alert(
            "Rider Dropped Off",
            "Continue to the next rider in this shared trip.",
            [
              {
                text: "Next Rider",
                onPress: () => navigation.replace("DriverActiveRide", { rideId: nextLeg.id }),
              },
            ]
          );
          return;
        }
        const fare = data.actualFare || data.estimatedFare || "0.00";
        setPostRideFare(fare);
        let unpaid = false;
        if (data.paymentMethod === "card" || data.paymentMethod === "wallet") {
          try {
            const payment = await apiRequest(`/api/rides/${validRideId}/payment`);
            unpaid = payment?.status === "unpaid" || payment?.status === "processing";
          } catch {}
        }
        setPostRideUnpaid(unpaid);
        try {
          const earnings = await apiRequest("/api/drivers/earnings");
          setTodayTotal(earnings?.totalEarnings ?? "0.00");
        } catch {}
        try {
          const score = await apiRequest(`/api/truth/rides/${validRideId}/score`);
          if (score?.score?.totalScore != null) {
            setRideTruthScore(Math.round(score.score.totalScore));
          }
        } catch {}
        setShowEarningsFlash(true);
        earningsOpacity.value = withTiming(1, { duration: 400 });
        earningsTranslate.value = withSpring(0);
        setTimeout(() => {
          earningsOpacity.value = withTiming(0, { duration: 400 });
          setTimeout(() => {
            setShowEarningsFlash(false);
            navigation.goBack();
          }, 450);
        }, unpaid ? 5000 : 2500);
      }
    },
    onError: (error: any) => {
      Alert.alert("Error", error.message || "Failed to update ride status");
    },
  });

  const earningsFlashStyle = useAnimatedStyle(() => ({
    opacity: earningsOpacity.value,
    transform: [{ translateY: earningsTranslate.value }],
  }));

  const rideStatus = offlineStatus ?? ride?.status;
  const rideCurrency = ride?.currency || getDefaultCurrencyForRegion((user as any)?.regionCode);

  // GMP-1 Fare Guardian: record periodic device-signed GPS checkpoints while
  // the trip is underway so route integrity is proven offline-first without
  // ever blocking the driver.
  useEffect(() => {
    if (!validRideId || (rideStatus !== "started" && rideStatus !== "in_progress")) return;
    const id = setInterval(() => {
      recordCheckpoint(validRideId, "point")
        .then(() => flushTripQueue())
        .catch(() => {});
    }, 45_000);
    return () => clearInterval(id);
  }, [validRideId, rideStatus]);

  const getStatusInfo = () => {
    if (!ride) return { title: "Loading...", subtitle: "", action: "", nextStatus: null as RideStatus | null };
    switch (rideStatus) {
      case "accepted":
        return {
          title: "Navigate to Pickup",
          subtitle: ride.pickupAddress,
          action: "Arrived at Pickup",
          nextStatus: "arriving" as RideStatus,
        };
      case "arriving":
        return {
          title: "Waiting for Rider",
          subtitle: "Rider has been notified you're here",
          action: "Start Ride",
          nextStatus: "started" as RideStatus,
        };
      case "started":
      case "in_progress":
        return {
          title: "Trip in Progress",
          subtitle: ride.dropoffAddress,
          action: "Complete Ride",
          nextStatus: "completed" as RideStatus,
        };
      default:
        return {
          title: "Ride Status",
          subtitle: rideStatus ?? "",
          action: "",
          nextStatus: null as RideStatus | null,
        };
    }
  };

  const statusInfo = getStatusInfo();

  const handleCallCustomer = () => {
    if (ride?.customer?.phone) {
      Linking.openURL(`tel:${ride.customer.phone}`);
    } else {
      Alert.alert("Unable to Call", "Customer phone number not available");
    }
  };

  // A live location is only trusted for a few minutes — after that the rider
  // may have moved or closed the app, so the originally booked pin is safer.
  const RIDER_LIVE_LOCATION_FRESH_MS = 3 * 60 * 1000;
  const riderLiveFresh =
    !!ride?.riderLiveUpdatedAt &&
    Date.now() - new Date(ride.riderLiveUpdatedAt).getTime() < RIDER_LIVE_LOCATION_FRESH_MS &&
    ride?.riderLiveLat != null &&
    ride?.riderLiveLng != null;
  const riderLivePoint = riderLiveFresh
    ? { lat: Number(ride!.riderLiveLat), lng: Number(ride!.riderLiveLng) }
    : null;

  // Haversine distance in metres — used only to decide whether the rider's
  // live point is meaningfully different from the address they booked with.
  const metersBetween = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
    const R = 6371000;
    const toRad = (d: number) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const s =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
  };
  const pickupPoint = ride ? { lat: Number(ride.pickupLat), lng: Number(ride.pickupLng) } : null;
  const riderLiveDriftMeters =
    riderLivePoint && pickupPoint ? metersBetween(riderLivePoint, pickupPoint) : 0;
  const showLiveLocationBanner =
    !!riderLivePoint &&
    (rideStatus === "accepted" || rideStatus === "arriving") &&
    riderLiveDriftMeters > 100;

  // Extra stops the rider added (ordered). Navigation starts at the first one;
  // each row in the stops list opens navigation to that stop.
  const rideStops: Array<{ address: string; lat: number; lng: number }> = (() => {
    try {
      const raw = ride?.stops ? JSON.parse(ride.stops) : [];
      return Array.isArray(raw) ? raw.filter((x: any) => Number.isFinite(Number(x?.lat)) && Number.isFinite(Number(x?.lng))) : [];
    } catch {
      return [];
    }
  })();

  const navigateTo = (lat: number | string, lng: number | string) => {
    const url = Platform.select({
      ios: `maps:?daddr=${lat},${lng}`,
      android: `google.navigation:q=${lat},${lng}`,
      default: `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`,
    });
    Linking.openURL(url);
  };

  const handleNavigate = () => {
    if (!ride) return;
    const isEnRoute = rideStatus === "started" || rideStatus === "in_progress";
    // Heading to pickup: prefer the rider's own live location (sent directly
    // by their phone) over the address they typed when booking — it removes
    // the need to call or text them to ask exactly where they are.
    const destination = isEnRoute
      ? rideStops[0]
        ? { lat: rideStops[0].lat, lng: rideStops[0].lng }
        : { lat: ride.dropoffLat, lng: ride.dropoffLng }
      : riderLivePoint || { lat: ride.pickupLat, lng: ride.pickupLng };
    const url = Platform.select({
      ios: `maps:?daddr=${destination.lat},${destination.lng}`,
      android: `google.navigation:q=${destination.lat},${destination.lng}`,
      default: `https://www.google.com/maps/dir/?api=1&destination=${destination.lat},${destination.lng}`,
    });
    Linking.openURL(url);
  };

  // Turn-by-turn without a manual tap: the moment a ride is accepted, open
  // the device's Maps app heading to the pickup; the moment the trip starts,
  // re-open it heading to the drop-off. The in-app "Navigate" button still
  // works for re-opening it later (e.g. if the driver dismissed it).
  useEffect(() => {
    if (!ride || !validRideId) return;
    const phase =
      rideStatus === "started" || rideStatus === "in_progress"
        ? "dropoff"
        : rideStatus === "accepted"
        ? "pickup"
        : null;
    if (!phase) return;
    const key = `${validRideId}:${phase}`;
    if (autoNavigatedRef.current.has(key)) return;
    autoNavigatedRef.current.add(key);
    handleNavigate();
  }, [rideStatus, validRideId, ride]);

  const handleStatusUpdate = () => {
    if (!statusInfo.nextStatus) return;
    if (statusInfo.nextStatus === "completed" && ride?.paymentMethod === "cash") {
      const fare = ride.actualFare || ride.estimatedFare || "0.00";
      Alert.alert(
        "Collect Cash Payment",
        `Please collect ${rideCurrency} ${fare} from the customer before completing the ride.`,
        [
          { text: "Cancel", style: "cancel" },
          { text: "Cash Collected", onPress: () => updateStatusMutation.mutate("completed") },
        ]
      );
    } else {
      updateStatusMutation.mutate(statusInfo.nextStatus);
    }
  };

  const handleCancelRide = () => {
    Alert.alert("Cancel Ride", "Are you sure you want to cancel this ride?", [
      { text: "No", style: "cancel" },
      {
        text: "Yes, Cancel",
        style: "destructive",
        onPress: async () => {
          try {
            await apiRequest(`/api/rides/${validRideId}`, {
              method: "PATCH",
              body: JSON.stringify({ status: "cancelled", cancelledAt: new Date().toISOString() }),
              headers: { "Content-Type": "application/json" },
            });
            navigation.goBack();
          } catch (error: any) {
            Alert.alert("Error", error.message || "Failed to cancel ride");
          }
        },
      },
    ]);
  };

  const renderMap = () => {
    if (liteMode) {
      return (
        <View style={styles.map}>
          <LiteTripView
            pickupAddress={ride?.pickupAddress}
            dropoffAddress={ride?.dropoffAddress}
            statusTitle="Navigate your trip"
            statusSubtitle="Map is off to save data. Use the address above and your phone's map app to navigate."
          />
        </View>
      );
    }
    if (Platform.OS === "android") {
      return (
        <View style={styles.map}>
          <WebViewMap
            isDark={isDark}
            pickupLocation={ride ? { lat: Number(ride.pickupLat), lng: Number(ride.pickupLng) } : null}
            dropoffLocation={ride ? { lat: Number(ride.dropoffLat), lng: Number(ride.dropoffLng) } : null}
          />
        </View>
      );
    }
    if (Platform.OS === "web" || !mapsAvailable || !MapView) {
      return (
        <View style={[styles.mapPlaceholder, { backgroundColor: theme.backgroundElevated }]}>
          <Ionicons name="navigate-outline" size={48} color={theme.primary} />
          <ThemedText style={[styles.mapPlaceholderText, { color: theme.textSecondary }]}>
            {Platform.OS === "web" ? "Map view available in Expo Go" : "Navigate to pickup location"}
          </ThemedText>
        </View>
      );
    }
    return (
      <MapView
        ref={mapRef}
        style={styles.map}
        initialRegion={{
          latitude: Number(ride?.pickupLat) || 25.2048,
          longitude: Number(ride?.pickupLng) || 55.2708,
          latitudeDelta: 0.05,
          longitudeDelta: 0.05,
        }}
        showsUserLocation
      >
        {ride ? (
          <>
            <Marker
              coordinate={{ latitude: Number(ride.pickupLat), longitude: Number(ride.pickupLng) }}
              title="Pickup"
              pinColor={Colors.travonyGreen}
            />
            <Marker
              coordinate={{ latitude: Number(ride.dropoffLat), longitude: Number(ride.dropoffLng) }}
              title="Drop-off"
              pinColor={theme.error}
            />
          </>
        ) : null}
      </MapView>
    );
  };

  if (isLoading) {
    return (
      <ThemedView style={[styles.container, styles.centered]}>
        <ThemedText>Loading ride details...</ThemedText>
      </ThemedView>
    );
  }

  return (
    <ThemedView style={styles.container}>
      <View style={styles.mapContainer}>{renderMap()}</View>

      <View style={[styles.header, { top: insets.top + Spacing.md }]}>
        <Pressable
          style={[styles.backButton, { backgroundColor: theme.backgroundRoot }]}
          onPress={() => navigation.goBack()}
        >
          <Ionicons name="arrow-back-outline" size={24} color={theme.text} />
        </Pressable>
      </View>

      <ScrollView
        style={[styles.bottomPanel, { backgroundColor: theme.backgroundRoot }]}
        contentContainerStyle={{ paddingBottom: tabBarHeight + Spacing.lg }}
      >
        <View style={[styles.panelHandle, { backgroundColor: theme.border }]} />
        <StatusProgressStrip status={rideStatus ?? "accepted"} />

        {hasRideTerms(ride) ? (
          <View style={{ paddingHorizontal: Spacing.lg }}>
            <RideTermsCard terms={ride as any} />
          </View>
        ) : null}

        <View style={styles.statusHeader}>
          <View style={[styles.statusIndicator, { backgroundColor: Colors.travonyGreen }]} />
          <View style={styles.statusInfo}>
            <ThemedText style={styles.statusTitle}>{statusInfo.title}</ThemedText>
            <ThemedText style={[styles.statusSubtitle, { color: theme.textSecondary }]} numberOfLines={1}>
              {statusInfo.subtitle}
            </ThemedText>
          </View>
        </View>

        {isSharedTrip ? (
          <View style={[styles.sharedBanner, { backgroundColor: Colors.travonyGreen + "12" }]}>
            <View style={styles.sharedBannerHeader}>
              <Ionicons name="people-outline" size={18} color={Colors.travonyGreen} />
              <ThemedText style={[styles.sharedBannerTitle, { color: Colors.travonyGreen }]}>
                Shared ride · Rider {currentLegIndex >= 0 ? currentLegIndex + 1 : 1} of {sharedLegs.length}
              </ThemedText>
            </View>
            {sharedLegs.map((leg, idx) => {
              const isCurrent = leg.id === validRideId;
              const done = leg.status === "completed";
              const cancelled = leg.status === "cancelled";
              return (
                <View key={leg.id} style={styles.sharedStopRow}>
                  <View
                    style={[
                      styles.sharedStopDot,
                      {
                        backgroundColor: done
                          ? Colors.travonyGreen
                          : isCurrent
                          ? Colors.travonyGreen
                          : theme.border,
                      },
                    ]}
                  >
                    <ThemedText style={styles.sharedStopDotText}>{idx + 1}</ThemedText>
                  </View>
                  <View style={{ flex: 1 }}>
                    <ThemedText style={[styles.sharedStopText, { color: theme.text }]} numberOfLines={1}>
                      {leg.pickupAddress} → {leg.dropoffAddress}
                    </ThemedText>
                    <ThemedText style={[styles.sharedStopMeta, { color: theme.textMuted }]}>
                      {rideCurrency} {leg.actualFare || leg.estimatedFare || "0.00"}
                      {done ? " · Completed" : cancelled ? " · Cancelled" : isCurrent ? " · Current" : " · Waiting"}
                    </ThemedText>
                  </View>
                </View>
              );
            })}
          </View>
        ) : null}

        {ride && rideStops.length > 0 ? (
          <View style={[styles.otpBanner, { backgroundColor: Colors.travonyGreen + "12", flexDirection: "column", alignItems: "stretch" }]}>
            <ThemedText style={{ fontWeight: "700", marginBottom: 6 }}>
              {rideStops.length === 1 ? "1 stop before the drop-off" : `${rideStops.length} stops before the drop-off`}
            </ThemedText>
            {rideStops.map((st, i) => (
              <Pressable
                key={`${st.lat},${st.lng},${i}`}
                onPress={() => navigateTo(st.lat, st.lng)}
                accessibilityRole="button"
                accessibilityLabel={`Navigate to stop ${i + 1}`}
                style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 36 }}
              >
                <Ionicons name="navigate-outline" size={16} color={Colors.travonyGreen} />
                <ThemedText style={{ flex: 1 }} numberOfLines={1}>
                  {i + 1}. {st.address}
                </ThemedText>
              </Pressable>
            ))}
            <ThemedText style={{ marginTop: 4, color: theme.textMuted }}>Then: {ride.dropoffAddress}</ThemedText>
          </View>
        ) : null}

        {ride && rideStatus === "arriving" ? (
          <View style={[styles.otpBanner, { backgroundColor: Colors.travonyGreen + "12" }]}>
            <Ionicons name="shield-checkmark-outline" size={18} color={Colors.travonyGreen} />
            <View style={{ flex: 1 }}>
              <ThemedText style={[styles.otpBannerText, { color: Colors.travonyGreen }]}>
                Rider will show you a 4-digit code. Match it to start the trip.
              </ThemedText>
              {ride.otp ? (
                <View style={styles.otpCodeRow}>
                  <ThemedText style={[styles.otpCodeLabel, { color: Colors.travonyGreen }]}>
                    Expected code:
                  </ThemedText>
                  <ThemedText style={[styles.otpCode, { color: Colors.travonyGreen }]}>
                    {ride.otp}
                  </ThemedText>
                </View>
              ) : null}
            </View>
          </View>
        ) : null}

        {ride ? (
          <View style={[styles.customerInfo, { backgroundColor: theme.backgroundElevated }]}>
            <View style={styles.customerAvatar}>
              <Ionicons name="person-outline" size={20} color={theme.textMuted} />
            </View>
            <View style={styles.customerDetails}>
              <ThemedText style={styles.customerName} numberOfLines={1}>{ride.customer?.name || "Customer"}</ThemedText>
              <View style={{ flexDirection: "row", alignItems: "center", gap: Spacing.sm }}>
                <ThemedText style={[styles.fareAmount, { color: Colors.travonyGreen }]}>
                  {rideCurrency} {ride.estimatedFare || "0.00"}
                </ThemedText>
                {ride.paymentMethod === "cash" ? (
                  <View style={[styles.paymentBadge, { backgroundColor: theme.warning + "20" }]}>
                    <Ionicons name="cash-outline" size={12} color={theme.warning} />
                    <ThemedText style={{ ...Typography.smallBold, color: theme.warning }}>Cash</ThemedText>
                  </View>
                ) : ride.paymentMethod === "wallet" ? (
                  <View style={[styles.paymentBadge, { backgroundColor: theme.blockchain + "20" }]}>
                    <Ionicons name="wallet-outline" size={12} color={theme.blockchain} />
                    <ThemedText style={{ ...Typography.smallBold, color: theme.blockchain }}>Wallet</ThemedText>
                  </View>
                ) : ride.paymentMethod === "card" ? (
                  <View style={[styles.paymentBadge, { backgroundColor: theme.blockchain + "20" }]}>
                    <Ionicons name="card-outline" size={12} color={theme.blockchain} />
                    <ThemedText style={{ ...Typography.smallBold, color: theme.blockchain }}>Card</ThemedText>
                  </View>
                ) : ride.paymentMethod === "usdt" ? (
                  <View style={[styles.paymentBadge, { backgroundColor: theme.crypto + "20" }]}>
                    <ThemedText style={{ ...Typography.smallBold, color: theme.crypto }}>USDT</ThemedText>
                  </View>
                ) : null}
              </View>
            </View>
            <View style={styles.customerActions}>
              <Pressable
                style={[styles.actionButton, { borderColor: theme.border }]}
                onPress={handleCallCustomer}
              >
                <Ionicons name="call-outline" size={18} color={Colors.travonyGreen} />
              </Pressable>
              <Pressable
                style={[styles.chatButton, { backgroundColor: Colors.travonyGreen }]}
                onPress={() => {
                  markRead();
                  setChatVisible(true);
                }}
              >
                <Ionicons name="chatbubble-ellipses" size={18} color={theme.textOnPrimary} />
                <ThemedText style={styles.chatButtonLabel}>Chat</ThemedText>
                {unreadCount > 0 ? (
                  <View style={[styles.chatBadge, { backgroundColor: theme.error }]}>
                    <ThemedText style={styles.chatBadgeText}>
                      {unreadCount > 9 ? "9+" : unreadCount}
                    </ThemedText>
                  </View>
                ) : null}
              </Pressable>
            </View>
          </View>
        ) : null}

        <View style={styles.buttonSection}>
          {validRideId ? <GoLiveInAppButton rideId={validRideId} rideStatus={rideStatus} /> : null}
          {validRideId && ["accepted", "arriving", "started", "in_progress"].includes(rideStatus ?? "") ? (
            <SafetyBookmarkButton rideId={validRideId} />
          ) : null}
          {showLiveLocationBanner ? (
            <View style={[styles.liveLocationBanner, { backgroundColor: theme.backgroundSecondary, borderColor: Colors.travonyGreen }]}>
              <Ionicons name="locate" size={18} color={Colors.travonyGreen} />
              <ThemedText style={[styles.liveLocationBannerText, { color: theme.textPrimary }]}>
                Rider shared their exact live location — no need to call and ask where they are.
              </ThemedText>
            </View>
          ) : null}
          <Pressable
            style={[styles.navigateButton, { backgroundColor: Colors.travonyGreen }]}
            onPress={handleNavigate}
          >
            <Ionicons name="navigate" size={22} color={Colors.light.textOnPrimary} />
            <ThemedText style={styles.navigateButtonText}>
              Navigate to {(rideStatus === "started" || rideStatus === "in_progress") ? "Drop-off" : riderLivePoint ? "Rider's Live Spot" : "Pickup"}
            </ThemedText>
          </Pressable>

          {statusInfo.nextStatus ? (
            <Pressable
              style={[styles.primaryButton, { backgroundColor: theme.textPrimary }]}
              onPress={handleStatusUpdate}
              disabled={updateStatusMutation.isPending}
            >
              <ThemedText style={[styles.primaryButtonText, { color: theme.backgroundRoot }]}>
                {updateStatusMutation.isPending ? "Updating..." : statusInfo.action}
              </ThemedText>
            </Pressable>
          ) : null}

          {rideStatus !== "started" && rideStatus !== "in_progress" && rideStatus !== "completed" ? (
            <Pressable
              style={[styles.cancelButton, { borderColor: theme.error }]}
              onPress={handleCancelRide}
            >
              <ThemedText style={[styles.cancelButtonText, { color: theme.error }]}>Cancel Ride</ThemedText>
            </Pressable>
          ) : null}
        </View>
      </ScrollView>

      {user?.id && validRideId ? (
        <RideChat
          rideId={validRideId}
          visible={chatVisible}
          onClose={() => setChatVisible(false)}
          myUserId={user.id}
          otherPartyName={ride?.customer?.name || "your rider"}
        />
      ) : null}

      {showEarningsFlash ? (
        <Animated.View style={[styles.earningsFlash, earningsFlashStyle]}>
          <View style={[styles.earningsFlashCard, { backgroundColor: Colors.travonyGreen }]}>
            <ThemedText style={styles.earningsFlashFare}>
              {rideCurrency} {postRideFare} {postRideUnpaid ? "not paid yet" : "earned"}
            </ThemedText>
            {postRideUnpaid ? (
              <ThemedText style={styles.earningsFlashScore}>You are paid when the rider pays. Do not collect cash.</ThemedText>
            ) : null}
            {todayTotal ? (
              <ThemedText style={styles.earningsFlashTotal}>Today: {rideCurrency} {todayTotal}</ThemedText>
            ) : null}
            {rideTruthScore !== null ? (
              <ThemedText style={styles.earningsFlashScore}>
                Ride score: {rideTruthScore}/100
              </ThemedText>
            ) : null}
          </View>
        </Animated.View>
      ) : null}
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  centered: { justifyContent: "center", alignItems: "center" },
  mapContainer: { flex: 1 },
  map: { ...StyleSheet.absoluteFillObject },
  mapPlaceholder: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    gap: Spacing.md,
  },
  mapPlaceholderText: { ...Typography.body },
  header: {
    position: "absolute",
    left: Spacing.lg,
    zIndex: 10,
  },
  backButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    justifyContent: "center",
    alignItems: "center",
    ...Platform.select({
      ios: {
        shadowColor: Colors.black,
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.1,
        shadowRadius: 4,
      },
      android: { elevation: 4 },
    }),
  },
  bottomPanel: {
    borderTopLeftRadius: BorderRadius["2xl"],
    borderTopRightRadius: BorderRadius["2xl"],
    paddingTop: Spacing.lg,
    paddingHorizontal: Spacing.lg,
    ...Platform.select({
      ios: {
        shadowColor: Colors.black,
        shadowOffset: { width: 0, height: -2 },
        shadowOpacity: 0.1,
        shadowRadius: 8,
      },
      android: { elevation: 8 },
    }),
  },
  statusHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.md,
    marginBottom: Spacing.md,
  },
  statusIndicator: {
    width: 12,
    height: 12,
    borderRadius: 6,
  },
  statusInfo: { flex: 1 },
  panelHandle: {
    alignSelf: "center",
    width: 44,
    height: 5,
    borderRadius: 3,
    marginBottom: Spacing.lg,
  },
  statusTitle: {
    fontSize: 20,
    fontWeight: "800" as const,
    letterSpacing: -0.4,
    marginBottom: 2,
  },
  statusSubtitle: { ...Typography.body },
  otpBanner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: Spacing.sm,
    padding: Spacing.md,
    borderRadius: BorderRadius.lg,
    marginBottom: Spacing.lg,
  },
  sharedBanner: {
    padding: Spacing.md,
    borderRadius: BorderRadius.lg,
    marginBottom: Spacing.lg,
    gap: Spacing.sm,
  },
  sharedBannerHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    marginBottom: Spacing.xs,
  },
  sharedBannerTitle: {
    ...Typography.h4Heavy,
  },
  sharedStopRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
  },
  sharedStopDot: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: "center",
    justifyContent: "center",
  },
  sharedStopDotText: {
    ...Typography.captionBold,
    color: Colors.light.textOnPrimary,
  },
  sharedStopText: {
    ...Typography.smallBold,
  },
  sharedStopMeta: {
    ...Typography.small,
    ...Typography.caption,
  },
  otpBannerText: {
    ...Typography.h4,
    marginBottom: 4,
  },
  otpCodeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    marginTop: 4,
  },
  otpCodeLabel: {
    ...Typography.bodyMediumMedium,
  },
  otpCode: {
    ...Typography.h3,
    fontWeight: "800",
    letterSpacing: 4,
  },
  customerInfo: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.md,
    marginBottom: Spacing.xl,
    padding: Spacing.lg,
    borderRadius: BorderRadius.xl,
  },
  customerAvatar: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: "rgba(0,0,0,0.05)",
    justifyContent: "center",
    alignItems: "center",
  },
  customerDetails: { flex: 1 },
  customerName: { ...Typography.h4, marginBottom: 2 },
  fareAmount: { ...Typography.h4 },
  customerActions: {
    flexDirection: "row",
    gap: Spacing.sm,
  },
  actionButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  chatButton: {
    height: 44,
    borderRadius: 22,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: Spacing.md,
  },
  chatButtonLabel: {
    color: Colors.light.textOnPrimary,
    ...Typography.bodyHeavy,
  },
  chatBadge: {
    position: "absolute",
    top: -2,
    right: -2,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 4,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  chatBadgeText: {
    color: Colors.light.textOnPrimary,
    ...Typography.captionBold,
  },
  buttonSection: {
    gap: Spacing.sm,
    marginTop: Spacing.md,
  },
  liveLocationBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    padding: Spacing.sm,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
  },
  liveLocationBannerText: {
    ...Typography.small,
    flex: 1,
  },
  navigateButton: {
    height: 60,
    borderRadius: 30,
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "center",
    gap: Spacing.sm,
    ...Platform.select({
      ios: {
        shadowColor: Colors.travonyGreen,
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.3,
        shadowRadius: 8,
      },
      android: { elevation: 6 },
    }),
  },
  navigateButtonText: {
    ...Typography.button,
    color: Colors.light.textOnPrimary,
  },
  primaryButton: {
    height: 52,
    borderRadius: 26,
    justifyContent: "center",
    alignItems: "center",
  },
  primaryButtonText: {
    ...Typography.button,
  },
  cancelButton: {
    height: 44,
    borderRadius: 22,
    borderWidth: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  cancelButtonText: { ...Typography.button },
  paymentBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 10,
  },
  earningsFlash: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: "center",
    alignItems: "center",
    zIndex: 200,
    backgroundColor: "rgba(0,0,0,0.35)",
  },
  earningsFlashCard: {
    borderRadius: BorderRadius["2xl"],
    paddingHorizontal: Spacing.xl * 2,
    paddingVertical: Spacing.xl,
    alignItems: "center",
    gap: Spacing.sm,
    ...Platform.select({
      ios: {
        shadowColor: Colors.travonyGreen,
        shadowOffset: { width: 0, height: 8 },
        shadowOpacity: 0.4,
        shadowRadius: 16,
      },
      android: { elevation: 12 },
    }),
  },
  earningsFlashFare: {
    fontSize: 30,
    letterSpacing: -0.6,
    color: Colors.light.textOnPrimary,
    fontWeight: "800" as const,
  },
  earningsFlashTotal: {
    ...Typography.h4,
    color: "rgba(255,255,255,0.85)",
  },
  earningsFlashScore: {
    ...Typography.caption,
    color: "rgba(255,255,255,0.7)",
    marginTop: 2,
  },
});
