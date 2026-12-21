import { isCoordinateInSyria } from "./syriaLocationData";

/**
 * Default currency per configured region code.
 * Unconfigured international markets fall back to USD (never AED).
 */
export const REGION_CURRENCY_MAP: Record<string, string> = {
  AE: "AED",
  SA: "SAR",
  KW: "KWD",
  BH: "BHD",
  QA: "QAR",
  OM: "OMR",
  EG: "EGP",
  TR: "TRY",
  SY: "SYP",
  GB: "GBP",
  DE: "EUR",
  FR: "EUR",
  US: "USD",
  MX: "MXN",
  BR: "BRL",
  NG: "NGN",
  KE: "KES",
  ZA: "ZAR",
  IN: "INR",
  PK: "PKR",
  BD: "BDT",
  ID: "IDR",
  TH: "THB",
  VN: "VND",
  PH: "PHP",
  CN: "CNY",
  JP: "JPY",
  RU: "RUB",
};

export function getDefaultCurrencyForRegion(regionCode?: string | null): string {
  if (!regionCode) return "USD";
  const base = String(regionCode).split("-")[0].toUpperCase();
  return REGION_CURRENCY_MAP[base] || "USD";
}

/**
 * Authoritative coordinate-to-region detection shared by backend and both
 * mobile apps (T Ride + T Driver). Covers all 23 configured markets and checks
 * lower-fee / specific markets (SY, BD, PK) before larger overlapping boxes.
 * Coordinates outside configured markets fall back to US (USD), never AE (AED).
 */
export function detectRegionFromCoordinatesWithFallback(
  lat: number,
  lng: number,
): { regionCode: string; isConfiguredRegion: boolean } {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return { regionCode: "US", isConfiguredRegion: false };
  }
  const hit = (regionCode: string) => ({ regionCode, isConfiguredRegion: true });

  // Lower-fee and specific markets checked first so overlapping boxes stay exact.
  if (isCoordinateInSyria(lat, lng)) return hit("SY");
  if (lat >= 20.5 && lat <= 26.7 && lng >= 88.0 && lng <= 92.7) return hit("BD");
  if (
    (lat >= 23.5 && lat <= 37.1 && lng >= 60.8 && lng < 71.0) ||
    (lat >= 27.0 && lat <= 37.1 && lng >= 71.0 && lng <= 74.6)
  ) return hit("PK");
  if (lat >= 6.0 && lat <= 35.5 && lng >= 68.0 && lng <= 97.5) return hit("IN");
  if (lat >= 22.0 && lat <= 26.5 && lng >= 51.0 && lng <= 56.5) return hit("AE");

  // Middle East & Africa
  if (lat >= 22.0 && lat <= 31.7 && lng >= 25.0 && lng <= 36.9) return hit("EG");
  if (lat >= 35.8 && lat <= 42.1 && lng >= 25.7 && lng <= 44.8) return hit("TR");
  if (lat >= 4.0 && lat <= 14.0 && lng >= 2.6 && lng <= 14.7) return hit("NG");
  if (lat >= -4.7 && lat <= 5.5 && lng >= 33.9 && lng <= 41.9) return hit("KE");
  if (lat >= -35.0 && lat <= -22.0 && lng >= 16.4 && lng <= 33.0) return hit("ZA");

  // Europe
  if (lat >= 49.8 && lat <= 60.9 && lng >= -8.2 && lng <= 1.8) return hit("GB");
  if (
    (lat >= 47.2 && lat <= 55.1 && lng >= 7.6 && lng <= 15.1) ||
    (lat >= 50.0 && lat <= 55.1 && lng >= 5.8 && lng < 7.6)
  ) return hit("DE");
  if (lat >= 41.3 && lat <= 51.1 && lng >= -5.2 && lng <= 9.6) return hit("FR");

  // East & Southeast Asia
  if (lat >= 24.0 && lat <= 45.6 && lng >= 122.9 && lng <= 154.0) return hit("JP");
  if (lat >= 4.5 && lat <= 21.1 && lng >= 116.5 && lng <= 127.0) return hit("PH");
  if (lat >= 8.2 && lat <= 23.4 && lng >= 102.1 && lng <= 109.5) return hit("VN");
  if (lat >= 5.6 && lat <= 20.5 && lng >= 97.3 && lng <= 105.6) return hit("TH");
  if (lat >= -11.0 && lat <= 6.0 && lng >= 95.0 && lng <= 141.1) return hit("ID");
  if (lat >= 18.0 && lat <= 53.6 && lng >= 73.5 && lng <= 135.1) return hit("CN");
  if (lat >= 41.2 && lat <= 82.0 && lng >= 19.6 && lng <= 180.0) return hit("RU");

  // Americas
  if (
    (lat >= 14.5 && lat < 25.8 && lng >= -118.4 && lng <= -86.7) ||
    (lat >= 25.8 && lat < 29.0 && lng >= -117.1 && lng <= -97.1) ||
    (lat >= 29.0 && lat <= 32.5 && lng >= -117.1 && lng <= -104.0)
  ) return hit("MX");
  if (
    (lat >= 24.4 && lat <= 49.4 && lng >= -125.0 && lng <= -66.9) ||
    (lat >= 51.0 && lat <= 71.5 && lng >= -170.0 && lng <= -129.9) ||
    (lat >= 18.9 && lat <= 22.3 && lng >= -160.3 && lng <= -154.8)
  ) return hit("US");
  if (lat >= -33.8 && lat <= 5.3 && lng >= -74.0 && lng <= -34.7) return hit("BR");

  return { regionCode: "US", isConfiguredRegion: false };
}

export function detectRegionFromCoordinates(lat: number, lng: number): string {
  return detectRegionFromCoordinatesWithFallback(lat, lng).regionCode;
}
