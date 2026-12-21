/**
 * Verified Trip Receipt (GMP-1 + Calm Water).
 *
 * Shows the exact fare split settled for this ride, any automatic Fare Guardian
 * refund, and a collapsible "View Trip Verification" section backed by the
 * public trip verification endpoint (/api/v1/verify/trip/:id) and the signed
 * receipt check (/api/pqc-ledger/verify).
 *
 * Renders nothing when the ride has no settled receipt yet.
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

interface TripVerification {
  trip_id: string;
  chain?: { valid: boolean; head_state?: string | null; event_count?: number };
  ledger?: { seq?: number; recorded_at?: string };
  merkle?: { batched?: boolean };
}

interface VerifiedTripItem {
  id: string;
  receipt?: {
    currency: string;
    grossAmount: string;
    driverAmount: string;
    driverPercent: number;
    refundAmount: string | null;
  } | null;
}

interface VerifyResult {
  valid: boolean;
  reason: string | null;
  checks: { hashMatches: boolean; keyKnown: boolean; signatureValid: boolean; onLedger: boolean; chainLinked: boolean | null };
}

export function SignedReceiptCard({ rideId }: { rideId: string }) {
  const { theme } = useTheme();
  const [expanded, setExpanded] = useState(false);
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
        return null;
      }
    },
  });

  const { data: tripVerify } = useQuery<TripVerification | null>({
    queryKey: ["/api/v1/verify/trip", rideId],
    retry: false,
    queryFn: async () => {
      try {
        return await apiRequest(`/api/v1/verify/trip/${rideId}`);
      } catch {
        return null;
      }
    },
  });

  const { data: verifiedList } = useQuery<{ trips?: VerifiedTripItem[] } | null>({
    queryKey: ["/api/me/verified-trips"],
    retry: false,
    queryFn: async () => {
      try {
        return await apiRequest("/api/me/verified-trips");
      } catch {
        return null;
      }
    },
  });

  if (!receipt && !tripVerify) return null;

  const p = receipt?.payload;
  const matchedTrip = verifiedList?.trips?.find((t) => t.id === rideId);
  const riderReceipt = matchedTrip?.receipt || null;
  const gross = Number(p?.gross_fare ?? riderReceipt?.grossAmount ?? 0);
  const driverPay = Number(p?.driver_payout ?? riderReceipt?.driverAmount ?? 0);
  const driverPct = riderReceipt?.driverPercent ?? (gross > 0 ? Math.round((driverPay / gross) * 100) : 90);
  const currency = p?.currency || riderReceipt?.currency || "USD";
  const refundAmount = riderReceipt?.refundAmount || null;
  const green = Colors.travonyGreen;

  const check = async () => {
    if (!receipt) return;
    setChecking(true);
    setFailed(false);
    try {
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

  const checkRow = (ok: boolean | null | undefined, text: string) => (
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
        <Ionicons name="shield-checkmark" size={20} color={green} />
        <ThemedText style={styles.title}>Verified Receipt • {driverPct}% Paid to Driver</ThemedText>
      </View>

      {p || riderReceipt ? (
        <View style={styles.split}>
          <View style={styles.splitRow}>
            <ThemedText style={{ color: theme.textSecondary }}>Fare</ThemedText>
            <ThemedText style={styles.val}>
              {currency} {p ? p.gross_fare : riderReceipt?.grossAmount}
            </ThemedText>
          </View>
          <View style={styles.splitRow}>
            <ThemedText style={{ color: theme.textSecondary }}>Paid to driver ({driverPct}%)</ThemedText>
            <ThemedText style={[styles.val, { color: green }]}>
              {currency} {p ? p.driver_payout : riderReceipt?.driverAmount}
            </ThemedText>
          </View>
          {p && Number(p.partner_payout) > 0 ? (
            <View style={styles.splitRow}>
              <ThemedText style={{ color: theme.textSecondary }}>Partner share</ThemedText>
              <ThemedText style={styles.val}>
                {currency} {p.partner_payout}
              </ThemedText>
            </View>
          ) : null}
          {p ? (
            <View style={styles.splitRow}>
              <ThemedText style={{ color: theme.textSecondary }}>Platform share</ThemedText>
              <ThemedText style={styles.val}>
                {currency} {p.platform_fee}
              </ThemedText>
            </View>
          ) : null}
        </View>
      ) : null}

      {refundAmount ? (
        <View style={[styles.refundBox, { backgroundColor: green + "14", borderColor: green + "35" }]}>
          <Ionicons name="checkmark-circle" size={16} color={green} />
          <ThemedText style={[styles.refundText, { color: theme.text }]}>
            Route was longer than planned — we automatically refunded {currency} {refundAmount}.
          </ThemedText>
        </View>
      ) : null}

      <Pressable
        onPress={() => setExpanded((v) => !v)}
        accessibilityRole="button"
        accessibilityLabel="View Trip Verification"
        style={[styles.toggleRow, { borderTopColor: theme.border }]}
      >
        <ThemedText style={[styles.toggleText, { color: green }]}>View Trip Verification</ThemedText>
        <Ionicons name={expanded ? "chevron-up" : "chevron-down"} size={16} color={green} />
      </Pressable>

      {expanded ? (
        <View style={styles.verifyBody}>
          {tripVerify?.chain ? (
            checkRow(
              tripVerify.chain.valid,
              tripVerify.chain.valid
                ? "Trip record is intact and unchanged"
                : "Trip record could not be confirmed"
            )
          ) : null}
          {tripVerify?.ledger?.seq ? checkRow(true, `Recorded on the public ledger (#${tripVerify.ledger.seq})`) : null}
          {tripVerify?.merkle?.batched ? checkRow(true, "Included in a sealed public batch") : null}

          {result ? (
            <View style={{ marginTop: Spacing.xs }}>
              <ThemedText style={[styles.verdict, { color: result.valid ? green : Colors.light.error }]}>
                {result.valid ? "Receipt signature verified" : `Check failed: ${result.reason || "invalid"}`}
              </ThemedText>
              {checkRow(result.checks.hashMatches, "Receipt matches the recorded split")}
              {checkRow(result.checks.signatureValid, "Digital signature is valid")}
              {checkRow(result.checks.onLedger, "Recorded in the public ride log")}
            </View>
          ) : null}
          {failed ? (
            <ThemedText style={[styles.sub, { color: Colors.light.error }]}>
              Verification is unavailable right now. Try again soon.
            </ThemedText>
          ) : null}

          <View style={styles.actions}>
            {receipt ? (
              <Pressable
                style={[styles.btn, { backgroundColor: green, opacity: checking ? 0.6 : 1 }]}
                onPress={check}
                disabled={checking}
              >
                {checking ? (
                  <ActivityIndicator size="small" color={Colors.light.textOnPrimary} />
                ) : (
                  <ThemedText style={styles.btnText}>Check this receipt</ThemedText>
                )}
              </Pressable>
            ) : null}
            <Pressable
              style={[styles.btn, { borderWidth: 1, borderColor: theme.border }]}
              onPress={() => Linking.openURL(new URL(`/api/v1/verify/trip/${rideId}`, getApiUrl()).toString())}
            >
              <ThemedText style={{ color: theme.text, ...Typography.smallBold }}>Open public record</ThemedText>
            </Pressable>
          </View>
        </View>
      ) : null}
    </Card>
  );
}

const styles = StyleSheet.create({
  card: { marginBottom: Spacing.md },
  header: { flexDirection: "row", alignItems: "center", gap: Spacing.sm, marginBottom: Spacing.xs },
  title: { ...Typography.bodyBold, flex: 1 },
  sub: { ...Typography.small },
  split: { marginTop: Spacing.sm, gap: 6 },
  splitRow: { flexDirection: "row", justifyContent: "space-between" },
  val: { ...Typography.bodyBold },
  refundBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    marginTop: Spacing.md,
    padding: Spacing.sm,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
  },
  refundText: { ...Typography.small, flex: 1 },
  toggleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: Spacing.md,
    paddingTop: Spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  toggleText: { ...Typography.smallBold },
  verifyBody: { marginTop: Spacing.sm, gap: 4 },
  verdict: { ...Typography.smallBold, marginBottom: 4 },
  checkRow: { flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 2 },
  checkText: { ...Typography.small, flex: 1 },
  actions: { flexDirection: "row", gap: Spacing.sm, marginTop: Spacing.md },
  btn: { flex: 1, height: 42, borderRadius: BorderRadius.md, alignItems: "center", justifyContent: "center", paddingHorizontal: Spacing.sm },
  btnText: { ...Typography.smallBold, color: Colors.light.textOnPrimary },
});
