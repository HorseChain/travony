/** Page-side sensors: GPS, motion variance and the screen wake lock. */
import type { Sample } from "./types";

export interface SensorStatus { gps: "waiting" | "on" | "denied" | "none"; accuracyM: number | null; motion: "waiting" | "on" | "denied" | "none"; awake: boolean }
export type Fix = { lat: number; lng: number; accuracyM: number; speed: number | null; heading: number | null; at: number };

const WINDOW_MS = 10_000;

export function createSensors(onStatus: (s: SensorStatus) => void, onFix: (f: Fix) => void) {
  const status: SensorStatus = { gps: "waiting", accuracyM: null, motion: "waiting", awake: false };
  const set = (p: Partial<SensorStatus>) => { Object.assign(status, p); onStatus({ ...status }); };
  let fix: Fix | null = null;
  let watch: number | null = null;
  let readings: { t: number; a: number }[] = [];
  let peak: number | null = null;
  let tick: number | undefined;
  let lock: any = null;
  let running = false;

  const variance = (): number | null => {
    const from = performance.now() - WINDOW_MS;
    readings = readings.filter((r) => r.t >= from);
    if (readings.length < 20) return null;
    const mean = readings.reduce((n, r) => n + r.a, 0) / readings.length;
    return readings.reduce((n, r) => n + (r.a - mean) ** 2, 0) / readings.length;
  };

  const onMotion = (e: DeviceMotionEvent) => {
    const a = e.accelerationIncludingGravity;
    if (!a || a.x == null || a.y == null || a.z == null) return; // desktops send empty events
    readings.push({ t: performance.now(), a: Math.hypot(a.x, a.y, a.z) });
    if (status.motion !== "on") set({ motion: "on" });
  };

  async function keepAwake() {
    try {
      lock = await (navigator as any).wakeLock?.request("screen");
      if (!lock) return;
      set({ awake: true });
      lock.addEventListener("release", () => set({ awake: false }));
    } catch { set({ awake: false }); }
  }
  const onVisible = () => { if (running && document.visibilityState === "visible") void keepAwake(); };

  return {
    /** Must be called straight from the tap: iPhones only ask for motion access then. */
    start() {
      if (running) return;
      running = true;
      const M = (window as any).DeviceMotionEvent;
      const listen = () => { if (running) window.addEventListener("devicemotion", onMotion); };
      if (!M) set({ motion: "none" });
      else if (typeof M.requestPermission === "function") {
        M.requestPermission().then((r: string) => (r === "granted" ? listen() : set({ motion: "denied" }))).catch(() => set({ motion: "denied" }));
      } else listen();
      if (!navigator.geolocation) set({ gps: "none" });
      else {
        watch = navigator.geolocation.watchPosition(
          (p) => {
            const c = p.coords;
            fix = { lat: c.latitude, lng: c.longitude, accuracyM: c.accuracy, speed: c.speed, heading: c.heading, at: Date.now() };
            set({ gps: "on", accuracyM: Math.round(c.accuracy) });
            onFix(fix);
          },
          (e) => { if (e.code === 1) set({ gps: "denied" }); },
          { enableHighAccuracy: true, maximumAge: 5000, timeout: 30_000 },
        );
      }
      tick = window.setInterval(() => {
        const v = variance();
        if (v != null) peak = Math.max(peak ?? 0, v);
      }, 2000);
      document.addEventListener("visibilitychange", onVisible);
      void keepAwake();
    },
    /** A reading for one check. A fix older than a minute is refreshed first. */
    async sample(): Promise<Sample | null> {
      let old = false;
      if (!fix || Date.now() - fix.at > 60_000) {
        const fresh = await new Promise<Fix | null>((resolve) => {
          if (!navigator.geolocation) return resolve(null);
          navigator.geolocation.getCurrentPosition(
            (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracyM: p.coords.accuracy, speed: p.coords.speed, heading: p.coords.heading, at: Date.now() }),
            () => resolve(null),
            { enableHighAccuracy: true, maximumAge: 30_000, timeout: 8_000 },
          );
        });
        // A phone that has not moved often gets no new GPS fix: the last one (under 5 minutes) still holds, without a speed.
        if (fresh) fix = fresh;
        else if (fix && Date.now() - fix.at < 5 * 60_000) old = true;
        else fix = null;
      }
      if (!fix) return null;
      const accelVar = variance();
      const accelPeak = accelVar == null ? peak : Math.max(peak ?? 0, accelVar);
      peak = null;
      return {
        lat: fix.lat, lng: fix.lng, accuracyM: fix.accuracyM,
        speedKmh: old || fix.speed == null || Number.isNaN(fix.speed) || fix.speed < 0 ? null : fix.speed * 3.6,
        heading: fix.heading == null || Number.isNaN(fix.heading) ? null : fix.heading,
        accelVar, accelPeak: accelVar == null ? null : accelPeak,
      };
    },
    stop() {
      running = false;
      if (watch != null) navigator.geolocation.clearWatch(watch);
      watch = null; fix = null; readings = []; peak = null;
      clearInterval(tick);
      window.removeEventListener("devicemotion", onMotion);
      document.removeEventListener("visibilitychange", onVisible);
      lock?.release().catch(() => {});
      lock = null;
      set({ gps: "waiting", motion: "waiting", awake: false, accuracyM: null });
    },
  };
}
