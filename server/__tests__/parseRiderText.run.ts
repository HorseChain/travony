/**
 * Self-running tests for the deterministic parseRiderText intent parser in
 * server/bookingBrain.ts — the money-path parser that turns a rider's free text
 * (typed OR speech-to-text transcript) into a booking/price/status/cancel intent
 * with NO LLM involvement.
 *
 * Run with:  npx tsx server/__tests__/parseRiderText.run.ts
 *
 * parseRiderText is pure, but bookingBrain.ts imports a chain of server modules
 * (db, storage, aiEngine, ...) at module load. Rather than boot all of that, we
 * inline a copy of the parser's contract via a Node module-cache shim that stubs
 * the heavy imports, mirroring client/hooks/__tests__/useVehicleSpeed.run.ts.
 */

const Module = require("module");
const _originalLoad = Module._load;
const noop = () => {};
const stubDb = new Proxy({}, { get: () => () => stubDb });
Module._load = function (id: string, ...rest: any[]) {
  // Stub every side-effectful server dependency bookingBrain pulls in so the
  // module loads without a database / network. parseRiderText touches none of
  // them; it's pure string work.
  const stubbed: Record<string, any> = {
    "./db": { db: stubDb },
    "./storage": { storage: new Proxy({}, { get: () => async () => undefined }) },
    "./aiEngine": { calculateOptimalPrice: async () => ({ total: 0 }) },
    "./intentEngine": { getBestAlignedDriver: async () => null },
    "./blockchain": { generateRideHash: () => "hash", calculateFeeBreakdown: () => ({ platformFee: 0, driverShare: 0 }) },
    "./rideNotifications": { notifyOnlineDriversOfNewRide: async () => {} },
    "./regionService": { getRegionByCode: async () => null, detectRegionFromCoordinates: () => "AE" },
    "drizzle-orm": new Proxy({}, { get: () => () => ({}) }),
  };
  if (id in stubbed) return stubbed[id];
  return _originalLoad(id, ...rest);
};

const { parseRiderText } = require("../bookingBrain");

// ---------------------------------------------------------------------------
// Minimal harness (same shape as useVehicleSpeed.run.ts)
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

console.log("\nparseRiderText — deterministic intent parser tests\n");

// --- Booking: from-X-to-Y natural phrasings ---
expect(
  "book: 'take me from the Marina to Dubai Mall'",
  parseRiderText("take me from the Marina to Dubai Mall"),
  { kind: "book", from: "the Marina", to: "Dubai Mall" },
);
expect(
  "book: 'book a ride from JLT to the airport'",
  parseRiderText("book a ride from JLT to the airport"),
  { kind: "book", from: "JLT", to: "the airport" },
);
expect(
  "book: bare voice route 'from JLT to the airport'",
  parseRiderText("from JLT to the airport"),
  { kind: "book", from: "JLT", to: "the airport" },
);
expect(
  "book: 'book me a car to Dubai Mall from JLT' (dest-first)",
  parseRiderText("book me a car to Dubai Mall from JLT"),
  { kind: "book", from: "JLT", to: "Dubai Mall" },
);
expect(
  "book: 'I want to go to the airport'",
  parseRiderText("I want to go to the airport"),
  { kind: "book", to: "the airport" },
);
expect(
  "book: 'get me a cab to the mall'",
  parseRiderText("get me a cab to the mall"),
  { kind: "book", to: "the mall" },
);
expect(
  "book: 'drop me off at Dubai Mall' is NOT a to-phrase → unknown",
  parseRiderText("drop me off at Dubai Mall"),
  { kind: "unknown" },
);

// --- Terminal STT punctuation is stripped ---
expect(
  "book: trailing period 'Take me to the airport.'",
  parseRiderText("Take me to the airport."),
  { kind: "book", to: "the airport" },
);
expect(
  "book: trailing '!' 'take me to Dubai Mall!'",
  parseRiderText("take me to Dubai Mall!"),
  { kind: "book", to: "Dubai Mall" },
);
expect(
  "book: trailing '. ' + spaces 'go to the beach.  '",
  parseRiderText("go to the beach.  "),
  { kind: "book", to: "the beach" },
);
expect(
  "price: trailing '?' still parses 'How much from A to B?'",
  parseRiderText("How much from A to B?"),
  { kind: "price", from: "A", to: "B" },
);
expect(
  "price: trailing '.' 'how much to the airport.'",
  parseRiderText("how much to the airport."),
  { kind: "price", to: "the airport" },
);

// --- Regression: existing intents still parse ---
expect("status: 'where is my driver'", parseRiderText("where is my driver"), { kind: "status" });
expect("cancel: 'cancel my ride'", parseRiderText("cancel my ride"), { kind: "cancel" });
expect("help: 'hello'", parseRiderText("hello"), { kind: "help" });
expect(
  "price: 'how much from Dubai Mall to DXB'",
  parseRiderText("how much from Dubai Mall to DXB"),
  { kind: "price", from: "Dubai Mall", to: "DXB" },
);
expect(
  "book: 'book a ride to X' (no from)",
  parseRiderText("book a ride to Dubai Mall"),
  { kind: "book", to: "Dubai Mall" },
);
expect("unknown: 'what is the weather'", parseRiderText("what is the weather"), { kind: "unknown" });

// ---------------------------------------------------------------------------
console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
