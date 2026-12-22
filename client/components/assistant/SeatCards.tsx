import React, { useEffect, useRef, useState } from "react";
import { View, StyleSheet, Pressable, Share, Animated as RNAnimated, ActivityIndicator } from "react-native";
import Animated, { FadeInDown, FadeIn } from "react-native-reanimated";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useNavigation } from "@react-navigation/native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as Location from "expo-location";

import { ThemedText } from "@/components/ThemedText";
import RideMap from "@/components/RideMap";
import LiteTripView from "@/components/LiteTripView";
import { useTheme } from "@/hooks/useTheme";
import { useLiteMode, litePollMs } from "@/hooks/useLiteMode";
import { useSavedCard } from "@/hooks/useSavedCard";
import { CW1Button, CW1ActionStack, CW1DisclosureLink } from "@/components/cw1/CW1";
import { seatPost, mmss, type SeatBookingView } from "@/lib/seatApi";
import { Spacing, BorderRadius, Typography, Shadows } from "@/constants/theme";

// ============================================================================
// Smart Relay inside the chat. `seat_relay` previews the options and books on
// an explicit tap; `seat_trip` is the live seat (status, colour match, boarding,
// squad invite, payment). Every number comes from the server: the booking
// endpoint re-runs the matcher, so a card is a preview, never a promise.
// ============================================================================

type Pt = { address: string; lat: number; lng: number };

export interface SeatRelayOption {
  streamId: string;
  pickupNodeId: string;
  dropoffNodeId: string;
  pickupName: string;
  dropoffName: string;
  fareAed: number;
  doorToDoorSec: number;
  vehicleInSec: number;
  rideSec: number;
  leg1: { mode: string; sec: number };
  leg3: { mode: string; sec: number };
  simulated: boolean;
}

export interface SeatRelayCardData {
  type: "seat_relay";
  pickup: Pt;
  dropoff: Pt;
  request: Record<string, any>;
  options: SeatRelayOption[];
  guardrail: { reason: string; maxWalkMeters: number } | null;
  walletBalance: number;
  squadToken: string | null;
}

export interface SeatTripCardData {
  type: "seat_trip";
  bookingId: string;
}

export interface SeatCardHandlers {
  onBooked: (id: string) => void;
  onEvent: (intent: string, accepted: boolean, destination?: Pt) => void;
  onPickPlace: (place: Pt & { label?: string }) => void;
}

const GUARDRAIL_TEXT: Record<string, string> = {
  heat: "It is hot, so walking only and short distances.",
  weather: "The weather is not clear, so walking only and short distances.",
  luggage: "With luggage, walking only and short distances.",
};

const SEAT_QUERY = "/api/seat/bookings";
const ACTIVE_KEY = "/api/seat/bookings/active";

function Shell({ children, accent }: { children: React.ReactNode; accent?: string }) {
  const { theme } = useTheme();
  return (
    <Animated.View
      entering={FadeIn.duration(220)}
      style={[styles.card, { backgroundColor: theme.backgroundElevated, borderColor: accent || theme.border }]}
    >
      {children}
    </Animated.View>
  );
}

function Step({ icon, text, index }: { icon: string; text: string; index: number }) {
  const { theme } = useTheme();
  return (
    <Animated.View entering={FadeInDown.delay(70 * index).duration(260)} style={styles.stepRow}>
      <View style={[styles.stepDot, { backgroundColor: theme.primary + "1F" }]}>
        <Ionicons name={icon as any} size={15} color={theme.primary} />
      </View>
      <ThemedText style={styles.stepText}>{text}</ThemedText>
    </Animated.View>
  );
}

type SeatPay = "cash" | "wallet" | "card";

function PayChips({
  value,
  onChange,
  walletOk,
  balance,
  disabled,
  cardOffer,
}: {
  value: SeatPay;
  onChange: (m: SeatPay) => void;
  walletOk: boolean;
  balance: number;
  disabled?: boolean;
  /** Shown only when card payments are set up. With no saved card, tapping opens Stripe's card page. */
  cardOffer?: { label: string | null; adding: boolean } | null;
}) {
  const { theme } = useTheme();
  const methods: SeatPay[] = cardOffer ? ["cash", "wallet", "card"] : ["cash", "wallet"];
  return (
    <View style={styles.chipRow}>
      {methods.map((m) => {
        const off = disabled || (m === "wallet" && !walletOk) || (m === "card" && !!cardOffer?.adding);
        const on = value === m;
        const label = m === "cash" ? "Cash to driver" : m === "wallet" ? `Wallet · AED ${balance.toFixed(2)}` : cardOffer?.adding ? "Opening…" : cardOffer?.label || "Add card";
        return (
          <Pressable
            key={m}
            disabled={off}
            onPress={() => onChange(m)}
            accessibilityRole="button"
            accessibilityState={{ selected: on, disabled: off }}
            accessibilityLabel={m === "cash" ? "Pay cash to the driver" : m === "wallet" ? "Pay from wallet" : "Pay by card"}
            style={[
              styles.chip,
              {
                backgroundColor: on ? theme.primary : theme.backgroundDefault,
                borderColor: on ? theme.primary : theme.border,
                opacity: off ? 0.5 : 1,
              },
            ]}
          >
            <Ionicons name={m === "cash" ? "cash-outline" : m === "wallet" ? "wallet-outline" : "card-outline"} size={15} color={on ? theme.textOnPrimary : theme.text} />
            <ThemedText style={[styles.chipText, { color: on ? theme.textOnPrimary : theme.text }]}>{label}</ThemedText>
          </Pressable>
        );
      })}
    </View>
  );
}

const modeWord = (m: string) => (m === "E_SCOOTER" ? "Scooter" : "Walk");
const mins = (sec: number) => Math.max(1, Math.round(sec / 60));

// ---------------------------------------------------------------------------
// Options card: pick a seat, pick how to pay, one tap to book.
// ---------------------------------------------------------------------------
export function SeatRelayCard({ card, handlers }: { card: SeatRelayCardData; handlers: SeatCardHandlers }) {
  const { theme } = useTheme();
  const { liteMode } = useLiteMode();
  const qc = useQueryClient();
  const [idx, setIdx] = useState(0);
  const [pay, setPay] = useState<SeatPay>("cash");
  const cardState = useSavedCard();
  const cardOffer = cardState.available ? { label: cardState.card ? `•••• ${cardState.card.last4}` : null, adding: cardState.adding } : null;
  const choosePay = async (m: SeatPay) => {
    if (m !== "card" || cardState.card) return setPay(m);
    if (await cardState.addCard()) setPay("card");
  };
  const [declined, setDeclined] = useState(false);
  const [bookedId, setBookedId] = useState<string | null>(null);
  const born = useRef(Date.now());
  const [now, setNow] = useState(Date.now());

  const opt = card.options[Math.min(idx, card.options.length - 1)];
  const walletOk = opt.simulated || card.walletBalance + 0.0001 >= opt.fareAed;
  const method: SeatPay = pay === "wallet" && !walletOk ? "cash" : pay;

  useEffect(() => {
    if (bookedId || declined) return;
    const t = setInterval(() => setNow(Date.now()), liteMode ? 3000 : 1000);
    return () => clearInterval(t);
  }, [bookedId, declined, liteMode]);

  const book = useMutation({
    mutationFn: async () =>
      card.squadToken
        ? seatPost("/api/seat/squad/join", { token: card.squadToken, intent: card.request, paymentMethod: method })
        : seatPost(SEAT_QUERY, {
            intent: card.request,
            quotedFareAed: opt.fareAed,
            choice: { streamId: opt.streamId, pickupNodeId: opt.pickupNodeId, dropoffNodeId: opt.dropoffNodeId },
            paymentMethod: method,
          }),
    onSuccess: (b: any) => {
      const id = String(b?.booking_id || "");
      if (!id) return;
      setBookedId(id);
      qc.invalidateQueries({ queryKey: [ACTIVE_KEY] });
      handlers.onEvent("smart_relay", true, card.dropoff);
      handlers.onBooked(id);
    },
  });

  if (bookedId) return <SeatTripCard card={{ type: "seat_trip", bookingId: bookedId }} handlers={handlers} />;

  const vehicleLeft = Math.max(0, opt.vehicleInSec - (now - born.current) / 1000);
  const err = book.error as any;
  const code: string | undefined = err?.code;
  const stale = code === "fare_changed" || code === "no_longer_available" || code === "no_match_on_stream";

  return (
    <Shell accent={theme.primary}>
      <View style={styles.header}>
        <View style={[styles.bubble, { backgroundColor: theme.primary + "22" }]}>
          <Ionicons name="git-compare-outline" size={19} color={theme.primary} />
        </View>
        <View style={{ flex: 1 }}>
          <ThemedText style={styles.fare}>AED {opt.fareAed.toFixed(2)}</ThemedText>
          <ThemedText style={[styles.meta, { color: theme.textSecondary }]}>
            About {mins(opt.doorToDoorSec)} min door to door · one fare
          </ThemedText>
        </View>
        <View style={[styles.tag, { backgroundColor: theme.primary + "1F" }]}>
          <ThemedText style={[styles.tagText, { color: theme.primary }]}>Smart Relay</ThemedText>
        </View>
      </View>

      {card.squadToken ? (
        <ThemedText style={[styles.meta, { color: theme.textSecondary }]}>
          A friend invited you. You both get 20% back when the trip ends (up to AED 10).
        </ThemedText>
      ) : null}

      {opt.simulated ? (
        <View style={[styles.note, { backgroundColor: theme.backgroundDefault }]}>
          <Ionicons name="flask-outline" size={14} color={theme.textSecondary} />
          <ThemedText style={[styles.noteText, { color: theme.textSecondary }]}>
            Demo vehicle. No driver is on the way and nothing is charged.
          </ThemedText>
        </View>
      ) : null}

      {card.guardrail ? (
        <View style={[styles.note, { backgroundColor: theme.backgroundDefault }]}>
          <Ionicons name="sunny-outline" size={14} color={theme.textSecondary} />
          <ThemedText style={[styles.noteText, { color: theme.textSecondary }]}>
            {GUARDRAIL_TEXT[card.guardrail.reason] ?? "Walking only, for safety."}
          </ThemedText>
        </View>
      ) : null}

      <View style={{ gap: Spacing.sm }} key={opt.streamId}>
        <Step index={0} icon={opt.leg1.mode === "E_SCOOTER" ? "bicycle-outline" : "walk-outline"} text={`${modeWord(opt.leg1.mode)} ${mins(opt.leg1.sec)} min to ${opt.pickupName}`} />
        <Step index={1} icon="car-outline" text={vehicleLeft > 0 ? `Vehicle reaches the bay in ${mmss(vehicleLeft)}` : "Vehicle is at the bay now"} />
        <Step index={2} icon="navigate-outline" text={`Ride ${mins(opt.rideSec)} min to ${opt.dropoffName}`} />
        {opt.leg3.sec >= 30 ? (
          <Step index={3} icon={opt.leg3.mode === "E_SCOOTER" ? "bicycle-outline" : "walk-outline"} text={`${modeWord(opt.leg3.mode)} ${mins(opt.leg3.sec)} min to your destination`} />
        ) : null}
      </View>

      {card.options.length > 1 && !declined ? (
        <View style={styles.chipRow}>
          {card.options.map((o, i) => {
            const on = i === idx;
            return (
              <Pressable
                key={o.streamId}
                onPress={() => { setIdx(i); book.reset(); }}
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
                accessibilityLabel={`Option ${i + 1}, AED ${o.fareAed.toFixed(2)}, door to door ${mins(o.doorToDoorSec)} minutes`}
                style={[styles.chip, { backgroundColor: on ? theme.primary + "1F" : theme.backgroundDefault, borderColor: on ? theme.primary : theme.border }]}
              >
                <ThemedText style={[styles.chipText, { color: theme.text }]}>
                  {i === 0 ? "Best · " : ""}AED {o.fareAed.toFixed(2)} · {mins(o.doorToDoorSec)} min
                </ThemedText>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {declined ? (
        <ThemedText style={[styles.meta, { color: theme.textMuted }]}>No problem. Just ask when you're ready.</ThemedText>
      ) : (
        <>
          {!opt.simulated ? (
            <>
              <PayChips value={method} onChange={choosePay} walletOk={walletOk} balance={card.walletBalance} disabled={book.isPending} cardOffer={cardOffer} />
              {cardState.addError ? <ThemedText style={[styles.err, { color: theme.error }]}>{cardState.addError}</ThemedText> : null}
            </>
          ) : null}
          <CW1ActionStack>
            <CW1Button
              label="Book this seat"
              loading={book.isPending}
              loadingLabel="Holding your seat..."
              onPress={() => book.mutate()}
            />
            <CW1Button
              label="Not now"
              variant="secondary"
              disabled={book.isPending}
              onPress={() => {
                setDeclined(true);
                handlers.onEvent("smart_relay", false, card.dropoff);
              }}
            />
          </CW1ActionStack>
        </>
      )}

      {book.isError ? (
        <View style={{ gap: Spacing.sm }}>
          <ThemedText style={[styles.err, { color: theme.error }]}>
            {code === "insufficient_wallet"
              ? "Your wallet is below the fare. Top up, or pay cash to the driver."
              : stale
                ? "That seat just changed. Let me check again."
                : err?.message || "Could not book the seat. Please try again."}
          </ThemedText>
          {code === "insufficient_wallet" ? (
            <CW1Button label="Pay cash instead" variant="secondary" onPress={() => { setPay("cash"); book.reset(); }} />
          ) : null}
          {stale && !card.squadToken ? (
            <CW1Button label="Check again" variant="secondary" onPress={() => handlers.onPickPlace({ ...card.dropoff, label: card.dropoff.address })} />
          ) : null}
        </View>
      ) : null}
    </Shell>
  );
}

// ---------------------------------------------------------------------------
// Live seat card.
// ---------------------------------------------------------------------------
export function SeatTripCard({ card, handlers }: { card: SeatTripCardData; handlers: SeatCardHandlers }) {
  const { theme } = useTheme();
  const { liteMode } = useLiteMode();
  const qc = useQueryClient();
  const navigation = useNavigation<any>();
  const [showMap, setShowMap] = useState(false);
  const flash = useRef(new RNAnimated.Value(0)).current;

  const q = useQuery<SeatBookingView>({
    queryKey: [SEAT_QUERY, card.bookingId],
    refetchInterval: litePollMs(3000, liteMode),
  });
  const b = q.data;
  const status = b?.status;

  // While waiting, share the rider's own position so a late arrival is noticed and re-booked.
  useEffect(() => {
    if (status !== "CONFIRMED") return;
    let sub: Location.LocationSubscription | null = null;
    let last = 0;
    let gone = false;
    (async () => {
      try {
        const perm = await Location.getForegroundPermissionsAsync();
        if (!perm.granted || gone) return;
        sub = await Location.watchPositionAsync({ accuracy: Location.Accuracy.Balanced, distanceInterval: 10, timeInterval: 5000 }, (p) => {
          if (Date.now() - last < 4500) return;
          last = Date.now();
          seatPost(`${SEAT_QUERY}/${card.bookingId}/position`, { lat: p.coords.latitude, lng: p.coords.longitude }).catch(() => undefined);
        });
        if (gone) sub.remove();
      } catch {
        /* position sharing is best effort */
      }
    })();
    return () => { gone = true; sub?.remove(); };
  }, [card.bookingId, status]);

  const flashing = !!b?.handshake.flash;
  useEffect(() => {
    if (!flashing) return;
    const loop = RNAnimated.loop(RNAnimated.sequence([
      RNAnimated.timing(flash, { toValue: 1, duration: 250, useNativeDriver: true }),
      RNAnimated.timing(flash, { toValue: 0.15, duration: 250, useNativeDriver: true }),
    ]), { iterations: 6 });
    loop.start();
    return () => loop.stop();
  }, [flashing, flash]);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: [SEAT_QUERY, card.bookingId] });
    qc.invalidateQueries({ queryKey: [ACTIVE_KEY] });
    qc.invalidateQueries({ predicate: (x) => String(x.queryKey[0]).startsWith("/api/assistant/home") });
  };
  const ble = useMutation({
    // No native Bluetooth module is installed yet: this sends a simulated close-range signal (-58 dBm is about 1 m).
    mutationFn: () => seatPost(`${SEAT_QUERY}/${card.bookingId}/ble`, { rssi: -58 }),
    onSuccess: refresh,
  });
  const cancel = useMutation({
    mutationFn: () => seatPost(`${SEAT_QUERY}/${card.bookingId}/cancel`),
    onSuccess: refresh,
  });
  const payment = useMutation({
    mutationFn: (m: SeatPay) => seatPost(`${SEAT_QUERY}/${card.bookingId}/payment`, { paymentMethod: m }),
    onSuccess: refresh,
  });
  const cardState = useSavedCard();
  const changePay = async (m: SeatPay) => {
    if (m === "card" && !cardState.card && !(await cardState.addCard())) return;
    payment.mutate(m);
  };
  // A finished seat that is still unpaid can be paid now by wallet or card.
  const payNow = useMutation({
    mutationFn: (m: "wallet" | "card") => seatPost(`/api/rides/${b?.payment.unpaid_ride_id}/pay`, { method: m }),
    onSuccess: refresh,
  });

  if (!b) {
    return (
      <Shell>
        <View style={styles.header}>
          <ActivityIndicator size="small" color={theme.primary} />
          <ThemedText style={styles.title}>{q.isError ? "I couldn't load your seat." : "Loading your seat..."}</ThemedText>
        </View>
      </Shell>
    );
  }

  const t = b.leg_2_trunk;
  const waiting = status === "CONFIRMED";
  const onboard = status === "ONBOARD";
  const done = status === "COMPLETED";
  const released = status === "RELEASED";
  const cancelled = status === "CANCELLED";

  const title = cancelled ? "Seat cancelled"
    : released ? "Your seat was released"
    : done ? "You have arrived"
    : onboard ? `Riding to ${t.dropoff_node_name}`
    : b.handshake.can_board ? "Your vehicle is here"
    : `Be at ${t.pickup_node_name}`;
  const subtitle = cancelled ? "Nothing was charged."
    : released ? (b.no_alternative ? "No other vehicle fits your trip right now. You were not charged." : "Moving you to the next vehicle.")
    : done ? `Fare AED ${b.fare_aed.toFixed(2)}`
    : onboard ? `Drop-off in ${mmss(b.live.driver_to_dropoff_sec)}`
    : `Vehicle in ${mmss(b.live.driver_to_pickup_sec)} · you need ${mmss(b.live.rider_to_pickup_sec)} to get there`;
  const icon = done ? "checkmark-circle" : onboard ? "navigate" : released || cancelled ? "close-circle-outline" : "location";
  const step = done ? 3 : onboard ? 2 : 1;

  const pay = b.payment;
  const payOpen = (waiting || onboard) && !b.simulated;
  const payLine = b.simulated
    ? "Demo vehicle: nothing is charged."
    : done && pay.pending
      ? pay.method === "card"
        ? "Your card did not go through, so this seat is not paid yet. Pay from your wallet or try your card again."
        : "Your wallet was short, so this seat is not paid yet. Top up and it settles by itself."
      : pay.method === "wallet"
        ? done ? `AED ${b.fare_aed.toFixed(2)} was charged from your wallet.` : `AED ${b.fare_aed.toFixed(2)} is charged from your wallet when you arrive.`
        : pay.method === "card"
          ? done ? `AED ${b.fare_aed.toFixed(2)} was paid by card.` : `AED ${b.fare_aed.toFixed(2)} is held on your card and taken when you arrive.`
          : `Pay AED ${b.fare_aed.toFixed(2)} in cash to the driver.`;

  const sq = b.squad;
  const shareInvite = () => {
    if (!sq) return;
    Share.share({
      message: `Join my ride on Travony: open the Travony chat and send "join ride ${sq.invite_token}" within ${Math.max(1, Math.round(sq.expires_in_sec / 60))} min. We both get 20% back.`,
    }).catch(() => undefined);
  };

  const topUp = () => {
    try {
      (navigation.getParent?.() as any)?.navigate("WalletTab");
    } catch {
      /* no wallet tab in this shell */
    }
  };

  return (
    <Shell accent={waiting || onboard ? b.handshake_color_hex : undefined}>
      <View style={styles.header}>
        <View style={[styles.bubble, { backgroundColor: theme.primary + "22" }]}>
          <Ionicons name={icon as any} size={19} color={theme.primary} />
        </View>
        <View style={{ flex: 1 }}>
          <ThemedText style={styles.title} accessibilityRole="header">{title}</ThemedText>
          <ThemedText style={[styles.meta, { color: theme.textSecondary }]}>{subtitle}</ThemedText>
        </View>
      </View>

      {waiting || onboard || done ? (
        <View style={styles.rail} accessibilityLabel={`Step ${step} of 3`}>
          {["Meet", "Ride", "Arrive"].map((s, i) => (
            <View key={s} style={styles.railItem}>
              <View style={[styles.railBar, { backgroundColor: i < step ? theme.primary : theme.border }]} />
              <ThemedText style={[styles.railLabel, { color: i < step ? theme.text : theme.textMuted }]}>{s}</ThemedText>
            </View>
          ))}
        </View>
      ) : null}

      {b.simulated ? (
        <View style={[styles.note, { backgroundColor: theme.backgroundDefault }]}>
          <Ionicons name="flask-outline" size={14} color={theme.textSecondary} />
          <ThemedText style={[styles.noteText, { color: theme.textSecondary }]}>Demo vehicle. No driver is on the way.</ThemedText>
        </View>
      ) : null}
      {b.rebooked_from ? (
        <View style={[styles.note, { backgroundColor: theme.backgroundDefault }]}>
          <Ionicons name="swap-horizontal" size={14} color={theme.primary} />
          <ThemedText style={styles.noteText}>You were moved to the next vehicle. Penalty fee: AED 0.00.</ThemedText>
        </View>
      ) : null}

      {waiting ? (
        <Animated.View entering={FadeInDown.duration(240)} style={[styles.swatchRow, { backgroundColor: theme.backgroundDefault, borderColor: theme.border }]}>
          <View style={styles.swatchWrap}>
            <View style={[styles.swatch, { backgroundColor: b.handshake_color_hex }]} accessibilityLabel={`Your colour ${b.handshake_color_hex}`} />
            <RNAnimated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.swatch, { backgroundColor: "#fff", opacity: flashing ? flash : 0 }]} />
          </View>
          <View style={{ flex: 1 }}>
            <ThemedText style={styles.stepText}>Match this colour</ThemedText>
            <ThemedText style={[styles.meta, { color: theme.textSecondary }]}>
              Seat {t.seat_index}. The driver sees the same colour. The vehicle waits up to {b.live.max_dwell_sec} s.
            </ThemedText>
          </View>
        </Animated.View>
      ) : null}

      {waiting ? (
        <View style={{ gap: Spacing.xs }}>
          <CW1Button
            label="Tap to board"
            disabledReason="Opens at the bay"
            disabled={!b.handshake.can_board}
            loading={ble.isPending}
            loadingLabel="Boarding..."
            onPress={() => ble.mutate()}
          />
          {b.handshake.can_board ? (
            <ThemedText style={[styles.meta, { color: theme.textMuted }]}>Bluetooth is simulated in this version.</ThemedText>
          ) : null}
          {ble.isError ? <ThemedText style={[styles.err, { color: theme.error }]}>{(ble.error as Error).message}</ThemedText> : null}
        </View>
      ) : null}

      {sq && !sq.is_joiner && (waiting || onboard) ? (
        <View style={[styles.swatchRow, { backgroundColor: theme.backgroundDefault, borderColor: theme.border }]}>
          <Ionicons name="people-outline" size={22} color={theme.text} />
          <View style={{ flex: 1 }}>
            <ThemedText style={styles.stepText}>{sq.joined ? "A friend joined your ride" : "Invite a friend, both get 20% back"}</ThemedText>
            <ThemedText style={[styles.meta, { color: theme.textSecondary }]}>
              {sq.joined
                ? b.simulated ? "Demo ride, so no credit is paid." : "The credit lands in both wallets after the trip."
                : sq.expires_in_sec > 0 ? `${mmss(sq.expires_in_sec)} left · up to AED 10 each` : "The invite has expired."}
            </ThemedText>
          </View>
          {!sq.joined && sq.expires_in_sec > 0 ? (
            <Pressable onPress={shareInvite} accessibilityRole="button" accessibilityLabel="Share invite" style={[styles.shareBtn, { borderColor: theme.primary }]}>
              <ThemedText style={[styles.chipText, { color: theme.primary }]}>Share</ThemedText>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {done && b.squad?.credit_aed ? (
        <ThemedText style={[styles.meta, { color: theme.primary }]}>Squad credit: AED {b.squad.credit_aed.toFixed(2)} added to your wallet.</ThemedText>
      ) : null}

      {!released && !cancelled ? (
        <View style={{ gap: Spacing.sm }}>
          <ThemedText style={[styles.meta, { color: theme.textSecondary }]}>{payLine}</ThemedText>
          {payOpen ? (
            <PayChips
              value={pay.method === "wallet" || pay.method === "card" ? pay.method : "cash"}
              onChange={changePay}
              walletOk={pay.wallet_balance_aed + 0.0001 >= b.fare_aed}
              balance={pay.wallet_balance_aed}
              disabled={payment.isPending}
              cardOffer={cardState.available ? { label: cardState.card ? `•••• ${cardState.card.last4}` : null, adding: cardState.adding } : null}
            />
          ) : null}
          {payment.isError ? <ThemedText style={[styles.err, { color: theme.error }]}>{(payment.error as Error).message}</ThemedText> : null}
          {done && pay.pending && pay.unpaid_ride_id && pay.wallet_balance_aed + 0.0001 >= b.fare_aed ? (
            <CW1Button label="Pay from wallet" variant="secondary" loading={payNow.isPending} onPress={() => payNow.mutate("wallet")} />
          ) : null}
          {done && pay.pending && pay.unpaid_ride_id && cardState.available && cardState.card ? (
            <CW1Button label={`Pay with ${cardState.card.label}`} variant="secondary" loading={payNow.isPending} onPress={() => payNow.mutate("card")} />
          ) : null}
          {payNow.isError ? <ThemedText style={[styles.err, { color: theme.error }]}>{(payNow.error as Error).message}</ThemedText> : null}
          {done && pay.pending && pay.wallet_balance_aed + 0.0001 < b.fare_aed ? <CW1Button label="Top up wallet" variant="secondary" onPress={topUp} /> : null}
          {done && !pay.pending && !b.simulated && pay.receipt_ride_id ? (
            <ThemedText style={[styles.meta, { color: theme.textMuted }]}>Receipt is in My trips.</ThemedText>
          ) : null}
        </View>
      ) : null}

      {waiting || onboard ? (
        <>
          <CW1DisclosureLink label={showMap ? "Hide live map" : "Show live map"} expanded={showMap} onPress={() => setShowMap(!showMap)} />
          {showMap ? (
            <View style={styles.mapBox}>
              {liteMode ? (
                <LiteTripView pickupAddress={t.pickup_node_name} dropoffAddress={t.dropoff_node_name} statusTitle={title} statusSubtitle={subtitle} height={200} />
              ) : (
                <RideMap
                  height={220}
                  interactive={false}
                  pickupLocation={{ lat: b.leg_1_feeder.target_coords.lat, lng: b.leg_1_feeder.target_coords.lng, address: t.pickup_node_name } as any}
                  dropoffLocation={{ lat: t.dropoff_coords.lat, lng: t.dropoff_coords.lng, address: t.dropoff_node_name } as any}
                  driverLocation={{ lat: b.vehicle.lat, lng: b.vehicle.lng, heading: b.vehicle.heading_deg } as any}
                  driverHeading={b.vehicle.heading_deg}
                  routeCoordinates={b.route.map(([latitude, longitude]) => ({ latitude, longitude }))}
                  showDriverMarker
                  showUserLocation={false}
                />
              )}
            </View>
          ) : null}
        </>
      ) : null}

      {waiting ? (
        <>
          <CW1Button label="Cancel this seat" variant="secondary" loading={cancel.isPending} onPress={() => cancel.mutate()} />
          {cancel.isError ? <ThemedText style={[styles.err, { color: theme.error }]}>{(cancel.error as Error).message}</ThemedText> : null}
        </>
      ) : null}
      {released && b.no_alternative ? (
        <ThemedText style={[styles.meta, { color: theme.textSecondary }]}>Ask me for a new seat whenever you're ready.</ThemedText>
      ) : null}
    </Shell>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    padding: Spacing.lg,
    marginTop: Spacing.md,
    gap: Spacing.md,
    ...Shadows.card,
  },
  header: { flexDirection: "row", alignItems: "center", gap: Spacing.md },
  bubble: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center" },
  fare: { ...Typography.xlHeavy, letterSpacing: -0.5 },
  title: { ...Typography.bodyBold, letterSpacing: -0.2 },
  meta: { ...Typography.small },
  tag: { paddingHorizontal: Spacing.md, paddingVertical: 6, borderRadius: BorderRadius.full },
  tagText: { ...Typography.captionBold },
  note: { flexDirection: "row", alignItems: "center", gap: Spacing.sm, padding: Spacing.md, borderRadius: BorderRadius.sm },
  noteText: { ...Typography.caption, flex: 1 },
  stepRow: { flexDirection: "row", alignItems: "center", gap: Spacing.md },
  stepDot: { width: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center" },
  stepText: { ...Typography.smallBold, flex: 1 },
  chipRow: { flexDirection: "row", flexWrap: "wrap", gap: Spacing.sm },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: Spacing.md,
    minHeight: 48,
    justifyContent: "center",
    borderRadius: BorderRadius.full,
    borderWidth: 1,
  },
  chipText: { ...Typography.smallBold },
  err: { ...Typography.caption },
  rail: { flexDirection: "row", gap: Spacing.sm },
  railItem: { flex: 1, gap: 4 },
  railBar: { height: 4, borderRadius: 2 },
  railLabel: { ...Typography.caption },
  swatchRow: { flexDirection: "row", alignItems: "center", gap: Spacing.md, padding: Spacing.md, borderRadius: BorderRadius.md, borderWidth: StyleSheet.hairlineWidth },
  swatchWrap: { width: 52, height: 52 },
  swatch: { width: 52, height: 52, borderRadius: BorderRadius.sm },
  shareBtn: { minHeight: 48, minWidth: 48, paddingHorizontal: Spacing.md, borderWidth: 1, borderRadius: BorderRadius.full, alignItems: "center", justifyContent: "center" },
  mapBox: { borderRadius: BorderRadius.md, overflow: "hidden" },
});
