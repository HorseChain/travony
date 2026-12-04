import React, { useCallback, useEffect, useRef, useState } from "react";
import { View, StyleSheet, ScrollView, Pressable, Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useHeaderHeight } from "@react-navigation/elements";
import { Camera } from "expo-camera";

import { ThemedView } from "@/components/ThemedView";
import { ThemedText } from "@/components/ThemedText";
import { useTheme } from "@/hooks/useTheme";
import { apiRequest } from "@/lib/query-client";
import { loadAgoraRtc } from "@/lib/agoraNative";
import { deviceInfo } from "@/lib/funnel";
import { Colors, Spacing, Typography, BorderRadius } from "@/constants/theme";

type StepResult = { name: string; pass: boolean; detail: string; code?: number | string };

const TOTAL_MS = 60_000;
const FIRST_FRAME_TIMEOUT_MS = 15_000;
const DROP_MS = 3_000;
const RECOVER_TIMEOUT_MS = 15_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 60-second native broadcast self-test. Publishes the real camera + mic to a
 * private throwaway Agora channel (no post, nothing public) and reports
 * PASS/FAIL per step with exact error codes. The "network drop" is simulated
 * by leaving the channel for 3s and rejoining — it proves the publish path
 * recovers, not that a specific carrier outage is survived.
 */
export default function BroadcastSelfTestScreen() {
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const { theme } = useTheme();
  const [running, setRunning] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [status, setStatus] = useState("Ready");
  const [results, setResults] = useState<StepResult[] | null>(null);
  const engineRef = useRef<any>(null);
  const cancelledRef = useRef(false);

  useEffect(() => () => {
    cancelledRef.current = true;
    try { engineRef.current?.leaveChannel?.(); engineRef.current?.release?.(); } catch {}
  }, []);

  const run = useCallback(async () => {
    cancelledRef.current = false;
    setRunning(true);
    setResults(null);
    setElapsed(0);
    const steps: StepResult[] = [];
    const add = (s: StepResult) => { steps.push(s); setResults([...steps]); };
    const startedAt = Date.now();
    const tick = setInterval(() => setElapsed(Math.min(TOTAL_MS, Date.now() - startedAt)), 500);

    const state = {
      joined: false,
      joinCount: 0,
      firstFrameMs: null as number | null,
      firstFrameCount: 0,
      maxBitrateKbps: 0,
      errors: [] as number[],
      reconnecting: false,
      trace: [] as string[],
    };
    let engine: any = null;

    try {
      // 1. Permissions (runtime request, must be granted BEFORE any Agora call).
      setStatus("Checking permissions…");
      const cam = await Camera.requestCameraPermissionsAsync();
      const mic = await Camera.requestMicrophonePermissionsAsync();
      add({
        name: "Permissions (camera + microphone)",
        pass: cam.granted && mic.granted,
        detail: `camera=${cam.status}, microphone=${mic.status}${Platform.OS === "android" ? `, ${deviceInfo().android_version}` : ""}`,
      });
      if (!cam.granted || !mic.granted) throw new Error("permissions_denied");

      // 2. Engine + token.
      const rtc = loadAgoraRtc();
      if (!rtc) {
        add({ name: "Agora native module", pass: false, detail: "react-native-agora is not in this build", code: "module_missing" });
        throw new Error("module_missing");
      }
      setStatus("Getting test channel…");
      let tok: any;
      try {
        tok = await apiRequest("/api/agora/self-test/token", { method: "POST" });
      } catch (e: any) {
        add({ name: "Test channel token", pass: false, detail: String(e?.message || e), code: "token_failed" });
        throw e;
      }
      add({ name: "Test channel token", pass: !!tok?.rtcToken, detail: tok?.channel || "none" });

      const { createAgoraRtcEngine, ChannelProfileType, ClientRoleType } = rtc;
      engine = createAgoraRtcEngine();
      engineRef.current = engine;
      let joinCalledAt = 0;
      const init = engine.initialize({ appId: tok.appId, channelProfile: ChannelProfileType.ChannelProfileLiveBroadcasting });
      if (typeof init === "number" && init < 0) {
        add({ name: "Agora initialize", pass: false, detail: `initialize returned ${init}`, code: init });
        throw new Error("init_failed");
      }
      engine.registerEventHandler({
        onJoinChannelSuccess: () => { state.joined = true; state.joinCount++; state.trace.push("joined"); },
        onLocalUserRegistered: (uid: number, account: string) => { state.trace.push(`registered uid=${uid}`); },
        onLeaveChannel: () => { state.trace.push("left"); },
        onFirstLocalVideoFramePublished: (_c: any, el: number) => {
          state.firstFrameCount++;
          if (state.firstFrameMs === null) state.firstFrameMs = Date.now() - joinCalledAt;
        },
        onLocalVideoStats: (_c: any, _src: any, stats: any) => {
          const b = Number(stats?.sentBitrate ?? stats?.encodedBitrate ?? 0);
          if (b > state.maxBitrateKbps) state.maxBitrateKbps = b;
        },
        onRtcStats: (_c: any, stats: any) => {
          const b = Number(stats?.txVideoKBitRate ?? 0);
          if (b > state.maxBitrateKbps) state.maxBitrateKbps = b;
        },
        onError: (err: number, msg: string) => { state.errors.push(err); state.trace.push(`error=${err}`); console.log("[SelfTest] error", err, msg); },
        onConnectionStateChanged: (_c: any, s: number, reason: number) => {
          state.reconnecting = s === 4;
          state.trace.push(`conn=${s}/reason=${reason}`);
        },
      });
      engine.setClientRole(ClientRoleType?.ClientRoleBroadcaster ?? 1);
      const ev = engine.enableVideo();
      const ea = engine.enableAudio?.();
      if ((typeof ev === "number" && ev < 0) || (typeof ea === "number" && ea < 0)) {
        add({ name: "Enable camera/mic", pass: false, detail: `enableVideo=${ev}, enableAudio=${ea}`, code: ev < 0 ? ev : ea });
        throw new Error("enable_failed");
      }

      let useNumeric = false;
      const join = () => {
        joinCalledAt = Date.now();
        state.joined = false;
        const opts = {
          clientRoleType: ClientRoleType?.ClientRoleBroadcaster ?? 1,
          publishCameraTrack: true,
          publishMicrophoneTrack: true,
          autoSubscribeAudio: false,
          autoSubscribeVideo: false,
        };
        return useNumeric
          ? engine.joinChannel(tok.numericRtcToken, tok.channel, tok.numericUid, opts)
          : engine.joinChannelWithUserAccount(tok.rtcToken, tok.channel, tok.uid, opts);
      };
      const waitJoined = async (ms: number) => {
        const t0 = Date.now();
        while (!state.joined && Date.now() - t0 < ms && !cancelledRef.current) await sleep(200);
        return state.joined;
      };

      // 3. Publish + time to first frame.
      setStatus("Publishing camera + mic…");
      let jr = join();
      if (typeof jr === "number" && jr < 0) {
        add({ name: "Join (user-account token)", pass: false, detail: `joinChannelWithUserAccount returned ${jr}`, code: jr });
        throw new Error("join_failed");
      }
      const joinedUA = await waitJoined(12_000);
      add({
        name: "Join (user-account token)",
        pass: joinedUA,
        detail: joinedUA ? "joined" : `not joined in 12s. Events: ${state.trace.join(", ") || "none"}`,
        code: joinedUA ? undefined : "no_join_event",
      });
      if (!joinedUA) {
        // Same channel, numeric uid. If this works, only the user-account path is broken.
        setStatus("Retrying with numeric uid…");
        try { engine.leaveChannel(); } catch {}
        await sleep(1000);
        state.trace.push("--numeric--");
        useNumeric = true;
        jr = join();
        if (typeof jr === "number" && jr < 0) {
          add({ name: "Join (numeric uid token)", pass: false, detail: `joinChannel returned ${jr}`, code: jr });
          throw new Error("join_failed");
        }
        const joinedNum = await waitJoined(12_000);
        add({
          name: "Join (numeric uid token)",
          pass: joinedNum,
          detail: joinedNum ? "joined (only the user-account join is broken)" : `not joined in 12s. Events: ${state.trace.join(", ") || "none"}`,
          code: joinedNum ? undefined : "no_join_event",
        });
        if (!joinedNum) throw new Error("join_failed");
      }
      while (state.firstFrameMs === null && Date.now() - joinCalledAt < FIRST_FRAME_TIMEOUT_MS && !cancelledRef.current) {
        await sleep(200);
      }
      add({
        name: "onFirstLocalVideoFramePublished",
        pass: state.firstFrameMs !== null,
        detail: state.firstFrameMs !== null
          ? `time to first frame: ${state.firstFrameMs} ms`
          : `no first frame within ${FIRST_FRAME_TIMEOUT_MS / 1000}s${state.errors.length ? `, errors: ${state.errors.join(",")}` : ""}`,
        code: state.firstFrameMs === null ? (state.errors[0] ?? "no_first_frame") : undefined,
      });

      // 4. Bitrate: wait until at least 12s after start (or 25s) for non-zero.
      setStatus("Measuring bitrate…");
      const bitrateDeadline = Date.now() + 10_000;
      while (state.maxBitrateKbps <= 0 && Date.now() < bitrateDeadline && !cancelledRef.current) await sleep(300);
      add({
        name: "Non-zero video bitrate",
        pass: state.maxBitrateKbps > 0,
        detail: `${Math.round(state.maxBitrateKbps)} kbps`,
        code: state.maxBitrateKbps > 0 ? undefined : "zero_bitrate",
      });

      // 5. 3s drop and reconnect (simulated: leave, wait 3s, rejoin).
      setStatus("Simulating 3s network drop…");
      const framesBefore = state.firstFrameCount;
      const joinsBefore = state.joinCount;
      engine.leaveChannel();
      await sleep(DROP_MS);
      const rj = join();
      if (typeof rj === "number" && rj < 0) {
        add({ name: "3s drop → reconnect", pass: false, detail: `rejoin returned ${rj}`, code: rj });
      } else {
        const recoverStart = Date.now();
        while (
          (state.joinCount === joinsBefore || state.firstFrameCount === framesBefore) &&
          Date.now() - recoverStart < RECOVER_TIMEOUT_MS && !cancelledRef.current
        ) await sleep(200);
        const rejoined = state.joinCount > joinsBefore;
        const republished = state.firstFrameCount > framesBefore;
        add({
          name: "3s drop → reconnect (simulated)",
          pass: rejoined && republished,
          detail: rejoined && republished
            ? `recovered and republished in ${Date.now() - recoverStart} ms`
            : `rejoined=${rejoined}, republished=${republished}${state.errors.length ? `, errors: ${state.errors.join(",")}` : ""}`,
          code: rejoined && republished ? undefined : (state.errors[state.errors.length - 1] ?? "no_recovery"),
        });
      }

      // 6. Hold the stream until the 60s mark, then confirm still publishing.
      setStatus("Holding the stream…");
      const bitrateAtResume = state.maxBitrateKbps;
      state.maxBitrateKbps = 0;
      while (Date.now() - startedAt < TOTAL_MS && !cancelledRef.current) await sleep(500);
      add({
        name: "Still publishing at end of test",
        pass: state.joined && state.maxBitrateKbps > 0 && state.errors.length === 0,
        detail: `joined=${state.joined}, bitrate after recovery=${Math.round(state.maxBitrateKbps)} kbps (before: ${Math.round(bitrateAtResume)}), errors=${state.errors.length ? state.errors.join(",") : "none"}`,
        code: state.errors[0],
      });
    } catch (e: any) {
      console.log("[SelfTest] aborted:", e?.message || e);
    } finally {
      clearInterval(tick);
      setElapsed(Math.min(TOTAL_MS, Date.now() - startedAt));
      try { engine?.leaveChannel?.(); } catch {}
      try { engine?.release?.(); } catch {}
      engineRef.current = null;
      setStatus("Finished");
      setRunning(false);
    }
  }, []);

  const finished = !running && results !== null;
  const allPass = finished && results!.length >= 6 && results!.every((r) => r.pass);

  return (
    <ThemedView style={styles.root}>
      <ScrollView
        contentContainerStyle={{
          paddingTop: headerHeight + Spacing.lg,
          paddingBottom: insets.bottom + Spacing.xl,
          paddingHorizontal: Spacing.lg,
          gap: Spacing.md,
        }}
      >
        <ThemedText style={Typography.body}>
          Publishes your camera and microphone to a private test channel for 60 seconds, then reports PASS or FAIL. Nothing goes public. Keep the app open and the phone awake.
        </ThemedText>

        <Pressable
          accessibilityRole="button"
          disabled={running}
          onPress={run}
          style={[styles.button, { backgroundColor: running ? theme.border : Colors.light.primary }]}
        >
          <ThemedText style={[Typography.label, { color: "#fff" }]}>
            {running ? `Running… ${Math.round(elapsed / 1000)}s / 60s` : "Verify Native Broadcast (60s Self-Test)"}
          </ThemedText>
        </Pressable>
        <ThemedText style={Typography.small}>{status}</ThemedText>

        {finished ? (
          <View style={[styles.banner, { backgroundColor: allPass ? "#16a34a" : "#dc2626" }]}>
            <ThemedText style={[Typography.h3, { color: "#fff" }]}>{allPass ? "PASS" : "FAIL"}</ThemedText>
          </View>
        ) : null}

        {(results || []).map((r, i) => (
          <View key={i} style={[styles.row, { borderColor: theme.border }]}>
            <ThemedText style={[Typography.label, { color: r.pass ? "#16a34a" : "#dc2626" }]}>
              {r.pass ? "PASS" : "FAIL"} · {r.name}
            </ThemedText>
            <ThemedText style={Typography.small}>{r.detail}</ThemedText>
            {r.code !== undefined ? <ThemedText style={Typography.small}>Error code: {String(r.code)}</ThemedText> : null}
          </View>
        ))}

        {finished && Platform.OS === "android" ? (
          <ThemedText style={Typography.small}>
            Device: {deviceInfo().device_model} · Android {deviceInfo().android_version}
          </ThemedText>
        ) : null}
      </ScrollView>
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  button: { height: 52, borderRadius: BorderRadius.md, alignItems: "center", justifyContent: "center" },
  banner: { padding: Spacing.lg, borderRadius: BorderRadius.md, alignItems: "center" },
  row: { borderWidth: 1, borderRadius: BorderRadius.md, padding: Spacing.md, gap: 4 },
});
