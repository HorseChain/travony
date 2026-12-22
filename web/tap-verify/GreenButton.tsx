import { useEffect, useState } from "react";

/** The tactile green trigger. Its ring fills until the next check and flashes when one passes. */
export function GreenButton(props: {
  label: string; sub?: string; next: { at: number; intervalMs: number } | null; passed: number; busy?: boolean; onClick: () => void;
}) {
  const [now, setNow] = useState(Date.now());
  const [flash, setFlash] = useState(false);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (!props.passed) return;
    setFlash(true);
    const t = setTimeout(() => setFlash(false), 1400);
    return () => clearTimeout(t);
  }, [props.passed]);
  const part = props.next ? Math.min(1, Math.max(0, 1 - (props.next.at - now) / props.next.intervalMs)) : 0;
  const C = 2 * Math.PI * 54;
  return (
    <button type="button" className={"tv-go" + (flash ? " tv-flash" : "")} onClick={props.onClick} disabled={props.busy} aria-label={props.label}>
      <svg viewBox="0 0 120 120" aria-hidden="true">
        <circle className="tv-track" cx="60" cy="60" r="54" />
        <circle className="tv-fill" cx="60" cy="60" r="54" strokeDasharray={C} strokeDashoffset={C * (1 - part)} />
      </svg>
      <span className="tv-core"><b>{props.label}</b>{props.sub ? <small>{props.sub}</small> : null}</span>
    </button>
  );
}
