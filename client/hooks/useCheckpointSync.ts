import { useEffect } from "react";
import { AppState } from "react-native";
import NetInfo from "@react-native-community/netinfo";
import { useAuth } from "@/hooks/useAuth";
import { flushTripQueue } from "@/lib/tripCheckpoints";

/**
 * Uploads queued trip checkpoints and offline status changes as soon as the
 * phone is online again. Mounted once for the whole driver app.
 */
export function useCheckpointSync() {
  const { user } = useAuth();
  const enabled = !!user;

  useEffect(() => {
    if (!enabled) return;
    const run = () => flushTripQueue().catch(() => {});
    run();
    const unsubNet = NetInfo.addEventListener((s) => {
      if (s.isConnected && s.isInternetReachable !== false) run();
    });
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") run();
    });
    const timer = setInterval(run, 30_000);
    return () => {
      unsubNet();
      sub.remove();
      clearInterval(timer);
    };
  }, [enabled]);
}
