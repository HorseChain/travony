import React from "react";
import { View, StyleSheet, Pressable, ActivityIndicator } from "react-native";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ThemedText } from "@/components/ThemedText";
import { useTheme } from "@/hooks/useTheme";
import { useSavedCard } from "@/hooks/useSavedCard";
import { useRidePayment } from "@/hooks/useRidePayment";
import { apiRequest } from "@/lib/query-client";
import { Spacing, BorderRadius, Typography } from "@/constants/theme";

/**
 * Shown to the rider when a finished ride is still unpaid (card declined, hold expired or
 * wallet short). Renders nothing otherwise.
 */
export function UnpaidRideNotice({ rideId, enabled = true }: { rideId: string; enabled?: boolean }) {
  const { theme } = useTheme();
  const queryClient = useQueryClient();
  const { data } = useRidePayment(rideId, enabled);
  const cardState = useSavedCard(data?.status === "unpaid");
  const pay = useMutation({
    mutationFn: (method: "wallet" | "card") =>
      apiRequest(`/api/rides/${rideId}/pay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method }),
      }),
    onSettled: () => {
      queryClient.invalidateQueries({
        predicate: (q) => /^\/api\/(rides|wallet|invoices)/.test(String(q.queryKey[0] || "")),
      });
    },
  });

  // "amount" is only sent with an unpaid status; drivers never see this component.
  if (data?.status !== "unpaid") return null;
  const savedCard = cardState.card ?? data.savedCard ?? null;

  const button = (label: string, onPress: () => void) => (
    <Pressable
      accessibilityRole="button"
      disabled={pay.isPending || cardState.adding}
      onPress={onPress}
      style={[styles.button, { borderColor: theme.border, backgroundColor: theme.backgroundDefault, opacity: pay.isPending ? 0.5 : 1 }]}
    >
      <ThemedText style={styles.buttonText}>{label}</ThemedText>
    </Pressable>
  );

  return (
    <View style={[styles.box, { borderColor: theme.warning, backgroundColor: theme.backgroundElevated }]}>
      <View style={styles.header}>
        <Ionicons name="alert-circle-outline" size={22} color={theme.warning} />
        <ThemedText style={styles.title}>
          Not paid yet: {data.currency} {data.amount?.toFixed(2)}
        </ThemedText>
      </View>
      <View style={styles.row}>
        {data.walletOk ? button("Pay from wallet", () => pay.mutate("wallet")) : null}
        {data.cardAvailable && savedCard ? button(`Pay with ${savedCard.label}`, () => pay.mutate("card")) : null}
        {data.cardAvailable ? button(savedCard ? "Use another card" : "Add a card", () => cardState.addCard()) : null}
      </View>
      {pay.isPending ? <ActivityIndicator color={theme.primary} /> : null}
      {pay.error || cardState.addError ? (
        <ThemedText style={[styles.error, { color: theme.textSecondary }]}>
          {(pay.error as Error | null)?.message || cardState.addError}
        </ThemedText>
      ) : null}
      {!data.walletOk && !data.cardAvailable ? (
        <ThemedText style={[styles.error, { color: theme.textSecondary }]}>Add money to your wallet, then pay here.</ThemedText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { borderWidth: 1, borderRadius: BorderRadius.md, padding: Spacing.lg, gap: Spacing.sm, marginVertical: Spacing.sm },
  header: { flexDirection: "row", alignItems: "center", gap: Spacing.sm },
  title: { ...Typography.h4, flex: 1 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: Spacing.sm },
  button: { minHeight: 48, paddingHorizontal: Spacing.lg, borderRadius: BorderRadius.full, borderWidth: 1, justifyContent: "center" },
  buttonText: { ...Typography.smallBold },
  error: { ...Typography.small },
});
