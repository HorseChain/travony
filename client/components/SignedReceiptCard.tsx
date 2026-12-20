/**
 * Signed ride receipt. Shows the exact fare split that was written to the
 * public ledger and lets the rider check it: hash, ML-DSA-65 signature, key id
 * and chain position. The check runs on Travony's verify endpoint; the same
 * receipt can be checked independently at noderoad.net/ledger.
 *
 * Renders nothing when the ride has no signed receipt (older rides, rides not
 * yet settled), so it never shows an empty or invented state.
 */
import React, { useState } from "react";
import { View, StyleSheet, Pressable, ActivityIndicator, Linking } from "react-native";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useQuery } from "@tanstack/react-query";

import { ThemedText } from "@/components/ThemedText";
import { Card } from "@/components/Card";
import { useTheme } from "@/hooks/useTheme";
import { Colors, Spacing, Typography, BorderRadius } from "@/constants/theme";
import { apiRequest, getApiUrl } from "@/lib/query-client";

interface Receipt {
  payload: {
    seq?: number;
    currency: string;
    gross_fare: string;
    driver_payout: string;
    partner_payout: string;
    platform_fee: string;
  };
  hash: string;
  signing_key_id: string;
  signature: string;
}

interface VerifyResult {
  valid: boolean;
  reason: string | null;
  checks: { hashMatches: boolean; keyKnown: boolean; signatureValid: boolean; onLedger: boolean; chainLinked: boolean | null };
}

export function SignedReceiptCard({ rideId }: { rideId: string }) {
  const { theme } = useTheme();
  const [result, setResult] = useState<VerifyResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState(false);

  const { data: receipt } = useQuery<Receipt | null>({
    queryKey: ["/api/rides", rideId, "pqc-receipt"],
    retry: false,
    queryFn: async () => {
      try {
        return await apiRequest(`/api/rides/${rideId}/pqc-receipt`);
      } catch {
        return null; // no signed receipt for this ride
      }
    },
  });

  if (!receipt) return null;
  const p = receipt.payload;
  const green = Colors.travonyGreen;

  const check = async () => {
    setChecking(true);
    setFailed(false);
    try {
      // A receipt that fails the check comes back as HTTP 422 with the same body
      // shape, so read the JSON whatever the status is.
      const res = await fetch(new URL("/api/pqc-ledger/verify", getApiUrl()).toString(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          payload: receipt.payload,
          signature: receipt.signature,
          signing_key_id: receipt.signing_key_id,
          hash: receipt.hash,
        }),
      });
      const json = await res.json();
      if (json && json.checks) setResult(json as VerifyResult);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setChecking(false);
    }
  };

  const line = (ok: boolean | null | undefined, text: string) => (
    <View style={styles.checkRow} key={text}>
      <Ionicons
        name={ok === null || ok === undefined ? "remove-circle-outline" : ok ? "checkmark-circle" : "close-circle"}
        size={16}
        color={ok ? green : ok === false ? Colors.light.error : theme.textMuted}
      />
      <ThemedText style={[styles.checkText, { color: theme.textSecondary }]}>{text}</ThemedText>
    </View>
  );

  return (
    <Card style={styles.card}>
      <View style={styles.header}>
        <Ionicons name="shield-checkmark-outline" size={20} color={green} />
        <ThemedText style={styles.title}>Signed ride receipt</ThemedText>
      </View>
      <ThemedText style={[styles.sub, { color: theme.textMuted }]}>
        This is how your fare was split. It is recorded on the public ledger, signed with ML-DSA-65 (a post-quantum signature).
      </ThemedText>

      <View style={styles.split}>
        <View style={styles.splitRow}>
          <ThemedText style={{ color: theme.textSecondary }}>Fare</ThemedText>
          <ThemedText style={styles.val}>{p.currency} {p.gross_fare}</ThemedText>
        </View>
        <View style={styles.splitRow}>
          <ThemedText style={{ color: theme.textSecondary }}>Driver</ThemedText>
          <ThemedText style={[styles.val, { color: green }]}>{p.currency} {p.driver_payout}</ThemedText>
        </View>
        {Number(p.partner_payout) > 0 ? (
          <View style={styles.splitRow}>
            <ThemedText style={{ color: theme.textSecondary }}>Partner commission</ThemedText>
            <ThemedText style={styles.val}>{p.currency} {p.partner_payout}</ThemedText>
          </View>
        ) : null}
        <View style={styles.splitRow}>
          <ThemedText style={{ color: theme.textSecondary }}>Platform fee</ThemedText>
          <ThemedText style={styles.val}>{p.currency} {p.platform_fee}</ThemedText>
        </View>
      </View>

      <ThemedText style={[styles.hash, { color: theme.textMuted }]} numberOfLines={1}>
        {receipt.signing_key_id} · {receipt.hash.slice(0, 16)}…
      </ThemedText>

      {result ? (
        <View style={{ marginTop: Spacing.sm }}>
          <ThemedText style={[styles.verdict, { color: result.valid ? green : Colors.light.error }]}>
            {result.valid ? "Valid receipt" : `Not valid: ${result.reason || "check failed"}`}
          </ThemedText>
          {line(result.checks.hashMatches, "Hash matches the receipt")}
          {line(result.checks.keyKnown, `Signing key is known (${receipt.signing_key_id})`)}
          {line(result.checks.signatureValid, "Signature is valid for that key")}
          {line(result.checks.onLedger, "Entry is on the public ledger")}
          {line(result.checks.chainLinked, result.checks.chainLinked === null ? "Chain position not checked" : "Chain link to the previous entry is intact")}
        </View>
      ) : null}
      {failed ? (
        <ThemedText style={[styles.sub, { color: Colors.light.error }]}>Verification is unavailable right now. Try again soon.</ThemedText>
      ) : null}

      <View style={styles.actions}>
        <Pressable style={[styles.btn, { backgroundColor: green, opacity: checking ? 0.6 : 1 }]} onPress={check} disabled={checking}>
          {checking ? <ActivityIndicator size="small" color={Colors.light.textOnPrimary} /> : <ThemedText style={styles.btnText}>Check this receipt</ThemedText>}
        </Pressable>
        <Pressable
          style={[styles.btn, { borderWidth: 1, borderColor: theme.border }]}
          onPress={() => Linking.openURL(new URL("/ledger", getApiUrl()).toString())}
        >
          <ThemedText style={{ color: theme.text }}>Open public ledger</ThemedText>
        </Pressable>
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  card: { marginBottom: Spacing.md },
  header: { flexDirection: "row", alignItems: "center", gap: Spacing.sm, marginBottom: Spacing.xs },
  title: { ...Typography.bodyBold },
  sub: { ...Typography.small },
  split: { marginTop: Spacing.md, gap: 6 },
  splitRow: { flexDirection: "row", justifyContent: "space-between" },
  val: { ...Typography.bodyBold },
  hash: { ...Typography.small, marginTop: Spacing.sm },
  verdict: { ...Typography.bodyBold, marginBottom: 4 },
  checkRow: { flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 2 },
  checkText: { ...Typography.small, flex: 1 },
  actions: { flexDirection: "row", gap: Spacing.sm, marginTop: Spacing.md },
  btn: { flex: 1, height: 42, borderRadius: BorderRadius.md, alignItems: "center", justifyContent: "center" },
  btnText: { ...Typography.smallBold, color: Colors.light.textOnPrimary },
});
