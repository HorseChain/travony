import { View, StyleSheet, ScrollView, Switch, Pressable, Alert, Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTabBarInset } from "@/hooks/useTabBarInset";
import { useHeaderHeight } from "@react-navigation/elements";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useState, useEffect } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigation } from "@react-navigation/native";
import Slider from "@react-native-community/slider";

import { ThemedView } from "@/components/ThemedView";
import { ThemedText } from "@/components/ThemedText";
import { LiteModeSetting } from "@/components/LiteModeSetting";
import { useTheme } from "@/hooks/useTheme";
import { useAuth } from "@/hooks/useAuth";
import { apiRequest, getApiUrl } from "@/lib/query-client";
import { Colors, Spacing, Typography, BorderRadius } from "@/constants/theme";
import { FEATURES } from "@/constants/features";

interface SettingItem {
  icon: keyof typeof Ionicons.glyphMap;
  label: string;
  subtitle?: string;
  type: "toggle" | "button";
  value?: boolean;
  onToggle?: (value: boolean) => void;
  onPress?: () => void;
}

export default function DriverAppSettingsScreen() {
  const insets = useSafeAreaInsets();
  const tabBarInset = useTabBarInset();
  const headerHeight = useHeaderHeight();
  const { theme } = useTheme();
  const { user, logout } = useAuth();
  const navigation = useNavigation<any>();

  const [pushNotifications, setPushNotifications] = useState(true);
  const [rideAlerts, setRideAlerts] = useState(true);
  const [earningsUpdates, setEarningsUpdates] = useState(true);
  const [soundEffects, setSoundEffects] = useState(true);
  const [vibration, setVibration] = useState(true);
  
  // Rating filter settings
  const [ratingFilterEnabled, setRatingFilterEnabled] = useState(false);
  const [minRiderRating, setMinRiderRating] = useState(4.0);

  // Prayer-Pause settings
  const [prayerPauseEnabled, setPrayerPauseEnabled] = useState(false);
  const [prayerPausePrayers, setPrayerPausePrayers] = useState<string[]>([
    "fajr",
    "dhuhr",
    "asr",
    "maghrib",
    "isha",
  ]);

  // Travony TV opt-in
  const [tvOptIn, setTvOptIn] = useState(false);

  // Fetch current driver settings
  const { data: driverData } = useQuery<any>({
    queryKey: ["/api/drivers/me"],
    enabled: !!user,
  });

  const { data: tvOptInData } = useQuery<any>({
    queryKey: ["/api/tv/opt-in"],
    enabled: !!user,
  });

  useEffect(() => {
    if (tvOptInData && typeof tvOptInData.optIn === "boolean") {
      setTvOptIn(tvOptInData.optIn);
    }
  }, [tvOptInData]);

  const updateTvOptIn = useMutation({
    mutationFn: async (optIn: boolean) =>
      apiRequest("/api/tv/opt-in", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ optIn }),
      }),
    onError: (error: any) => {
      setTvOptIn((v) => !v);
      Alert.alert("Error", error.message || "Failed to update Travony TV setting");
    },
  });

  const handleTvOptInToggle = (optIn: boolean) => {
    setTvOptIn(optIn);
    updateTvOptIn.mutate(optIn);
  };

  useEffect(() => {
    if (driverData) {
      setRatingFilterEnabled(driverData.minRiderRatingEnabled || false);
      setMinRiderRating(parseFloat(driverData.minRiderRating || "4.0"));
      setPrayerPauseEnabled(driverData.prayerPauseEnabled || false);
      if (driverData.prayerPausePrayers) {
        setPrayerPausePrayers(String(driverData.prayerPausePrayers).split(",").filter(Boolean));
      }
    }
  }, [driverData]);

  const updatePrayerPause = useMutation({
    mutationFn: async (data: { enabled?: boolean; prayers?: string[] }) =>
      apiRequest("/api/drivers/prayer-pause", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      }),
    onError: (error: any) => {
      Alert.alert("Error", error.message || "Failed to update Prayer-Pause");
    },
  });

  const handlePrayerPauseToggle = (enabled: boolean) => {
    setPrayerPauseEnabled(enabled);
    updatePrayerPause.mutate({ enabled, prayers: prayerPausePrayers });
  };

  const togglePauselPrayer = (prayer: string) => {
    setPrayerPausePrayers((prev) => {
      const next = prev.includes(prayer) ? prev.filter((p) => p !== prayer) : [...prev, prayer];
      if (next.length === 0) return prev;
      if (prayerPauseEnabled) {
        updatePrayerPause.mutate({ prayers: next });
      }
      return next;
    });
  };

  // Update rating filter mutation
  const updateRatingFilter = useMutation({
    mutationFn: async (data: { enabled: boolean; minRating: number }) => {
      const driverId = driverData?.id;
      if (!driverId) throw new Error("Driver not found");
      
      return apiRequest(`/api/drivers/${driverId}/rating-filter`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: data.enabled,
          minRating: data.minRating,
        }),
      });
    },
    onError: (error: any) => {
      Alert.alert("Error", error.message || "Failed to update rating filter");
    },
  });

  const handleRatingFilterToggle = (enabled: boolean) => {
    setRatingFilterEnabled(enabled);
    updateRatingFilter.mutate({ enabled, minRating: minRiderRating });
  };

  const handleMinRatingChange = (rating: number) => {
    const roundedRating = Math.round(rating * 10) / 10;
    setMinRiderRating(roundedRating);
  };

  const handleMinRatingSlidingComplete = (rating: number) => {
    const roundedRating = Math.round(rating * 10) / 10;
    if (ratingFilterEnabled) {
      updateRatingFilter.mutate({ enabled: true, minRating: roundedRating });
    }
  };

  const handleDeleteAccount = () => {
    const doDelete = async () => {
      try {
        await apiRequest("/api/account/delete", { method: "POST" });
        await logout();
      } catch (error: any) {
        const msg = error?.message || "Failed to delete account. Please try again.";
        if (Platform.OS === "web") {
          window.alert(msg);
        } else {
          Alert.alert("Couldn't Delete Account", msg);
        }
      }
    };
    const warning =
      "This permanently deletes your account. Your personal information and driver documents are removed immediately and cannot be recovered. Ride and payout records are anonymized.";
    if (Platform.OS === "web") {
      if (window.confirm(`Delete your account?\n\n${warning}`)) {
        doDelete();
      }
    } else {
      Alert.alert("Delete Account", warning, [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete Forever",
          style: "destructive",
          onPress: () =>
            Alert.alert(
              "Are you absolutely sure?",
              "Your account and personal data will be permanently deleted.",
              [
                { text: "Keep My Account", style: "cancel" },
                { text: "Yes, Delete", style: "destructive", onPress: doDelete },
              ]
            ),
        },
      ]);
    }
  };

  const showComingSoon = () => {
    const msg = "This feature is coming soon!";
    if (Platform.OS === "web") {
      window.alert(msg);
    } else {
      Alert.alert("Coming Soon", msg);
    }
  };

  const notificationSettings: SettingItem[] = [
    {
      icon: "notifications-outline",
      label: "Push Notifications",
      subtitle: "Receive route requests and updates",
      type: "toggle",
      value: pushNotifications,
      onToggle: setPushNotifications,
    },
    {
      icon: "car-outline",
      label: "Route Alerts",
      subtitle: "Get notified of new route requests",
      type: "toggle",
      value: rideAlerts,
      onToggle: setRideAlerts,
    },
    {
      icon: "cash-outline",
      label: "Earnings Updates",
      subtitle: "Receive payment and payout notifications",
      type: "toggle",
      value: earningsUpdates,
      onToggle: setEarningsUpdates,
    },
  ];

  const soundSettings: SettingItem[] = [
    {
      icon: "volume-high-outline",
      label: "Sound Effects",
      subtitle: "Play sounds for ride alerts",
      type: "toggle",
      value: soundEffects,
      onToggle: setSoundEffects,
    },
    {
      icon: "phone-portrait-outline",
      label: "Vibration",
      subtitle: "Vibrate for important alerts",
      type: "toggle",
      value: vibration,
      onToggle: setVibration,
    },
  ];

  const generalSettings: SettingItem[] = [
    {
      icon: "language-outline",
      label: "Language",
      subtitle: "English",
      type: "button",
      onPress: showComingSoon,
    },
    {
      icon: "moon-outline",
      label: "Dark Mode",
      subtitle: "Follow system settings",
      type: "button",
      onPress: showComingSoon,
    },
    {
      icon: "location-outline",
      label: "Location Services",
      subtitle: "Always enabled for ride tracking",
      type: "button",
      onPress: showComingSoon,
    },
    {
      icon: "videocam-outline",
      label: "Verify Native Broadcast (60s Self-Test)",
      subtitle: "Check camera, mic and live publishing on this phone",
      type: "button",
      onPress: () => navigation.navigate("BroadcastSelfTest"),
    },
  ];

  const renderSettingItem = (item: SettingItem, index: number, isLast: boolean) => (
    <Pressable
      key={index}
      style={[
        styles.settingItem,
        !isLast && styles.settingItemBorder,
        { borderBottomColor: theme.border },
      ]}
      onPress={item.type === "button" ? item.onPress : undefined}
      disabled={item.type === "toggle"}
    >
      <View style={[styles.settingIcon, { backgroundColor: Colors.travonyGreen + "20" }]}>
        <Ionicons name={item.icon} size={20} color={Colors.travonyGreen} />
      </View>
      <View style={styles.settingContent}>
        <ThemedText style={styles.settingLabel}>{item.label}</ThemedText>
        {item.subtitle ? (
          <ThemedText style={[styles.settingSubtitle, { color: theme.textSecondary }]}>
            {item.subtitle}
          </ThemedText>
        ) : null}
      </View>
      {item.type === "toggle" ? (
        <Switch
          value={item.value}
          onValueChange={item.onToggle}
          trackColor={{ false: theme.border, true: Colors.travonyGreen + "80" }}
          thumbColor={item.value ? Colors.travonyGreen : theme.textMuted}
        />
      ) : (
        <Ionicons name="chevron-forward-outline" size={20} color={theme.textMuted} />
      )}
    </Pressable>
  );

  return (
    <ThemedView style={styles.container}>
      <ScrollView
        contentContainerStyle={[
          styles.scrollContent,
          { paddingTop: headerHeight + Spacing.lg, paddingBottom: tabBarInset + 100 },
        ]}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.section}>
          <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
            NOTIFICATIONS
          </ThemedText>
          <View style={[styles.settingsCard, { backgroundColor: theme.backgroundElevated }]}>
            {notificationSettings.map((item, index) =>
              renderSettingItem(item, index, index === notificationSettings.length - 1)
            )}
          </View>
        </View>

        <View style={styles.section}>
          <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
            SOUNDS & HAPTICS
          </ThemedText>
          <View style={[styles.settingsCard, { backgroundColor: theme.backgroundElevated }]}>
            {soundSettings.map((item, index) =>
              renderSettingItem(item, index, index === soundSettings.length - 1)
            )}
          </View>
        </View>

        <View style={styles.section}>
          <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
            RIDE PREFERENCES
          </ThemedText>
          <View style={[styles.settingsCard, { backgroundColor: theme.backgroundElevated }]}>
            <View style={[styles.settingItem, styles.settingItemBorder, { borderBottomColor: theme.border }]}>
              <View style={[styles.settingIcon, { backgroundColor: Colors.travonyGreen + "20" }]}>
                <Ionicons name="star-outline" size={20} color={Colors.travonyGreen} />
              </View>
              <View style={styles.settingContent}>
                <ThemedText style={styles.settingLabel}>Rider Rating Filter</ThemedText>
                <ThemedText style={[styles.settingSubtitle, { color: theme.textSecondary }]}>
                  Only accept riders above minimum rating
                </ThemedText>
              </View>
              <Switch
                value={ratingFilterEnabled}
                onValueChange={handleRatingFilterToggle}
                trackColor={{ false: theme.border, true: Colors.travonyGreen + "80" }}
                thumbColor={ratingFilterEnabled ? Colors.travonyGreen : theme.textMuted}
              />
            </View>
            {ratingFilterEnabled ? (
              <View style={styles.sliderContainer}>
                <View style={styles.sliderHeader}>
                  <ThemedText style={[styles.settingSubtitle, { color: theme.textSecondary }]}>
                    Minimum rider rating
                  </ThemedText>
                  <View style={styles.ratingBadge}>
                    <Ionicons name="star" size={14} color={theme.warning} />
                    <ThemedText style={[styles.ratingValue, { color: theme.warning }]}>
                      {minRiderRating.toFixed(1)}
                    </ThemedText>
                  </View>
                </View>
                <Slider
                  style={styles.slider}
                  minimumValue={3.0}
                  maximumValue={5.0}
                  step={0.1}
                  value={minRiderRating}
                  onValueChange={handleMinRatingChange}
                  onSlidingComplete={handleMinRatingSlidingComplete}
                  minimumTrackTintColor={Colors.travonyGreen}
                  maximumTrackTintColor={theme.border}
                  thumbTintColor={Colors.travonyGreen}
                />
                <View style={styles.sliderLabels}>
                  <ThemedText style={[styles.sliderLabel, { color: theme.textMuted }]}>3.0</ThemedText>
                  <ThemedText style={[styles.sliderLabel, { color: theme.textMuted }]}>5.0</ThemedText>
                </View>
              </View>
            ) : null}
          </View>
          <View style={[styles.warningCard, { backgroundColor: theme.warning + "15" }]}>
            <Ionicons name="alert-circle-outline" size={16} color={theme.warning} />
            <ThemedText style={[styles.warningText, { color: theme.warning }]}>
              Setting a high minimum may reduce route requests
            </ThemedText>
          </View>
        </View>

        {FEATURES.prayerRides ? (
        <View style={styles.section}>
          <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
            PRAYER-PAUSE
          </ThemedText>
          <View style={[styles.settingsCard, { backgroundColor: theme.backgroundElevated }]}>
            <View
              style={[
                styles.settingItem,
                prayerPauseEnabled && styles.settingItemBorder,
                { borderBottomColor: theme.border },
              ]}
            >
              <View style={[styles.settingIcon, { backgroundColor: Colors.travonyGreen + "20" }]}>
                <Ionicons name="moon-outline" size={20} color={Colors.travonyGreen} />
              </View>
              <View style={styles.settingContent}>
                <ThemedText style={styles.settingLabel}>Prayer-Pause</ThemedText>
                <ThemedText style={[styles.settingSubtitle, { color: theme.textSecondary }]}>
                  30 min before prayer: no long trips, mosque rides first
                </ThemedText>
              </View>
              <Switch
                value={prayerPauseEnabled}
                onValueChange={handlePrayerPauseToggle}
                trackColor={{ false: theme.border, true: Colors.travonyGreen + "80" }}
                thumbColor={prayerPauseEnabled ? Colors.travonyGreen : theme.textMuted}
              />
            </View>
            {prayerPauseEnabled ? (
              <View style={styles.prayerChipsContainer}>
                <ThemedText style={[styles.settingSubtitle, { color: theme.textSecondary, marginBottom: Spacing.sm }]}>
                  Pause around these prayers
                </ThemedText>
                <View style={styles.prayerChipsRow}>
                  {[
                    { key: "fajr", label: "Fajr" },
                    { key: "dhuhr", label: "Dhuhr" },
                    { key: "asr", label: "Asr" },
                    { key: "maghrib", label: "Maghrib" },
                    { key: "isha", label: "Isha" },
                    { key: "jumuah", label: "Jumu'ah" },
                  ].map((p) => {
                    const active = prayerPausePrayers.includes(p.key);
                    return (
                      <Pressable
                        key={p.key}
                        style={[
                          styles.prayerChip,
                          {
                            backgroundColor: active ? Colors.travonyGreen : "transparent",
                            borderColor: active ? Colors.travonyGreen : theme.border,
                          },
                        ]}
                        onPress={() => togglePauselPrayer(p.key)}
                      >
                        <ThemedText
                          style={[styles.prayerChipText, { color: active ? theme.textOnPrimary : theme.textSecondary }]}
                        >
                          {p.label}
                        </ThemedText>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}
          </View>
        </View>
        ) : null}

        <View style={styles.section}>
          <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
            TRAVONY TV
          </ThemedText>
          <View style={[styles.settingsCard, { backgroundColor: theme.backgroundElevated }]}>
            <View style={styles.settingItem}>
              <View style={[styles.settingIcon, { backgroundColor: Colors.travonyGreen + "20" }]}>
                <Ionicons name="tv-outline" size={20} color={Colors.travonyGreen} />
              </View>
              <View style={styles.settingContent}>
                <ThemedText style={styles.settingLabel}>Feature me on Travony TV</ThemedText>
                <ThemedText style={[styles.settingSubtitle, { color: theme.textSecondary }]}>
                  Your live streams can be featured on the public TV channel
                </ThemedText>
              </View>
              <Switch
                value={tvOptIn}
                onValueChange={handleTvOptInToggle}
                trackColor={{ false: theme.border, true: Colors.travonyGreen + "80" }}
                thumbColor={tvOptIn ? Colors.travonyGreen : theme.textMuted}
              />
            </View>
          </View>
        </View>

        <View style={styles.section}>
          <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
            DATA & PERFORMANCE
          </ThemedText>
          <LiteModeSetting />
        </View>

        <View style={styles.section}>
          <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
            GENERAL
          </ThemedText>
          <View style={[styles.settingsCard, { backgroundColor: theme.backgroundElevated }]}>
            {generalSettings.map((item, index) =>
              renderSettingItem(item, index, index === generalSettings.length - 1)
            )}
          </View>
        </View>

        <View style={styles.section}>
          <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
            ACCOUNT
          </ThemedText>
          <View style={[styles.settingsCard, { backgroundColor: theme.backgroundElevated }]}>
            <Pressable style={styles.settingItem} onPress={handleDeleteAccount}>
              <View style={[styles.settingIcon, { backgroundColor: theme.error + "20" }]}>
                <Ionicons name="trash-outline" size={20} color={theme.error} />
              </View>
              <View style={styles.settingContent}>
                <ThemedText style={[styles.settingLabel, { color: theme.error }]}>
                  Delete Account
                </ThemedText>
                <ThemedText style={[styles.settingSubtitle, { color: theme.textSecondary }]}>
                  Permanently delete your account and personal data
                </ThemedText>
              </View>
              <Ionicons name="chevron-forward-outline" size={20} color={theme.textMuted} />
            </Pressable>
          </View>
        </View>

        <View style={[styles.infoCard, { backgroundColor: theme.backgroundElevated }]}>
          <Ionicons name="information-circle-outline" size={20} color={theme.textSecondary} />
          <ThemedText style={[styles.infoText, { color: theme.textSecondary }]}>
            Settings are stored locally on this device. Some features may require app restart.
          </ThemedText>
        </View>
      </ScrollView>
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: Spacing.lg,
  },
  section: {
    marginBottom: Spacing.xl,
  },
  sectionHeader: {
    ...Typography.captionBold,
    marginBottom: Spacing.sm,
    marginLeft: Spacing.sm,
  },
  settingsCard: {
    borderRadius: BorderRadius.xl,
    overflow: "hidden",
  },
  settingItem: {
    flexDirection: "row",
    alignItems: "center",
    padding: Spacing.md,
  },
  settingItemBorder: {
    borderBottomWidth: 1,
  },
  settingIcon: {
    width: 36,
    height: 36,
    borderRadius: 10,
    justifyContent: "center",
    alignItems: "center",
    marginRight: Spacing.md,
  },
  settingContent: {
    flex: 1,
  },
  settingLabel: {
    ...Typography.bodySmallMedium,
  },
  settingSubtitle: {
    ...Typography.small,
    marginTop: 2,
  },
  infoCard: {
    flexDirection: "row",
    borderRadius: BorderRadius.lg,
    padding: Spacing.md,
    gap: Spacing.sm,
  },
  infoText: {
    ...Typography.small,
    flex: 1,
  },
  sliderContainer: {
    padding: Spacing.md,
    paddingTop: 0,
  },
  sliderHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: Spacing.sm,
  },
  ratingBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  ratingValue: {
    ...Typography.h4Heavy,
  },
  slider: {
    width: "100%",
    height: 40,
  },
  sliderLabels: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: -Spacing.sm,
  },
  sliderLabel: {
    ...Typography.caption,
  },
  warningCard: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: BorderRadius.md,
    padding: Spacing.sm,
    marginTop: Spacing.sm,
    gap: Spacing.xs,
  },
  warningText: {
    ...Typography.small,
    flex: 1,
  },
  prayerChipsContainer: {
    padding: Spacing.md,
    paddingTop: Spacing.sm,
  },
  prayerChipsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: Spacing.sm,
  },
  prayerChip: {
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.full,
    borderWidth: 1,
  },
  prayerChipText: {
    ...Typography.labelBold,
  },
});
