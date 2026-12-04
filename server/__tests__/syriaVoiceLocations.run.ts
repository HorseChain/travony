import assert from "node:assert/strict";
import {
  SYRIA_GOVERNORATES,
  SYRIA_GOVERNORATE_ALIASES,
  SYRIA_PLACE_ALIASES,
  SYRIA_POPULAR_PLACES,
  normalizeSyrianLocationText,
  searchSyrianLocations,
} from "../../shared/syriaLocationData";
import { parseRiderText, searchPlaces } from "../bookingBrain";

let assertionCount = 0;

function check(value: unknown, message: string): asserts value {
  assert.ok(value, message);
  assertionCount += 1;
}

function equal<T>(actual: T, expected: T, message: string): void {
  assert.equal(actual, expected, message);
  assertionCount += 1;
}

async function run(): Promise<void> {
  equal(SYRIA_GOVERNORATES.length, 14, "all 14 governorates stay searchable");
  equal(SYRIA_POPULAR_PLACES.length, 56, "the full Syrian place catalog stays searchable");

  for (const governorate of SYRIA_GOVERNORATES) {
    const aliases = SYRIA_GOVERNORATE_ALIASES[governorate.slug];
    check(aliases?.length >= 2, `${governorate.name} has spoken aliases`);
    check(
      aliases.some((alias) => /[\u0600-\u06ff]/u.test(alias)),
      `${governorate.name} has an Arabic alias`,
    );
    check(
      aliases.some((alias) => /[a-z]/i.test(alias)),
      `${governorate.name} has an English/transliterated alias`,
    );

    for (const alias of aliases) {
      const matches = searchSyrianLocations(alias, undefined, 5);
      equal(matches.length, 1, `${alias} resolves without false ambiguity`);
      equal(
        matches[0]?.id,
        `sy-governorate-${governorate.slug}`,
        `${alias} resolves to ${governorate.name}`,
      );
      equal(matches[0]?.lat, governorate.centerLat, `${alias} keeps canonical latitude`);
      equal(matches[0]?.lng, governorate.centerLng, `${alias} keeps canonical longitude`);
    }
  }

  for (const place of SYRIA_POPULAR_PLACES) {
    const aliases = SYRIA_PLACE_ALIASES[place.id];
    check(aliases?.length >= 2, `${place.name} has spoken aliases`);
    check(
      aliases.some((alias) => /[\u0600-\u06ff]/u.test(alias)),
      `${place.name} has an Arabic alias`,
    );
    check(
      aliases.some((alias) => /[a-z]/i.test(alias)),
      `${place.name} has an English/transliterated alias`,
    );

    const canonical = searchSyrianLocations(place.name, undefined, 5);
    equal(canonical.length, 1, `${place.name} canonical name is unambiguous`);
    equal(canonical[0]?.id, place.id, `${place.name} canonical name resolves correctly`);

    for (const alias of aliases) {
      const matches = searchSyrianLocations(alias, undefined, 5);
      equal(matches.length, 1, `${alias} resolves without false ambiguity`);
      equal(matches[0]?.id, place.id, `${alias} resolves to ${place.name}`);
      equal(matches[0]?.lat, place.lat, `${alias} keeps canonical latitude`);
      equal(matches[0]?.lng, place.lng, `${alias} keeps canonical longitude`);
    }
  }

  equal(
    normalizeSyrianLocationText("إِدْلِب، سوريا!"),
    normalizeSyrianLocationText("ادلب سوريا"),
    "Arabic diacritics, hamza and punctuation normalize consistently",
  );
  equal(
    searchSyrianLocations("Shahbaa Mall", undefined, 5)[0]?.id,
    "sy-aleppo-shahba-mall",
    "common Aleppo transliteration resolves",
  );
  equal(
    searchSyrianLocations("مطار حلب الدولي", undefined, 5)[0]?.id,
    "sy-aleppo-airport",
    "Arabic Aleppo airport resolves",
  );
  equal(
    searchSyrianLocations("مشفى جامعة حلب", undefined, 5)[0]?.id,
    "sy-aleppo-university-hospital",
    "Arabic Aleppo hospital resolves",
  );
  equal(
    searchSyrianLocations("سوق المدينة", undefined, 5)[0]?.id,
    "sy-aleppo-madina-souq",
    "Arabic Aleppo market resolves",
  );

  const aleppoNear = { lat: 36.2021, lng: 37.145 };
  const nearbyMarkets = searchSyrianLocations("سوق", aleppoNear, 5);
  check(nearbyMarkets.length > 1, "generic Syrian market remains an explicit choice list");
  equal(
    nearbyMarkets[0]?.id,
    "sy-aleppo-madina-souq",
    "pickup coordinates rank the nearby Aleppo market first",
  );
  const nearbyMosques = searchSyrianLocations("جامع", aleppoNear, 5);
  check(nearbyMosques.length > 1, "generic Syrian mosque remains an explicit choice list");
  check(
    nearbyMosques.slice(0, 2).every((place) => place.governorateSlug === "aleppo"),
    "nearby Aleppo mosques rank ahead of distant governorates",
  );

  equal(
    searchSyrianLocations("airport", undefined, 5).length,
    0,
    "generic un-biased airport does not jump into Syria",
  );
  equal(
    searchSyrianLocations("airport", { lat: 25.2048, lng: 55.2708 }, 5).length,
    0,
    "generic Dubai airport request does not jump into Syria",
  );
  equal(
    searchSyrianLocations("airport", aleppoNear, 5)[0]?.id,
    "sy-aleppo-airport",
    "generic airport near Aleppo uses Syrian location bias",
  );
  equal(
    searchSyrianLocations("Damascus, Virginia", undefined, 5).length,
    0,
    "foreign city qualifier prevents a Syrian governorate interception",
  );
  equal(
    searchSyrianLocations("Umayyad Mosque Dubai", undefined, 5).length,
    0,
    "foreign landmark qualifier prevents a Syrian place interception",
  );
  equal(
    searchSyrianLocations(
      "Al Mina Mosque Dubai",
      { lat: 25.2048, lng: 55.2708 },
      5,
    ).length,
    0,
    "outside-Syria bias plus a foreign qualifier falls through externally",
  );
  equal(
    searchSyrianLocations("Aleppo International Airport", undefined, 5)[0]?.id,
    "sy-aleppo-airport",
    "an exact curated Syrian place still resolves without pickup context",
  );

  assert.deepEqual(parseRiderText("خذني إلى قلعة حلب"), {
    kind: "book",
    to: "قلعة حلب",
  });
  assertionCount += 1;
  assert.deepEqual(parseRiderText("احجزلي سيارة من حلب لدمشق"), {
    kind: "book",
    from: "حلب",
    to: "دمشق",
  });
  assertionCount += 1;
  assert.deepEqual(parseRiderText("قديش السعر من حمص لحماة"), {
    kind: "price",
    from: "حمص",
    to: "حماة",
  });
  assertionCount += 1;

  const originalFetch = globalThis.fetch;
  const originalGoogleKey = process.env.GOOGLE_API_KEY;
  let externalCalls = 0;
  try {
    delete process.env.GOOGLE_API_KEY;
    globalThis.fetch = async (input) => {
      externalCalls += 1;
      check(
        String(input).startsWith("https://nominatim.openstreetmap.org/search?"),
        "non-curated place falls through to Nominatim",
      );
      return new Response(
        JSON.stringify([
          {
            lat: "52.516275",
            lon: "13.377704",
            display_name: "Brandenburg Gate, Berlin, Germany",
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const curated = await searchPlaces("قلعة حلب", undefined, 5);
    equal(curated[0]?.lat, 36.1994, "shared booking search returns curated Syria coordinates");
    equal(externalCalls, 0, "curated Syrian match runs before external geocoders");

    const ambiguous = await searchPlaces("جامع", aleppoNear, 5);
    check(ambiguous.length > 1, "shared booking search preserves Syrian ambiguity");
    equal(externalCalls, 0, "ambiguous Syrian choices do not call an external geocoder");

    const fallback = await searchPlaces("Brandenburg Gate Berlin", undefined, 5);
    equal(externalCalls, 1, "non-curated location uses the external fallback");
    equal(fallback[0]?.lat, 52.516275, "external fallback latitude is returned");
    equal(fallback[0]?.lng, 13.377704, "external fallback longitude is returned");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalGoogleKey === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = originalGoogleKey;
  }

  console.log(`Syria voice location tests passed (${assertionCount} assertions).`);
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});