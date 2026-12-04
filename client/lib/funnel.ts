// Funnel telemetry for the native apps. Best-effort: never throws or blocks.
import { Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { apiRequest } from "@/lib/query-client";

export type FunnelRole = "viewer" | "driver" | "rider";

let cachedAnonId: string | null = null;
async function anonymousId(): Promise<string> {
  if (cachedAnonId) return cachedAnonId;
  try {
    let id = await AsyncStorage.getItem("travonyAnonId");
    if (!id) {
      id = `a-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
      await AsyncStorage.setItem("travonyAnonId", id);
    }
    cachedAnonId = id;
    return id;
  } catch {
    cachedAnonId = `a-${Math.random().toString(36).slice(2)}`;
    return cachedAnonId;
  }
}

/** Android model + OS release + API level, for host_first_frame_published etc. */
export function deviceInfo(): { device_model: string | null; android_version: string | null } {
  if (Platform.OS !== "android") return { device_model: null, android_version: null };
  const c: any = (Platform as any).constants || {};
  return {
    device_model: c.Model ? `${c.Brand ? c.Brand + " " : ""}${c.Model}` : null,
    android_version: c.Release ? `${c.Release} (API ${Platform.Version})` : String(Platform.Version),
  };
}

export function trackFunnel(
  role: FunnelRole,
  eventName: string,
  streamId?: string | null,
  metadata: Record<string, unknown> = {},
): void {
  (async () => {
    try {
      await apiRequest("/api/funnel/event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event_name: eventName,
          role,
          anonymous_id: await anonymousId(),
          stream_id: streamId ?? null,
          metadata,
        }),
      });
    } catch {}
  })();
}
