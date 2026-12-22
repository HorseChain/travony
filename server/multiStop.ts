import { calculateOptimalPrice } from "./aiEngine";

// ============================================================================
// Multi-stop rides.
//
// A ride is still pickup -> dropoff (the final stop). Extra stops in between
// are stored on rides.stops as JSON. The fare is priced here, on the server,
// leg by leg: the first leg pays the normal fare and every later leg pays its
// distance and time only (one base fare per trip). Neither the assistant nor
// the client ever supplies the number.
// ============================================================================

export const MAX_EXTRA_STOPS = 3;

export interface StopPoint {
  address: string;
  lat: number;
  lng: number;
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Validate untrusted stops (array or JSON string). Invalid entries are dropped. */
export function parseStops(raw: unknown): StopPoint[] {
  let list: unknown = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const out: StopPoint[] = [];
  for (const item of list) {
    const lat = Number((item as any)?.lat);
    const lng = Number((item as any)?.lng);
    const address = String((item as any)?.address ?? "").trim().slice(0, 200);
    if (!address || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
    out.push({ address, lat, lng });
    if (out.length >= MAX_EXTRA_STOPS) break;
  }
  return out;
}

export interface RoutePrice {
  fare: number;
  platformFee: number;
  driverEarnings: number;
  distanceKm: number;
  durationMin: number;
  surgeMultiplier: number;
  currency: string;
  legs: number;
  baseFare: number;
  distanceCharge: number;
  timeCharge: number;
  priceExplanation: string[];
  addOns: { label: string; percent: number }[];
}

/** Price pickup -> ...stops -> dropoff. `points` has at least two entries. */
export async function priceRoute(
  points: StopPoint[],
  vehicleType: string,
  regionCode: string
): Promise<RoutePrice> {
  if (points.length < 2) throw new Error("A route needs a pickup and a drop-off.");
  let fare = 0;
  let platformFee = 0;
  let distanceKm = 0;
  let baseFare = 0;
  let distanceCharge = 0;
  let timeCharge = 0;
  let surge = 1;
  let currency = "AED";
  const explanation: string[] = [];
  const addOns = new Map<string, number>();

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const leg = await calculateOptimalPrice(a.lat, a.lng, b.lat, b.lng, vehicleType, regionCode);
    const legDist = Math.max(haversineKm(a.lat, a.lng, b.lat, b.lng), 1);
    distanceKm += legDist;
    currency = leg.currency;
    const mult = Math.min(leg.demandMultiplier * leg.timeOfDayMultiplier * leg.trafficMultiplier, leg.surgeCap);
    if (i === 0) {
      fare += leg.total;
      platformFee += leg.platformFee;
      baseFare = leg.baseFare;
      surge = mult;
    } else {
      // Later legs: no second base fare, but never below 40% of the leg price.
      const share = Math.max(leg.total - leg.baseFare * mult, leg.total * 0.4);
      fare += share;
      platformFee += leg.total > 0 ? leg.platformFee * (share / leg.total) : 0;
    }
    distanceCharge += leg.distanceCharge;
    timeCharge += leg.timeCharge;
    for (const x of leg.addOns) addOns.set(x.label, x.percent);
    explanation.push(`Leg ${i + 1}: ${a.address.split(",")[0]} to ${b.address.split(",")[0]}`);
  }

  fare = Math.round(fare * 100) / 100;
  platformFee = Math.round(platformFee * 100) / 100;
  return {
    fare,
    platformFee,
    driverEarnings: Math.round((fare - platformFee) * 100) / 100,
    distanceKm: Math.round(distanceKm * 10) / 10,
    durationMin: Math.round(distanceKm * 3),
    surgeMultiplier: Math.round(surge * 100) / 100,
    currency,
    legs: points.length - 1,
    baseFare,
    distanceCharge: Math.round(distanceCharge * 100) / 100,
    timeCharge: Math.round(timeCharge * 100) / 100,
    priceExplanation: explanation,
    addOns: [...addOns].map(([label, percent]) => ({ label, percent })),
  };
}

/** Normalise a client service-type id to the regional vehicle type used for pricing. */
export function pricingVehicleType(serviceTypeId: unknown): string {
  switch (serviceTypeId) {
    case "st-economy":
      return "economy";
    case "st-comfort":
      return "comfort";
    case "st-premium":
      return "premium";
    case "st-xl":
      return "minibus";
    default:
      return typeof serviceTypeId === "string" && serviceTypeId ? serviceTypeId : "economy";
  }
}
