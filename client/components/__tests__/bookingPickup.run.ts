/**
 * Self-running tests for the pure pickup-initialisation helpers in
 * BookingBottomSheet: isValidCoordinate and resolvePickupFromCurrentLocation.
 *
 * Run with:  npx tsx client/components/__tests__/bookingPickup.run.ts
 *
 * No Jest / Expo / React Native required. BookingBottomSheet.tsx imports many
 * native modules at the top level, so we patch Node's module loader to return
 * lightweight stubs before importing — only the two pure functions are exercised
 * and they never touch any of the stubbed modules.
 */

const Module = require("module");
const _originalLoad = Module._load;

const noopComponent = () => null;
const nativeStub = new Proxy(
  {
    Platform: { OS: "ios", select: (o: any) => o.ios ?? o.default },
    StyleSheet: { create: (s: any) => s },
    Dimensions: { get: () => ({ width: 390, height: 844 }) },
    Animated: { Value: class { constructor(_v: number) {} }, spring: () => ({ start() {} }) },
    View: noopComponent,
    Text: noopComponent,
    Pressable: noopComponent,
    TextInput: noopComponent,
    ScrollView: noopComponent,
    FlatList: noopComponent,
    ActivityIndicator: noopComponent,
    Alert: { alert() {} },
    Keyboard: { dismiss() {} },
    Linking: { openURL() {} },
  },
  { get: (t: any, p: string) => (p in t ? t[p] : noopComponent) },
);

Module._load = function (id: string, ...rest: any[]) {
  if (id === "react-native") return nativeStub;
  if (id === "expo-location") {
    return {
      Accuracy: { Balanced: 3, High: 4 },
      requestForegroundPermissionsAsync: async () => ({ status: "granted" }),
      getCurrentPositionAsync: async () => ({ coords: { latitude: 0, longitude: 0 } }),
      reverseGeocodeAsync: async () => [],
    };
  }
  if (id === "expo-haptics") {
    return {
      impactAsync: async () => {},
      notificationAsync: async () => {},
      ImpactFeedbackStyle: { Light: 0, Medium: 1 },
      NotificationFeedbackType: { Success: 0 },
    };
  }
  if (id === "react") {
    return {
      useState: (v: any) => [v, () => {}],
      useEffect: () => {},
      useMemo: (fn: any) => fn(),
      useRef: (v: any) => ({ current: v }),
      createElement: () => null,
      default: {},
    };
  }
  if (id === "@expo/vector-icons/Ionicons") return { default: noopComponent };
  if (id === "@tanstack/react-query") {
    return {
      useMutation: () => ({ mutate() {}, isPending: false }),
      useQuery: () => ({ data: undefined, isLoading: false }),
      useQueryClient: () => ({ invalidateQueries() {} }),
    };
  }
  if (id === "@react-navigation/native") {
    return { useNavigation: () => ({ navigate() {} }) };
  }
  if (
    id === "@/components/ThemedText" ||
    id === "@/components/Card" ||
    id === "@/components/FasterPickupBanner"
  ) {
    return { ThemedText: noopComponent, Card: noopComponent, FasterPickupBanner: noopComponent, default: noopComponent };
  }
  if (id === "@/hooks/useTheme") return { useTheme: () => ({ theme: {} }) };
  if (id === "@/hooks/useAuth") return { useAuth: () => ({ user: null }) };
  if (id === "@/hooks/useAuthGate") return { useAuthGate: () => ({ requireAuth: () => true }) };
  if (id === "@/lib/query-client") return { apiRequest: async () => ({}) };
  if (id === "@/constants/theme") {
    // Deep Proxy: any nested property access (Colors.light.textOnPrimary, etc.)
    // resolves to a harmless string so top-level StyleSheet.create() succeeds.
    const deep: any = new Proxy(function () {} as any, {
      get: (_t, prop) => (prop === Symbol.toPrimitive || prop === "toString" ? () => "" : deep),
      apply: () => deep,
    });
    return { Colors: deep, Spacing: deep, BorderRadius: deep, Typography: deep, Shadows: deep };
  }
  if (id === "@/constants/features") return { FEATURES: {} };
  return _originalLoad(id, ...rest);
};

// tsconfig path alias "@/..." → client/... . Register so require("@/...") resolves.
const path = require("path");
const clientRoot = path.resolve(__dirname, "..", "..");
const _resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request: string, ...rest: any[]) {
  if (request.startsWith("@/")) {
    // These are all stubbed above; this only helps if any slip through.
    return _resolveFilename.call(this, path.join(clientRoot, request.slice(2)), ...rest);
  }
  return _resolveFilename.call(this, request, ...rest);
};

const { isValidCoordinate, resolvePickupFromCurrentLocation } = require("../BookingBottomSheet");

// ---------------------------------------------------------------------------
let passed = 0,
  failed = 0;

function expect(label: string, actual: any, expected: any) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    passed++;
    console.log(`  \u2713 ${label}`);
  } else {
    failed++;
    console.error(`  \u2717 ${label}`);
    console.error(`      expected: ${JSON.stringify(expected)}`);
    console.error(`      actual  : ${JSON.stringify(actual)}`);
  }
}

const P = (lat: number, lng: number) => ({ address: "x", lat, lng });

console.log("\nBookingBottomSheet — pickup helpers\n");

console.log("isValidCoordinate:");
expect("null is invalid", isValidCoordinate(null), false);
expect("undefined is invalid", isValidCoordinate(undefined), false);
expect("0,0 null-island is invalid", isValidCoordinate({ lat: 0, lng: 0 }), false);
expect("NaN is invalid", isValidCoordinate({ lat: NaN, lng: 55 }), false);
expect("Infinity is invalid", isValidCoordinate({ lat: 25, lng: Infinity }), false);
expect("out-of-range lat is invalid", isValidCoordinate({ lat: 91, lng: 55 }), false);
expect("out-of-range lng is invalid", isValidCoordinate({ lat: 25, lng: 181 }), false);
expect("valid Dubai coord is valid", isValidCoordinate({ lat: 25.2, lng: 55.27 }), true);

console.log("\nresolvePickupFromCurrentLocation:");
{
  // Untouched pickup → init from valid GPS.
  const r = resolvePickupFromCurrentLocation("none", { lat: 25.2, lng: 55.27 }, null);
  expect("none + valid GPS → init", r, { action: "init", lat: 25.2, lng: 55.27 });
}
{
  // Invalid GPS → do nothing, regardless of source.
  expect("none + invalid GPS → none", resolvePickupFromCurrentLocation("none", { lat: 0, lng: 0 }, null), {
    action: "none",
  });
  expect("none + null GPS → none", resolvePickupFromCurrentLocation("none", null, null), { action: "none" });
}
{
  // Explicit pickup is preserved against GPS.
  const r = resolvePickupFromCurrentLocation("explicit", { lat: 25.2, lng: 55.27 }, P(24.4, 54.6));
  expect("explicit pickup preserved → none", r, { action: "none" });
}
{
  // Auto pickup, GPS barely moved (jitter) → none.
  const r = resolvePickupFromCurrentLocation("auto", { lat: 25.20001, lng: 55.27001 }, P(25.2, 55.27));
  expect("auto + jitter → none", r, { action: "none" });
}
{
  // Auto pickup, GPS drifted meaningfully → update coords.
  const r = resolvePickupFromCurrentLocation("auto", { lat: 25.25, lng: 55.3 }, P(25.2, 55.27));
  expect("auto + real drift → update", r, { action: "update", lat: 25.25, lng: 55.3 });
}
{
  // Auto but pickup somehow null → init.
  const r = resolvePickupFromCurrentLocation("auto", { lat: 25.2, lng: 55.27 }, null);
  expect("auto + null pickup → init", r, { action: "init", lat: 25.2, lng: 55.27 });
}

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
