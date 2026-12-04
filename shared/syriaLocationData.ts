export const SYRIA_GOVERNORATES = [
  { slug: "aleppo", name: "Aleppo", arName: "حلب", regionCode: "SY-HL", centerLat: 36.2021, centerLng: 37.1343, radiusKm: 48, launchOrder: 1 },
  { slug: "damascus", name: "Damascus", arName: "دمشق", regionCode: "SY-DI", centerLat: 33.5138, centerLng: 36.2765, radiusKm: 30, launchOrder: 2 },
  { slug: "rural-damascus", name: "Rural Damascus", arName: "ريف دمشق", regionCode: "SY-RD", centerLat: 33.4862, centerLng: 36.3459, radiusKm: 65, launchOrder: 3 },
  { slug: "homs", name: "Homs", arName: "حمص", regionCode: "SY-HI", centerLat: 34.7308, centerLng: 36.7094, radiusKm: 42, launchOrder: 4 },
  { slug: "hama", name: "Hama", arName: "حماة", regionCode: "SY-HM", centerLat: 35.1318, centerLng: 36.7578, radiusKm: 38, launchOrder: 5 },
  { slug: "latakia", name: "Latakia", arName: "اللاذقية", regionCode: "SY-LA", centerLat: 35.5317, centerLng: 35.7901, radiusKm: 38, launchOrder: 6 },
  { slug: "tartus", name: "Tartus", arName: "طرطوس", regionCode: "SY-TA", centerLat: 34.889, centerLng: 35.8866, radiusKm: 35, launchOrder: 7 },
  { slug: "idlib", name: "Idlib", arName: "إدلب", regionCode: "SY-ID", centerLat: 35.9306, centerLng: 36.6339, radiusKm: 42, launchOrder: 8 },
  { slug: "deir-ez-zor", name: "Deir ez-Zor", arName: "دير الزور", regionCode: "SY-DY", centerLat: 35.3359, centerLng: 40.1408, radiusKm: 45, launchOrder: 9 },
  { slug: "raqqa", name: "Raqqa", arName: "الرقة", regionCode: "SY-RA", centerLat: 35.9528, centerLng: 39.0079, radiusKm: 45, launchOrder: 10 },
  { slug: "hasakah", name: "Hasakah", arName: "الحسكة", regionCode: "SY-HA", centerLat: 36.5024, centerLng: 40.7477, radiusKm: 48, launchOrder: 11 },
  { slug: "daraa", name: "Daraa", arName: "درعا", regionCode: "SY-DR", centerLat: 32.6189, centerLng: 36.1021, radiusKm: 40, launchOrder: 12 },
  { slug: "as-suwayda", name: "As-Suwayda", arName: "السويداء", regionCode: "SY-SU", centerLat: 32.7089, centerLng: 36.5695, radiusKm: 38, launchOrder: 13 },
  { slug: "quneitra", name: "Quneitra", arName: "القنيطرة", regionCode: "SY-QU", centerLat: 33.1849, centerLng: 35.8902, radiusKm: 42, launchOrder: 14 },
] as const;

export type SyriaGovernorateSlug = (typeof SYRIA_GOVERNORATES)[number]["slug"];

export type SyriaPlaceType =
  | "airport"
  | "hospital"
  | "mall"
  | "market"
  | "mosque"
  | "university"
  | "custom";

export interface SyriaPopularPlace {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  type: SyriaPlaceType;
  governorateSlug: SyriaGovernorateSlug;
  description: string;
}

// A coarse country outline is safer than a rectangular bounding box because
// Syria's bounds also contain substantial parts of Lebanon, Jordan, Iraq, and
// Türkiye. Coordinates are stored as [longitude, latitude].
const SYRIA_BORDER_POLYGON: ReadonlyArray<readonly [number, number]> = [
  [35.77, 35.95],
  [36.68, 36.82],
  [38.0, 37.32],
  [42.37, 37.12],
  [42.37, 34.18],
  [38.79, 33.37],
  [36.84, 32.31],
  [35.73, 32.68],
  [35.82, 33.13],
  [36.0, 33.28],
  [36.62, 33.82],
  [36.58, 34.2],
  [36.38, 34.65],
  [35.97, 34.64],
  [35.87, 34.88],
  [35.72, 35.53],
];

export function isCoordinateInSyria(lat: number, lng: number): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat < 32.25 || lat > 37.35 || lng < 35.65 || lng > 42.4) return false;

  let inside = false;
  for (let i = 0, j = SYRIA_BORDER_POLYGON.length - 1; i < SYRIA_BORDER_POLYGON.length; j = i++) {
    const [xi, yi] = SYRIA_BORDER_POLYGON[i];
    const [xj, yj] = SYRIA_BORDER_POLYGON[j];
    const intersects =
      yi > lat !== yj > lat &&
      lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

// Aleppo intentionally comes first and has the deepest catalog. The remaining
// governorates each include a central gathering point, shopping/market access,
// and a major prayer destination.
export const SYRIA_POPULAR_PLACES: SyriaPopularPlace[] = [
  {
    id: "sy-aleppo-saadallah-square",
    name: "Saadallah al-Jabiri Square",
    address: "Central Aleppo, Aleppo, Syria",
    lat: 36.2021,
    lng: 37.1343,
    type: "custom",
    governorateSlug: "aleppo",
    description: "Aleppo's central civic square and a major pickup landmark.",
  },
  {
    id: "sy-aleppo-citadel",
    name: "Aleppo Citadel",
    address: "Old City, Aleppo, Syria",
    lat: 36.1994,
    lng: 37.1626,
    type: "custom",
    governorateSlug: "aleppo",
    description: "Landmark in the heart of Aleppo's old city.",
  },
  {
    id: "sy-aleppo-madina-souq",
    name: "Al-Madina Souq",
    address: "Old City, Aleppo, Syria",
    lat: 36.1999,
    lng: 37.1572,
    type: "market",
    governorateSlug: "aleppo",
    description: "Historic covered market serving the old city.",
  },
  {
    id: "sy-aleppo-bab-al-faraj",
    name: "Bab al-Faraj",
    address: "Bab al-Faraj, Aleppo, Syria",
    lat: 36.2043,
    lng: 37.1502,
    type: "market",
    governorateSlug: "aleppo",
    description: "Busy central district, market area, and transport landmark.",
  },
  {
    id: "sy-aleppo-jamiliyah",
    name: "Al-Jamiliyah",
    address: "Al-Jamiliyah, Aleppo, Syria",
    lat: 36.2074,
    lng: 37.1372,
    type: "market",
    governorateSlug: "aleppo",
    description: "Popular central shopping and commercial district.",
  },
  {
    id: "sy-aleppo-aziziyah",
    name: "Al-Aziziyah",
    address: "Al-Aziziyah, Aleppo, Syria",
    lat: 36.211,
    lng: 37.142,
    type: "custom",
    governorateSlug: "aleppo",
    description: "Popular central Aleppo neighborhood with shops and restaurants.",
  },
  {
    id: "sy-aleppo-furqan",
    name: "Al-Furqan",
    address: "Al-Furqan, Aleppo, Syria",
    lat: 36.1979,
    lng: 37.1266,
    type: "custom",
    governorateSlug: "aleppo",
    description: "Major western Aleppo residential and commercial area.",
  },
  {
    id: "sy-aleppo-midan",
    name: "Al-Midan",
    address: "Al-Midan, Aleppo, Syria",
    lat: 36.224,
    lng: 37.158,
    type: "custom",
    governorateSlug: "aleppo",
    description: "Dense northern neighborhood and everyday shopping area.",
  },
  {
    id: "sy-aleppo-hamdaniyah",
    name: "Al-Hamdaniyah",
    address: "Al-Hamdaniyah, Aleppo, Syria",
    lat: 36.1806,
    lng: 37.1135,
    type: "custom",
    governorateSlug: "aleppo",
    description: "Large southwest Aleppo neighborhood and sports district.",
  },
  {
    id: "sy-aleppo-new-aleppo",
    name: "New Aleppo",
    address: "New Aleppo, Aleppo, Syria",
    lat: 36.2052,
    lng: 37.1028,
    type: "custom",
    governorateSlug: "aleppo",
    description: "Major western Aleppo residential and services district.",
  },
  {
    id: "sy-aleppo-shahba-mall",
    name: "Shahba Mall",
    address: "Northern Aleppo, Aleppo, Syria",
    lat: 36.2336,
    lng: 37.1036,
    type: "mall",
    governorateSlug: "aleppo",
    description: "Large shopping destination serving northern Aleppo.",
  },
  {
    id: "sy-aleppo-great-mosque",
    name: "Great Mosque of Aleppo",
    address: "Old City, Aleppo, Syria",
    lat: 36.1993,
    lng: 37.1569,
    type: "mosque",
    governorateSlug: "aleppo",
    description: "Aleppo's historic congregational mosque.",
  },
  {
    id: "sy-aleppo-al-rahman-mosque",
    name: "Al-Rahman Mosque",
    address: "Western Aleppo, Aleppo, Syria",
    lat: 36.2053,
    lng: 37.1254,
    type: "mosque",
    governorateSlug: "aleppo",
    description: "Major prayer destination in western Aleppo.",
  },
  {
    id: "sy-aleppo-university",
    name: "University of Aleppo",
    address: "University District, Aleppo, Syria",
    lat: 36.2108,
    lng: 37.1202,
    type: "university",
    governorateSlug: "aleppo",
    description: "Large education campus with regular student travel demand.",
  },
  {
    id: "sy-aleppo-university-hospital",
    name: "Aleppo University Hospital",
    address: "University District, Aleppo, Syria",
    lat: 36.2117,
    lng: 37.1169,
    type: "hospital",
    governorateSlug: "aleppo",
    description: "Major public hospital and around-the-clock travel destination.",
  },
  {
    id: "sy-aleppo-airport",
    name: "Aleppo International Airport",
    address: "Airport Road, Aleppo, Syria",
    lat: 36.1807,
    lng: 37.2244,
    type: "airport",
    governorateSlug: "aleppo",
    description: "Aleppo's main airport and intercity arrival point.",
  },

  {
    id: "sy-damascus-marjeh",
    name: "Marjeh Square",
    address: "Central Damascus, Damascus, Syria",
    lat: 33.5134,
    lng: 36.2979,
    type: "custom",
    governorateSlug: "damascus",
    description: "Central Damascus gathering point and transport landmark.",
  },
  {
    id: "sy-damascus-hamidiyah",
    name: "Al-Hamidiyah Souq",
    address: "Old Damascus, Damascus, Syria",
    lat: 33.5113,
    lng: 36.3025,
    type: "market",
    governorateSlug: "damascus",
    description: "Damascus's best-known traditional shopping street.",
  },
  {
    id: "sy-damascus-umayyad-mosque",
    name: "Umayyad Mosque",
    address: "Old Damascus, Damascus, Syria",
    lat: 33.5115,
    lng: 36.3066,
    type: "mosque",
    governorateSlug: "damascus",
    description: "Historic congregational mosque in the old city.",
  },
  {
    id: "sy-damascus-bab-touma",
    name: "Bab Touma",
    address: "Old Damascus, Damascus, Syria",
    lat: 33.5149,
    lng: 36.3158,
    type: "custom",
    governorateSlug: "damascus",
    description: "Popular old-city gate, neighborhood, and meeting point.",
  },

  {
    id: "sy-rural-damascus-jaramana",
    name: "Jaramana City Center",
    address: "Jaramana, Rural Damascus, Syria",
    lat: 33.4862,
    lng: 36.3459,
    type: "custom",
    governorateSlug: "rural-damascus",
    description: "Busy city center in the Damascus suburbs.",
  },
  {
    id: "sy-rural-damascus-jaramana-market",
    name: "Jaramana Central Market",
    address: "Jaramana, Rural Damascus, Syria",
    lat: 33.4849,
    lng: 36.3478,
    type: "market",
    governorateSlug: "rural-damascus",
    description: "Popular local shopping and pickup area.",
  },
  {
    id: "sy-rural-damascus-sayyida-zaynab",
    name: "Sayyida Zaynab Mosque",
    address: "Sayyida Zaynab, Rural Damascus, Syria",
    lat: 33.4444,
    lng: 36.341,
    type: "mosque",
    governorateSlug: "rural-damascus",
    description: "Major regional prayer and gathering destination.",
  },

  {
    id: "sy-homs-clock-square",
    name: "New Clock Square",
    address: "Central Homs, Homs, Syria",
    lat: 34.731,
    lng: 36.7099,
    type: "custom",
    governorateSlug: "homs",
    description: "Central Homs landmark and gathering point.",
  },
  {
    id: "sy-homs-dablan-market",
    name: "Al-Dablan Market",
    address: "Al-Dablan, Homs, Syria",
    lat: 34.729,
    lng: 36.712,
    type: "market",
    governorateSlug: "homs",
    description: "Popular central shopping district.",
  },
  {
    id: "sy-homs-khalid-mosque",
    name: "Khalid ibn al-Walid Mosque",
    address: "Al-Khalidiyah, Homs, Syria",
    lat: 34.7345,
    lng: 36.7159,
    type: "mosque",
    governorateSlug: "homs",
    description: "Major Homs mosque and city landmark.",
  },

  {
    id: "sy-hama-orontes-square",
    name: "Orontes Square and Norias",
    address: "Central Hama, Hama, Syria",
    lat: 35.1332,
    lng: 36.7497,
    type: "custom",
    governorateSlug: "hama",
    description: "Central riverside gathering area by Hama's norias.",
  },
  {
    id: "sy-hama-souq-al-tawil",
    name: "Souq al-Tawil",
    address: "Central Hama, Hama, Syria",
    lat: 35.131,
    lng: 36.757,
    type: "market",
    governorateSlug: "hama",
    description: "Traditional central market and shopping destination.",
  },
  {
    id: "sy-hama-abu-al-fida-mosque",
    name: "Abu al-Fida Mosque",
    address: "Central Hama, Hama, Syria",
    lat: 35.1346,
    lng: 36.7528,
    type: "mosque",
    governorateSlug: "hama",
    description: "Well-known central Hama prayer destination.",
  },

  {
    id: "sy-latakia-sheikh-daher",
    name: "Sheikh Daher Square",
    address: "Central Latakia, Latakia, Syria",
    lat: 35.5311,
    lng: 35.7911,
    type: "custom",
    governorateSlug: "latakia",
    description: "Central Latakia square and transport landmark.",
  },
  {
    id: "sy-latakia-awqaf-market",
    name: "Al-Awqaf Market",
    address: "Central Latakia, Latakia, Syria",
    lat: 35.526,
    lng: 35.787,
    type: "market",
    governorateSlug: "latakia",
    description: "Popular central shopping market.",
  },
  {
    id: "sy-latakia-al-joud-mosque",
    name: "Al-Joud Mosque",
    address: "Latakia, Latakia, Syria",
    lat: 35.5316,
    lng: 35.8043,
    type: "mosque",
    governorateSlug: "latakia",
    description: "Major city prayer destination.",
  },

  {
    id: "sy-tartus-corniche",
    name: "Tartus Corniche",
    address: "Tartus Waterfront, Tartus, Syria",
    lat: 34.889,
    lng: 35.8799,
    type: "custom",
    governorateSlug: "tartus",
    description: "Popular waterfront gathering and pickup area.",
  },
  {
    id: "sy-tartus-sahel-market",
    name: "Al-Sahel Market",
    address: "Central Tartus, Tartus, Syria",
    lat: 34.8909,
    lng: 35.8866,
    type: "market",
    governorateSlug: "tartus",
    description: "Central Tartus shopping destination.",
  },
  {
    id: "sy-tartus-al-mina-mosque",
    name: "Al-Mina Mosque",
    address: "Tartus, Tartus, Syria",
    lat: 34.8871,
    lng: 35.8817,
    type: "mosque",
    governorateSlug: "tartus",
    description: "Prayer destination near the Tartus waterfront.",
  },

  {
    id: "sy-idlib-seven-fountains",
    name: "Seven Fountains Square",
    address: "Central Idlib, Idlib, Syria",
    lat: 35.9306,
    lng: 36.6339,
    type: "custom",
    governorateSlug: "idlib",
    description: "Central Idlib gathering and pickup point.",
  },
  {
    id: "sy-idlib-central-market",
    name: "Idlib Central Market",
    address: "Central Idlib, Idlib, Syria",
    lat: 35.9292,
    lng: 36.6353,
    type: "market",
    governorateSlug: "idlib",
    description: "Main everyday shopping and trading area.",
  },
  {
    id: "sy-idlib-great-mosque",
    name: "Great Mosque of Idlib",
    address: "Central Idlib, Idlib, Syria",
    lat: 35.9314,
    lng: 36.6328,
    type: "mosque",
    governorateSlug: "idlib",
    description: "Central congregational mosque.",
  },

  {
    id: "sy-deir-city-center",
    name: "Deir ez-Zor City Center",
    address: "Central Deir ez-Zor, Deir ez-Zor, Syria",
    lat: 35.3359,
    lng: 40.1408,
    type: "custom",
    governorateSlug: "deir-ez-zor",
    description: "Central gathering and pickup area.",
  },
  {
    id: "sy-deir-covered-market",
    name: "Deir ez-Zor Covered Market",
    address: "Central Deir ez-Zor, Deir ez-Zor, Syria",
    lat: 35.3374,
    lng: 40.143,
    type: "market",
    governorateSlug: "deir-ez-zor",
    description: "Popular central market and shopping destination.",
  },
  {
    id: "sy-deir-al-rawda-mosque",
    name: "Al-Rawda Mosque",
    address: "Deir ez-Zor, Deir ez-Zor, Syria",
    lat: 35.3386,
    lng: 40.1392,
    type: "mosque",
    governorateSlug: "deir-ez-zor",
    description: "Major city prayer destination.",
  },

  {
    id: "sy-raqqa-al-naim-square",
    name: "Al-Na'im Square",
    address: "Central Raqqa, Raqqa, Syria",
    lat: 35.9528,
    lng: 39.0079,
    type: "custom",
    governorateSlug: "raqqa",
    description: "Central Raqqa gathering and pickup point.",
  },
  {
    id: "sy-raqqa-central-market",
    name: "Raqqa Central Market",
    address: "Central Raqqa, Raqqa, Syria",
    lat: 35.9508,
    lng: 39.0098,
    type: "market",
    governorateSlug: "raqqa",
    description: "Main central shopping area.",
  },
  {
    id: "sy-raqqa-nawawi-mosque",
    name: "Imam al-Nawawi Mosque",
    address: "Raqqa, Raqqa, Syria",
    lat: 35.955,
    lng: 39.0055,
    type: "mosque",
    governorateSlug: "raqqa",
    description: "Major city prayer destination.",
  },

  {
    id: "sy-hasakah-city-center",
    name: "Hasakah City Center",
    address: "Central Hasakah, Hasakah, Syria",
    lat: 36.5024,
    lng: 40.7477,
    type: "custom",
    governorateSlug: "hasakah",
    description: "Central Hasakah gathering and pickup area.",
  },
  {
    id: "sy-hasakah-salihiyah-market",
    name: "Al-Salihiyah Market",
    address: "Al-Salihiyah, Hasakah, Syria",
    lat: 36.5004,
    lng: 40.7496,
    type: "market",
    governorateSlug: "hasakah",
    description: "Popular neighborhood market and shopping area.",
  },
  {
    id: "sy-hasakah-mufti-mosque",
    name: "Mufti Mosque",
    address: "Hasakah, Hasakah, Syria",
    lat: 36.5045,
    lng: 40.7458,
    type: "mosque",
    governorateSlug: "hasakah",
    description: "Major central prayer destination.",
  },

  {
    id: "sy-daraa-city-center",
    name: "Daraa City Center",
    address: "Central Daraa, Daraa, Syria",
    lat: 32.6189,
    lng: 36.1021,
    type: "custom",
    governorateSlug: "daraa",
    description: "Central Daraa gathering and pickup area.",
  },
  {
    id: "sy-daraa-balad-market",
    name: "Daraa al-Balad Market",
    address: "Daraa al-Balad, Daraa, Syria",
    lat: 32.6157,
    lng: 36.101,
    type: "market",
    governorateSlug: "daraa",
    description: "Traditional shopping area in old Daraa.",
  },
  {
    id: "sy-daraa-omari-mosque",
    name: "Omari Mosque",
    address: "Daraa al-Balad, Daraa, Syria",
    lat: 32.6149,
    lng: 36.1002,
    type: "mosque",
    governorateSlug: "daraa",
    description: "Historic congregational mosque and city landmark.",
  },

  {
    id: "sy-suwayda-sultan-square",
    name: "Sultan Pasha al-Atrash Square",
    address: "Central As-Suwayda, As-Suwayda, Syria",
    lat: 32.7089,
    lng: 36.5695,
    type: "custom",
    governorateSlug: "as-suwayda",
    description: "Central As-Suwayda gathering and pickup point.",
  },
  {
    id: "sy-suwayda-central-market",
    name: "As-Suwayda Central Market",
    address: "Central As-Suwayda, As-Suwayda, Syria",
    lat: 32.7073,
    lng: 36.5713,
    type: "market",
    governorateSlug: "as-suwayda",
    description: "Main central shopping area.",
  },
  {
    id: "sy-suwayda-great-mosque",
    name: "Great Mosque of As-Suwayda",
    address: "Central As-Suwayda, As-Suwayda, Syria",
    lat: 32.7102,
    lng: 36.5682,
    type: "mosque",
    governorateSlug: "as-suwayda",
    description: "Central city prayer destination.",
  },

  {
    id: "sy-quneitra-khan-arnabah",
    name: "Khan Arnabah City Center",
    address: "Khan Arnabah, Quneitra, Syria",
    lat: 33.1849,
    lng: 35.8902,
    type: "custom",
    governorateSlug: "quneitra",
    description: "Main population center and pickup area in Quneitra Governorate.",
  },
  {
    id: "sy-quneitra-khan-arnabah-market",
    name: "Khan Arnabah Market",
    address: "Khan Arnabah, Quneitra, Syria",
    lat: 33.1837,
    lng: 35.892,
    type: "market",
    governorateSlug: "quneitra",
    description: "Popular local shopping and trading area.",
  },
  {
    id: "sy-quneitra-khan-arnabah-mosque",
    name: "Great Mosque of Khan Arnabah",
    address: "Khan Arnabah, Quneitra, Syria",
    lat: 33.186,
    lng: 35.8888,
    type: "mosque",
    governorateSlug: "quneitra",
    description: "Main local congregational mosque.",
  },
];

/**
 * Spoken-name aliases for Syria's governorates. Keep these here, beside the
 * canonical coordinates, so every booking channel resolves the same words to
 * the same place instead of maintaining its own transliteration table.
 */
export const SYRIA_GOVERNORATE_ALIASES: Record<string, readonly string[]> = {
  aleppo: ["Aleppo", "Halab", "Haleb", "حلب"],
  damascus: ["Damascus", "Dimashq", "Al Sham", "Ash Sham", "Sham", "دمشق", "الشام"],
  "rural-damascus": [
    "Rural Damascus",
    "Damascus Countryside",
    "Rif Dimashq",
    "Reef Dimashq",
    "ريف دمشق",
  ],
  homs: ["Homs", "Hims", "حمص"],
  hama: ["Hama", "Hamah", "Hamah City", "حماة", "حماه"],
  latakia: [
    "Latakia",
    "Lattakia",
    "Ladhiqiyah",
    "Al Ladhiqiyah",
    "اللاذقية",
    "لاذقية",
  ],
  tartus: ["Tartus", "Tartous", "طرطوس"],
  idlib: ["Idlib", "Edlib", "إدلب", "ادلب"],
  "deir-ez-zor": [
    "Deir ez-Zor",
    "Deir Ezzor",
    "Deir al-Zor",
    "Deir Zor",
    "Dayr az Zawr",
    "دير الزور",
  ],
  raqqa: ["Raqqa", "Rakka", "Ar Raqqah", "الرقة", "الرقة"],
  hasakah: [
    "Al-Hasakah",
    "Hasakah",
    "Hassakeh",
    "Hassakah",
    "الحسكة",
    "حسكة",
  ],
  daraa: ["Daraa", "Dara'a", "Deraa", "Dar'a", "درعا"],
  "as-suwayda": [
    "As-Suwayda",
    "Al-Suwayda",
    "Suwayda",
    "Sweida",
    "Suweida",
    "السويداء",
    "سويداء",
  ],
  quneitra: ["Quneitra", "Quneitrah", "Kuneitra", "القنيطرة", "قنيطرة"],
};

/**
 * Curated aliases for every Syrian landmark in the product catalog. The
 * English canonical name remains the display value; these aliases only affect
 * recognition. Arabic spellings and common speech-to-text transliterations
 * intentionally converge on the same catalog row.
 */
export const SYRIA_PLACE_ALIASES: Record<string, readonly string[]> = {
  "sy-aleppo-saadallah-square": [
    "Saadallah al-Jabiri Square",
    "Saadallah Jabri Square",
    "Saadallah Square",
    "ساحة سعد الله الجابري",
    "ساحة سعدالله الجابري",
  ],
  "sy-aleppo-citadel": [
    "Aleppo Citadel",
    "Citadel of Aleppo",
    "Halab Citadel",
    "قلعة حلب",
  ],
  "sy-aleppo-madina-souq": [
    "Al-Madina Souq",
    "Al Madina Souk",
    "Souq al-Madina",
    "Aleppo Old Souq",
    "سوق المدينة",
    "سوق المدينة بحلب",
  ],
  "sy-aleppo-bab-al-faraj": [
    "Bab al-Faraj",
    "Bab el Faraj",
    "Bab Faraj",
    "باب الفرج",
  ],
  "sy-aleppo-jamiliyah": [
    "Al-Jamiliyah",
    "Jamiliyah",
    "Jamilieh",
    "Jamilia",
    "الجميلية",
  ],
  "sy-aleppo-aziziyah": [
    "Al-Aziziyah",
    "Aziziyah",
    "Azizieh",
    "Azizia",
    "العزيزية",
  ],
  "sy-aleppo-furqan": [
    "Al-Furqan",
    "Furqan",
    "Furkan",
    "الفرقان",
  ],
  "sy-aleppo-midan": [
    "Al-Midan",
    "Midan Aleppo",
    "Maydan Aleppo",
    "الميدان",
    "ميدان حلب",
  ],
  "sy-aleppo-hamdaniyah": [
    "Al-Hamdaniyah",
    "Hamdaniyah",
    "Hamdanieh",
    "الحمدانية",
  ],
  "sy-aleppo-new-aleppo": [
    "New Aleppo",
    "New Halab",
    "Halab al-Jadida",
    "حلب الجديدة",
  ],
  "sy-aleppo-shahba-mall": [
    "Shahba Mall",
    "Shahbaa Mall",
    "Shehba Mall",
    "شهبا مول",
    "مول شهبا",
  ],
  "sy-aleppo-great-mosque": [
    "Great Mosque of Aleppo",
    "Aleppo Umayyad Mosque",
    "Umayyad Mosque Aleppo",
    "الجامع الكبير بحلب",
    "الجامع الأموي بحلب",
    "جامع حلب الكبير",
  ],
  "sy-aleppo-al-rahman-mosque": [
    "Al-Rahman Mosque",
    "Ar Rahman Mosque Aleppo",
    "Rahman Mosque",
    "جامع الرحمن",
    "مسجد الرحمن بحلب",
  ],
  "sy-aleppo-university": [
    "University of Aleppo",
    "Aleppo University",
    "Halab University",
    "جامعة حلب",
  ],
  "sy-aleppo-university-hospital": [
    "Aleppo University Hospital",
    "University Hospital Aleppo",
    "مشفى جامعة حلب",
    "مستشفى جامعة حلب",
    "المشفى الجامعي بحلب",
  ],
  "sy-aleppo-airport": [
    "Aleppo International Airport",
    "Aleppo Airport",
    "Halab Airport",
    "مطار حلب الدولي",
    "مطار حلب",
  ],
  "sy-damascus-marjeh": [
    "Marjeh Square",
    "Martyrs Square Damascus",
    "Al Marjeh",
    "ساحة المرجة",
    "المرجة",
  ],
  "sy-damascus-hamidiyah": [
    "Al-Hamidiyah Souq",
    "Hamidiyah Souk",
    "Souq al-Hamidiyah",
    "سوق الحميدية",
    "الحميدية",
  ],
  "sy-damascus-umayyad-mosque": [
    "Umayyad Mosque",
    "Great Mosque of Damascus",
    "Damascus Umayyad Mosque",
    "الجامع الأموي",
    "الجامع الأموي بدمشق",
  ],
  "sy-damascus-bab-touma": [
    "Bab Touma",
    "Bab Tuma",
    "Bab Thomas",
    "باب توما",
  ],
  "sy-rural-damascus-jaramana": [
    "Jaramana City Center",
    "Jaramana",
    "Jermana",
    "جرمانا",
    "وسط جرمانا",
  ],
  "sy-rural-damascus-jaramana-market": [
    "Jaramana Market",
    "Jaramana Souq",
    "سوق جرمانا",
  ],
  "sy-rural-damascus-sayyida-zaynab": [
    "Sayyida Zaynab Mosque",
    "Sayyidah Zainab",
    "Lady Zainab Shrine",
    "مقام السيدة زينب",
    "جامع السيدة زينب",
    "السيدة زينب",
  ],
  "sy-homs-clock-square": [
    "New Clock Square",
    "Homs Clock Square",
    "New Clock Homs",
    "ساحة الساعة الجديدة",
    "ساحة الساعة بحمص",
  ],
  "sy-homs-dablan-market": [
    "Al-Dablan Market",
    "Dablan Souq",
    "Dablan Street",
    "سوق الدبلان",
    "شارع الدبلان",
  ],
  "sy-homs-khalid-mosque": [
    "Khalid ibn al-Walid Mosque",
    "Khaled Ibn Walid Mosque",
    "Khalid Mosque Homs",
    "جامع خالد بن الوليد",
    "مسجد خالد بن الوليد",
  ],
  "sy-hama-orontes-square": [
    "Orontes Square",
    "Norias of Hama",
    "Hama Norias",
    "ساحة العاصي",
    "نواعير حماة",
  ],
  "sy-hama-souq-al-tawil": [
    "Souq al-Tawil",
    "Souk al Taweel",
    "Long Market Hama",
    "السوق الطويل",
    "سوق الطويل",
  ],
  "sy-hama-abu-al-fida-mosque": [
    "Abu al-Fida Mosque",
    "Abul Fida Mosque",
    "جامع أبي الفداء",
    "مسجد أبو الفداء",
  ],
  "sy-latakia-sheikh-daher": [
    "Sheikh Daher Square",
    "Sheikh Dhaher Square",
    "ساحة الشيخ ضاهر",
    "الشيخ ضاهر",
  ],
  "sy-latakia-awqaf-market": [
    "Al-Awqaf Market",
    "Awqaf Souq",
    "سوق الأوقاف",
    "سوق الاوقاف",
  ],
  "sy-latakia-al-joud-mosque": [
    "Al-Joud Mosque",
    "Al Jood Mosque",
    "Joud Mosque",
    "جامع الجود",
    "مسجد الجود",
  ],
  "sy-tartus-corniche": [
    "Tartus Corniche",
    "Tartous Corniche",
    "Tartus Seafront",
    "كورنيش طرطوس",
    "الكورنيش البحري بطرطوس",
  ],
  "sy-tartus-sahel-market": [
    "Al-Sahel Market",
    "Sahel Souq Tartus",
    "سوق الساحل",
    "سوق الساحل بطرطوس",
  ],
  "sy-tartus-al-mina-mosque": [
    "Al-Mina Mosque",
    "Port Mosque Tartus",
    "Mina Mosque",
    "جامع المينا",
    "مسجد الميناء",
  ],
  "sy-idlib-seven-fountains": [
    "Seven Fountains Square",
    "Seven Seas Square Idlib",
    "Sabaa Bahrat Square",
    "ساحة السبع بحرات",
    "السبع بحرات",
  ],
  "sy-idlib-central-market": [
    "Idlib Central Market",
    "Idlib Souq",
    "سوق إدلب المركزي",
    "سوق ادلب المركزي",
  ],
  "sy-idlib-great-mosque": [
    "Great Mosque of Idlib",
    "Idlib Great Mosque",
    "الجامع الكبير في إدلب",
    "جامع إدلب الكبير",
  ],
  "sy-deir-city-center": [
    "Deir ez-Zor City Center",
    "Deir Ezzor Center",
    "Downtown Deir ez-Zor",
    "وسط دير الزور",
    "مركز دير الزور",
  ],
  "sy-deir-covered-market": [
    "Deir ez-Zor Covered Market",
    "Deir Ezzor Souq",
    "Covered Souq Deir",
    "سوق دير الزور المسقوف",
    "السوق المسقوف بدير الزور",
  ],
  "sy-deir-al-rawda-mosque": [
    "Al-Rawda Mosque",
    "Rawda Mosque Deir ez-Zor",
    "جامع الروضة",
    "مسجد الروضة بدير الزور",
  ],
  "sy-raqqa-al-naim-square": [
    "Al-Na'im Square",
    "Al Naim Square",
    "Naeem Square Raqqa",
    "ساحة النعيم",
    "ساحة النعيم بالرقة",
  ],
  "sy-raqqa-central-market": [
    "Raqqa Central Market",
    "Raqqa Souq",
    "سوق الرقة المركزي",
    "سوق الرقة",
  ],
  "sy-raqqa-nawawi-mosque": [
    "Imam al-Nawawi Mosque",
    "Nawawi Mosque Raqqa",
    "جامع الإمام النووي",
    "مسجد النووي بالرقة",
  ],
  "sy-hasakah-city-center": [
    "Hasakah City Center",
    "Hassakeh Center",
    "Downtown Hasakah",
    "وسط الحسكة",
    "مركز الحسكة",
  ],
  "sy-hasakah-salihiyah-market": [
    "Al-Salihiyah Market",
    "Salihiyah Souq Hasakah",
    "سوق الصالحية",
    "سوق الصالحية بالحسكة",
  ],
  "sy-hasakah-mufti-mosque": [
    "Mufti Mosque",
    "Al-Mufti Mosque Hasakah",
    "جامع المفتي",
    "مسجد المفتي بالحسكة",
  ],
  "sy-daraa-city-center": [
    "Daraa City Center",
    "Deraa Center",
    "Downtown Daraa",
    "وسط درعا",
    "مركز درعا",
  ],
  "sy-daraa-balad-market": [
    "Daraa al-Balad Market",
    "Daraa Balad Souq",
    "سوق درعا البلد",
    "سوق البلد درعا",
  ],
  "sy-daraa-omari-mosque": [
    "Omari Mosque",
    "Al-Omari Mosque Daraa",
    "Umari Mosque",
    "الجامع العمري",
    "جامع العمري بدرعا",
  ],
  "sy-suwayda-sultan-square": [
    "Sultan Pasha al-Atrash Square",
    "Sultan Pasha Square",
    "Atrash Square",
    "ساحة سلطان باشا الأطرش",
    "ساحة سلطان باشا",
  ],
  "sy-suwayda-central-market": [
    "As-Suwayda Central Market",
    "Suwayda Souq",
    "Sweida Market",
    "سوق السويداء المركزي",
    "سوق السويداء",
  ],
  "sy-suwayda-great-mosque": [
    "Great Mosque of As-Suwayda",
    "Suwayda Great Mosque",
    "الجامع الكبير في السويداء",
    "جامع السويداء الكبير",
  ],
  "sy-quneitra-khan-arnabah": [
    "Khan Arnabah City Center",
    "Khan Arnaba",
    "Khan Arnabeh",
    "خان أرنبة",
    "وسط خان أرنبة",
  ],
  "sy-quneitra-khan-arnabah-market": [
    "Khan Arnabah Market",
    "Khan Arnaba Souq",
    "سوق خان أرنبة",
  ],
  "sy-quneitra-khan-arnabah-mosque": [
    "Great Mosque of Khan Arnabah",
    "Khan Arnabah Mosque",
    "الجامع الكبير في خان أرنبة",
    "جامع خان أرنبة الكبير",
  ],
};

export interface SyriaLocationSearchResult {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  governorateSlug: string;
  kind: "governorate" | "place";
}

const SYRIA_COUNTRY_ALIASES = ["Syria", "Syrian", "سوريا", "سورية"];

const GENERIC_LOCATION_QUERIES = new Set([
  "airport",
  "international airport",
  "mosque",
  "great mosque",
  "market",
  "central market",
  "souq",
  "souk",
  "square",
  "city center",
  "city centre",
  "center",
  "centre",
  "mall",
  "hospital",
  "university",
  "مطار",
  "مطار دولي",
  "جامع",
  "مسجد",
  "الجامع الكبير",
  "سوق",
  "السوق",
  "ساحه",
  "وسط المدينه",
  "مركز المدينه",
  "مول",
  "مشفى",
  "مستشفى",
  "جامعه",
].map((term) => normalizeSyrianLocationText(term)));

const LOCATION_STOP_WORDS = new Set([
  "al",
  "el",
  "the",
  "of",
  "in",
  "at",
  "to",
  "and",
  "syria",
  "syrian",
  "city",
  "central",
  "الى",
  "الي",
  "على",
  "في",
  "من",
  "سوريا",
  "سوريه",
]);

/**
 * Normalize both Arabic and Latin speech-to-text variants without attempting
 * lossy translation. Arabic hamza/ya/ta-marbuta variants and punctuation are
 * folded; canonical coordinates and display names are never changed.
 */
export function normalizeSyrianLocationText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f\u064b-\u065f\u0670\u06d6-\u06ed]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/[ؤ]/g, "و")
    .replace(/[ئ]/g, "ي")
    .replace(/[ى]/g, "ي")
    .replace(/[ة]/g, "ه")
    .replace(/ـ/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function containsPhrase(value: string, phrase: string): boolean {
  if (!value || !phrase) return false;
  return ` ${value} `.includes(` ${phrase} `);
}

function meaningfulTokens(value: string): string[] {
  return value
    .split(" ")
    .filter((token) => token.length > 1 && !LOCATION_STOP_WORDS.has(token));
}

function scoreTerm(query: string, term: string): number {
  if (!query || !term) return 0;
  if (query === term) return 1000;
  if (containsPhrase(query, term)) {
    return 900 + Math.min(80, Math.round((term.length / query.length) * 80));
  }
  if (containsPhrase(term, query)) {
    return 790 + Math.min(80, Math.round((query.length / term.length) * 80));
  }

  const queryTokens = meaningfulTokens(query);
  const termTokens = new Set(meaningfulTokens(term));
  if (!queryTokens.length || !termTokens.size) return 0;
  const matched = queryTokens.filter((token) => termTokens.has(token)).length;
  if (!matched) return 0;
  const coverage = matched / queryTokens.length;
  if (coverage === 1 && matched >= 2) return 760 + Math.min(60, matched * 10);
  if (coverage >= 0.66 && matched >= 2) return 650 + Math.round(coverage * 80);
  return 0;
}

function distanceKm(
  from: { lat: number; lng: number },
  to: { lat: number; lng: number },
): number {
  const radiusKm = 6371;
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = toRadians(to.lat - from.lat);
  const dLng = toRadians(to.lng - from.lng);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(from.lat)) *
      Math.cos(toRadians(to.lat)) *
      Math.sin(dLng / 2) ** 2;
  return radiusKm * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function hasSyriaSignal(
  normalizedQuery: string,
  near?: { lat: number; lng: number },
): boolean {
  if (near && isCoordinateInSyria(near.lat, near.lng)) return true;

  const countrySignal = SYRIA_COUNTRY_ALIASES.some((alias) =>
    containsPhrase(normalizedQuery, normalizeSyrianLocationText(alias)),
  );
  if (countrySignal) return true;

  // Without a Syrian pickup or an explicit country name, only exact curated
  // names may intercept the external geocoder. Partial alias matches can carry
  // a foreign qualifier ("Damascus, Virginia", "Umayyad Mosque Dubai") and
  // must not silently become Syrian coordinates.
  const exactGovernorateSignal = Object.values(SYRIA_GOVERNORATE_ALIASES)
    .flat()
    .some(
      (alias) => normalizedQuery === normalizeSyrianLocationText(alias),
    );
  if (exactGovernorateSignal) return true;

  if (GENERIC_LOCATION_QUERIES.has(normalizedQuery)) return false;
  return SYRIA_POPULAR_PLACES.some((place) => {
    const terms = [place.name, ...(SYRIA_PLACE_ALIASES[place.id] ?? [])];
    return terms.some(
      (term) =>
        normalizedQuery === normalizeSyrianLocationText(term),
    );
  });
}

/**
 * Search the curated Syrian location catalog before external geocoders.
 *
 * A Syria signal is required when the pickup is outside Syria or unavailable,
 * preventing a generic request such as "the airport" in Dubai from jumping to
 * Aleppo. Inside Syria, generic nearby requests intentionally return several
 * ranked choices so callers can ask the rider which one they meant.
 */
export function searchSyrianLocations(
  query: string,
  near?: { lat: number; lng: number },
  limit = 5,
): SyriaLocationSearchResult[] {
  const normalizedQuery = normalizeSyrianLocationText(query);
  if (!normalizedQuery || !hasSyriaSignal(normalizedQuery, near)) return [];

  const candidates: Array<{
    result: SyriaLocationSearchResult;
    terms: string[];
  }> = [
    ...SYRIA_GOVERNORATES.map((governorate) => ({
      result: {
        id: `sy-governorate-${governorate.slug}`,
        name: governorate.name,
        address: `${governorate.name}, Syria`,
        lat: governorate.centerLat,
        lng: governorate.centerLng,
        governorateSlug: governorate.slug,
        kind: "governorate" as const,
      },
      terms: [
        governorate.name,
        ...(SYRIA_GOVERNORATE_ALIASES[governorate.slug] ?? []),
      ],
    })),
    ...SYRIA_POPULAR_PLACES.map((place) => ({
      result: {
        id: place.id,
        name: place.name,
        address: place.address,
        lat: place.lat,
        lng: place.lng,
        governorateSlug: place.governorateSlug,
        kind: "place" as const,
      },
      terms: [
        place.name,
        place.address,
        ...(SYRIA_PLACE_ALIASES[place.id] ?? []),
      ],
    })),
  ];

  const ranked = candidates
    .map(({ result, terms }) => {
      const textScore = Math.max(
        ...terms.map((term) =>
          scoreTerm(normalizedQuery, normalizeSyrianLocationText(term)),
        ),
      );
      const distance = near ? distanceKm(near, result) : undefined;
      const isGenericNearbyQuery =
        Boolean(near) && GENERIC_LOCATION_QUERIES.has(normalizedQuery);
      const nearbyScore = isGenericNearbyQuery
        ? Math.max(0, 1000 - Math.min(1000, distance ?? 1000))
        : distance !== undefined
          ? Math.max(0, 120 - Math.min(120, distance))
          : 0;
      return {
        result,
        textScore,
        score: isGenericNearbyQuery ? nearbyScore : textScore + nearbyScore,
      };
    })
    .filter(({ textScore }) => textScore >= 620)
    .sort((a, b) => b.score - a.score || b.textScore - a.textScore);

  // An exact alias/name is authoritative. Do not turn "Aleppo" into a list of
  // every Aleppo address merely because those addresses contain the city name.
  const exact = ranked.filter(({ textScore }) => textScore === 1000);
  const selected = exact.length ? exact : ranked;
  const safeLimit = Math.max(1, Math.min(10, Math.floor(limit) || 5));
  return selected.slice(0, safeLimit).map(({ result }) => result);
}