/**
 * Geometry helpers for the seat-slicing engine: polylines measured in metres,
 * projecting a point onto a polyline, and an H3 corridor around a route.
 * Pure functions, no database.
 */
import { latLngToCell, gridDisk, cellToParent } from "h3-js";

export type LL = [number, number]; // [lat, lng]
const EARTH_M = 6371000;
const rad = (d: number) => (d * Math.PI) / 180;

export function haversineM(a: LL, b: LL): number {
  const dLat = rad(b[0] - a[0]);
  const dLng = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export interface Path {
  pts: LL[];
  cum: number[]; // metres from start, same length as pts
  total: number;
}

export function buildPath(pts: LL[]): Path {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + haversineM(pts[i - 1], pts[i]));
  return { pts, cum, total: cum[cum.length - 1] || 0 };
}

/** Insert points so no segment is longer than maxSegM. */
export function densify(pts: LL[], maxSegM = 100): LL[] {
  const out: LL[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const n = Math.max(1, Math.ceil(haversineM(a, b) / maxSegM));
    for (let k = 1; k <= n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  }
  return out;
}

/** Closest point on the path to p: perpendicular distance and distance along the path (both metres). */
export function projectOnPath(path: Path, p: LL): { distM: number; alongM: number } {
  const cosLat = Math.cos(rad(p[0]));
  const mPerDegLat = (Math.PI / 180) * EARTH_M;
  const mPerDegLng = mPerDegLat * cosLat;
  let best = { distM: Infinity, alongM: 0 };
  for (let i = 1; i < path.pts.length; i++) {
    const a = path.pts[i - 1];
    const b = path.pts[i];
    const ax = (a[1] - p[1]) * mPerDegLng;
    const ay = (a[0] - p[0]) * mPerDegLat;
    const bx = (b[1] - p[1]) * mPerDegLng;
    const by = (b[0] - p[0]) * mPerDegLat;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 === 0 ? 0 : -(ax * dx + ay * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    const px = ax + t * dx;
    const py = ay + t * dy;
    const d = Math.sqrt(px * px + py * py);
    if (d < best.distM) best = { distM: d, alongM: path.cum[i - 1] + t * (path.cum[i] - path.cum[i - 1]) };
  }
  return best;
}

export function pointAt(path: Path, alongM: number): { lat: number; lng: number; headingDeg: number } {
  const s = Math.max(0, Math.min(path.total, alongM));
  let i = 1;
  while (i < path.cum.length - 1 && path.cum[i] < s) i++;
  const a = path.pts[i - 1];
  const b = path.pts[i];
  const seg = path.cum[i] - path.cum[i - 1];
  const t = seg === 0 ? 0 : (s - path.cum[i - 1]) / seg;
  const lat = a[0] + (b[0] - a[0]) * t;
  const lng = a[1] + (b[1] - a[1]) * t;
  const y = Math.sin(rad(b[1] - a[1])) * Math.cos(rad(b[0]));
  const x = Math.cos(rad(a[0])) * Math.sin(rad(b[0])) - Math.sin(rad(a[0])) * Math.cos(rad(b[0])) * Math.cos(rad(b[1] - a[1]));
  const headingDeg = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  return { lat, lng, headingDeg: Math.round(headingDeg) };
}

export const CORRIDOR_RES = 8;
export const NODE_RES = 9;

/** Resolution-8 cells along the route plus a one-cell ring (covers the 500 m tolerance). */
export function corridorCells(path: Path): string[] {
  const cells = new Set<string>();
  for (let s = 0; s <= path.total; s += 150) {
    const p = pointAt(path, s);
    for (const c of gridDisk(latLngToCell(p.lat, p.lng, CORRIDOR_RES), 1)) cells.add(c);
  }
  const end = path.pts[path.pts.length - 1];
  for (const c of gridDisk(latLngToCell(end[0], end[1], CORRIDOR_RES), 1)) cells.add(c);
  return [...cells];
}

export function nodeCell(lat: number, lng: number): string {
  return latLngToCell(lat, lng, NODE_RES);
}

/** True when a resolution-9 node cell sits inside a stream's resolution-8 corridor. */
export function nodeInCorridor(nodeH3: string, corridor: Set<string>): boolean {
  return corridor.has(cellToParent(nodeH3, CORRIDOR_RES));
}
