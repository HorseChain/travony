/**
 * Database-backed integration regression coverage for Syria's operator-managed
 * fare card.
 *
 * Run with: npx tsx server/__tests__/syriaFareCard.run.ts
 *
 * This test creates and removes all of its own data. It intentionally calls
 * the actual HTTP routes (including the partner API guard) so a fallback to a
 * global currency or a client-provided fare cannot slip through unnoticed.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import type { Server } from "node:http";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { registerRoutes } from "../routes";
import { partnerRouter } from "../partnerRoutes";
import { apiKeyMiddleware, generateApiKey } from "../apiKeyMiddleware";
import { calculateOptimalPrice } from "../aiEngine";
import { getQuote } from "../bookingBrain";
import {
  getSyriaFareCard,
  initializeRegions,
  initializeServiceTypes,
  updateSyriaFareCard,
} from "../regionService";
import {
  apiKeys,
  apiRateLimits,
  apiUsageCounters,
  apiUsageEvents,
  regionalFareRateAudits,
  rides,
  sessions,
  users,
} from "@shared/schema";

const pickup = { lat: 36.2021, lng: 37.1343 };
const dropoff = { lat: 36.211, lng: 37.16 };
const activatedRates = {
  baseFare: 23750,
  perKmRate: 4175,
  perMinuteRate: 625,
  minFare: 21750,
};
const clientSuppliedFare = "1.00";

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function getJson(
  baseUrl: string,
  path: string,
  headers?: Record<string, string>,
) {
  const response = await fetch(`${baseUrl}${path}`, { headers });
  const body = await response.json();
  assert.equal(
    response.status,
    200,
    `GET ${path} failed: ${JSON.stringify(body)}`,
  );
  return body;
}

async function run(): Promise<void> {
  let server: Server | undefined;
  let userId: string | undefined;
  let apiKeyId: string | undefined;
  let originalFareCard:
    | Awaited<ReturnType<typeof getSyriaFareCard>>
    | undefined;

  try {
    await initializeRegions();
    await initializeServiceTypes();
    originalFareCard = await getSyriaFareCard();

    userId = randomUUID();
    await db.insert(users).values({
      id: userId,
      email: `syria-fare-card-${userId}@test.travony`,
      name: "Syria fare-card integration test",
      role: "customer",
    });

    const sessionToken = randomBytes(32).toString("hex");
    await db.insert(sessions).values({
      token: sessionToken,
      userId,
      role: "customer",
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    const { fareCard } = await updateSyriaFareCard(activatedRates, userId);
    assert.deepEqual(
      {
        baseFare: fareCard.baseFare,
        perKmRate: fareCard.perKmRate,
        perMinuteRate: fareCard.perMinuteRate,
        minFare: fareCard.minFare,
      },
      activatedRates,
      "activation stores the operator's Syria fare card",
    );

    // Simulate the region initialization performed on an application restart.
    await initializeRegions();
    const afterInitialization = await getSyriaFareCard();
    assert.deepEqual(
      {
        baseFare: afterInitialization.baseFare,
        perKmRate: afterInitialization.perKmRate,
        perMinuteRate: afterInitialization.perMinuteRate,
        minFare: afterInitialization.minFare,
      },
      activatedRates,
      "initialization preserves an activated Syria fare card",
    );

    const quote = await getQuote(pickup, dropoff);
    const sharedEconomyEstimate = quote.estimates.find(
      (estimate) => estimate.type === "economy",
    );
    assert.equal(
      quote.regionCode,
      "SY",
      "shared quote detects Syria from pickup coordinates",
    );
    assert.equal(
      quote.currency,
      "SYP",
      "shared quote keeps the Syrian currency",
    );
    assert.ok(
      sharedEconomyEstimate,
      "shared quote includes the active Syrian economy card",
    );
    assert.equal(
      sharedEconomyEstimate.fare,
      (
        await calculateOptimalPrice(
          pickup.lat,
          pickup.lng,
          dropoff.lat,
          dropoff.lng,
          "economy",
          "SY",
        )
      ).total,
      "shared quote uses the active Syrian economy rates",
    );

    const generatedKey = generateApiKey();
    apiKeyId = randomUUID();
    await db.insert(apiKeys).values({
      id: apiKeyId,
      ownerId: userId,
      name: "Syria fare-card integration test",
      keyPrefix: generatedKey.prefix,
      keyHash: generatedKey.hash,
      scopes: ["pricing:read"],
      planTier: "free",
      isActive: true,
    });

    const app = express();
    app.use(express.json());
    app.use(apiKeyMiddleware);
    server = await registerRoutes(app);
    app.use(partnerRouter);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const query = new URLSearchParams({
      pickupLat: String(pickup.lat),
      pickupLng: String(pickup.lng),
      dropoffLat: String(dropoff.lat),
      dropoffLng: String(dropoff.lng),
      vehicleType: "economy",
    }).toString();

    const firstPartyPrice = await getJson(baseUrl, `/api/ai/price?${query}`);
    assert.equal(
      firstPartyPrice.regionCode,
      "SY",
      "first-party AI price endpoint detects Syria",
    );
    assert.equal(
      firstPartyPrice.currency,
      "SYP",
      "first-party AI price endpoint returns SYP",
    );
    assert.equal(
      firstPartyPrice.baseFare,
      activatedRates.baseFare,
      "first-party AI price endpoint uses the activated card",
    );

    const partnerPrice = await getJson(
      baseUrl,
      `/api/partner/v1/pricing?${query}`,
      {
        "X-API-Key": generatedKey.key,
      },
    );
    assert.equal(
      partnerPrice.regionCode,
      "SY",
      "partner pricing endpoint detects Syria",
    );
    assert.equal(
      partnerPrice.pricing.currency,
      "SYP",
      "partner pricing endpoint returns SYP",
    );
    assert.equal(
      partnerPrice.pricing.baseFare,
      activatedRates.baseFare,
      "partner pricing endpoint uses the activated card",
    );

    const expectedStoredFare = (
      await calculateOptimalPrice(
        pickup.lat,
        pickup.lng,
        dropoff.lat,
        dropoff.lng,
        "economy",
        "SY",
      )
    ).total;
    const bookingResponse = await fetch(`${baseUrl}/api/rides`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${sessionToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        customerId: userId,
        serviceTypeId: "economy",
        pickupAddress: "Aleppo integration pickup",
        pickupLat: pickup.lat,
        pickupLng: pickup.lng,
        dropoffAddress: "Aleppo integration dropoff",
        dropoffLat: dropoff.lat,
        dropoffLng: dropoff.lng,
        estimatedFare: clientSuppliedFare,
        regionCode: "AE",
        currency: "AED",
        paymentMethod: "cash",
      }),
    });
    const bookedRide = await bookingResponse.json();
    assert.equal(
      bookingResponse.status,
      200,
      `Syria booking failed: ${JSON.stringify(bookedRide)}`,
    );
    assert.equal(
      bookedRide.regionCode,
      "SY",
      "booking derives the Syrian region from pickup coordinates",
    );
    assert.equal(
      bookedRide.currency,
      "SYP",
      "booking ignores a client-supplied currency",
    );
    assert.equal(
      Number(bookedRide.estimatedFare),
      expectedStoredFare,
      "booking response uses the server-calculated fare",
    );
    assert.notEqual(
      Number(bookedRide.estimatedFare),
      Number(clientSuppliedFare),
      "booking ignores a client-supplied fare",
    );

    const [storedRide] = await db
      .select({
        estimatedFare: rides.estimatedFare,
        regionCode: rides.regionCode,
        currency: rides.currency,
      })
      .from(rides)
      .where(eq(rides.id, bookedRide.id));
    assert.ok(storedRide, "booking persists a ride");
    assert.equal(
      Number(storedRide.estimatedFare),
      expectedStoredFare,
      "stored ride fare is server-calculated",
    );
    assert.equal(
      storedRide.regionCode,
      "SY",
      "stored ride region is server-derived",
    );
    assert.equal(
      storedRide.currency,
      "SYP",
      "stored ride currency is server-derived",
    );

    console.log(
      "Syria fare-card integration tests passed (initialization, all quote surfaces, and booking persistence).",
    );
  } finally {
    if (server) await closeServer(server);

    if (userId && originalFareCard) {
      await updateSyriaFareCard(
        {
          baseFare: originalFareCard.baseFare,
          perKmRate: originalFareCard.perKmRate,
          perMinuteRate: originalFareCard.perMinuteRate,
          minFare: originalFareCard.minFare,
        },
        userId,
      ).catch((error) =>
        console.error("Failed to restore Syria fare card:", error),
      );
    }

    if (apiKeyId) {
      await db.delete(apiRateLimits).where(eq(apiRateLimits.keyId, apiKeyId));
      await db
        .delete(apiUsageCounters)
        .where(eq(apiUsageCounters.keyId, apiKeyId));
      await db.delete(apiUsageEvents).where(eq(apiUsageEvents.keyId, apiKeyId));
      await db.delete(apiKeys).where(eq(apiKeys.id, apiKeyId));
    }

    if (userId) {
      await db.delete(rides).where(eq(rides.customerId, userId));
      await db.delete(sessions).where(eq(sessions.userId, userId));
      await db
        .delete(regionalFareRateAudits)
        .where(eq(regionalFareRateAudits.changedBy, userId));
      await db.delete(users).where(eq(users.id, userId));
    }
  }
}

run()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
