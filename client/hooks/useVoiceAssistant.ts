/**
 * Voice assistant state machine shared by the rider assistant home.
 * Wraps the platform voice I/O (voiceIO / voiceIO.native) with the
 * idle → recording → processing → speaking loop, plus tap-to-interrupt
 * barge-in: tapping the mic while the assistant speaks stops playback
 * and starts a new recording immediately.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import { useVoiceIO, type VoiceRecording } from "./voiceIO";

export type VoiceState = "idle" | "recording" | "processing" | "speaking";

// Hands-free tuning. Metering is in dBFS: speech from a phone held in the hand
// sits well above -35; a quiet room is below -45.
const SPEECH_DB = -38;
const SILENCE_MS = 1400; // pause after speech that ends the turn
const NO_SPEECH_MS = 10000; // nothing said: stop this listening window
const MAX_TURN_MS = 30000;
const MAX_EMPTY_WINDOWS = 3; // then hands-free switches itself off

export function useVoiceAssistant() {
  const io = useVoiceIO();
  const [state, setState] = useState<VoiceState>("idle");
  const [micDenied, setMicDenied] = useState(false);
  const stateRef = useRef<VoiceState>("idle");
  const [handsFree, setHandsFreeState] = useState(false);
  const handsFreeRef = useRef(false);
  const emptyRef = useRef(0);
  const onUtteranceRef = useRef<((rec: VoiceRecording) => void) | null>(null);
  const handsFreeSupported = io.supported && Platform.OS !== "web";

  const update = useCallback((next: VoiceState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const startRecording = useCallback(async (): Promise<boolean> => {
    if (stateRef.current === "recording" || stateRef.current === "processing") return false;
    if (stateRef.current === "speaking") io.stopPlayback(); // barge-in
    const ok = await io.requestPermission();
    if (!ok) {
      setMicDenied(true);
      update("idle");
      return false;
    }
    setMicDenied(false);
    try {
      await io.start();
      update("recording");
      return true;
    } catch {
      update("idle");
      return false;
    }
  }, [io, update]);

  /** Stops recording and returns the clip; leaves state at "processing". */
  const stopRecording = useCallback(async (): Promise<VoiceRecording | null> => {
    if (stateRef.current !== "recording") return null;
    update("processing");
    const rec = await io.stop();
    if (!rec) update("idle");
    return rec;
  }, [io, update]);

  const playReply = useCallback(
    async (base64: string, mime: string) => {
      update("speaking");
      await io.play(base64, mime || "audio/mpeg", () => {
        if (stateRef.current === "speaking") update("idle");
      });
    },
    [io, update]
  );

  const stopPlayback = useCallback(() => {
    io.stopPlayback();
    if (stateRef.current === "speaking") update("idle");
  }, [io, update]);

  const finishTurn = useCallback(() => {
    if (stateRef.current === "processing") update("idle");
  }, [update]);

  /** The screen registers what to do with a finished hands-free utterance. */
  const setOnUtterance = useCallback((fn: ((rec: VoiceRecording) => void) | null) => {
    onUtteranceRef.current = fn;
  }, []);

  const setHandsFree = useCallback(
    (on: boolean) => {
      if (on && !handsFreeSupported) return;
      handsFreeRef.current = on;
      emptyRef.current = 0;
      setHandsFreeState(on);
      if (!on && stateRef.current === "recording") {
        // Drop the open listening window without sending anything.
        io.stop().catch(() => {});
        update("idle");
      }
    },
    [handsFreeSupported, io, update]
  );

  // Listen again whenever hands-free is on and the assistant is idle (after a
  // reply finishes speaking, or after a text-only reply).
  useEffect(() => {
    if (!handsFree || state !== "idle") return;
    const t = setTimeout(() => {
      if (handsFreeRef.current && stateRef.current === "idle") {
        startRecording().then((ok) => {
          if (!ok) {
            handsFreeRef.current = false;
            setHandsFreeState(false);
          }
        });
      }
    }, 500);
    return () => clearTimeout(t);
  }, [handsFree, state, startRecording]);

  // While listening hands-free, watch the mic level: a pause after speech ends
  // the turn; a long stretch of silence closes the window quietly.
  useEffect(() => {
    if (!handsFree || state !== "recording") return;
    const started = Date.now();
    let heardAt = 0;
    let lastLoud = 0;
    let closed = false;
    const close = async (empty: boolean) => {
      if (closed) return;
      closed = true;
      const rec = await stopRecording();
      if (empty || !rec) {
        emptyRef.current += 1;
        if (emptyRef.current >= MAX_EMPTY_WINDOWS) {
          handsFreeRef.current = false;
          setHandsFreeState(false);
        }
        update("idle");
        return;
      }
      emptyRef.current = 0;
      if (onUtteranceRef.current) onUtteranceRef.current(rec);
      else update("idle");
    };
    const timer = setInterval(() => {
      const level = io.level();
      const now = Date.now();
      if (level !== null && level > SPEECH_DB) {
        if (!heardAt) heardAt = now;
        lastLoud = now;
      }
      if (heardAt && now - lastLoud > SILENCE_MS) close(false);
      else if (!heardAt && now - started > NO_SPEECH_MS) close(true);
      else if (now - started > MAX_TURN_MS) close(!heardAt);
    }, 150);
    return () => clearInterval(timer);
  }, [handsFree, state, io, stopRecording, update]);

  // Never leave hands-free running after the screen goes away or the app is
  // sent to the background.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      if (next !== "active" && handsFreeRef.current) setHandsFree(false);
    });
    return () => {
      sub.remove();
      handsFreeRef.current = false;
    };
  }, [setHandsFree]);

  return {
    handsFree,
    handsFreeSupported,
    setHandsFree,
    setOnUtterance,
    supported: io.supported,
    state,
    micDenied,
    startRecording,
    stopRecording,
    playReply,
    stopPlayback,
    finishTurn,
  };
}
