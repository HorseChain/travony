import React, { useState } from "react";
import {
  View,
  StyleSheet,
  ScrollView,
  Pressable,
  TextInput,
  Share,
  ActivityIndicator,
  Linking,
} from "react-native";
import { useHeaderHeight } from "@react-navigation/elements";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import * as Haptics from "expo-haptics";

import { ThemedText } from "@/components/ThemedText";
import { ThemedView } from "@/components/ThemedView";
import { useTheme } from "@/hooks/useTheme";
import { useTabBarInset } from "@/hooks/useTabBarInset";
import { Spacing, BorderRadius } from "@/constants/theme";
import { apiRequest } from "@/lib/query-client";

const HRS_COLOR = "#8B4513";
export const HRS_ME_KEY = "/api/hrs/me";

interface HistoryItem {
  id: string;
  kind: string;
  amountHrs: number;
  creditAed?: number;
  at: string;
  status: string;
  txHash?: string | null;
}

export interface HrsOverview {
  enabled: boolean;
  balanceHrs?: number;
  lifetimeEarnedHrs?: number;
  earnedTodayHrs?: number;
  linkedAddress?: string | null;
  deposits?: { open: boolean; rateAedPerHrs: number | null; minHrs: number; maxHrs: number };
  cashOut?: { minHrs: number; dailyCapHrs: number };
  rules?: {
    livePerMinuteHrs: number;
    liveMinMinutes: number;
    liveDailyCapHrs: number;
    riderRideRewardHrs: number;
    driverRideRewardHrs: number;
    rewardedRidesPerDay: number;
  };
  pendingWithdrawal?: string | null;
  history?: HistoryItem[];
}

interface DepositIntent {
  intentId: string;
  amountHrs: string;
  creditAed: number;
  platformAddress: string;
  expiresAt: string;
}

const KIND_LABEL: Record<string, string> = {
  live_earn: "Earned while live",
  ride_reward_rider: "Ride reward",
  ride_reward_driver: "Ride reward",
  withdraw: "Cash-out",
  withdraw_refund: "Cash-out returned",
  deposit: "Wallet top-up",
};

const fmtHrs = (n: number | undefined) =>
  (n ?? 0).toLocaleString("en-US", { maximumFractionDigits: 4 });

export default function HrsScreen() {
  const { theme } = useTheme();
  const headerHeight = useHeaderHeight();
  const tabBarInset = useTabBarInset();
  const queryClient = useQueryClient();

  const [notice, setNotice] = useState<string | null>(null);
  const [addressInput, setAddressInput] = useState("");
  const [cashAmount, setCashAmount] = useState("");
  const [topUpAmount, setTopUpAmount] = useState("");
  const [intent, setIntent] = useState<DepositIntent | null>(null);
  const [txHash, setTxHash] = useState("");
  const [editAddr, setEditAddr] = useState(false);

  const { data, isLoading } = useQuery<HrsOverview>({
    queryKey: [HRS_ME_KEY],
    refetchInterval: (q) => ((q.state.data as HrsOverview | undefined)?.pendingWithdrawal ? 6000 : false),
  });

  const flash = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 4200);
  };
  const refresh = () => queryClient.invalidateQueries({ queryKey: [HRS_ME_KEY] });
  const post = (url: string, body: object) =>
    apiRequest(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const linkMutation = useMutation({
    mutationFn: () => post("/api/wallet/link-eth-wallet", { ethWalletAddress: addressInput.trim() }),
    onSuccess: () => {
      setAddressInput("");
      setEditAddr(false);
      refresh();
      flash("Wallet address saved.");
    },
    onError: (e: any) => flash(e?.message || "Could not save that address."),
  });

  const withdrawMutation = useMutation({
    mutationFn: () => post("/api/hrs/withdraw", { amountHrs: Number(cashAmount) }),
    onSuccess: () => {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setCashAmount("");
      refresh();
      flash("Cash-out started. It arrives in your wallet in a few minutes.");
    },
    onError: (e: any) => flash(e?.message || "Could not start the cash-out."),
  });

  const intentMutation = useMutation({
    mutationFn: () => post("/api/hrs/deposit", { amountHrs: Number(topUpAmount) }),
    onSuccess: (res: DepositIntent) => setIntent(res),
    onError: (e: any) => flash(e?.message || "Could not start the top-up."),
  });

  const verifyMutation = useMutation({
    mutationFn: () => post("/api/hrs/deposit/verify", { intentId: intent!.intentId, txHash: txHash.trim() }),
    onSuccess: (res: any) => {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setIntent(null);
      setTxHash("");
      setTopUpAmount("");
      queryClient.invalidateQueries({ queryKey: ["/api/wallet/balance"] });
      refresh();
      flash(`Added AED ${Number(res.creditAed).toFixed(2)} to your wallet.`);
    },
    onError: (e: any) => flash(e?.message || "Could not confirm that transfer yet."),
  });

  if (isLoading || !data) {
    return (
      <ThemedView style={[styles.container, styles.center]}>
        <ActivityIndicator color={theme.primary} />
      </ThemedView>
    );
  }
  if (!data.enabled) {
    return (
      <ThemedView style={[styles.container, styles.center]}>
        <ThemedText style={{ color: theme.textSecondary }}>HRS is not available yet.</ThemedText>
      </ThemedView>
    );
  }

  const rules = data.rules!;
  const card = [styles.card, { backgroundColor: theme.backgroundElevated }];
  const input = [styles.input, { color: theme.text, borderColor: theme.border }];

  return (
    <ThemedView style={styles.container}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingTop: headerHeight + Spacing.xl,
          paddingBottom: tabBarInset + Spacing["3xl"],
          paddingHorizontal: Spacing.lg,
          gap: Spacing.lg,
        }}
      >
        {notice ? (
          <View style={[styles.notice, { backgroundColor: HRS_COLOR }]}>
            <ThemedText style={styles.noticeText}>{notice}</ThemedText>
          </View>
        ) : null}

        <View style={[styles.hero, { backgroundColor: HRS_COLOR }]}>
          <ThemedText style={styles.heroLabel}>Your HRS</ThemedText>
          <ThemedText style={styles.heroValue}>{fmtHrs(data.balanceHrs)}</ThemedText>
          <ThemedText style={styles.heroSub}>
            Earned today {fmtHrs(data.earnedTodayHrs)} · All time {fmtHrs(data.lifetimeEarnedHrs)}
          </ThemedText>
        </View>

        <View style={card}>
          <ThemedText style={styles.h}>How you earn</ThemedText>
          <Row icon="videocam-outline" color={theme.textSecondary}>
            {fmtHrs(rules.livePerMinuteHrs)} HRS for each minute you are live on a trip with a viewer watching (after{" "}
            {rules.liveMinMinutes} minutes, up to {fmtHrs(rules.liveDailyCapHrs)} a day).
          </Row>
          <Row icon="car-outline" color={theme.textSecondary}>
            Riders earn {fmtHrs(rules.riderRideRewardHrs)} HRS and drivers {fmtHrs(rules.driverRideRewardHrs)} HRS for each
            paid trip, up to {rules.rewardedRidesPerDay} trips a day.
          </Row>
        </View>

        <View style={card}>
          <ThemedText style={styles.h}>Add money with HRS</ThemedText>
          {data.deposits?.open ? (
            intent ? (
              <View style={{ gap: Spacing.sm }}>
                <ThemedText style={{ color: theme.textSecondary }}>
                  Send exactly this amount of HRS (Ethereum network) to the address below. The last digits make the
                  amount yours, so do not round it.
                </ThemedText>
                <ThemedText selectable style={styles.mono}>{intent.amountHrs} HRS</ThemedText>
                <ThemedText selectable style={[styles.mono, { fontSize: 12 }]}>{intent.platformAddress}</ThemedText>
                <ThemedText style={{ color: theme.textSecondary }}>
                  You will get AED {intent.creditAed.toFixed(2)} in your wallet. Then paste the transaction hash here.
                </ThemedText>
                <Pressable
                  onPress={() => Share.share({ message: intent.platformAddress })}
                  style={[styles.ghost, { borderColor: theme.border }]}
                >
                  <ThemedText>Share address</ThemedText>
                </Pressable>
                <TextInput
                  value={txHash}
                  onChangeText={setTxHash}
                  placeholder="Transaction hash (0x…)"
                  placeholderTextColor={theme.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={input}
                />
                <Pressable
                  disabled={verifyMutation.isPending || txHash.trim().length < 60}
                  onPress={() => verifyMutation.mutate()}
                  style={[styles.btn, { backgroundColor: HRS_COLOR, opacity: txHash.trim().length < 60 ? 0.5 : 1 }]}
                >
                  <ThemedText style={styles.btnText}>
                    {verifyMutation.isPending ? "Checking…" : "I sent it — confirm"}
                  </ThemedText>
                </Pressable>
                <Pressable onPress={() => setIntent(null)}>
                  <ThemedText style={{ color: theme.textSecondary, textAlign: "center" }}>Cancel</ThemedText>
                </Pressable>
              </View>
            ) : (
              <View style={{ gap: Spacing.sm }}>
                <ThemedText style={{ color: theme.textSecondary }}>
                  1 HRS = AED {data.deposits.rateAedPerHrs}. Top up between {data.deposits.minHrs} and{" "}
                  {data.deposits.maxHrs} HRS; the AED goes straight into your wallet to pay for rides.
                </ThemedText>
                <TextInput
                  value={topUpAmount}
                  onChangeText={setTopUpAmount}
                  placeholder="HRS amount"
                  placeholderTextColor={theme.textMuted}
                  keyboardType="numeric"
                  style={input}
                />
                <Pressable
                  disabled={intentMutation.isPending || !Number(topUpAmount)}
                  onPress={() => intentMutation.mutate()}
                  style={[styles.btn, { backgroundColor: HRS_COLOR, opacity: Number(topUpAmount) ? 1 : 0.5 }]}
                >
                  <ThemedText style={styles.btnText}>Start top-up</ThemedText>
                </Pressable>
              </View>
            )
          ) : (
            <ThemedText style={{ color: theme.textSecondary }}>Top-ups with HRS open soon.</ThemedText>
          )}
        </View>

        <View style={card}>
          <ThemedText style={styles.h}>Cash out</ThemedText>
          {!data.linkedAddress || editAddr ? (
            <View style={{ gap: Spacing.sm }}>
              <ThemedText style={{ color: theme.textSecondary }}>
                Add the Ethereum wallet address where your HRS should be sent.
              </ThemedText>
              <TextInput
                value={addressInput}
                onChangeText={setAddressInput}
                placeholder="0x…"
                placeholderTextColor={theme.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                style={input}
              />
              <Pressable
                disabled={linkMutation.isPending || addressInput.trim().length < 40}
                onPress={() => linkMutation.mutate()}
                style={[styles.btn, { backgroundColor: HRS_COLOR, opacity: addressInput.trim().length < 40 ? 0.5 : 1 }]}
              >
                <ThemedText style={styles.btnText}>Save address</ThemedText>
              </Pressable>
            </View>
          ) : (
            <View style={{ gap: Spacing.sm }}>
              <ThemedText style={{ color: theme.textSecondary }} numberOfLines={1}>
                To {data.linkedAddress.slice(0, 8)}…{data.linkedAddress.slice(-6)}
              </ThemedText>
              <ThemedText style={{ color: theme.textMuted, fontSize: 13 }}>
                Minimum {data.cashOut?.minHrs} HRS · up to {data.cashOut?.dailyCapHrs} HRS a day
              </ThemedText>
              {data.pendingWithdrawal ? (
                <ThemedText style={{ color: theme.textSecondary }}>A cash-out is on its way…</ThemedText>
              ) : (
                <>
                  <TextInput
                    value={cashAmount}
                    onChangeText={setCashAmount}
                    placeholder="HRS amount"
                    placeholderTextColor={theme.textMuted}
                    keyboardType="numeric"
                    style={input}
                  />
                  <Pressable
                    disabled={withdrawMutation.isPending || !Number(cashAmount)}
                    onPress={() => withdrawMutation.mutate()}
                    style={[styles.btn, { backgroundColor: HRS_COLOR, opacity: Number(cashAmount) ? 1 : 0.5 }]}
                  >
                    <ThemedText style={styles.btnText}>
                      {withdrawMutation.isPending ? "Starting…" : "Cash out"}
                    </ThemedText>
                  </Pressable>
                </>
              )}
              <Pressable onPress={() => setEditAddr(true)}>
                <ThemedText style={{ color: theme.textSecondary, fontSize: 13 }}>Change address</ThemedText>
              </Pressable>
            </View>
          )}
        </View>

        <View style={card}>
          <ThemedText style={styles.h}>History</ThemedText>
          {data.history && data.history.length ? (
            data.history.map((h) => (
              <Pressable
                key={`${h.kind}-${h.id}`}
                disabled={!h.txHash}
                onPress={() => h.txHash && Linking.openURL(`https://etherscan.io/tx/${h.txHash}`)}
                style={[styles.histRow, { borderColor: theme.border }]}
              >
                <View style={{ flex: 1 }}>
                  <ThemedText>{KIND_LABEL[h.kind] || h.kind}</ThemedText>
                  <ThemedText style={{ color: theme.textMuted, fontSize: 12 }}>
                    {new Date(h.at).toLocaleDateString()}
                    {h.status === "pending" ? " · on its way" : h.status === "failed" ? " · returned" : ""}
                  </ThemedText>
                </View>
                <ThemedText style={{ fontWeight: "700", color: h.amountHrs >= 0 && h.kind !== "deposit" ? theme.success : theme.text }}>
                  {h.kind === "deposit"
                    ? `AED ${Number(h.creditAed).toFixed(2)}`
                    : `${h.amountHrs > 0 ? "+" : ""}${fmtHrs(h.amountHrs)} HRS`}
                </ThemedText>
              </Pressable>
            ))
          ) : (
            <ThemedText style={{ color: theme.textSecondary }}>
              Nothing yet. Go live on a trip or finish a paid ride to earn your first HRS.
            </ThemedText>
          )}
        </View>
      </ScrollView>
    </ThemedView>
  );
}

function Row({ icon, color, children }: { icon: any; color: string; children: React.ReactNode }) {
  return (
    <View style={styles.row}>
      <Ionicons name={icon} size={20} color={color} />
      <ThemedText style={[styles.rowText, { color }]}>{children}</ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  center: { alignItems: "center", justifyContent: "center" },
  hero: { borderRadius: BorderRadius.lg, padding: Spacing.xl },
  heroLabel: { color: "#fff", opacity: 0.85 },
  heroValue: { color: "#fff", fontSize: 38, fontWeight: "800", lineHeight: 46 },
  heroSub: { color: "#fff", opacity: 0.85, fontSize: 13 },
  card: { borderRadius: BorderRadius.lg, padding: Spacing.lg, gap: Spacing.sm },
  h: { fontSize: 17, fontWeight: "700" },
  row: { flexDirection: "row", gap: Spacing.sm, alignItems: "flex-start" },
  rowText: { flex: 1, fontSize: 14 },
  input: {
    borderWidth: 1,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    height: Spacing.inputHeight,
  },
  btn: { height: Spacing.buttonHeight, borderRadius: BorderRadius.full, alignItems: "center", justifyContent: "center" },
  btnText: { color: "#fff", fontWeight: "700" },
  ghost: { borderWidth: 1, borderRadius: BorderRadius.full, alignItems: "center", paddingVertical: Spacing.sm },
  mono: { fontFamily: "monospace", fontSize: 16, fontWeight: "700" },
  histRow: { flexDirection: "row", alignItems: "center", paddingVertical: Spacing.sm, borderBottomWidth: StyleSheet.hairlineWidth },
  notice: { padding: Spacing.md, borderRadius: BorderRadius.md },
  noticeText: { color: "#fff", textAlign: "center" },
});
