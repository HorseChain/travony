import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/query-client";

export interface SeatNode {
  node_id: string;
  name: string;
  coords: { lat: number; lng: number };
  has_scooter_dock: boolean;
  shaded_waiting: boolean;
  max_dwell_sec: number;
  simulated: boolean;
}

export interface SeatOption {
  stream_id: string;
  simulated: boolean;
  leg_1_feeder: { mode: "WALK" | "E_SCOOTER"; eta_sec: number; distance_m: number };
  leg_2_trunk: {
    pickup_node_id: string;
    pickup_node_name: string;
    pickup_coords: { lat: number; lng: number };
    dropoff_node_id: string;
    dropoff_node_name: string;
    dropoff_coords: { lat: number; lng: number };
    estimated_pickup_timestamp: string;
    estimated_dropoff_timestamp: string;
    seat_index: number;
    trunk_km: number;
  };
  leg_3_last_mile: { mode: "WALK" | "E_SCOOTER"; eta_sec: number; distance_m: number };
  fare_aed: number;
  door_to_door_sec: number;
  wait_at_node_sec: number;
  transfer_insured: false;
}

export interface SeatMatch {
  recommended: SeatOption | null;
  alternatives: SeatOption[];
  ambient: { temp_celsius: number; weather: string; source: string };
  guardrail: { applied: boolean; reason?: string | null; max_walk_meters?: number };
  candidates: { pickup_nodes: number; dropoff_nodes: number };
}

export interface SeatBookingView {
  booking_id: string;
  status: "CONFIRMED" | "ONBOARD" | "COMPLETED" | "RELEASED" | "CANCELLED";
  simulated: boolean;
  leg_1_feeder: { mode: string; eta_sec: number; target_node_name?: string; target_coords: { lat: number; lng: number } };
  leg_2_trunk: { pickup_node_name: string; dropoff_node_name: string; dropoff_coords: { lat: number; lng: number }; seat_index: number };
  leg_3_last_mile: { mode: string; eta_sec: number };
  fare_aed: number;
  penalty_fee_aed: number;
  payment: { method: "cash" | "wallet" | "card"; wallet_balance_aed: number; charged: boolean; pending: boolean; receipt_ride_id: string | null; unpaid_ride_id?: string | null; saved_card?: { brand: string; last4: string } | null };
  handshake_color_hex: string;
  ble_beacon_uuid: string;
  vehicle: { lat: number; lng: number; heading_deg: number; seats_free_now: number; route_name?: string };
  live: { driver_to_pickup_sec: number | null; driver_to_dropoff_sec: number | null; rider_to_pickup_sec: number | null; max_dwell_sec: number };
  handshake: { near: boolean; can_board: boolean; flash: boolean };
  squad: { invite_token: string; expires_in_sec: number; joined: boolean; is_joiner: boolean; credit_aed: number | null } | null;
  rebooked_from: string | null;
  no_alternative: boolean;
  route: Array<[number, number]>;
}

export interface HeadingStatus {
  licensed?: boolean;
  active: boolean;
  dest_name?: string;
  route_source?: string;
  vehicle?: { lat: number; lng: number; heading_deg: number; speed_kmh: number };
  seats?: { total: number; free_now: number; freeing_soon: number };
  detour?: { used_sec: number; budget_sec: number };
  stops?: Array<{ type: "PICKUP" | "DROPOFF"; booking_id: string; node_name?: string; color_hex: string; seats: number; seat_index: number; eta_sec: number; wait_limit_sec: number; lat?: number; lng?: number }>;
  flash?: { color_hex: string; booking_id: string } | null;
  route?: Array<[number, number]>;
}

export const seatPost = (path: string, body?: unknown) =>
  apiRequest(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });

/** True only when the server has the seat-slicing switch on (the route 404s otherwise). */
export function useSeatEnabled(): boolean {
  const { data } = useQuery<{ enabled: boolean }>({
    queryKey: ["/api/seat/status"],
    retry: false,
    staleTime: 5 * 60_000,
  });
  return data?.enabled === true;
}

export function mmss(sec: number | null | undefined): string {
  if (sec == null) return "–";
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function haversineM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371000;
  const r = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
