import { View, StyleSheet } from "react-native";
import Ionicons from "@expo/vector-icons/Ionicons";
import { ThemedText } from "@/components/ThemedText";
import { useTheme } from "@/hooks/useTheme";
import { Colors, Spacing, Typography, BorderRadius } from "@/constants/theme";

export interface RideTerms {
  corridorName?: string | null;
  arrivalDeadline?: string | null;
  hubType?: string | null;
  lockedDriverPayout?: string | null;
  corridorRebate?: string | null;
  amountDue?: string | null;
  groupRiders?: number | null;
  multiRiderBonus?: string | null;
  groupDriverPayout?: string | null;
  currency?: string | null;
}

const HUB_LABEL: Record<string, string> = {
  airport: "Airport",
  university: "University",
  mosque: "Mosque (wudu buffer)",
  station: "Station",
  mall: "Mall",
  hospital: "Hospital",
  other: "Hub",
};

function formatDeadline(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

/** True when a ride carries anything worth showing in this card. */
export function hasRideTerms(t: RideTerms | null | undefined): boolean {
  return !!t && !!(t.corridorName || t.arrivalDeadline || t.hubType);
}

/**
 * Corridor, arrival deadline, hub type and the payout locked at booking.
 * Every number comes from the server; nothing is calculated here.
 */
export function RideTermsCard({ terms }: { terms: RideTerms }) {
  const { theme } = useTheme();
  const cur = terms.currency || "AED";
  const locked = terms.lockedDriverPayout != null ? Number(terms.lockedDriverPayout) : null;
  const bonus = terms.multiRiderBonus != null ? Number(terms.multiRiderBonus) : 0;
  const rebate = terms.corridorRebate != null ? Number(terms.corridorRebate) : 0;
  const deadline = terms.arrivalDeadline ? formatDeadline(terms.arrivalDeadline) : "";
  const hub = terms.hubType ? HUB_LABEL[terms.hubType] || terms.hubType : "";

  return (
    <View style={[styles.card, { backgroundColor: theme.backgroundElevated, borderColor: theme.border }]}>
      {terms.corridorName ? (
        <View style={styles.row}>
          <Ionicons name="trail-sign-outline" size={14} color={Colors.travonyGreen} />
          <ThemedText style={styles.strong} numberOfLines={1}>{terms.corridorName}</ThemedText>
        </View>
      ) : null}
      {hub || deadline ? (
        <View style={styles.row}>
          <Ionicons name="time-outline" size={14} color={theme.textMuted} />
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {[hub, deadline ? `Arrive by ${deadline}` : ""].filter(Boolean).join(" · ")}
          </ThemedText>
        </View>
      ) : null}
      {locked != null ? (
        <View style={styles.row}>
          <Ionicons name="lock-closed-outline" size={14} color={Colors.travonyGreen} />
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            Locked payout {cur} {locked.toFixed(2)}
            {bonus > 0 ? ` + ${cur} ${bonus.toFixed(2)} multi-rider bonus` : ""}
          </ThemedText>
        </View>
      ) : null}
      {terms.groupRiders && terms.groupRiders > 1 ? (
        <View style={styles.row}>
          <Ionicons name="people-outline" size={14} color={Colors.travonyGreen} />
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {terms.groupRiders} riders matched
            {terms.groupDriverPayout ? ` · you earn ${cur} ${Number(terms.groupDriverPayout).toFixed(2)}` : ""}
          </ThemedText>
        </View>
      ) : null}
      {rebate > 0 && terms.amountDue != null ? (
        <View style={styles.row}>
          <Ionicons name="pricetag-outline" size={14} color={theme.textMuted} />
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            Rider rebate {cur} {rebate.toFixed(2)} · collect {cur} {Number(terms.amountDue).toFixed(2)}
          </ThemedText>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderRadius: BorderRadius.md,
    padding: Spacing.sm,
    gap: 4,
    marginBottom: Spacing.sm,
  },
  row: { flexDirection: "row", alignItems: "center", gap: Spacing.xs },
  strong: { ...Typography.smallBold, flexShrink: 1 },
  small: { ...Typography.small, flexShrink: 1 },
});
