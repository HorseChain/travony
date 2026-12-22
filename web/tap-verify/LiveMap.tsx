/**
 * Live map. Dots glide along the line between verified checkpoints instead of jumping:
 * your own follows your GPS, others replay the last checked segment over one check interval.
 */
import { useEffect, useRef, useState } from "react";
import { MAP_ATTRIBUTION, MAP_LIBS, mapStyle } from "../../shared/mapStyle";

export interface Node {
  id: string; role: string; self: boolean; sameRide: boolean; exact: boolean; verified: boolean; verifiedCount: number;
  position: [number, number]; path: [number, number][]; ageSec: number;
}
type LL = [number, number];
interface Dot { marker: any; path: LL[]; start: number; duration: number; since: number; interval: number; passed: number; key: string }

const CDN = "https://unpkg.com/leaflet@1.9.4/dist/";
function addScript(src: string, integrity?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const js = document.createElement("script");
    js.src = src;
    if (integrity) { js.integrity = integrity; js.crossOrigin = ""; }
    js.onload = () => resolve();
    js.onerror = () => { js.remove(); reject(new Error("map")); };
    document.head.appendChild(js);
  });
}
function addStyle(href: string) {
  const css = document.createElement("link");
  css.rel = "stylesheet"; css.href = href;
  document.head.appendChild(css);
}
let loading: Promise<any> | null = null;
function leaflet(): Promise<any> {
  if (loading) return loading;
  addStyle(CDN + "leaflet.css");
  addStyle(MAP_LIBS.css);
  loading = addScript(CDN + "leaflet.js", "sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=")
    .then(() => addScript(MAP_LIBS.gl))
    .then(() => addScript(MAP_LIBS.leaflet))
    .then(() => {
      (window as any).maplibregl.setRTLTextPlugin(MAP_LIBS.rtl, true);
      return (window as any).L;
    })
    .catch((e) => { loading = null; throw e; });
  return loading;
}

function along(path: LL[], f: number): LL {
  if (path.length === 1 || f >= 1) return path[path.length - 1];
  const len = path.slice(1).map((p, i) => Math.hypot(p[0] - path[i][0], (p[1] - path[i][1]) * Math.cos((p[0] * Math.PI) / 180)));
  let left = len.reduce((a, b) => a + b, 0) * Math.max(0, f);
  for (let i = 0; i < len.length; i++) {
    if (left <= len[i] && len[i] > 0) {
      const t = left / len[i];
      return [path[i][0] + (path[i + 1][0] - path[i][0]) * t, path[i][1] + (path[i + 1][1] - path[i][1]) * t];
    }
    left -= len[i];
  }
  return path[path.length - 1];
}

const C = 2 * Math.PI * 19;
const PERSON = '<path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-7 8c1-4 4-6 7-6s6 2 7 6z"/>';
const CAR = '<path d="M5 11l1.5-5h11L19 11v7h-3v-2H8v2H5zm2.5-1h9l-.9-3H8.4zM8 14.5a1.2 1.2 0 1 0 0-2.4 1.2 1.2 0 0 0 0 2.4zm8 0a1.2 1.2 0 1 0 0-2.4 1.2 1.2 0 0 0 0 2.4z"/>';
const icon = (L: any, role: string, self: boolean) => L.divIcon({
  className: "tv-node " + (role === "driver" ? "tv-driver" : "tv-rider") + (self ? " tv-self" : ""),
  iconSize: [44, 44], iconAnchor: [22, 22],
  html: '<i class="tv-halo"></i><svg viewBox="0 0 44 44"><circle class="tv-ring-bg" cx="22" cy="22" r="19"/><circle class="tv-ring" cx="22" cy="22" r="19" stroke-dasharray="' + C + '" stroke-dashoffset="' + C + '"/></svg>'
    + '<span class="tv-face"><svg viewBox="0 0 24 24">' + (role === "driver" ? CAR : PERSON) + "</svg></span>",
});

export function LiveMap(props: {
  visible: boolean; nodes: Node[]; self: { position: LL; role: string; since: number; interval: number; passed: number; verified: boolean } | null;
  trail: LL[][];
}) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<any>(null);
  const dots = useRef(new Map<string, Dot>());
  const lines = useRef<any>(null);
  const centred = useRef(false);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let dead = false;
    leaflet().then((L) => {
      if (dead || !box.current) return;
      const m = L.map(box.current, { zoomControl: false, maxZoom: 19 }).setView([25.2, 55.3], 10);
      m.attributionControl.addAttribution(MAP_ATTRIBUTION);
      L.maplibreGL({ style: mapStyle(matchMedia("(prefers-color-scheme: dark)").matches) }).addTo(m);
      lines.current = L.layerGroup().addTo(m);
      map.current = m;
      setReady(true);
    }).catch(() => setFailed(true));
    return () => { dead = true; map.current?.remove(); map.current = null; dots.current.clear(); };
  }, []);

  useEffect(() => { if (ready && props.visible) setTimeout(() => map.current?.invalidateSize(), 50); }, [ready, props.visible]);

  // Targets: where each dot is heading.
  useEffect(() => {
    if (!ready) return;
    const L = (window as any).L;
    const now = Date.now();
    const seen = new Set<string>();
    const place = (id: string, role: string, self: boolean, path: LL[], key: string, start: number, duration: number, since: number, interval: number, passed: number, verified: boolean) => {
      seen.add(id);
      let d = dots.current.get(id);
      if (!d) {
        const marker = L.marker(along(path, (now - start) / duration), { icon: icon(L, role, self), interactive: false, zIndexOffset: self ? 1000 : 0 }).addTo(map.current);
        d = { marker, path, start, duration, since, interval, passed, key };
        dots.current.set(id, d);
      } else if (d.key !== key) {
        const here = d.marker.getLatLng();
        Object.assign(d, { path: [[here.lat, here.lng], ...path.slice(1)], start: now, duration, key });
      }
      d.since = since; d.interval = interval;
      const el = d.marker.getElement() as HTMLElement | undefined;
      el?.classList.toggle("tv-unverified", !verified);
      if (passed > d.passed && el) { el.classList.add("tv-flash"); setTimeout(() => el.classList.remove("tv-flash"), 1400); }
      d.passed = passed;
    };
    if (props.self) {
      const s = props.self;
      const existing = dots.current.get("self");
      const from: LL = existing ? [existing.marker.getLatLng().lat, existing.marker.getLatLng().lng] : s.position;
      place("self", s.role, true, [from, s.position], s.position.join(","), now, 1500, s.since, s.interval, s.passed, s.verified);
      if (!centred.current) { map.current.setView(s.position, 15); centred.current = true; }
    }
    for (const n of props.nodes) {
      if (n.self && props.self) continue;
      const since = now - n.ageSec * 1000;
      const path: LL[] = n.path.length > 1 ? n.path : [n.position, n.position];
      place(n.id, n.role, n.self, path, n.path[n.path.length - 1].join(",") + ":" + n.verifiedCount, since, 150_000, since, 150_000, n.verifiedCount, n.verified);
    }
    for (const [id, d] of dots.current) if (!seen.has(id)) { d.marker.remove(); dots.current.delete(id); }
    if (!centred.current && !props.self && props.nodes.length) {
      map.current.fitBounds(props.nodes.map((n) => n.position), { padding: [60, 60], maxZoom: 13 });
      centred.current = true;
    }
  }, [ready, props.self, props.nodes]);

  useEffect(() => {
    if (!ready) return;
    const L = (window as any).L;
    lines.current.clearLayers();
    for (const segment of props.trail) L.polyline(segment, { color: "#00b14f", weight: 5, opacity: 0.9 }).addTo(lines.current);
  }, [ready, props.trail]);

  // Glide and fill the rings.
  useEffect(() => {
    if (!ready || !props.visible) return;
    let frame = 0;
    const draw = () => {
      const now = Date.now();
      for (const d of dots.current.values()) {
        d.marker.setLatLng(along(d.path, (now - d.start) / d.duration));
        const ring = d.marker.getElement()?.querySelector(".tv-ring") as SVGCircleElement | null;
        if (ring) ring.style.strokeDashoffset = String(C * (1 - Math.min(1, Math.max(0, (now - d.since) / d.interval))));
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [ready, props.visible]);

  return (
    <div className="tv-mapwrap">
      <div ref={box} className="tv-map" />
      {failed ? <p className="tv-mapnote">The map could not load. Verification still works.</p> : null}
    </div>
  );
}
