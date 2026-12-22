/**
 * Simulator for the seat-slicing engine: 100 vehicles moving between Sharjah
 * (Al Nahda / Al Taawun) and Dubai (DIFC / Business Bay) and 50 smart nodes.
 *
 * Everything created here is flagged is_simulated. The route waypoints are
 * hand-placed approximations of the Al Ittihad Road corridor, not map-matched,
 * and the nodes are demo points, not surveyed pickup bays. The app labels
 * simulated vehicles as such, and no money is ever paid out for them.
 */
import { eq, and, sql } from "drizzle-orm";
import { db } from "./db";
import { seatNodes, seatStreams } from "@shared/schema";
import { buildPath, densify, corridorCells, nodeCell, pointAt, haversineM, type LL } from "./seatGeo";

export const SIM_STREAMS = 100;
export const SIM_NODES = 50;

interface SimRoute { name: string; destName: string; pts: LL[] }

const TAAWUN: LL = [25.3235, 55.379];
const NAHDA: LL = [25.2995, 55.37];
const DIFC: LL = [25.2138, 55.2796];
const BUSINESS_BAY: LL = [25.186, 55.269];
const TRUNK_N: LL[] = [[25.29, 55.365], [25.275, 55.352], [25.262, 55.34], [25.247, 55.333], [25.235, 55.324], [25.225, 55.31]];

const ROUTES: SimRoute[] = [
  { name: "Al Taawun → DIFC", destName: "DIFC", pts: [TAAWUN, [25.31, 55.375], ...TRUNK_N, [25.218, 55.295], DIFC] },
  { name: "Al Nahda → Business Bay", destName: "Business Bay", pts: [NAHDA, ...TRUNK_N, [25.205, 55.285], BUSINESS_BAY] },
  { name: "DIFC → Al Taawun", destName: "Al Taawun", pts: [DIFC, [25.218, 55.295], ...[...TRUNK_N].reverse(), [25.31, 55.375], TAAWUN] },
  { name: "Business Bay → Al Nahda", destName: "Al Nahda", pts: [BUSINESS_BAY, [25.205, 55.285], ...[...TRUNK_N].reverse(), NAHDA] },
];

const ZONE_NAMES: Array<{ at: LL; name: string }> = [
  { at: TAAWUN, name: "Al Taawun" }, { at: NAHDA, name: "Al Nahda" },
  { at: [25.262, 55.34], name: "Al Qusais" }, { at: [25.247, 55.333], name: "Airport Rd" },
  { at: [25.235, 55.324], name: "Garhoud" }, { at: [25.218, 55.295], name: "Al Khail Rd" },
  { at: DIFC, name: "DIFC" }, { at: BUSINESS_BAY, name: "Business Bay" },
];

function zoneName(p: LL): string {
  let best = ZONE_NAMES[0];
  let bd = Infinity;
  for (const z of ZONE_NAMES) { const d = haversineM(z.at, p); if (d < bd) { bd = d; best = z; } }
  return best.name;
}

const seeded = (i: number) => { const x = Math.sin(i * 9301 + 49297) * 233280; return x - Math.floor(x); };

function routePath(r: SimRoute, lateralM: number) {
  const dense = densify(r.pts, 100);
  const shift = lateralM / 111320; // metres to degrees (small, good enough for a demo offset)
  return buildPath(dense.map(([la, ln]) => [la + shift * 0.5, ln + shift * 0.5] as LL));
}

export function simulationNodeSpecs(): Array<{ name: string; lat: number; lng: number; hasScooterDock: boolean; shadedWaiting: boolean }> {
  const picked: LL[] = [];
  const specs: Array<{ name: string; lat: number; lng: number; hasScooterDock: boolean; shadedWaiting: boolean }> = [];
  const paths = [routePath(ROUTES[0], 0), routePath(ROUTES[1], 0)];
  // Walk both routes at 700 m spacing; later passes shift the offset to fill gaps. Nodes closer than 200 m are skipped.
  for (const offset of [350, 0, 175, 525, 90, 440, 260, 610]) {
    for (let step = 0; ; step++) {
      let any = false;
      for (const path of paths) {
        const at = offset + step * 700;
        if (at >= path.total) continue;
        any = true;
        if (specs.length >= SIM_NODES) break;
        const p = pointAt(path, at);
        if (picked.some((q) => haversineM(q, [p.lat, p.lng]) < 200)) continue;
        picked.push([p.lat, p.lng]);
        const idx = specs.length;
        specs.push({
          name: `${zoneName([p.lat, p.lng])} Bus Bay ${(idx % 6) + 1}`,
          lat: Number(p.lat.toFixed(7)), lng: Number(p.lng.toFixed(7)),
          hasScooterDock: seeded(idx + 1) > 0.4, shadedWaiting: seeded(idx + 77) > 0.35,
        });
      }
      if (!any || specs.length >= SIM_NODES) break;
    }
    if (specs.length >= SIM_NODES) break;
  }
  return specs;
}

function streamSpec(i: number) {
  const r = ROUTES[i % ROUTES.length];
  const lateral = Math.round((seeded(i + 5) - 0.5) * 120); // up to +-60 m wide of the centre line
  const path = routePath(r, lateral);
  const speedKmh = 38 + Math.floor(seeded(i + 11) * 28); // 38..65
  const startOffsetM = Math.round(seeded(i + 23) * 0.8 * path.total);
  const vehicleType = i % 10 === 0 ? "EV_VAN" : i % 17 === 0 ? "AUTONOMOUS_POD" : "EV_SEDAN";
  const totalSeats = vehicleType === "EV_VAN" ? 6 : vehicleType === "AUTONOMOUS_POD" ? 2 : 4;
  const pos = pointAt(path, startOffsetM);
  const end = path.pts[path.pts.length - 1];
  return {
    isSimulated: true, fleetLicenseVerified: true, vehicleType, totalSeats, availableSeats: totalSeats,
    currentLat: pos.lat.toFixed(7), currentLng: pos.lng.toFixed(7), headingDeg: pos.headingDeg, speedKmh,
    destLat: end[0].toFixed(7), destLng: end[1].toFixed(7), destName: r.destName, routeName: r.name, routeSource: "simulated",
    polyline: path.pts, h3Corridor: corridorCells(path),
    genderFilter: i % 9 === 0 ? "WOMEN_ONLY" : "ANY", maxDetourBudgetSec: 180,
    progressM: startOffsetM, progressAt: new Date(), startedAt: new Date(Date.now() - (startOffsetM / (speedKmh / 3.6)) * 1000),
  };
}

export async function simulationStatus() {
  const [s] = await db.select({ n: sql<number>`count(*)::int` }).from(seatStreams).where(and(eq(seatStreams.isSimulated, true), sql`status <> 'COMPLETED'`));
  const [t] = await db.select({ n: sql<number>`count(*)::int` }).from(seatStreams).where(eq(seatStreams.isSimulated, true));
  const [n] = await db.select({ n: sql<number>`count(*)::int` }).from(seatNodes).where(eq(seatNodes.isSimulated, true));
  return { running: t.n > 0, simulatedStreams: t.n, liveSimulatedStreams: s.n, simulatedNodes: n.n };
}

/** Idempotent: tops up to exactly 100 simulated streams and 50 nodes. */
export async function startSimulation() {
  const nodeSpecs = simulationNodeSpecs();
  const have = await db.select({ n: sql<number>`count(*)::int` }).from(seatNodes).where(eq(seatNodes.isSimulated, true));
  if (have[0].n < nodeSpecs.length) {
    await db.delete(seatNodes).where(and(eq(seatNodes.isSimulated, true), sql`id NOT IN (SELECT pickup_node_id FROM seat_bookings UNION SELECT dropoff_node_id FROM seat_bookings)`));
    const existing = await db.select({ n: sql<number>`count(*)::int` }).from(seatNodes).where(eq(seatNodes.isSimulated, true));
    if (existing[0].n === 0) {
      await db.insert(seatNodes).values(nodeSpecs.map((s) => ({
        name: s.name, lat: s.lat.toFixed(7), lng: s.lng.toFixed(7), h3Cell: nodeCell(s.lat, s.lng),
        hasScooterDock: s.hasScooterDock, shadedWaiting: s.shadedWaiting, maxDwellSec: 90, isSimulated: true,
      })));
    }
  }
  const [cur] = await db.select({ n: sql<number>`count(*)::int` }).from(seatStreams).where(eq(seatStreams.isSimulated, true));
  const need = SIM_STREAMS - cur.n;
  if (need > 0) {
    const rows = Array.from({ length: need }, (_, k) => streamSpec(cur.n + k));
    for (let i = 0; i < rows.length; i += 25) await db.insert(seatStreams).values(rows.slice(i, i + 25) as any);
  }
  return simulationStatus();
}

/** Removes simulated vehicles, nodes and every booking made on them. */
export async function stopSimulation() {
  await db.transaction(async (tx) => {
    const sim = sql`(SELECT id FROM seat_streams WHERE is_simulated = true)`;
    await tx.execute(sql`UPDATE seat_bookings SET rebooked_to_id = NULL, rebooked_from_id = NULL, squad_parent_id = NULL, squad_joined_booking_id = NULL WHERE stream_id IN ${sim}`);
    await tx.execute(sql`DELETE FROM seat_events WHERE stream_id IN ${sim}`);
    await tx.execute(sql`DELETE FROM seat_bookings WHERE stream_id IN ${sim}`);
    await tx.execute(sql`DELETE FROM seat_streams WHERE is_simulated = true`);
    await tx.execute(sql`DELETE FROM seat_nodes WHERE is_simulated = true AND id NOT IN (SELECT pickup_node_id FROM seat_bookings UNION SELECT dropoff_node_id FROM seat_bookings)`);
  });
  return simulationStatus();
}

/** A finished simulated vehicle starts its next run (same route, fresh seats). */
export async function recycleSimulatedStream(id: string) {
  await db.update(seatStreams).set({
    status: "STREAMING", progressM: 0, progressAt: new Date(), startedAt: new Date(), availableSeats: sql`total_seats`,
    virtualFreeSeats: 0, detourUsedSec: 0, updatedAt: new Date(),
  }).where(and(eq(seatStreams.id, id), eq(seatStreams.isSimulated, true), eq(seatStreams.status, "COMPLETED")));
}

