import { useEffect, useMemo, useRef, useState } from "react";
import { GreenButton } from "./GreenButton";
import { LiveMap, type Node } from "./LiveMap";
import { getToken, useNativeTelemetry, useTelemetry } from "./useTelemetry";
import { ResultsEmail } from "./ResultsEmail";
import { REASONS } from "./types";

export interface Controls { tap: () => void }

const signIn = () => { location.href = "/api/auth/google/start?role=customer&redirect_uri=" + encodeURIComponent(location.origin + "/"); };

/** Set when this page runs inside the T Ride / T Driver apps (TapVerifyScreen). */
const inApp = (window as any).ReactNativeWebView as { postMessage(m: string): void } | undefined;
const toApp = (message: object) => inApp?.postMessage(JSON.stringify(message));
/** Android app builds that run the checks in the background set this before the page loads. */
const native = !!inApp && (window as any).tvNative === true;
const useChecks = native ? useNativeTelemetry : useTelemetry;
/** The screen on its own page (the apps, and their browser preview, which frames it). */
const standalone = location.pathname === "/tap-verify-app";

export function VerifyApp({ register }: { register: (c: Controls) => void }) {
  const t = useChecks();
  const s = t.state;
  const [open, setOpen] = useState(!!inApp || standalone);
  const [nodes, setNodes] = useState<Node[]>([]);
  const [signedIn, setSignedIn] = useState(!!getToken());

  register({
    tap() {
      setSignedIn(!!getToken());
      setOpen(true);
      t.start(); // does nothing when signed out or already running
    },
  });

  const telemetry = useRef(t);
  telemetry.current = t;
  useEffect(() => {
    if (!inApp) return;
    const stop = () => telemetry.current.stop();
    window.addEventListener("tv-stop", stop);
    // The green circle was already tapped in the app. iPhones still need a tap here to allow motion.
    if (!/iPhone|iPad|iPod/.test(navigator.userAgent)) telemetry.current.start();
    return () => window.removeEventListener("tv-stop", stop);
  }, []);
  useEffect(() => { toApp({ type: "state", active: s.phase !== "idle" }); }, [s.phase]);

  useEffect(() => {
    if (!open) return;
    let dead = false;
    const load = () => {
      const token = getToken();
      fetch("/api/verify/live", { headers: token ? { Authorization: "Bearer " + token } : {} })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => { if (!dead && d) setNodes(d.nodes); })
        .catch(() => {});
    };
    load();
    const timer = setInterval(load, 10_000);
    return () => { dead = true; clearInterval(timer); };
  }, [open, s.total, s.finished]);

  const self = useMemo(
    () => s.phase === "running" && s.fix ? {
      position: [s.fix.lat, s.fix.lng] as [number, number], role: s.role || "rider", passed: s.verified, verified: s.last ? s.last.verified : false,
      since: s.next ? s.next.at - s.next.intervalMs : Date.now(), interval: s.next?.intervalMs ?? 150_000,
    } : null,
    [s.phase, s.fix, s.role, s.verified, s.last, s.next],
  );
  const running = s.phase === "running";
  const busy = s.phase === "starting" || s.phase === "stopping";

  async function download() {
    const res = await fetch(`/api/verify/sessions/${s.sessionId}/receipt`, { headers: { Authorization: "Bearer " + getToken() } });
    if (!res.ok) return alert("Could not download the proof. Please try again.");
    const proof = JSON.stringify(await res.json(), null, 2);
    if (inApp) return toApp({ type: "proof", json: proof }); // the app opens the phone's share sheet
    const url = URL.createObjectURL(new Blob([proof], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url; a.download = "travony-movement-proof.json"; a.click();
    URL.revokeObjectURL(url);
  }

  let head = "Ready", line = "Tap the green circle to start.";
  if (!signedIn) { head = "Sign in to get verified"; line = inApp ? "Close this and sign in to the app again." : "You can watch the map without signing in."; }
  else if (s.phase === "starting") { head = "Starting"; line = "Allow location and motion when your phone asks."; }
  else if (s.phase === "stopping") { head = "Finishing"; line = s.message || "Sending your checks and sealing the proof."; }
  else if (running) {
    if (s.sensors.gps === "denied") { head = "Location is blocked"; line = "Allow location for this site, then stop and start again."; }
    else if (!s.last) { head = "First check in a few seconds"; line = native ? "You can leave this screen. Checks keep running." : "Keep this page open and the screen on."; }
    else if (s.last.verified) { head = "Verified"; line = `${s.verified} of ${s.total} checks passed. Next one in 2 to 3 minutes.`; }
    else { head = "Not verified"; line = "Last check: " + s.last.reasons.map((r) => REASONS[r] || r).join(", ") + "."; }
  } else if (s.finished) {
    head = s.proof ? "Proof saved to the public record" : "Session finished";
    line = s.proof ? `${s.proof.checksVerified} of ${s.proof.checks} checks passed.` : "A public proof needs at least two checks.";
  }

  return (
    <>
      {!open && (running || s.phase === "stopping") ? (
        <button type="button" className="tv-pill" onClick={() => setOpen(true)}><i />{running ? "Verifying" : "Finishing"} · open</button>
      ) : null}
      <div className="tv-screen" hidden={!open} role="dialog" aria-label="Tap to Verify">
        <header className="tv-head">
          <strong>Tap to Verify</strong>
          <span>{nodes.length ? `${nodes.length} on the map now` : "No one else on the map now"}</span>
          <button type="button" onClick={() => {
            if (inApp) toApp({ type: "close" });
            else if (standalone) window.parent.postMessage("tv-close", "*"); // carries no data
            else setOpen(false);
          }} aria-label="Close">✕</button>
        </header>
        <LiveMap visible={open} nodes={nodes} self={self} trail={s.trail} />
        <section className="tv-panel">
          <div className="tv-row">
            <GreenButton
              label={!signedIn ? "Sign in" : running ? "Verifying" : busy ? "Wait" : "Tap to Verify"}
              next={running ? s.next : null} passed={s.verified} busy={busy || running}
              onClick={() => (signedIn ? t.start() : inApp ? toApp({ type: "close" }) : signIn())}
            />
            <div className="tv-say" aria-live="polite">
              <h2>{head}</h2>
              <p>{line}</p>
              {running && s.message ? <p className="tv-warn">{s.message}</p> : null}
              {!running && !busy && s.message ? <p className="tv-warn">{s.message}</p> : null}
            </div>
          </div>
          {running ? (
            <div className="tv-chips">
              <span>{s.sensors.gps === "on" ? `GPS ±${s.sensors.accuracyM} m` : "GPS waiting"}</span>
              <span>{s.sensors.motion === "on" ? "Motion on" : s.sensors.motion === "waiting" ? "Motion waiting" : s.sensors.motion === "denied" ? "Motion blocked" : "No motion sensor"}</span>
              <span>{native ? "Runs in background" : inApp || s.sensors.awake ? "Screen stays on" : "Screen may sleep"}</span>
              {s.queued ? <span>{s.queued} waiting to send</span> : null}
              {s.rideLinked ? <span>Linked to your ride</span> : null}
            </div>
          ) : null}
          {signedIn && s.sessionId ? <ResultsEmail sessionId={s.sessionId} /> : null}
          {running ? <button type="button" className="tv-btn" onClick={t.stop}>Stop and save proof</button> : null}
          {s.finished && s.sessionId ? (
            <div className="tv-actions">
              <button type="button" className="tv-btn" onClick={download}>Download my proof</button>
              {inApp
                ? <button type="button" className="tv-btn" onClick={() => toApp({ type: "record" })}>Public record</button>
                : <a className="tv-btn" href="/ledger#movement">Public record</a>}
            </div>
          ) : null}
          <p className="tv-fine">Others see an unnamed dot within about 500 m, never your exact spot. A passed check means your phone signed GPS and motion data that fits together. It cannot prove the location is real.</p>
        </section>
      </div>
    </>
  );
}
