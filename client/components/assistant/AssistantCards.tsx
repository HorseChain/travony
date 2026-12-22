import React, { useState } from "react";
import { View, StyleSheet, Pressable, ActivityIndicator } from "react-native";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useNavigation } from "@react-navigation/native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ThemedText } from "@/components/ThemedText";
import { useTheme } from "@/hooks/useTheme";
import { useAuth } from "@/hooks/useAuth";
import { useLiteMode, litePollMs } from "@/hooks/useLiteMode";
import { apiRequest } from "@/lib/query-client";
import { formatMoney } from "@/lib/formatMoney";
import { describeAddOns, type PriceAddOn } from "@/lib/addOns";
import { CW1Button, CW1ActionStack, CW1DisclosureLink, CW1Pill } from "@/components/cw1/CW1";
import { FEATURES } from "@/constants/features";
import { useSavedCard, type SavedCardInfo } from "@/hooks/useSavedCard";
import { UnpaidRideNotice } from "@/components/UnpaidRideNotice";
import { SeatRelayCard, SeatTripCard, type SeatRelayCardData, type SeatTripCardData } from "@/components/assistant/SeatCards";
import { MessagesCard, type MessagesCardData } from "@/components/assistant/MessagesCard";
import { Colors, Spacing, BorderRadius, Typography, Shadows } from "@/constants/theme";

// ============================================================================
// Assistant cards — the interactive layer of the AI home. Every number shown
// here came from the deterministic backend; the Confirm button is the ONLY
// path that creates a ride, and it hits the existing POST /api/rides endpoint.
// ============================================================================

export interface AssistantPoint {
  address: string;
  lat: number;
  lng: number;
}

export interface BookingCardData {
  type: "booking";
  pickup: AssistantPoint;
  dropoff: AssistantPoint;
  /** Extra stops between pickup and dropoff, in order. */
  stops?: AssistantPoint[];
  vehicleType: string;
  regionCode: string;
  currency: string;
  fare: number;
  platformFee: number;
  driverEarnings: number;
  distanceKm: number;
  durationMin: number;
  surgeMultiplier: number;
  addOns?: PriceAddOn[];
  priceExplanation: string[];
  walletBalance: number;
  /** The rider's saved card, if any, and whether card payment can be offered for this quote. */
  savedCard?: SavedCardInfo | null;
  cardAvailable?: boolean;
  confirmPayload: Record<string, any>;
  /** True only when pickup falls in an enforced zone requiring both permit + insurance. */
  licensedAndInsured?: boolean;
}

export type AssistantCardData =
  | BookingCardData
  | { type: "places"; places: Array<AssistantPoint & { label: string; icon: string; reason: string }>; mapOption?: boolean }
  | { type: "action"; action: string; label: string }
  | { type: "live_ride"; rideId: string; status?: string }
  | SeatRelayCardData
  | SeatTripCardData
  | MessagesCardData
  | { type: "wallet"; balance: string; currency: string; transactions: Array<{ id: string; type: string; amount: string; currency: string; description: string; status: string; createdAt: string }>; savedCard?: SavedCardInfo | null; cardAvailable?: boolean }
  | { type: "rides"; rides: Array<{ id: string; pickupAddress: string; dropoffAddress: string; fare: string; currency: string; status: string; createdAt: string; hasBlockchainProof: boolean }> }
  | { type: "coffee"; items: Array<{ id: string; name: string; basePrice: number; currency: string; description: string; category: string }>; orderId?: string; status?: string }
  | { type: "prayer"; subscriptions: Array<{ id: string; mosqueName: string; prayers: string; status: string }> }
  | { type: "arrival"; arrivals: Array<{ id: string; label: string; destAddress: string; mode: string; arriveTimeLocal: string | null; arriveAtUtc: string | null; status: string }> }
  | { type: "arrival_plan"; plan: any; requestBody: Record<string, any>; isFlight: boolean }
  | { type: "rewards"; coins: number; diamonds: number; streakDay: number; checkedInToday: boolean; nextCheckInCoins: number; cashableAed: string }
  | { type: "missions"; missions: Array<{ key: string; name: string; coins: number; completed: boolean }> }
  | { type: "earnings"; days: number; totalAed: string; rideCount: number; rides: Array<{ to: string; earnings: string; date: string }> }
  | { type: "ladder"; targetName: string; totalContributed: number; currency: string; progressPercent: number; qualified: boolean; agentMessage: string }
  | { type: "pending_rides"; rides: Array<{ id: string; pickup: string; dropoff: string; fare: string; distance: string | null }> }
  | { type: "coffee_orders"; orders: Array<{ id: string; item: string; size: string | null; type: string | null; totalAmount: string | null; deliveryAddress: string | null }> }
  | { type: "live"; streams: Array<{ postId: string; name: string; city: string | null; viewerCount: number }> }
  | { type: "trending"; routes: Array<{ label: string; city: string | null; rising: boolean }>; terms: Array<{ label: string }> };

export interface AssistantCardHandlers {
  onPickPlace: (place: AssistantPoint & { label?: string }) => void;
  onBooked: (rideId: string) => void;
  onEvent: (intent: string, accepted: boolean, destination?: AssistantPoint) => void;
  /**
   * Shared booking claim between the card's Confirm button and the parent's
   * voice-confirm path. Returns false when another booking attempt is already
   * in flight — the caller must NOT start its own request. Call releaseBooking
   * only after a claimed attempt fails (success keeps the claim consumed).
   */
  claimBooking?: () => boolean;
  releaseBooking?: () => void;
  /** The payment chip picked on a booking card, so a spoken "yes" pays the same way. */
  onPaymentChosen?: (card: object, method: "cash" | "wallet" | "card") => void;
}

function CardShell({ children }: { children: React.ReactNode }) {
  const { theme } = useTheme();
  return (
    <View style={[styles.card, { backgroundColor: theme.backgroundElevated, borderColor: theme.border }]}>
      {children}
    </View>
  );
}

function RowButton({
  label,
  onPress,
  tone = "default",
}: {
  label: string;
  onPress: () => void;
  tone?: "default" | "primary";
}) {
  return (
    <View style={styles.rowButtonWrap}>
      <CW1Button label={label} onPress={onPress} variant={tone === "primary" ? "primary" : "secondary"} />
    </View>
  );
}

// ---------------------------------------------------------------------------
// Booking card — compact quote → expandable breakdown → explicit Confirm.
// ---------------------------------------------------------------------------
function BookingCard({ card, handlers }: { card: BookingCardData; handlers: AssistantCardHandlers }) {
  const { theme } = useTheme();
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<"cash" | "wallet" | "card">("cash");
  const cardState = useSavedCard(!!card.cardAvailable);
  const savedCard = cardState.card ?? card.savedCard ?? null;
  const choose = (method: "cash" | "wallet" | "card") => {
    setPaymentMethod(method);
    handlers.onPaymentChosen?.(card, method);
  };
  const pickCard = async () => {
    if (savedCard) return choose("card");
    // No card yet: Stripe's own page collects it, then the card is selected.
    const added = await cardState.addCard();
    if (added) choose("card");
  };
  const [declined, setDeclined] = useState(false);
  const [bookedRideId, setBookedRideId] = useState<string | null>(null);

  const walletCoversFare = card.walletBalance >= card.fare;

  const bookMutation = useMutation({
    mutationFn: async () =>
      apiRequest("/api/rides", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...card.confirmPayload,
          customerId: user?.id,
          paymentMethod,
        }),
      }),
    onSuccess: (ride: any) => {
      const rideId = ride?.id || ride?.ride?.id;
      setBookedRideId(rideId);
      queryClient.invalidateQueries({ queryKey: ["/api/rides?status=active"] });
      handlers.onEvent("book_ride", true, card.dropoff);
      if (rideId) handlers.onBooked(rideId);
    },
    onError: () => {
      handlers.releaseBooking?.();
    },
  });

  const confirmBooking = () => {
    if (bookMutation.isPending) return;
    // Refuse to start when a voice "yes" already claimed this quote.
    if (handlers.claimBooking && !handlers.claimBooking()) return;
    bookMutation.mutate();
  };

  if (bookedRideId) {
    return <LiveRideCard card={{ type: "live_ride", rideId: bookedRideId }} />;
  }

  return (
    <CardShell>
      <View style={styles.bookingHeader}>
        <View style={[styles.iconBubble, { backgroundColor: theme.primary + "22" }]}>
          <Ionicons name="car-outline" size={18} color={theme.primary} />
        </View>
        <View style={{ flex: 1 }}>
          <ThemedText style={styles.bookingFare}>
            {formatMoney(card.fare, card.currency)}
          </ThemedText>
          <ThemedText style={[styles.bookingMeta, { color: theme.textSecondary }]}>
            {card.distanceKm} km · ~{card.durationMin} min
          </ThemedText>
          {card.addOns?.length ? (
            <ThemedText style={[styles.bookingMeta, { color: theme.textSecondary }]}>{describeAddOns(card.addOns)}</ThemedText>
          ) : null}
          {card.licensedAndInsured ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, marginTop: 4 }}>
              <Ionicons name="shield-checkmark" size={13} color={theme.primary} />
              <ThemedText style={{ ...Typography.captionBold, color: theme.primary }}>
                Licensed & Insured Trip
              </ThemedText>
            </View>
          ) : null}
        </View>
      </View>

      <View style={styles.routeRow}>
        <Ionicons name="radio-button-on" size={12} color={theme.primary} />
        <ThemedText style={[styles.routeText, { color: theme.textSecondary }]} numberOfLines={1}>
          {card.pickup.address}
        </ThemedText>
      </View>
      {(card.stops || []).map((st, i) => (
        <View key={`stop-${i}`} style={styles.routeRow}>
          <Ionicons name="ellipse-outline" size={12} color={theme.primary} />
          <ThemedText style={[styles.routeText, { color: theme.textSecondary }]} numberOfLines={1}>
            Stop {i + 1}: {st.address}
          </ThemedText>
        </View>
      ))}
      <View style={styles.routeRow}>
        <Ionicons name="location" size={12} color={theme.primary} />
        <ThemedText style={styles.routeText} numberOfLines={1}>
          {card.dropoff.address}
        </ThemedText>
      </View>

      {expanded ? (
        <View style={[styles.breakdown, { borderTopColor: theme.border }]}>
          {card.priceExplanation.map((line, i) => (
            <ThemedText key={i} style={[styles.breakdownLine, { color: theme.textSecondary }]}>
              {line}
            </ThemedText>
          ))}
          <View style={styles.paymentRow}>
            {(card.cardAvailable ? (["cash", "wallet", "card"] as const) : (["cash", "wallet"] as const)).map((m) => {
              const disabled = (m === "wallet" && !walletCoversFare) || (m === "card" && cardState.adding);
              const selected = paymentMethod === m;
              return (
                <Pressable
                  key={m}
                  disabled={disabled}
                  accessibilityRole="button"
                  accessibilityState={{ selected, disabled }}
                  onPress={() => (m === "card" ? pickCard() : choose(m))}
                  style={[
                    styles.paymentChip,
                    {
                      backgroundColor: selected ? theme.primary : theme.backgroundDefault,
                      borderColor: selected ? theme.primary : theme.border,
                      opacity: disabled ? 0.5 : 1,
                    },
                  ]}
                >
                  <Ionicons
                    name={m === "cash" ? "cash-outline" : m === "wallet" ? "wallet-outline" : "card-outline"}
                    size={14}
                    color={selected ? theme.textOnPrimary : theme.text}
                  />
                  <ThemedText style={[styles.paymentChipText, { color: selected ? theme.textOnPrimary : theme.text }]}>
                    {m === "cash" ? "Cash" : m === "wallet" ? "Wallet" : cardState.adding ? "Opening…" : savedCard ? `•••• ${savedCard.last4}` : "Add card"}
                  </ThemedText>
                </Pressable>
              );
            })}
          </View>
          {paymentMethod === "card" ? (
            <ThemedText style={[styles.breakdownLine, { color: theme.textSecondary }]}>
              We hold the fare on your card now and take it when the ride ends.
            </ThemedText>
          ) : null}
          {cardState.addError ? (
            <ThemedText style={[styles.errorText, { color: theme.error }]}>{cardState.addError}</ThemedText>
          ) : null}
        </View>
      ) : null}

      {declined ? (
        <ThemedText style={[styles.declinedText, { color: theme.textMuted }]}>
          No problem — just ask when you're ready.
        </ThemedText>
      ) : (
        <View style={styles.actionStack}>
          <CW1DisclosureLink
            label={expanded ? "Hide details" : "See details"}
            expanded={expanded}
            onPress={() => setExpanded(!expanded)}
          />
          <CW1ActionStack>
            <CW1Button
              label="Confirm Ride"
              loading={bookMutation.isPending}
              loadingLabel="Securing your ride..."
              onPress={confirmBooking}
            />
            <CW1Button
              label="Not now"
              variant="secondary"
              disabled={bookMutation.isPending}
              onPress={() => {
                setDeclined(true);
                handlers.onEvent("book_ride", false, card.dropoff);
              }}
            />
          </CW1ActionStack>
        </View>
      )}
      {bookMutation.isError ? (
        <ThemedText style={[styles.errorText, { color: theme.error }]}>
          {(bookMutation.error as any)?.message || "Booking failed. Please try again."}
        </ThemedText>
      ) : null}
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Live ride card — polls the real ride, deep-links to the full ActiveRide.
// ---------------------------------------------------------------------------
function LiveRideCard({ card }: { card: { type: "live_ride"; rideId: string; status?: string } }) {
  const { theme } = useTheme();
  const { liteMode } = useLiteMode();
  const navigation = useNavigation<any>();

  const { data: ride } = useQuery<any>({
    queryKey: ["/api/rides", card.rideId],
    refetchInterval: litePollMs(8000, liteMode),
  });

  const status = ride?.status || card.status || "pending";
  const statusLabel: Record<string, string> = {
    pending: "Finding your driver…",
    accepted: "Driver on the way",
    arriving: "Driver arriving",
    in_progress: "On the road",
    started: "On the road",
    completed: "Trip completed",
    cancelled: "Cancelled",
  };

  return (
    <View>
    <Pressable onPress={() => navigation.navigate("ActiveRide", { rideId: card.rideId })}>
      <CardShell>
        <View style={styles.bookingHeader}>
          <View style={[styles.iconBubble, { backgroundColor: theme.primary + "22" }]}>
            {status === "pending" ? (
              <ActivityIndicator size="small" color={theme.primary} />
            ) : (
              <Ionicons name="navigate-outline" size={18} color={theme.primary} />
            )}
          </View>
          <View style={{ flex: 1 }}>
            <ThemedText style={styles.cardTitle}>{statusLabel[status] || status}</ThemedText>
            <ThemedText style={[styles.bookingMeta, { color: theme.textSecondary }]} numberOfLines={1}>
              {ride?.dropoffAddress ? `To ${ride.dropoffAddress}` : "Tap to track your ride"}
            </ThemedText>
          </View>
          <Ionicons name="chevron-forward" size={18} color={theme.textMuted} />
        </View>
      </CardShell>
    </Pressable>
    <UnpaidRideNotice rideId={card.rideId} enabled={status === "completed"} />
    </View>
  );
}

// ---------------------------------------------------------------------------
// Places card — tap a place to get an instant deterministic quote.
// ---------------------------------------------------------------------------
function PlacesCard({
  card,
  handlers,
}: {
  card: Extract<AssistantCardData, { type: "places" }>;
  handlers: AssistantCardHandlers;
}) {
  const { theme } = useTheme();
  const navigation = useNavigation<any>();
  return (
    <CardShell>
      {card.places.map((p, i) => (
        <Pressable
          key={`${p.address}-${i}`}
          onPress={() => handlers.onPickPlace(p)}
          style={({ pressed }) => [
            styles.placeRow,
            { borderBottomColor: theme.border, opacity: pressed ? 0.8 : 1 },
            i === card.places.length - 1 && !card.mapOption ? { borderBottomWidth: 0 } : null,
          ]}
        >
          <Ionicons name={(p.icon as any) || "location-outline"} size={18} color={theme.primary} />
          <View style={{ flex: 1 }}>
            <ThemedText style={styles.placeLabel}>{p.label}</ThemedText>
            <ThemedText style={[styles.placeReason, { color: theme.textMuted }]} numberOfLines={1}>
              {p.reason || p.address}
            </ThemedText>
          </View>
          <Ionicons name="chevron-forward" size={16} color={theme.textMuted} />
        </Pressable>
      ))}
      {card.mapOption ? (
        <RowButton
          label="Pick on map"
          onPress={() => navigation.navigate("MapHome", {})}
        />
      ) : null}
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Simple action card (open map / saved places).
// ---------------------------------------------------------------------------
const ACTION_ICONS: Record<string, string> = {
  open_saved_addresses: "bookmark-outline",
  open_map: "map-outline",
  open_wallet: "wallet-outline",
  open_trips: "time-outline",
  open_live: "radio-outline",
  open_rewards: "gift-outline",
  open_settings: "settings-outline",
  open_help: "help-buoy-outline",
  go_live: "videocam-outline",
};

function ActionCard({ card }: { card: Extract<AssistantCardData, { type: "action" }> }) {
  const navigation = useNavigation<any>();
  const go = () => {
    const tabs = navigation.getParent();
    switch (card.action) {
      case "open_saved_addresses":
        tabs?.navigate("ProfileTab", { screen: "SavedAddresses" });
        break;
      case "open_wallet":
        tabs?.navigate("WalletTab");
        break;
      case "open_trips":
        tabs?.navigate("BookingsTab");
        break;
      case "open_live":
        tabs?.navigate("SocialTab");
        break;
      case "open_rewards":
        tabs?.navigate("ProfileTab", { screen: "Rewards", initial: false });
        break;
      case "open_settings":
        tabs?.navigate("ProfileTab", { screen: "Settings", initial: false });
        break;
      case "open_help":
        tabs?.navigate("ProfileTab", { screen: "Help", initial: false });
        break;
      case "go_live":
        navigation.navigate("GoLive", {});
        break;
      default:
        navigation.navigate("MapHome", {});
    }
  };
  return (
    <CardShell>
      <RowButton label={card.label} onPress={go} tone="primary" />
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Live card — who is broadcasting right now; tap to watch.
// ---------------------------------------------------------------------------
function LiveStreamsCard({ card }: { card: Extract<AssistantCardData, { type: "live" }> }) {
  const { theme } = useTheme();
  const navigation = useNavigation<any>();
  const tabs = navigation.getParent();
  if (card.streams.length === 0) {
    return (
      <CardShell>
        <ThemedText style={[styles.emptyLine, { color: theme.textMuted }]}>Nobody is live right now.</ThemedText>
        <RowButton label="Go live" onPress={() => navigation.navigate("GoLive", {})} />
      </CardShell>
    );
  }
  return (
    <CardShell>
      {card.streams.map((st, i) => (
        <Pressable
          key={st.postId}
          onPress={() =>
            tabs?.navigate("SocialTab", {
              screen: "AgoraStreamViewer",
              params: { postId: st.postId, name: st.name },
              initial: false,
            })
          }
          accessibilityRole="button"
          accessibilityLabel={`Watch ${st.name}${st.city ? ` in ${st.city}` : ""}`}
          style={({ pressed }) => [
            styles.placeRow,
            { borderBottomColor: theme.border, opacity: pressed ? 0.8 : 1 },
            i === card.streams.length - 1 ? { borderBottomWidth: 0 } : null,
          ]}
        >
          <View style={styles.liveDot} />
          <View style={{ flex: 1 }}>
            <ThemedText style={styles.placeLabel} numberOfLines={1}>
              {st.name}
            </ThemedText>
            <ThemedText style={[styles.placeReason, { color: theme.textMuted }]} numberOfLines={1}>
              {st.city || "On the road"}
              {st.viewerCount > 0 ? ` · ${st.viewerCount} watching` : ""}
            </ThemedText>
          </View>
          <Ionicons name="play-circle-outline" size={22} color={theme.primary} />
        </Pressable>
      ))}
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Wallet card — balance + recent activity, deep-links to the Wallet tab.
// ---------------------------------------------------------------------------
const CARD_TOPUP_AMOUNTS = [25, 50, 100];

function WalletCard({ card }: { card: Extract<AssistantCardData, { type: "wallet" }> }) {
  const { theme } = useTheme();
  const navigation = useNavigation<any>();
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [balance, setBalance] = useState(card.balance);
  const [topupNote, setTopupNote] = useState<string | null>(null);
  const cardState = useSavedCard(!!card.cardAvailable);
  const savedCard = cardState.card ?? card.savedCard ?? null;
  const shown = expanded ? card.transactions : card.transactions.slice(0, 2);
  const topup = useMutation({
    mutationFn: async (amount: number) =>
      apiRequest("/api/payments/card/topup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amount, requestId: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}` }),
      }),
    onSuccess: (r: any) => {
      if (r?.balance) setBalance(String(r.balance));
      setTopupNote(r?.status === "credited" ? `Added from ${r.paidWith}.` : "Your bank is still confirming. It will show here soon.");
      queryClient.invalidateQueries({ predicate: (q) => String(q.queryKey[0] || "").startsWith("/api/wallet") });
    },
    onError: (e: any) => setTopupNote(e?.message || "Top-up failed."),
  });
  return (
    <CardShell>
      <Pressable onPress={() => navigation.getParent()?.navigate("WalletTab")} style={styles.bookingHeader}>
        <View style={[styles.iconBubble, { backgroundColor: theme.primary + "22" }]}>
          <Ionicons name="wallet-outline" size={18} color={theme.primary} />
        </View>
        <View style={{ flex: 1 }}>
          <ThemedText style={styles.bookingFare}>
            {formatMoney(parseFloat(balance), card.currency)}
          </ThemedText>
          <ThemedText style={[styles.bookingMeta, { color: theme.textSecondary }]}>Wallet balance</ThemedText>
        </View>
        <Ionicons name="chevron-forward" size={18} color={theme.textMuted} />
      </Pressable>
      {shown.map((t) => (
        <View key={t.id} style={[styles.txRow, { borderTopColor: theme.border }]}>
          <ThemedText style={[styles.txDesc, { color: theme.textSecondary }]} numberOfLines={1}>
            {t.description || t.type}
          </ThemedText>
          <ThemedText style={styles.txAmount}>
            {formatMoney(parseFloat(t.amount), t.currency)}
          </ThemedText>
        </View>
      ))}
      {card.transactions.length > 2 && !expanded ? (
        <Pressable onPress={() => setExpanded(true)} style={styles.detailsToggle}>
          <ThemedText style={[styles.detailsToggleText, { color: theme.primary }]}>
            Show more
          </ThemedText>
        </Pressable>
      ) : null}
      {card.transactions.length === 0 ? (
        <ThemedText style={[styles.emptyLine, { color: theme.textMuted }]}>No transactions yet.</ThemedText>
      ) : null}
      {card.cardAvailable ? (
        <View style={[styles.breakdown, { borderTopColor: theme.border }]}>
          {savedCard ? (
            <>
              <ThemedText style={[styles.bookingMeta, { color: theme.textSecondary }]}>Top up from {savedCard.label}</ThemedText>
              <View style={styles.paymentRow}>
                {CARD_TOPUP_AMOUNTS.map((a) => (
                  <Pressable
                    key={a}
                    accessibilityRole="button"
                    disabled={topup.isPending}
                    onPress={() => topup.mutate(a)}
                    style={[styles.paymentChip, { backgroundColor: theme.backgroundDefault, borderColor: theme.border, opacity: topup.isPending ? 0.5 : 1 }]}
                  >
                    <ThemedText style={[styles.paymentChipText, { color: theme.text }]}>+{formatMoney(a, card.currency)}</ThemedText>
                  </Pressable>
                ))}
              </View>
            </>
          ) : (
            <View style={styles.paymentRow}>
              <Pressable
                accessibilityRole="button"
                disabled={cardState.adding}
                onPress={() => cardState.addCard()}
                style={[styles.paymentChip, { backgroundColor: theme.backgroundDefault, borderColor: theme.border }]}
              >
                <Ionicons name="card-outline" size={14} color={theme.text} />
                <ThemedText style={[styles.paymentChipText, { color: theme.text }]}>{cardState.adding ? "Opening…" : "Add a card"}</ThemedText>
              </Pressable>
            </View>
          )}
          {topup.isPending ? <ActivityIndicator color={theme.primary} /> : null}
          {topupNote || cardState.addError ? (
            <ThemedText style={[styles.bookingMeta, { color: theme.textSecondary }]}>{topupNote || cardState.addError}</ThemedText>
          ) : null}
        </View>
      ) : null}
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Rides history card — compact recent trips, tap to open the receipt.
// ---------------------------------------------------------------------------
function RidesCard({ card }: { card: Extract<AssistantCardData, { type: "rides" }> }) {
  const { theme } = useTheme();
  const navigation = useNavigation<any>();
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? card.rides : card.rides.slice(0, 2);
  return (
    <CardShell>
      {card.rides.length === 0 ? (
        <ThemedText style={[styles.emptyLine, { color: theme.textMuted }]}>
          No completed trips yet — your first one is a message away.
        </ThemedText>
      ) : (
        shown.map((r, i) => (
          <Pressable
            key={r.id}
            onPress={() => navigation.navigate("Invoice", { rideId: r.id })}
            style={({ pressed }) => [
              styles.placeRow,
              { borderBottomColor: theme.border, opacity: pressed ? 0.8 : 1 },
              i === shown.length - 1 ? { borderBottomWidth: 0 } : null,
            ]}
          >
            <Ionicons name="time-outline" size={18} color={theme.primary} />
            <View style={{ flex: 1 }}>
              <ThemedText style={styles.placeLabel} numberOfLines={1}>
                {r.dropoffAddress}
              </ThemedText>
              <ThemedText style={[styles.placeReason, { color: theme.textMuted }]}>
                {new Date(r.createdAt).toLocaleDateString()} · {r.currency}{" "}
                {parseFloat(r.fare).toFixed(2)}
                {r.hasBlockchainProof ? " · verified" : ""}
              </ThemedText>
            </View>
            <Ionicons name="chevron-forward" size={16} color={theme.textMuted} />
          </Pressable>
        ))
      )}
      {card.rides.length > 2 && !expanded ? (
        <Pressable onPress={() => setExpanded(true)} style={styles.detailsToggle}>
          <ThemedText style={[styles.detailsToggleText, { color: theme.primary }]}>
            Show all {card.rides.length}
          </ThemedText>
        </Pressable>
      ) : null}
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Coffee card — quick menu preview, deep-links into the Coffee screen.
// ---------------------------------------------------------------------------
function CoffeeCard({ card }: { card: Extract<AssistantCardData, { type: "coffee" }> }) {
  const { theme } = useTheme();
  const navigation = useNavigation<any>();
  return (
    <CardShell>
      {card.items.slice(0, 4).map((item, i) => (
        <Pressable
          key={item.id}
          onPress={() => navigation.navigate("Coffee")}
          style={({ pressed }) => [
            styles.placeRow,
            { borderBottomColor: theme.border, opacity: pressed ? 0.8 : 1 },
          ]}
        >
          <Ionicons name="cafe-outline" size={18} color={theme.primary} />
          <View style={{ flex: 1 }}>
            <ThemedText style={styles.placeLabel}>{item.name}</ThemedText>
            <ThemedText style={[styles.placeReason, { color: theme.textMuted }]} numberOfLines={1}>
              {item.description}
            </ThemedText>
          </View>
          <ThemedText style={[styles.txAmount, { color: theme.textSecondary }]}>
            {item.currency} {item.basePrice}
          </ThemedText>
        </Pressable>
      ))}
      <RowButton label="Open coffee menu" onPress={() => navigation.navigate("Coffee")} tone="primary" />
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Prayer rides card.
// ---------------------------------------------------------------------------
function PrayerCard({ card }: { card: Extract<AssistantCardData, { type: "prayer" }> }) {
  const { theme } = useTheme();
  const navigation = useNavigation<any>();
  return (
    <CardShell>
      {card.subscriptions.map((s) => (
        <View key={s.id} style={styles.placeRow}>
          <Ionicons name="moon-outline" size={18} color={theme.primary} />
          <View style={{ flex: 1 }}>
            <ThemedText style={styles.placeLabel}>{s.mosqueName}</ThemedText>
            <ThemedText style={[styles.placeReason, { color: theme.textMuted }]}>
              {s.prayers.split(",").join(" · ")} · {s.status}
            </ThemedText>
          </View>
        </View>
      ))}
      <RowButton
        label={card.subscriptions.length > 0 ? "Manage prayer rides" : "Set up prayer rides"}
        onPress={() => navigation.navigate("PrayerRides")}
        tone="primary"
      />
      <ThemedText style={[styles.emptyLine, { color: theme.textMuted }]}>
        Prayer rides are always free — drivers volunteer.
      </ThemedText>
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Scheduled arrivals card.
// ---------------------------------------------------------------------------
function ArrivalCard({ card }: { card: Extract<AssistantCardData, { type: "arrival" }> }) {
  const { theme } = useTheme();
  const navigation = useNavigation<any>();
  return (
    <CardShell>
      {card.arrivals.map((a) => (
        <View key={a.id} style={styles.placeRow}>
          <Ionicons name="alarm-outline" size={18} color={theme.primary} />
          <View style={{ flex: 1 }}>
            <ThemedText style={styles.placeLabel}>{a.label}</ThemedText>
            <ThemedText style={[styles.placeReason, { color: theme.textMuted }]} numberOfLines={1}>
              {a.destAddress}
              {a.arriveTimeLocal ? ` · by ${a.arriveTimeLocal}` : ""}
            </ThemedText>
          </View>
        </View>
      ))}
      <RowButton
        label={card.arrivals.length > 0 ? "Manage arrivals" : "Schedule an arrival"}
        onPress={() => navigation.navigate("ScheduledArrivals")}
        tone="primary"
      />
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Rewards card — coins + diamonds balances, streak, deep-link to Rewards.
// ---------------------------------------------------------------------------
function RewardsCard({ card }: { card: Extract<AssistantCardData, { type: "rewards" }> }) {
  const { theme } = useTheme();
  const navigation = useNavigation<any>();
  return (
    <CardShell>
      <View style={styles.bookingHeader}>
        <View style={[styles.iconBubble, { backgroundColor: theme.primary + "22" }]}>
          <Ionicons name="star-outline" size={18} color={theme.primary} />
        </View>
        <View style={{ flex: 1 }}>
          <ThemedText style={styles.bookingFare}>{card.coins} coins · {card.diamonds} diamonds</ThemedText>
          <ThemedText style={[styles.bookingMeta, { color: theme.textSecondary }]}>
            {card.checkedInToday ? `Checked in today · Day ${card.streakDay}` : `Check in to earn ${card.nextCheckInCoins} coins`}
          </ThemedText>
        </View>
      </View>
      {card.diamonds >= 200 ? (
        <View style={[styles.breakdown, { borderTopColor: theme.border }]}>
          <ThemedText style={[styles.breakdownLine, { color: theme.textSecondary }]}>
            {card.diamonds} diamonds = AED {card.cashableAed} cashable to wallet
          </ThemedText>
        </View>
      ) : null}
      <RowButton label="Open Rewards" onPress={() => navigation.getParent()?.navigate("ProfileTab", { screen: "Rewards", initial: false })} tone="primary" />
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Missions card — daily missions with completion status.
// ---------------------------------------------------------------------------
function MissionsCard({ card }: { card: Extract<AssistantCardData, { type: "missions" }> }) {
  const { theme } = useTheme();
  const navigation = useNavigation<any>();
  return (
    <CardShell>
      {card.missions.map((m, i) => (
        <View
          key={m.key}
          style={[
            styles.placeRow,
            { borderBottomColor: theme.border },
            i === card.missions.length - 1 ? { borderBottomWidth: 0 } : null,
          ]}
        >
          <Ionicons
            name={m.completed ? "checkmark-circle" : "ellipse-outline"}
            size={18}
            color={m.completed ? theme.primary : theme.textMuted}
          />
          <View style={{ flex: 1 }}>
            <ThemedText style={[styles.placeLabel, { color: m.completed ? theme.textMuted : theme.text }]}>
              {m.name}
            </ThemedText>
          </View>
          <ThemedText style={[styles.txAmount, { color: m.completed ? theme.textMuted : theme.primary }]}>
            +{m.coins}
          </ThemedText>
        </View>
      ))}
      <RowButton label="Rewards hub" onPress={() => navigation.getParent()?.navigate("ProfileTab", { screen: "Rewards", initial: false })} tone="primary" />
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Earnings card — driver earnings summary with recent rides list.
// ---------------------------------------------------------------------------
function EarningsCard({ card }: { card: Extract<AssistantCardData, { type: "earnings" }> }) {
  const { theme } = useTheme();
  const [expanded, setExpanded] = useState(false);
  const cur = (card as any).currency || "USD";
  const shown = expanded ? card.rides : card.rides.slice(0, 2);
  return (
    <CardShell>
      <View style={styles.bookingHeader}>
        <View style={[styles.iconBubble, { backgroundColor: theme.primary + "22" }]}>
          <Ionicons name="trending-up-outline" size={18} color={theme.primary} />
        </View>
        <View style={{ flex: 1 }}>
          <ThemedText style={styles.bookingFare}>{cur} {card.totalAed}</ThemedText>
          <ThemedText style={[styles.bookingMeta, { color: theme.textSecondary }]}>
            {card.rideCount} rides · last {card.days} days
          </ThemedText>
        </View>
      </View>
      {shown.map((r, i) => (
        <View key={`${r.date}-${i}`} style={[styles.txRow, { borderTopColor: theme.border }]}>
          <ThemedText style={[styles.txDesc, { color: theme.textSecondary }]} numberOfLines={1}>
            {r.to || "Trip"}
          </ThemedText>
          <ThemedText style={styles.txAmount}>{(r as any).currency || cur} {parseFloat(r.earnings || "0").toFixed(2)}</ThemedText>
        </View>
      ))}
      {card.rides.length > 2 && !expanded ? (
        <Pressable onPress={() => setExpanded(true)} style={styles.detailsToggle}>
          <ThemedText style={[styles.detailsToggleText, { color: theme.primary }]}>Show all</ThemedText>
        </Pressable>
      ) : null}
      {card.rides.length === 0 ? (
        <ThemedText style={[styles.emptyLine, { color: theme.textMuted }]}>No rides yet in this period.</ThemedText>
      ) : null}
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Car Ladder card — progress toward next vehicle.
// ---------------------------------------------------------------------------
function LadderCard({ card }: { card: Extract<AssistantCardData, { type: "ladder" }> }) {
  const { theme } = useTheme();
  const navigation = useNavigation<any>();
  const pct = Math.min(Math.max(card.progressPercent, 0), 100);
  return (
    <CardShell>
      <View style={styles.bookingHeader}>
        <View style={[styles.iconBubble, { backgroundColor: theme.primary + "22" }]}>
          <Ionicons name="car-sport-outline" size={18} color={theme.primary} />
        </View>
        <View style={{ flex: 1 }}>
          <ThemedText style={styles.cardTitle}>{card.targetName}</ThemedText>
          <ThemedText style={[styles.bookingMeta, { color: theme.textSecondary }]}>
            {card.currency} {card.totalContributed.toFixed(2)} contributed · {pct.toFixed(0)}%
          </ThemedText>
        </View>
        {card.qualified ? (
          <Ionicons name="checkmark-circle" size={20} color={theme.primary} />
        ) : null}
      </View>
      <View style={[styles.progressTrack, { backgroundColor: theme.border }]}>
        <View style={[styles.progressFill, { backgroundColor: theme.primary, width: `${pct}%` as any }]} />
      </View>
      {card.agentMessage ? (
        <ThemedText style={[styles.emptyLine, { color: theme.textSecondary }]}>{card.agentMessage}</ThemedText>
      ) : null}
      <RowButton label="Vehicle Wallet" onPress={() => navigation.navigate("VehicleWallet")} tone="primary" />
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Pending rides card — driver view of open ride requests.
// ---------------------------------------------------------------------------
function PendingRidesCard({ card }: { card: Extract<AssistantCardData, { type: "pending_rides" }> }) {
  const { theme } = useTheme();
  const navigation = useNavigation<any>();
  return (
    <CardShell>
      {card.rides.length === 0 ? (
        <ThemedText style={[styles.emptyLine, { color: theme.textMuted }]}>No open ride requests right now.</ThemedText>
      ) : (
        card.rides.map((r, i) => (
          <View
            key={r.id}
            style={[styles.placeRow, { borderBottomColor: theme.border }, i === card.rides.length - 1 ? { borderBottomWidth: 0 } : null]}
          >
            <Ionicons name="radio-button-on" size={14} color={theme.primary} />
            <View style={{ flex: 1 }}>
              <ThemedText style={styles.placeLabel} numberOfLines={1}>{r.dropoff}</ThemedText>
              <ThemedText style={[styles.placeReason, { color: theme.textMuted }]} numberOfLines={1}>
                From: {r.pickup}
              </ThemedText>
            </View>
            <ThemedText style={[styles.txAmount, { color: theme.primary }]}>{(r as any).currency || "USD"} {parseFloat(r.fare || "0").toFixed(2)}</ThemedText>
          </View>
        ))
      )}
      <RowButton label="Go online to accept" onPress={() => navigation.getParent()?.navigate("DriverHome")} tone="primary" />
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Coffee orders card — driver-facing pending orders.
// ---------------------------------------------------------------------------
function CoffeeOrdersCard({ card }: { card: Extract<AssistantCardData, { type: "coffee_orders" }> }) {
  const { theme } = useTheme();
  const navigation = useNavigation<any>();
  return (
    <CardShell>
      {card.orders.length === 0 ? (
        <ThemedText style={[styles.emptyLine, { color: theme.textMuted }]}>No pending coffee orders.</ThemedText>
      ) : (
        card.orders.map((o, i) => (
          <View
            key={o.id}
            style={[styles.placeRow, { borderBottomColor: theme.border }, i === card.orders.length - 1 ? { borderBottomWidth: 0 } : null]}
          >
            <Ionicons name="cafe-outline" size={18} color={theme.primary} />
            <View style={{ flex: 1 }}>
              <ThemedText style={styles.placeLabel}>{o.item}{o.size ? ` · ${o.size}` : ""}</ThemedText>
              {o.deliveryAddress ? (
                <ThemedText style={[styles.placeReason, { color: theme.textMuted }]} numberOfLines={1}>{o.deliveryAddress}</ThemedText>
              ) : null}
            </View>
            {o.totalAmount ? (
              <ThemedText style={styles.txAmount}>AED {parseFloat(o.totalAmount).toFixed(2)}</ThemedText>
            ) : null}
          </View>
        ))
      )}
      <RowButton label="Open Coffee Orders" onPress={() => navigation.navigate("CoffeeOrders")} tone="primary" />
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Trending card — hot routes + search terms.
// ---------------------------------------------------------------------------
function TrendingCard({ card }: { card: Extract<AssistantCardData, { type: "trending" }> }) {
  const { theme } = useTheme();
  const navigation = useNavigation<any>();
  const hasRoutes = card.routes.length > 0;
  const hasTerms = card.terms.length > 0;
  return (
    <CardShell>
      {hasRoutes ? (
        <>
          <ThemedText style={[styles.breakdownLine, { color: theme.textMuted }]}>Hot routes</ThemedText>
          {card.routes.map((r, i) => (
            <View key={`r-${i}`} style={[styles.placeRow, { borderBottomColor: theme.border }]}>
              <Ionicons name={r.rising ? "trending-up" : "remove-outline"} size={16} color={r.rising ? theme.primary : theme.textMuted} />
              <View style={{ flex: 1 }}>
                <ThemedText style={styles.placeLabel} numberOfLines={1}>{r.label}</ThemedText>
                {r.city ? <ThemedText style={[styles.placeReason, { color: theme.textMuted }]}>{r.city}</ThemedText> : null}
              </View>
            </View>
          ))}
        </>
      ) : null}
      {hasTerms ? (
        <>
          <ThemedText style={[styles.breakdownLine, { color: theme.textMuted, marginTop: hasRoutes ? Spacing.sm : 0 }]}>Trending searches</ThemedText>
          <View style={styles.paymentRow}>
            {card.terms.map((t, i) => (
              <Pressable
                key={`t-${i}`}
                onPress={() => navigation.navigate("Discover", { initialQuery: t.label })}
                style={[styles.paymentChip, { backgroundColor: theme.backgroundDefault, borderColor: theme.border }]}
              >
                <ThemedText style={[styles.paymentChipText, { color: theme.text }]}>{t.label}</ThemedText>
              </Pressable>
            ))}
          </View>
        </>
      ) : null}
      {!hasRoutes && !hasTerms ? (
        <ThemedText style={[styles.emptyLine, { color: theme.textMuted }]}>No trending data yet — check back after more rides.</ThemedText>
      ) : null}
      <RowButton label="Explore trending" onPress={() => navigation.navigate("Discover")} />
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Dynamic Arrival Plan card — rendered right inside chat from voice or text.
// Zero form fields: shows pickup time, fixed price, optional one-tap flight
// chips, expandable timing breakdown, and one-tap "Lock This Pickup & Price".
// ---------------------------------------------------------------------------
function ArrivalPlanCard({ card }: { card: Extract<AssistantCardData, { type: "arrival_plan" }> }) {
  const { theme } = useTheme();
  const queryClient = useQueryClient();
  const [plan, setPlan] = useState<any>(card.plan);
  const [reqBody, setReqBody] = useState<Record<string, any>>(card.requestBody || {});
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [requoting, setRequoting] = useState(false);
  const [replanning, setReplanning] = useState(false);
  const [lockedPlan, setLockedPlan] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);

  const fmtClock = (iso: string) =>
    new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  const replan = async (nextProfile: Record<string, any>) => {
    setReplanning(true);
    setErr(null);
    try {
      const nextBody = { ...reqBody, profile: nextProfile };
      const fresh = await apiRequest("/api/moment/arrival-plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(nextBody),
      });
      setReqBody(nextBody);
      setPlan(fresh);
    } catch (e: any) {
      setErr(e?.message || "Could not update the plan.");
    } finally {
      setReplanning(false);
    }
  };

  const lockPickup = async () => {
    if (busy || !plan) return;
    setBusy(true);
    setRequoting(false);
    setErr(null);
    try {
      const res: any = await apiRequest("/api/moment/arrival-book", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...reqBody, quotedFare: plan.locked_fare.amount }),
      });
      queryClient.invalidateQueries({ queryKey: ["/api/scheduled-arrivals"] });
      setLockedPlan(res?.plan || plan);
    } catch (e: any) {
      if (e?.statusCode === 409) {
        setRequoting(true);
        try {
          const fresh = await apiRequest("/api/moment/arrival-plan", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(reqBody),
          });
          setPlan(fresh);
        } catch {
          setErr("The price moved — tap again to lock.");
        }
      } else {
        setErr(e?.message || "Could not lock this pickup.");
      }
    } finally {
      setBusy(false);
    }
  };

  if (lockedPlan) {
    return (
      <CardShell>
        <View style={styles.bookingHeader}>
          <View style={[styles.iconBubble, { backgroundColor: theme.primary + "22" }]}>
            <Ionicons name="checkmark-circle" size={18} color={theme.primary} />
          </View>
          <View style={{ flex: 1 }}>
            <ThemedText style={styles.cardTitle}>Locked</ThemedText>
            <ThemedText style={[styles.bookingMeta, { color: theme.textSecondary }]}>
              Pickup at {fmtClock(lockedPlan.recommended_pickup)} for{" "}
              {formatMoney(lockedPlan.locked_fare.amount, lockedPlan.locked_fare.currency)}. A driver will be sent ahead of time.
            </ThemedText>
          </View>
        </View>
      </CardShell>
    );
  }

  const fare = plan?.locked_fare;
  const parts = plan?.parts;
  const dest = plan?.destination?.name || "your destination";
  const isIntl = reqBody?.profile?.flight_type !== "domestic";
  const hasBags = !!reqBody?.profile?.baggage;

  return (
    <CardShell>
      <View style={styles.bookingHeader}>
        <View style={[styles.iconBubble, { backgroundColor: theme.primary + "22" }]}>
          <Ionicons name={card.isFlight ? "airplane-outline" : "time-outline"} size={18} color={theme.primary} />
        </View>
        <View style={{ flex: 1 }}>
          <ThemedText style={styles.bookingFare}>
            {formatMoney(fare?.amount || 0, fare?.currency || "USD")}
          </ThemedText>
          <ThemedText style={[styles.bookingMeta, { color: theme.textSecondary }]}>
            Pickup at {fmtClock(plan.recommended_pickup)} · {dest}
          </ThemedText>
        </View>
      </View>

      <ThemedText style={[styles.emptyLine, { color: theme.textSecondary }]}>
        {card.isFlight
          ? `Flight leaves at ${fmtClock(plan.effective_deadline_iso8601)}. We'll pick you up at ${fmtClock(plan.recommended_pickup)} so you reach ${dest} without rushing.`
          : `Arrive at ${dest} by ${fmtClock(plan.effective_deadline_iso8601)}. Pickup at ${fmtClock(plan.recommended_pickup)}.`}
      </ThemedText>

      {plan?.is_configured_region === false ? (
        <ThemedText style={[styles.bookingMeta, { color: theme.textMuted, marginTop: 4 }]}>
          International estimate in USD. Local rates are not set for this country yet.
        </ThemedText>
      ) : null}
      {plan?.availability?.status === "no_local_drivers_yet" ? (
        <ThemedText style={[styles.bookingMeta, { color: theme.textMuted, marginTop: 4 }]}>
          {plan.availability.note}
        </ThemedText>
      ) : null}

      {card.isFlight ? (
        <View style={[styles.paymentRow, { marginTop: Spacing.sm }]}>
          <CW1Pill
            title={isIntl ? "International" : "Domestic"}
            disabled={replanning}
            onPress={() => replan({ flight_type: isIntl ? "domestic" : "international", baggage: hasBags })}
            style={{ flex: 1 }}
          />
          <CW1Pill
            title={hasBags ? "Checked bags ✓" : "Checked bags"}
            disabled={replanning}
            onPress={() => replan({ flight_type: isIntl ? "international" : "domestic", baggage: !hasBags })}
            style={{ flex: 1 }}
          />
        </View>
      ) : null}

      {expanded && parts ? (
        <View style={[styles.breakdown, { borderTopColor: theme.border }]}>
          <ThemedText style={[styles.breakdownLine, { color: theme.textSecondary }]}>
            Transit: {parts.transit.minutes} min · Venue buffer: {parts.venue_buffer.minutes} min
          </ThemedText>
          <ThemedText style={[styles.breakdownLine, { color: theme.textSecondary }]}>
            Walking: {parts.walking_buffer.minutes} min · Traffic: {parts.variance_buffer.minutes} min
          </ThemedText>
          <ThemedText style={[styles.breakdownLine, { color: theme.textSecondary }]}>
            Latest safe pickup: {fmtClock(plan.latest_safe_pickup)}
          </ThemedText>
        </View>
      ) : null}

      {err ? (
        <ThemedText style={[styles.bookingMeta, { color: "#E5484D", marginTop: Spacing.xs }]}>{err}</ThemedText>
      ) : null}

      <View style={styles.actionStack}>
        <CW1DisclosureLink
          label={expanded ? "Hide timing breakdown" : "See timing breakdown"}
          expanded={expanded}
          onPress={() => setExpanded((v) => !v)}
        />
        <CW1ActionStack>
          <CW1Button
            label="Lock This Pickup & Price"
            loading={busy}
            loadingLabel={requoting ? "Updating fare..." : "Securing your ride..."}
            disabled={replanning}
            disabledReason="Updating fare..."
            onPress={lockPickup}
          />
        </CW1ActionStack>
      </View>
    </CardShell>
  );
}

// ---------------------------------------------------------------------------
// Dispatcher.
// ---------------------------------------------------------------------------
export function AssistantCard({
  card,
  handlers,
}: {
  card: AssistantCardData;
  handlers: AssistantCardHandlers;
}) {
  switch (card.type) {
    case "booking":
      return <BookingCard card={card} handlers={handlers} />;
    case "live_ride":
      return <LiveRideCard card={card} />;
    case "seat_relay":
      return <SeatRelayCard card={card} handlers={handlers} />;
    case "seat_trip":
      return <SeatTripCard card={card} handlers={handlers} />;
    case "places":
      return <PlacesCard card={card} handlers={handlers} />;
    case "action":
      return <ActionCard card={card} />;
    case "wallet":
      return <WalletCard card={card} />;
    case "rides":
      return <RidesCard card={card} />;
    case "coffee":
      return FEATURES.coffee ? <CoffeeCard card={card} /> : null;
    case "prayer":
      return FEATURES.prayerRides ? <PrayerCard card={card} /> : null;
    case "arrival":
      return FEATURES.onTimeArrivals ? <ArrivalCard card={card} /> : null;
    case "arrival_plan":
      return <ArrivalPlanCard card={card} />;
    case "rewards":
      return <RewardsCard card={card} />;
    case "missions":
      return <MissionsCard card={card} />;
    case "earnings":
      return <EarningsCard card={card} />;
    case "ladder":
      // Car Ladder is long tail — hidden unless the flag is on.
      return FEATURES.carLadder ? <LadderCard card={card} /> : null;
    case "pending_rides":
      return <PendingRidesCard card={card} />;
    case "coffee_orders":
      return FEATURES.coffee ? <CoffeeOrdersCard card={card} /> : null;
    case "trending":
      return <TrendingCard card={card} />;
    case "live":
      return <LiveStreamsCard card={card} />;
    case "messages":
      return <MessagesCard card={card} />;
    default:
      return null;
  }
}

const styles = StyleSheet.create({
  liveDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: "#E5484D",
  },
  card: {
    borderRadius: BorderRadius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: Spacing.lg,
    marginTop: Spacing.md,
    gap: Spacing.sm,
    ...Shadows.card,
  },
  bookingHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.md,
  },
  iconBubble: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  bookingFare: {
    ...Typography.xlHeavy,
    letterSpacing: -0.5,
  },
  bookingMeta: {
    ...Typography.small,
    marginTop: 2,
  },
  cardTitle: {
    ...Typography.bodyBold,
    letterSpacing: -0.2,
  },
  routeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
  },
  routeText: {
    ...Typography.small,
    flex: 1,
  },
  breakdown: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: Spacing.md,
    gap: 4,
  },
  breakdownLine: {
    ...Typography.caption,
  },
  paymentRow: {
    flexDirection: "row",
    gap: Spacing.sm,
    marginTop: Spacing.sm,
  },
  paymentChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: Spacing.md,
    minHeight: 48,
    justifyContent: "center",
    borderRadius: BorderRadius.full,
    borderWidth: 1,
  },
  paymentChipText: {
    ...Typography.smallBold,
  },
  rowButtonWrap: {
    marginTop: Spacing.sm,
  },
  actionStack: {
    alignSelf: "stretch",
    marginTop: Spacing.xs,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    marginTop: Spacing.xs,
  },
  detailsToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    paddingVertical: Spacing.sm,
    marginRight: "auto",
  },
  detailsToggleText: {
    ...Typography.smallBold,
  },
  secondaryButton: {
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.full,
    borderWidth: 1,
  },
  secondaryButtonText: {
    ...Typography.smallBold,
  },
  confirmButton: {
    paddingHorizontal: Spacing.xl,
    paddingVertical: Spacing.md,
    borderRadius: BorderRadius.full,
    minWidth: 132,
    alignItems: "center",
    ...Shadows.card,
  },
  confirmButtonText: {
    ...Typography.labelHeavy,
    color: Colors.light.textOnPrimary,
    letterSpacing: 0.1,
  },
  declinedText: {
    ...Typography.small,
    marginTop: Spacing.xs,
  },
  errorText: {
    ...Typography.caption,
  },
  placeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.md,
    paddingVertical: Spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  placeLabel: {
    ...Typography.bodyMedium,
  },
  placeReason: {
    ...Typography.caption,
    marginTop: 1,
  },
  rowButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: Spacing.sm,
    paddingVertical: Spacing.md,
    borderRadius: BorderRadius.full,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: Spacing.xs,
  },
  rowButtonText: {
    ...Typography.labelBold,
  },
  txRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingTop: Spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: Spacing.md,
  },
  txDesc: {
    ...Typography.small,
    flex: 1,
  },
  txAmount: {
    ...Typography.smallBold,
  },
  emptyLine: {
    ...Typography.caption,
  },
  progressTrack: {
    height: 8,
    borderRadius: 4,
    overflow: "hidden",
    marginTop: Spacing.sm,
  },
  progressFill: {
    height: 8,
    borderRadius: 4,
  },
});
