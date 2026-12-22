import { storage } from "./storage";
import { readTraffic } from "./liveTraffic";
import { clockAddOns, demandAddOn, trafficAddOn, waitingRidersNear, DEMAND_RADIUS_KM, type AddOn } from "./priceAddOns";
import { getRegionByCode } from "./regionService";

interface DriverScore {
  driverId: string;
  userId: string;
  name: string;
  rating: number;
  totalTrips: number;
  distance: number;
  eta: number;
  vehicleType: string;
  vehicleMake: string;
  vehicleModel: string;
  plateNumber: string;
  isElectric: boolean;
  score: number;
  scoreBreakdown: {
    distanceScore: number;
    ratingScore: number;
    experienceScore: number;
    availabilityScore: number;
    evBonus: number;
  };
}

interface PriceBreakdown {
  baseFare: number;
  distanceCharge: number;
  timeCharge: number;
  demandMultiplier: number;
  timeOfDayMultiplier: number;
  trafficMultiplier: number;
  platformFee: number;
  total: number;
  driverEarnings: number;
  addOns: { label: string; percent: number }[];
  addOnPercent: number;
  trafficChecked: boolean;
  priceExplanation: string[];
  currency: string;
  surgeCap: number;
}

function calculateDistance(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export async function findOptimalDrivers(
  pickupLat: number,
  pickupLng: number,
  dropoffLat: number,
  dropoffLng: number,
  vehicleType?: string,
  evPreferred?: boolean
): Promise<DriverScore[]> {
  const availableDrivers = await storage.getAvailableDriversWithVehicles(
    pickupLat,
    pickupLng,
    15
  );

  const scoredDrivers: DriverScore[] = [];

  for (const driver of availableDrivers) {
    if (vehicleType && driver.vehicleType !== vehicleType) {
      continue;
    }

    if (evPreferred && !driver.isElectric) {
      continue;
    }

    const driverLat = parseFloat(driver.currentLat || "0");
    const driverLng = parseFloat(driver.currentLng || "0");
    
    if (driverLat === 0 || driverLng === 0) continue;

    const distance = calculateDistance(pickupLat, pickupLng, driverLat, driverLng);
    const eta = Math.round(distance * 3 + 2);
    
    const rating = parseFloat(driver.rating || "5.0");
    const totalTrips = driver.totalTrips || 0;

    const distanceScore = Math.max(0, 100 - (distance * 10));
    
    const ratingScore = (rating / 5) * 100;
    
    let experienceScore = 50;
    if (totalTrips >= 100) experienceScore = 90;
    else if (totalTrips >= 50) experienceScore = 80;
    else if (totalTrips >= 20) experienceScore = 70;
    else if (totalTrips >= 10) experienceScore = 60;
    
    const availabilityScore = 100;

    const evBonus = driver.isElectric ? (evPreferred ? 30 : 5) : 0;

    const score = (
      distanceScore * 0.40 +
      ratingScore * 0.30 +
      experienceScore * 0.20 +
      availabilityScore * 0.10 +
      evBonus
    );

    scoredDrivers.push({
      driverId: driver.id,
      userId: driver.userId,
      name: driver.name,
      rating,
      totalTrips,
      distance: Math.round(distance * 10) / 10,
      eta,
      vehicleType: driver.vehicleType,
      vehicleMake: driver.vehicleMake,
      vehicleModel: driver.vehicleModel,
      plateNumber: driver.plateNumber,
      isElectric: driver.isElectric || false,
      score: Math.round(score * 10) / 10,
      scoreBreakdown: {
        distanceScore: Math.round(distanceScore),
        ratingScore: Math.round(ratingScore),
        experienceScore: Math.round(experienceScore),
        availabilityScore: Math.round(availabilityScore),
        evBonus: Math.round(evBonus),
      },
    });
  }

  return scoredDrivers.sort((a, b) => b.score - a.score);
}

export async function calculateOptimalPrice(
  pickupLat: number,
  pickupLng: number,
  dropoffLat: number,
  dropoffLng: number,
  vehicleType: string = "economy",
  regionCode: string = "AE",
  opts: { flat?: boolean } = {}
): Promise<PriceBreakdown> {
  const distance = calculateDistance(pickupLat, pickupLng, dropoffLat, dropoffLng);
  const estimatedMinutes = Math.round(distance * 3 + 5);

  // Region-aware pricing: use the region's own vehicle fares, platform fee,
  // surge cap and currency. This keeps budget markets (e.g. Bangladesh) truly
  // cheap with a smaller platform cut, instead of the old global AED defaults.
  const region = await getRegionByCode(regionCode).catch(() => null);

  const regionVehicle = region?.vehicleTypes.find(v => v.type === vehicleType);
  let baseFare: number;
  let perKmRate: number;
  let perMinuteRate: number;
  let vehicleMinFare = 0;

  if (regionVehicle) {
    baseFare = regionVehicle.baseFare;
    perKmRate = regionVehicle.perKmRate;
    perMinuteRate = regionVehicle.perMinuteRate;
    vehicleMinFare = regionVehicle.minFare;
  } else {
    const serviceTypes = await storage.getServiceTypes();
    const service = serviceTypes.find(s => s.type === vehicleType) || {
      baseFare: "5.00",
      perKmRate: "2.00",
      perMinuteRate: "0.30",
    };
    baseFare = parseFloat(service.baseFare);
    perKmRate = parseFloat(service.perKmRate);
    perMinuteRate = parseFloat(service.perMinuteRate);
  }

  const currency = region?.currency || "USD";
  const surgeCap = region?.surgeCap ?? 1.5;
  const platformFeeRate = (region?.platformFeePercent ?? 10) / 100;

  const distanceCharge = distance * perKmRate;
  const timeCharge = estimatedMinutes * perMinuteRate;

  // flat = no add-ons or discounts at all. Used for Verified Arrivals, whose
  // fare is locked before dispatch and never carries demand, time-of-day or
  // traffic pricing.
  const [waiting, freeDrivers, traffic] = opts.flat
    ? [0, 0, null]
    : await Promise.all([
        waitingRidersNear(pickupLat, pickupLng),
        storage.getAvailableDriversCount(pickupLat, pickupLng, DEMAND_RADIUS_KM),
        readTraffic(pickupLat, pickupLng, dropoffLat, dropoffLng),
      ]);
  const demand = opts.flat ? null : demandAddOn(waiting, freeDrivers);
  const clock = opts.flat ? [] : clockAddOns(regionCode);
  const road = trafficAddOn(traffic);
  const applied = [demand, ...clock, road].filter((x): x is AddOn => x !== null);
  const product = (list: AddOn[]) => list.reduce((m, x) => m * x.multiplier, 1);
  const addOns = applied.map((x) => ({ label: x.label, percent: Math.round((x.multiplier - 1) * 100) }));

  const priceExplanation: string[] = [];
  
  priceExplanation.push(`Base fare: ${currency} ${baseFare.toFixed(2)}`);
  priceExplanation.push(`Distance (${distance.toFixed(1)} km × ${perKmRate.toFixed(2)}): ${currency} ${distanceCharge.toFixed(2)}`);
  priceExplanation.push(`Time (~${estimatedMinutes} min × ${perMinuteRate.toFixed(2)}): ${currency} ${timeCharge.toFixed(2)}`);

  let subtotal = baseFare + distanceCharge + timeCharge;

  for (const addOn of addOns) {
    priceExplanation.push(`${addOn.label}: ${addOn.percent > 0 ? "+" : ""}${addOn.percent}%`);
  }

  const combinedMultiplier = Math.min(product(applied), surgeCap);
  if (product(applied) > surgeCap) {
    priceExplanation.push(`Add-ons are capped at +${Math.round((surgeCap - 1) * 100)}%`);
  }

  const adjustedTotal = Math.max(subtotal * combinedMultiplier, vehicleMinFare);

  const platformFee = adjustedTotal * platformFeeRate;
  const total = adjustedTotal;
  const driverEarnings = total - platformFee;

  const platformFeePctLabel = (platformFeeRate * 100).toFixed(platformFeeRate * 100 % 1 === 0 ? 0 : 1);
  priceExplanation.push(`Platform fee (${platformFeePctLabel}%): ${currency} ${platformFee.toFixed(2)}`);
  priceExplanation.push(`Driver receives: ${currency} ${driverEarnings.toFixed(2)}`);

  return {
    baseFare,
    distanceCharge: Math.round(distanceCharge * 100) / 100,
    timeCharge: Math.round(timeCharge * 100) / 100,
    demandMultiplier: demand?.multiplier ?? 1,
    timeOfDayMultiplier: product(clock),
    trafficMultiplier: road?.multiplier ?? 1,
    platformFee: Math.round(platformFee * 100) / 100,
    total: Math.round(total * 100) / 100,
    driverEarnings: Math.round(driverEarnings * 100) / 100,
    addOns,
    addOnPercent: Math.round((combinedMultiplier - 1) * 100),
    trafficChecked: traffic !== null,
    priceExplanation,
    currency,
    surgeCap,
  };
}

export async function getOptimalRideMatch(
  pickupLat: number,
  pickupLng: number,
  dropoffLat: number,
  dropoffLng: number,
  vehicleType?: string,
  evPreferred?: boolean,
  regionCode: string = "AE"
) {
  const [drivers, pricing] = await Promise.all([
    findOptimalDrivers(pickupLat, pickupLng, dropoffLat, dropoffLng, vehicleType, evPreferred),
    calculateOptimalPrice(pickupLat, pickupLng, dropoffLat, dropoffLng, vehicleType, regionCode),
  ]);

  const bestDriver = drivers[0] || null;
  const alternativeDrivers = drivers.slice(1, 4);

  return {
    regionCode,
    pricing,
    bestMatch: bestDriver ? {
      driver: bestDriver,
      pricing,
      aiConfidence: Math.min(95, bestDriver.score),
      matchReason: `Best match based on ${bestDriver.distance.toFixed(1)}km distance, ${bestDriver.rating} rating, and ${bestDriver.totalTrips} completed trips`,
    } : null,
    alternatives: alternativeDrivers.map(d => ({
      driver: d,
      pricing,
    })),
    demandInfo: {
      availableDrivers: drivers.length,
      searchRadius: 15,
    },
    pricingTransparency: pricing.priceExplanation,
  };
}
