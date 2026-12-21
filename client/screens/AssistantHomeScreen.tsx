import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  View,
  StyleSheet,
  ScrollView,
  TextInput,
  Pressable,
  KeyboardAvoidingView,
  Keyboard,
  Platform,
} from "react-native";
import Animated, {
  FadeInDown,
  FadeInUp,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import Ionicons from "@expo/vector-icons/Ionicons";
import * as Location from "expo-location";
import { useNavigation, useRoute, useFocusEffect, RouteProp } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ThemedText } from "@/components/ThemedText";
import { useTheme } from "@/hooks/useTheme";
import { useAuth } from "@/hooks/useAuth";
import { useAuthGate } from "@/hooks/useAuthGate";
import { useLiteMode, litePollMs } from "@/hooks/useLiteMode";
import { useVoiceAssistant } from "@/hooks/useVoiceAssistant";
import { apiRequest } from "@/lib/query-client";
import { Spacing, BorderRadius, Typography, Colors, Shadows } from "@/constants/theme";
import { FEATURES } from "@/constants/features";
import type { HomeStackParamList } from "@/navigation/HomeStackNavigator";
import ChatDrawer, { CONVERSATIONS_KEY, type DrawerDestination } from "@/components/chat/ChatDrawer";
import {
  AssistantCard,
  AssistantCardData,
  AssistantPoint,
  BookingCardData,
} from "@/components/assistant/AssistantCards";

type NavigationProp = NativeStackNavigationProp<HomeStackParamList, "Home">;
type RouteProps = RouteProp<HomeStackParamList, "Home">;

interface FollowUp {
  id: string;
  label: string;
  icon: string;
  message: string;
}

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  /** One or two cards; the first is the primary answer. */
  cards?: AssistantCardData[];
  /** Quiet next-step chips, shown only under the latest assistant message. */
  followUps?: FollowUp[];
}

interface HomeData {
  greeting: string;
  subline: string;
  chips: { id: string; label: string; icon: string; message: string }[];
  activeRideId: string | null;
  hasHome: boolean;
  hasWork: boolean;
}

let msgSeq = 0;
const nextId = () => `m${Date.now()}-${msgSeq++}`;

function timeParams() {
  const now = new Date();
  return { hour: now.getHours(), dow: now.getDay(), tzOffset: -now.getTimezoneOffset() };
}

// A superseded turn's booking card must never render: its Confirm button is a
// live POST against a quote the rider has already moved past.
function cardsFromResponse(res: any, stale: boolean): AssistantCardData[] {
  const all: AssistantCardData[] = Array.isArray(res?.cards) ? res.cards : res?.card ? [res.card] : [];
  return all.filter((c) => c && !(stale && c.type === "booking")).slice(0, 2);
}

function TypingDot({ delay, color }: { delay: number; color: string }) {
  const lift = useSharedValue(0);

  useEffect(() => {
    lift.value = withDelay(
      delay,
      withRepeat(
        withSequence(
          withTiming(-5, { duration: 280 }),
          withTiming(0, { duration: 280 })
        ),
        -1
      )
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const style = useAnimatedStyle(() => ({
    transform: [{ translateY: lift.value }],
  }));

  return <Animated.View style={[styles.typingDot, { backgroundColor: color }, style]} />;
}

function TypingIndicator({ background, color }: { background: string; color: string }) {
  return (
    <Animated.View
      entering={FadeInUp.duration(200)}
      style={[styles.typingBubble, { backgroundColor: background }]}
    >
      <TypingDot delay={0} color={color} />
      <TypingDot delay={140} color={color} />
      <TypingDot delay={280} color={color} />
    </Animated.View>
  );
}

export default function AssistantHomeScreen() {
  const insets = useSafeAreaInsets();
  const { theme, isDark } = useTheme();
  const { user } = useAuth();
  const { requireAuth, openLoginSheet } = useAuthGate();
  const navigation = useNavigation<NavigationProp>();
  const route = useRoute<RouteProps>();

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [thinking, setThinking] = useState(false);
  const [currentLocation, setCurrentLocation] = useState<{ lat: number; lng: number } | null>(null);
  const [pickupAddress, setPickupAddress] = useState<string | null>(null);
  const scrollRef = useRef<ScrollView>(null);
  const handledParamsKey = useRef<string | null>(null);
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [conversationId, setConversationId] = useState<string | null>(null);
  // Ride cards already shown inline in the chat — the pinned ride card skips them.
  const [inlineRideIds, setInlineRideIds] = useState<string[]>([]);

  // Voice loop: record → server STT + same deterministic executor → TTS reply.
  const { liteMode } = useLiteMode();
  const queryClient = useQueryClient();
  const voice = useVoiceAssistant();
  // What a spoken "yes" refers to. The card payload for execution is the one
  // the SERVER built (stored here when its card arrived) — a voice confirm
  // replays it exactly like a tap on the card's Confirm button.
  const voicePendingRef = useRef<{ type: string; rideId?: string } | null>(null);
  const bookingInFlightRef = useRef(false);
  const turnSeqRef = useRef(0);
  const lastBookingRef = useRef<{ msgId: string; card: BookingCardData } | null>(null);

  // On iOS the keyboard covers the tab bar, so the input bar's tab-bar margin
  // would otherwise float it above the keyboard by a tab bar's height.
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    const show = Keyboard.addListener("keyboardWillShow", () => setKeyboardVisible(true));
    const hide = Keyboard.addListener("keyboardWillHide", () => setKeyboardVisible(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  const t = timeParams();
  const { data: home } = useQuery<HomeData>({
    queryKey: [`/api/assistant/home?hour=${t.hour}&dow=${t.dow}&tzOffset=${t.tzOffset}`],
    enabled: !!user?.id,
    staleTime: 60000,
    refetchInterval: litePollMs(20000, liteMode),
  });

  // Quiet location primer — auto-detects GPS on open and resolves a readable
  // worldwide city/street label so quotes and arrivals start from where you are.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== "granted" || !alive) return;
        const loc = await Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Balanced,
        });
        if (!alive) return;
        const coords = { lat: loc.coords.latitude, lng: loc.coords.longitude };
        setCurrentLocation(coords);
        try {
          const rev: any = await apiRequest(
            `/api/moment/reverse-geocode?lat=${encodeURIComponent(coords.lat)}&lng=${encodeURIComponent(coords.lng)}`
          );
          if (alive && rev?.address) {
            setPickupAddress(rev.address);
            return;
          }
        } catch {}
        try {
          const native = (await Location.reverseGeocodeAsync({ latitude: coords.lat, longitude: coords.lng }))[0];
          const label = native ? [native.name || native.street, native.city].filter(Boolean).join(", ") : "";
          if (alive && label) setPickupAddress(label);
        } catch {}
      } catch {
        // location stays null; the assistant and arrival planner offer manual search
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const pickup = currentLocation
    ? { address: pickupAddress || "Current Location", lat: currentLocation.lat, lng: currentLocation.lng }
    : null;

  const scrollToEnd = useCallback(() => {
    requestAnimationFrame(() => scrollRef.current?.scrollToEnd({ animated: true }));
  }, []);

  const appendMessages = useCallback(
    (msgs: ChatMessage[]) => {
      setMessages((prev) => [...prev, ...msgs]);
      scrollToEnd();
    },
    [scrollToEnd]
  );

  const logEvent = useCallback((intent: string, accepted: boolean, destination?: AssistantPoint) => {
    const tp = timeParams();
    apiRequest("/api/assistant/event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ intent, accepted, destination, ...tp }),
    }).catch(() => {});
  }, []);

  const sendToAssistant = useCallback(
    async (text: string, destination?: AssistantPoint, pickupOverride?: AssistantPoint | null) => {
      if (!requireAuth()) return;
      const trimmed = text.trim();
      if (!trimmed || thinking) return;

      turnSeqRef.current += 1; // typed turns supersede in-flight voice turns
      const mySeq = turnSeqRef.current;
      // Snapshot history BEFORE appending the new user message, then append.
      const historySnapshot = messages.slice(-10).map((m) => ({ role: m.role, text: m.text }));
      appendMessages([{ id: nextId(), role: "user", text: trimmed }]);
      setThinking(true);
      try {
        const tp = timeParams();
        const res = await apiRequest("/api/assistant/message", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: trimmed,
            pickup: pickupOverride !== undefined ? pickupOverride : pickup,
            destination,
            history: historySnapshot,
            conversationId,
            ...tp,
          }),
        });
        const staleTyped = turnSeqRef.current !== mySeq;
        if (res?.conversationId) {
          setConversationId(res.conversationId);
          queryClient.invalidateQueries({ queryKey: [CONVERSATIONS_KEY] });
        }
        const asstMsg: ChatMessage = {
          id: nextId(),
          role: "assistant",
          text: res?.reply || "",
          // Same rule as voice: a superseded turn's booking card must not
          // render — its Confirm button would book a stale quote.
          cards: cardsFromResponse(res, staleTyped),
          followUps: Array.isArray(res?.followUps) ? res.followUps : [],
        };
        appendMessages([asstMsg]);
        // Only the LATEST turn may own the pending/quote state: a stale typed
        // response must not resurrect a superseded quote for a spoken "yes".
        if (!staleTyped) {
          const bookingCard = (res?.cards || [res?.card]).find((c: any) => c?.type === "booking");
          if (bookingCard) {
            lastBookingRef.current = { msgId: asstMsg.id, card: bookingCard };
            voicePendingRef.current = { type: "booking" };
          } else {
            // A newer non-booking turn supersedes any old quote: a later spoken
            // "yes" must never book a stale card.
            lastBookingRef.current = null;
            voicePendingRef.current = null;
          }
        }
      } catch (err: any) {
        appendMessages([
          {
            id: nextId(),
            role: "assistant",
            text: err?.message || "I hit a snag — please try that again.",
          },
        ]);
      } finally {
        setThinking(false);
      }
    },
    [appendMessages, conversationId, messages, pickup, queryClient, thinking, requireAuth]
  );

  // Ride handoffs from the classic flows: SelectLocation and "Book Again" both
  // land on Home with a chosen dropoff (and sometimes pickup). The assistant
  // answers with a booking card instead of the old map sheet.
  useEffect(() => {
    const sel = route.params?.selectedLocation;
    if (!sel || sel.type !== "dropoff") return;
    const key = `${sel.address}|${sel.lat}|${sel.lng}`;
    if (handledParamsKey.current === key) return;
    handledParamsKey.current = key;
    const selPickup = route.params?.selectedPickup;
    const pickupPoint = selPickup
      ? { address: selPickup.address, lat: selPickup.lat, lng: selPickup.lng }
      : pickup;
    sendToAssistant(
      `Take me to ${sel.address}`,
      { address: sel.address, lat: sel.lat, lng: sel.lng },
      pickupPoint
    );
    navigation.setParams({ selectedLocation: undefined, selectedPickup: undefined });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.params?.selectedLocation, route.params?.selectedPickup]);

  const handlers = {
    onPickPlace: (place: AssistantPoint & { label?: string }) => {
      sendToAssistant(place.label || place.address, {
        address: place.address,
        lat: place.lat,
        lng: place.lng,
      });
    },
    onBooked: (rideId: string) => {
      setInlineRideIds((prev) => (prev.includes(rideId) ? prev : [...prev, rideId]));
      queryClient.invalidateQueries({
        predicate: (q) => String(q.queryKey[0]).startsWith("/api/assistant/home"),
      });
      // The card's own Confirm was used — drop the voice-pending quote so a
      // later spoken "yes" can't re-book it.
      lastBookingRef.current = null;
      voicePendingRef.current = null;
      scrollToEnd();
    },
    onEvent: (intent: string, accepted: boolean, destination?: AssistantPoint) => {
      if (intent === "book_ride" && !accepted) {
        // "Not now" tapped on the card — same supersede rule.
        lastBookingRef.current = null;
        voicePendingRef.current = null;
      }
      logEvent(intent, accepted, destination);
    },
    // One booking at a time, shared between the card's Confirm button and the
    // voice-confirm path — whichever claims first wins; the loser is a no-op.
    claimBooking: () => {
      if (bookingInFlightRef.current) return false;
      bookingInFlightRef.current = true;
      return true;
    },
    releaseBooking: () => {
      bookingInFlightRef.current = false;
    },
  };

  // ---- Chat history + drawer ------------------------------------------------
  const startNewChat = useCallback(() => {
    turnSeqRef.current += 1; // drop any in-flight reply from the old chat
    lastBookingRef.current = null;
    voicePendingRef.current = null;
    setMessages([]);
    setConversationId(null);
    setInlineRideIds([]);
    setInput("");
    setThinking(false);
  }, []);

  const openConversation = useCallback(
    async (id: string) => {
      turnSeqRef.current += 1;
      lastBookingRef.current = null;
      voicePendingRef.current = null;
      try {
        const conv = await apiRequest(`/api/assistant/conversations/${id}`);
        const loaded: ChatMessage[] = (conv?.messages || []).map((m: any) => ({
          id: `h-${m.id}`,
          role: m.role === "user" ? "user" : "assistant",
          text: m.text || "",
          cards: Array.isArray(m.cards) ? m.cards : [],
        }));
        setMessages(loaded);
        setConversationId(conv?.id || id);
        setInlineRideIds(
          loaded.flatMap((m) =>
            (m.cards || []).filter((c) => c.type === "live_ride").map((c: any) => c.rideId as string)
          )
        );
        scrollToEnd();
      } catch (err: any) {
        appendMessages([
          {
            id: nextId(),
            role: "assistant",
            text: err?.message || "I couldn't open that chat. Please try again.",
          },
        ]);
      }
    },
    [appendMessages, scrollToEnd]
  );

  const goToDestination = useCallback(
    (key: DrawerDestination["key"]) => {
      if (!requireAuth()) return;
      const tabs = navigation.getParent() as any;
      switch (key) {
        case "trips":
          tabs?.navigate("BookingsTab");
          break;
        case "wallet":
          tabs?.navigate("WalletTab");
          break;
        case "live":
          tabs?.navigate("SocialTab");
          break;
        case "rewards":
          tabs?.navigate("ProfileTab", { screen: "Rewards", initial: false });
          break;
        case "help":
          tabs?.navigate("ProfileTab", { screen: "Help", initial: false });
          break;
        default:
          tabs?.navigate("ProfileTab", { screen: "Profile" });
      }
    },
    [navigation, requireAuth]
  );

  const pinnedRideId =
    home?.activeRideId && !inlineRideIds.includes(home.activeRideId) ? home.activeRideId : null;

  const handleSend = () => {
    const text = input;
    setInput("");
    sendToAssistant(text);
  };

  // ---- Voice loop -----------------------------------------------------------
  const replaceCard = useCallback((msgId: string, newCard: AssistantCardData) => {
    setMessages((prev) =>
      prev.map((m) =>
        m.id === msgId
          ? { ...m, cards: (m.cards || []).map((c) => (c.type === "booking" ? newCard : c)) }
          : m
      )
    );
    if (newCard.type === "live_ride") {
      setInlineRideIds((prev) => (prev.includes(newCard.rideId) ? prev : [...prev, newCard.rideId]));
    }
  }, []);

  // A spoken "yes" executes EXACTLY what a card tap would: the server-built
  // confirmPayload against the existing authenticated endpoints. The assistant
  // itself never creates or cancels rides.
  const executeVoiceAction = useCallback(
    async (action: any) => {
      if (action?.type === "confirm_booking") {
        const pendingBooking = lastBookingRef.current;
        if (!pendingBooking) {
          appendMessages([
            { id: nextId(), role: "assistant", text: "That quote is gone — ask me for a new one." },
          ]);
          return;
        }
        if (bookingInFlightRef.current) return; // one booking at a time
        bookingInFlightRef.current = true;
        // Claim the quote atomically: a concurrent tap or second "yes" now
        // finds no pending card.
        lastBookingRef.current = null;
        voicePendingRef.current = null;
        const card = pendingBooking.card;
        let paymentMethod: "cash" | "wallet" = action.paymentMethod === "wallet" ? "wallet" : "cash";
        if (paymentMethod === "wallet" && !(card.walletBalance >= card.fare)) paymentMethod = "cash";
        try {
          const ride = await apiRequest("/api/rides", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...card.confirmPayload, customerId: user?.id, paymentMethod }),
          });
          const rideId = ride?.id || ride?.ride?.id;
          if (rideId) {
            // Swap the quote card for the live ride so the on-card Confirm
            // button can't double-book the same quote.
            replaceCard(pendingBooking.msgId, { type: "live_ride", rideId });
            queryClient.invalidateQueries({ queryKey: ["/api/rides?status=active"] });
            logEvent("book_ride", true, card.dropoff);
            scrollToEnd();
          }
        } catch (err: any) {
          appendMessages([
            {
              id: nextId(),
              role: "assistant",
              text: err?.message || "Booking didn't go through — try the Confirm button on the card.",
            },
          ]);
        } finally {
          bookingInFlightRef.current = false;
        }
      } else if (action?.type === "decline_booking") {
        const card = lastBookingRef.current?.card;
        lastBookingRef.current = null;
        voicePendingRef.current = null;
        if (card) logEvent("book_ride", false, card.dropoff);
      } else if (action?.type === "cancel_ride" && action.rideId) {
        try {
          await apiRequest(`/api/rides/${action.rideId}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: "cancelled" }),
          });
          queryClient.invalidateQueries({ queryKey: [`/api/rides/${action.rideId}`] });
          queryClient.invalidateQueries({ queryKey: ["/api/rides?status=active"] });
          logEvent("cancel_ride", true);
        } catch (err: any) {
          appendMessages([
            {
              id: nextId(),
              role: "assistant",
              text: err?.message || "I couldn't cancel from here — open the ride card to cancel.",
            },
          ]);
        }
        voicePendingRef.current = null;
      }
    },
    [appendMessages, logEvent, queryClient, replaceCard, scrollToEnd, user?.id]
  );

  const sendVoiceTurn = useCallback(
    async (rec: { base64: string; mime: string }) => {
      turnSeqRef.current += 1;
      const mySeq = turnSeqRef.current;
      const historySnapshot = messages.slice(-10).map((m) => ({ role: m.role, text: m.text }));
      try {
        const tp = timeParams();
        const res = await apiRequest("/api/voice/turn", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            audio: rec.base64,
            pickup,
            history: historySnapshot,
            pending: voicePendingRef.current,
            wantAudio: !liteMode, // Lite Mode: text-only replies, no TTS download
            conversationId,
            ...tp,
          }),
        });
        const stale = turnSeqRef.current !== mySeq; // a newer turn superseded this one
        if (res?.conversationId) {
          setConversationId(res.conversationId);
          queryClient.invalidateQueries({ queryKey: [CONVERSATIONS_KEY] });
        }
        const newMsgs: ChatMessage[] = [];
        if (res?.transcript) newMsgs.push({ id: nextId(), role: "user", text: res.transcript });
        const asstMsg: ChatMessage = {
          id: nextId(),
          role: "assistant",
          text: res?.reply || "",
          // A stale booking card must not be rendered: its Confirm button is a
          // live POST and the quote was superseded by a newer turn.
          cards: cardsFromResponse(res, stale),
          followUps: Array.isArray(res?.followUps) ? res.followUps : [],
        };
        newMsgs.push(asstMsg);
        appendMessages(newMsgs);
        if (!stale) {
          voicePendingRef.current = res?.pending || null;
          const spokenBooking = (res?.cards || [res?.card]).find((c: any) => c?.type === "booking");
          if (spokenBooking) {
            lastBookingRef.current = { msgId: asstMsg.id, card: spokenBooking };
            voicePendingRef.current = { type: "booking" };
          }
          if (res?.action) await executeVoiceAction(res.action);
        }
        if (!stale && res?.audio) {
          await voice.playReply(res.audio, res.audioMime || "audio/mpeg");
        } else {
          voice.finishTurn();
        }
      } catch (err: any) {
        appendMessages([
          {
            id: nextId(),
            role: "assistant",
            text: err?.message || "Voice hit a snag — please try again, or type instead.",
          },
        ]);
        voice.finishTurn();
      }
    },
    [appendMessages, conversationId, executeVoiceAction, liteMode, messages, pickup, queryClient, voice]
  );

  const onMicPress = useCallback(async () => {
    if (!requireAuth()) return;
    if (voice.state === "recording") {
      const rec = await voice.stopRecording();
      if (rec) sendVoiceTurn(rec);
      return;
    }
    if (voice.state === "processing") return;
    // idle → start; speaking → barge-in (stop playback, start listening)
    await voice.startRecording();
  }, [requireAuth, sendVoiceTurn, voice]);

  // Hands-free: each finished utterance goes through the same voice turn as a
  // tapped mic; listening resumes by itself after the reply.
  useEffect(() => {
    voice.setOnUtterance((rec) => {
      sendVoiceTurn(rec);
    });
    return () => voice.setOnUtterance(null);
  }, [sendVoiceTurn, voice.setOnUtterance]);

  // Leaving this screen (opening a trip, wallet…) stops hands-free listening.
  useFocusEffect(
    useCallback(() => {
      return () => voice.setHandsFree(false);
    }, [voice.setHandsFree])
  );

  const onHandsFreePress = useCallback(() => {
    if (!requireAuth()) return;
    voice.setHandsFree(!voice.handsFree);
  }, [requireAuth, voice]);

  const handleMomentPill = (act: "airport" | "prayer" | "arrive" | "live") => {
    if (act === "live") {
      goToDestination("live");
      return;
    }
    if (!requireAuth()) return;
    if (act === "airport") {
      logEvent("schedule_arrival", true);
      sendToAssistant("I have a flight — when should I leave?");
      return;
    }
    if (act === "arrive") {
      logEvent("schedule_arrival", true);
      sendToAssistant("I need to arrive at a place on time");
      return;
    }
    logEvent("prayer_ride", true);
    sendToAssistant("Take me to the nearest mosque before Adhan");
  };

  // Calm Water starter pills — same four moments as noderoad.net.
  const momentPills: Array<{
    act: "airport" | "prayer" | "arrive" | "live";
    icon: string;
    title: string;
    subtitle: string;
  }> = [
    { act: "airport", icon: "airplane-outline", title: "Airport run", subtitle: "I have a flight — when should I leave?" },
    { act: "prayer", icon: "moon-outline", title: "Prayer ride", subtitle: "Take me to the nearest mosque before Adhan" },
    { act: "arrive", icon: "time-outline", title: "Arrive on time", subtitle: "I need to be at a place by a time" },
    { act: "live", icon: "radio-outline", title: "See who's live", subtitle: "Real drivers on the road right now" },
  ];

  const firstName = user?.name?.trim().split(/\s+/)[0];
  const greeting = firstName ? `Hi ${firstName}, where to?` : "Where to?";
  const subline = pickupAddress ? `Near ${pickupAddress.split(",").slice(0, 2).join(", ")}` : "Prices come from the route, not from the chat.";
  const conversationStarted = messages.length > 0;
  const lastAssistantId = [...messages].reverse().find((m) => m.role === "assistant")?.id;

  return (
    <View style={[styles.container, { backgroundColor: theme.backgroundRoot }]}>
      {/* Top bar: menu · brand · new chat / map */}
      <View style={[styles.topBar, { paddingTop: insets.top + Spacing.sm }]}>
        <Pressable
          onPress={() => setDrawerOpen(true)}
          accessibilityRole="button"
          accessibilityLabel="Open menu"
          hitSlop={6}
          style={({ pressed }) => [
            styles.iconButton,
            { backgroundColor: theme.backgroundDefault, opacity: pressed ? 0.8 : 1 },
          ]}
        >
          <Ionicons name="menu" size={22} color={theme.text} />
        </Pressable>
        <View style={styles.brandRow}>
          <View style={[styles.brandDot, { backgroundColor: theme.primary }]} />
          <ThemedText style={styles.brandText}>Travony</ThemedText>
        </View>
        <View style={styles.topActions}>
          <Pressable
            onPress={() => navigation.navigate("MapHome", {})}
            accessibilityRole="button"
            accessibilityLabel="Pick a place on the map"
            hitSlop={6}
            style={({ pressed }) => [
              styles.iconButton,
              { backgroundColor: theme.backgroundDefault, opacity: pressed ? 0.8 : 1 },
            ]}
          >
            <Ionicons name="map-outline" size={20} color={theme.text} />
          </Pressable>
          {conversationStarted ? (
            <Pressable
              onPress={startNewChat}
              accessibilityRole="button"
              accessibilityLabel="Start a new chat"
              hitSlop={6}
              style={({ pressed }) => [
                styles.iconButton,
                { backgroundColor: theme.backgroundDefault, opacity: pressed ? 0.8 : 1 },
              ]}
            >
              <Ionicons name="create-outline" size={20} color={theme.text} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {pinnedRideId ? (
        <Animated.View entering={FadeInDown.duration(220)} style={styles.pinnedRide}>
          <AssistantCard card={{ type: "live_ride", rideId: pinnedRideId }} handlers={handlers} />
        </Animated.View>
      ) : null}

      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        keyboardVerticalOffset={0}
      >
        <ScrollView
          ref={scrollRef}
          style={{ flex: 1 }}
          contentContainerStyle={[
            styles.scrollContent,
            !conversationStarted ? styles.scrollContentEmpty : null,
          ]}
          keyboardShouldPersistTaps="handled"
          scrollIndicatorInsets={{ bottom: insets.bottom }}
          onContentSizeChange={scrollToEnd}
        >
          {!conversationStarted ? (
            <View style={styles.emptyState}>
              <Animated.View entering={FadeInDown.springify().damping(15)}>
                <Pressable
                  onPress={voice.supported ? onMicPress : undefined}
                  style={({ pressed }) => [
                    styles.heroOrb,
                    {
                      backgroundColor:
                        voice.state === "recording" ? "#E5484D22" : theme.primary + "18",
                      borderColor:
                        voice.state === "recording" ? "#E5484D55" : theme.primary + "40",
                      opacity: pressed ? 0.85 : 1,
                      transform: [{ scale: pressed ? 0.94 : 1 }],
                    },
                  ]}
                >
                  {voice.supported ? (
                    <Ionicons
                      name={voice.state === "recording" ? "stop" : "mic"}
                      size={34}
                      color={voice.state === "recording" ? "#E5484D" : theme.primary}
                    />
                  ) : (
                    <View style={[styles.heroOrbInner, { backgroundColor: theme.primary }]} />
                  )}
                </Pressable>
              </Animated.View>
              <Animated.View entering={FadeInDown.springify().damping(15).delay(80)}>
                <ThemedText style={styles.greeting}>{greeting}</ThemedText>
              </Animated.View>
              <Animated.View entering={FadeInDown.springify().damping(15).delay(160)}>
                <ThemedText style={[styles.subline, { color: theme.textSecondary }]}>
                  {subline}
                </ThemedText>
              </Animated.View>
              <Animated.View
                entering={FadeInDown.springify().damping(15).delay(240)}
                style={styles.starterGrid}
              >
                {momentPills.map((pill) => (
                  <Pressable
                    key={pill.act}
                    onPress={() => handleMomentPill(pill.act)}
                    disabled={thinking}
                    accessibilityRole="button"
                    accessibilityLabel={pill.title}
                    style={({ pressed }) => [
                      styles.starterCard,
                      {
                        backgroundColor: theme.backgroundDefault,
                        opacity: thinking ? 0.7 : 1,
                        transform: [{ scale: pressed ? 0.96 : 1 }],
                      },
                    ]}
                  >
                    <View style={{ flex: 1, gap: 4 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Ionicons name={pill.icon as any} size={16} color={theme.primary} />
                        <ThemedText style={styles.starterCardText} numberOfLines={1}>
                          {pill.title}
                        </ThemedText>
                      </View>
                      <ThemedText style={{ ...Typography.small, color: theme.textMuted }} numberOfLines={3}>
                        {pill.subtitle}
                      </ThemedText>
                    </View>
                  </Pressable>
                ))}
              </Animated.View>
            </View>
          ) : (
            messages.map((m) =>
              m.role === "user" ? (
                <Animated.View
                  key={m.id}
                  entering={FadeInDown.springify().damping(16).mass(0.7)}
                  style={[styles.userBubble, { backgroundColor: theme.primary }]}
                >
                  <ThemedText style={styles.userBubbleText}>{m.text}</ThemedText>
                </Animated.View>
              ) : (
                <Animated.View
                  key={m.id}
                  entering={FadeInUp.springify().damping(16).mass(0.7)}
                  style={styles.assistantBlock}
                >
                  <View style={styles.assistantRow}>
                    <View style={[styles.assistantDot, { backgroundColor: theme.primary }]} />
                    <ThemedText style={[styles.assistantLabel, { color: theme.textMuted }]}>
                      Travony
                    </ThemedText>
                  </View>
                  {m.text ? <ThemedText style={styles.assistantText}>{m.text}</ThemedText> : null}
                  {(m.cards || []).map((c, i) => (
                    <AssistantCard key={`${m.id}-c${i}`} card={c} handlers={handlers} />
                  ))}
                  {m.id === lastAssistantId && !thinking && m.followUps && m.followUps.length > 0 ? (
                    <Animated.View entering={FadeInDown.duration(260).delay(120)} style={styles.followUps}>
                      {m.followUps.map((f) => (
                        <Pressable
                          key={f.id}
                          onPress={() => sendToAssistant(f.message)}
                          accessibilityRole="button"
                          accessibilityLabel={f.label}
                          style={({ pressed }) => [
                            styles.chip,
                            {
                              backgroundColor: theme.backgroundDefault,
                              borderColor: theme.border,
                              transform: [{ scale: pressed ? 0.95 : 1 }],
                            },
                          ]}
                        >
                          <Ionicons name={f.icon as any} size={14} color={theme.primary} />
                          <ThemedText style={styles.chipText}>{f.label}</ThemedText>
                        </Pressable>
                      ))}
                    </Animated.View>
                  ) : null}
                </Animated.View>
              )
            )
          )}
          {thinking || voice.state === "processing" ? (
            <TypingIndicator background={theme.backgroundDefault} color={theme.textMuted} />
          ) : null}
        </ScrollView>

        {/* Voice status strip */}
        {voice.state === "recording" || voice.state === "speaking" || voice.micDenied || voice.handsFree ? (
          <View style={styles.voiceStatusRow}>
            {voice.state === "recording" ? (
              <>
                <View style={styles.recordingDot} />
                <ThemedText style={[styles.voiceStatusText, { color: theme.textSecondary }]}>
                  {voice.handsFree
                    ? "Listening — just talk, I'll answer when you pause"
                    : "Listening — speak any language, tap ■ to send"}
                </ThemedText>
              </>
            ) : voice.state === "speaking" ? (
              <ThemedText style={[styles.voiceStatusText, { color: theme.textSecondary }]}>
                Speaking — tap the mic to interrupt
              </ThemedText>
            ) : voice.micDenied ? (
              <ThemedText style={[styles.voiceStatusText, { color: theme.textMuted }]}>
                Microphone unavailable — you can type instead
              </ThemedText>
            ) : (
              <ThemedText style={[styles.voiceStatusText, { color: theme.textMuted }]}>
                Hands-free is on
              </ThemedText>
            )}
          </View>
        ) : null}

        {/* Input bar */}
        <View
          style={[
            styles.inputBar,
            {
              backgroundColor: theme.backgroundDefault,
              borderColor: theme.border,
              marginBottom: keyboardVisible ? Spacing.sm : Math.max(insets.bottom, Spacing.md),
            },
          ]}
        >
          <TextInput
            style={[styles.input, { color: theme.text }]}
            placeholder="Where to, or when do you need to arrive?"
            placeholderTextColor={theme.textMuted}
            value={input}
            onChangeText={setInput}
            onSubmitEditing={handleSend}
            returnKeyType="send"
            editable={!thinking}
            keyboardAppearance={isDark ? "dark" : "light"}
          />
          <View style={styles.inputActions}>
            {voice.handsFreeSupported ? (
              <Pressable
                onPress={onHandsFreePress}
                accessibilityRole="button"
                accessibilityLabel={voice.handsFree ? "Turn hands-free off" : "Turn hands-free on"}
                style={({ pressed }) => [
                  styles.sendButton,
                  {
                    backgroundColor: voice.handsFree ? theme.primary : theme.backgroundSecondary,
                    opacity: pressed ? 0.7 : 1,
                  },
                ]}
              >
                <Ionicons
                  name={voice.handsFree ? "headset" : "headset-outline"}
                  size={18}
                  color={voice.handsFree ? Colors.light.textOnPrimary : theme.text}
                />
              </Pressable>
            ) : null}
            {voice.supported ? (
              <Pressable
                onPress={onMicPress}
                disabled={voice.state === "processing"}
                style={({ pressed }) => [
                  styles.sendButton,
                  {
                    backgroundColor:
                      voice.state === "recording"
                        ? "#E5484D"
                        : voice.state === "speaking"
                          ? theme.primary
                          : theme.backgroundSecondary,
                    opacity: pressed || voice.state === "processing" ? 0.7 : 1,
                  },
                ]}
              >
                <Ionicons
                  name={
                    voice.state === "recording"
                      ? "stop"
                      : voice.state === "speaking"
                        ? "mic"
                        : "mic-outline"
                  }
                  size={18}
                  color={
                    voice.state === "recording" || voice.state === "speaking"
                      ? Colors.light.textOnPrimary
                      : theme.text
                  }
                />
              </Pressable>
            ) : null}
            <Pressable
              onPress={handleSend}
              disabled={!input.trim() || thinking}
              style={({ pressed }) => [
                styles.sendButton,
                {
                  backgroundColor: input.trim() && !thinking ? theme.primary : theme.backgroundSecondary,
                  opacity: pressed ? 0.8 : 1,
                },
              ]}
            >
              <Ionicons name="arrow-up" size={18} color={Colors.light.textOnPrimary} />
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>

      <ChatDrawer
        visible={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        activeConversationId={conversationId}
        onNewChat={startNewChat}
        onOpenConversation={openConversation}
        onNavigate={goToDestination}
        onSignIn={() => openLoginSheet()}
        onOpenRide={(rideId) => navigation.navigate("ActiveRide", { rideId })}
        locationLabel={pickupAddress}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  iconButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  topActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    minWidth: 40,
    justifyContent: "flex-end",
  },
  pinnedRide: {
    paddingHorizontal: Spacing.lg,
    paddingBottom: Spacing.sm,
  },
  followUps: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: Spacing.sm,
    marginTop: Spacing.sm,
  },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: Spacing.lg,
    paddingBottom: Spacing.sm,
  },
  brandRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
  },
  brandDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  brandText: {
    ...Typography.h3Heavy,
    letterSpacing: -0.4,
  },
  mapButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.full,
  },
  mapButtonText: {
    ...Typography.smallBold,
  },
  scrollContent: {
    paddingHorizontal: Spacing.lg,
    paddingBottom: Spacing.xl,
    gap: Spacing.md,
  },
  scrollContentEmpty: {
    flexGrow: 1,
    justifyContent: "center",
  },
  emptyState: {
    alignItems: "center",
    gap: Spacing.sm,
    paddingBottom: Spacing["4xl"],
  },
  heroOrb: {
    width: 92,
    height: 92,
    borderRadius: 46,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: Spacing.lg,
    borderWidth: 1.5,
  },
  heroOrbInner: {
    width: 22,
    height: 22,
    borderRadius: 11,
  },
  greeting: {
    fontSize: 32,
    fontWeight: "800" as const,
    letterSpacing: -0.8,
    textAlign: "center",
  },
  subline: {
    ...Typography.bodyLarge,
    textAlign: "center",
    marginTop: 2,
  },
  starterGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: Spacing.sm,
    marginTop: Spacing.xl,
    paddingHorizontal: Spacing.sm,
  },
  starterCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    borderRadius: BorderRadius.lg,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.lg,
    width: "47%",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(128,128,128,0.25)",
  },
  starterCardText: {
    ...Typography.labelBold,
    flex: 1,
  },
  userBubble: {
    alignSelf: "flex-end",
    maxWidth: "80%",
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    borderRadius: BorderRadius.lg,
    borderBottomRightRadius: 6,
    ...Shadows.card,
  },
  userBubbleText: {
    ...Typography.body,
    color: Colors.light.textOnPrimary,
  },
  assistantBlock: {
    alignSelf: "stretch",
    maxWidth: "100%",
  },
  assistantRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginBottom: 4,
  },
  assistantDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  assistantLabel: {
    ...Typography.captionBold,
    textTransform: "uppercase",
    letterSpacing: 0.8,
  },
  assistantText: {
    ...Typography.body,
  },
  typingBubble: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    alignSelf: "flex-start",
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    borderRadius: BorderRadius.lg,
    borderBottomLeftRadius: BorderRadius.xs,
  },
  typingDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  chipsScroll: {
    flexGrow: 0,
  },
  chipsRow: {
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm,
    gap: Spacing.sm,
  },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.full,
    borderWidth: 1,
  },
  chipText: {
    ...Typography.smallMedium,
  },
  voiceStatusRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.xs,
  },
  recordingDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: "#E5484D",
  },
  voiceStatusText: {
    ...Typography.caption,
  },
  inputBar: {
    flexDirection: "column",
    alignItems: "stretch",
    marginHorizontal: Spacing.lg,
    marginTop: Spacing.xs,
    borderRadius: BorderRadius.xl,
    borderWidth: 1,
    paddingHorizontal: Spacing.md,
    paddingTop: Spacing.sm,
    paddingBottom: Spacing.xs,
    gap: Spacing.xs,
    ...Shadows.card,
  },
  input: {
    width: "100%",
    ...Typography.body,
    paddingHorizontal: Spacing.xs,
    paddingVertical: Spacing.xs,
  },
  inputActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
  },
  sendButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
    marginLeft: Spacing.sm,
  },
});
