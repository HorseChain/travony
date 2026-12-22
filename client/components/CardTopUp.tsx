import React, { useState } from "react";
import { View, StyleSheet, Pressable, ActivityIndicator } from "react-native";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Card } from "@/components/Card";
import { ThemedText } from "@/components/ThemedText";
import { useTheme } from "@/hooks/useTheme";
import { useSavedCard } from "@/hooks/useSavedCard";
import { apiRequest } from "@/lib/query-client";
import { Spacing, BorderRadius, Typography } from "@/constants/theme";

const AMOUNTS = [25, 50, 100];

/**
 * Wallet screen block: save a card (on Stripe's own page) and add money from it.
 * Money is added only after Stripe confirms the payment. Hidden when card payments are off.
 */
export function CardTopUp() {
  const { theme } = useTheme();
  const queryClient = useQueryClient();
  const saved = useSavedCard();
  const [note, setNote] = useState<string | null>(null);
  const topup = useMutation({
    mutationFn: (amount: number) =>
      apiRequest("/api/payments/card/topup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amount, requestId: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}` }),
      }),
    onSuccess: (r: any) => {
      setNote(r?.status === "credited" ? `Added from ${r.paidWith}.` : "Your bank is still confirming. It will show here soon.");
      queryClient.invalidateQueries({ predicate: (q) => String(q.queryKey[0] || "").startsWith("/api/wallet") });
    },
    onError: (e: any) => setNote(e?.message || "Top-up failed."),
  });

  if (!saved.available) return null;

  return (
    <Card style={styles.card}>
      <View style={styles.header}>
        <Ionicons name="card-outline" size={22} color={theme.primary} />
        <ThemedText style={styles.title}>{saved.card ? saved.card.label : "Pay by card"}</ThemedText>
      </View>
      {saved.card ? (
        <>
          <ThemedText style={[styles.meta, { color: theme.textSecondary }]}>Add money to your wallet</ThemedText>
          <View style={styles.row}>
            {AMOUNTS.map((a) => (
              <Pressable
                key={a}
                accessibilityRole="button"
                disabled={topup.isPending}
                onPress={() => topup.mutate(a)}
                style={[styles.chip, { borderColor: theme.border, backgroundColor: theme.backgroundDefault, opacity: topup.isPending ? 0.5 : 1 }]}
              >
                <ThemedText style={styles.chipText}>+{saved.topupCurrency} {a}</ThemedText>
              </Pressable>
            ))}
          </View>
        </>
      ) : (
        <Pressable
          accessibilityRole="button"
          disabled={saved.adding}
          onPress={() => saved.addCard()}
          style={[styles.chip, { borderColor: theme.border, backgroundColor: theme.backgroundDefault, alignSelf: "flex-start" }]}
        >
          <ThemedText style={styles.chipText}>{saved.adding ? "Opening…" : "Add a card"}</ThemedText>
        </Pressable>
      )}
      {topup.isPending ? <ActivityIndicator color={theme.primary} /> : null}
      {note || saved.addError ? <ThemedText style={[styles.meta, { color: theme.textSecondary }]}>{note || saved.addError}</ThemedText> : null}
    </Card>
  );
}

const styles = StyleSheet.create({
  card: { marginBottom: Spacing.lg, padding: Spacing.lg, gap: Spacing.sm },
  header: { flexDirection: "row", alignItems: "center", gap: Spacing.sm },
  title: { ...Typography.h4 },
  meta: { ...Typography.small },
  row: { flexDirection: "row", gap: Spacing.sm, flexWrap: "wrap" },
  chip: { minHeight: 48, paddingHorizontal: Spacing.lg, borderRadius: BorderRadius.full, borderWidth: 1, justifyContent: "center" },
  chipText: { ...Typography.smallBold },
});
