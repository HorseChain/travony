import { useEffect, useRef, useState } from "react";
import { createSensors, type Fix, type SensorStatus } from "./sensors";
import type { FromWorker, Proof, PulseResult, ToWorker } from "./types";

export const TOKEN_KEY = "travonyWebToken";
export const getToken = () => { try { return localStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; } };

export interface Telemetry {
  phase: "idle" | "starting" | "running" | "stopping";
  sessionId: string | null;
  role: string | null;
  rideLinked: boolean;
  last: PulseResult | null;
  verified: number;
  total: number;
  queued: number;
  next: { at: number; intervalMs: number } | null;
  proof: Proof | null;
  finished: boolean;
  message: string;
  sensors: SensorStatus;
  fix: Fix | null;
  trail: [number, number][][];
}

const idle: Telemetry = {
  phase: "idle", sessionId: null, role: null, rideLinked: false, last: null, verified: 0, total: 0, queued: 0, next: null,
  proof: null, finished: false, message: "", sensors: { gps: "waiting", accuracyM: null, motion: "waiting", awake: false }, fix: null, trail: [],
};

export function useTelemetry() {
  const [state, setState] = useState<Telemetry>(idle);
  const phase = useRef<Telemetry["phase"]>("idle");
  const set = (p: Partial<Telemetry> | ((s: Telemetry) => Partial<Telemetry>)) =>
    setState((s) => {
      const next = { ...s, ...(typeof p === "function" ? p(s) : p) };
      phase.current = next.phase;
      return next;
    });
  const worker = useRef<Worker | null>(null);
  const sensors = useRef<ReturnType<typeof createSensors> | null>(null);
  const send = (m: ToWorker) => worker.current?.postMessage(m);
  const current = useRef<string | null>(null);

  useEffect(() => {
    sensors.current = createSensors((s) => set({ sensors: s }), (f) => set({ fix: f }));
    const w = new Worker("/tap-verify/telemetry.worker.js");
    worker.current = w;
    w.onmessage = (e: MessageEvent<FromWorker>) => {
      const m = e.data;
      if (m.type === "need-sample") void sensors.current!.sample().then((sample) => send({ type: "sample", sample }));
      else if (m.type === "session") {
        current.current = m.sessionId;
        set({ phase: "running", sessionId: m.sessionId, role: m.role, rideLinked: m.rideLinked, message: "" });
      }
      else if (m.type === "next") set({ next: { at: m.at, intervalMs: m.intervalMs } });
      else if (m.type === "queued") set({ queued: m.count });
      else if (m.type === "result") {
        set((s) => m.result.sessionId !== s.sessionId ? {} : {
          last: m.result, verified: m.result.verifiedCount, total: m.result.verifiedCount + m.result.unverifiedCount,
          rideLinked: m.result.ride.linked, trail: m.result.path ? [...s.trail, m.result.path] : s.trail, message: "",
        });
        if (m.result.ride.over && m.result.sessionId === current.current) { sensors.current!.stop(); set({ phase: "stopping", next: null, message: "Your ride is over. Sealing the proof." }); }
      } else if (m.type === "stopped") {
        sensors.current!.stop();
        set({ phase: "idle", next: null, proof: m.proof, finished: true, message: "" });
      } else if (m.type === "error") {
        if (m.fatal) { sensors.current!.stop(); set({ phase: "idle", next: null, message: m.message }); }
        else set({ message: m.message });
      }
    };
    send({ type: "init" });
    const wake = () => { if (document.visibilityState === "visible") send({ type: "wake" }); };
    document.addEventListener("visibilitychange", wake);
    return () => { document.removeEventListener("visibilitychange", wake); w.terminate(); sensors.current?.stop(); };
  }, []);

  return {
    state,
    /** Call directly from a tap (motion permission on iPhone needs it). */
    start() {
      const token = getToken();
      if (!token || phase.current !== "idle") return;
      phase.current = "starting";
      sensors.current!.start();
      set({ ...idle, phase: "starting" });
      send({ type: "start", token });
    },
    stop() {
      if (phase.current !== "running") return;
      sensors.current!.stop();
      set({ phase: "stopping", next: null, message: navigator.onLine ? "" : "You are offline. The proof is sealed when you are back online." });
      send({ type: "stop", token: getToken() });
    },
  };
}

/**
 * Inside the Android apps the checks run natively so they continue in the background.
 * The page only asks to start or stop, and draws the state the app sends it.
 */
export function useNativeTelemetry(): ReturnType<typeof useTelemetry> {
  const [state, setState] = useState<Telemetry>(idle);
  const toApp = (type: string) => (window as any).ReactNativeWebView.postMessage(JSON.stringify({ type }));
  useEffect(() => {
    const show = (e: Event) => setState({ ...idle, ...(e as CustomEvent<Telemetry>).detail });
    window.addEventListener("tv-native", show);
    toApp("native-ready");
    return () => window.removeEventListener("tv-native", show);
  }, []);
  return { state, start: () => { if (getToken()) toApp("start"); }, stop: () => toApp("stop") };
}
