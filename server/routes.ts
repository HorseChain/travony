import { dispatchableDriverSql, isHeartbeatFresh, recordDriverHeartbeat, cleanupStaleOnlineFlags } from "./driverPresence";
import type { Express } from "express";
import { createServer, type Server } from "node:http";
import { storage } from "./storage";
import { randomBytes, scryptSync, timingSafeEqual } from "crypto";
import { v4 as uuidv4 } from "uuid";
import { findOptimalDrivers, calculateOptimalPrice, getOptimalRideMatch } from "./aiEngine";
import { parseStops, priceRoute, pricingVehicleType } from "./multiStop";
import {
  getHrsBalance,
  getHrsTokenInfo,
  getPlatformHrsBalance,
  sendHrsPayout,
  getPlatformAddress,
  isValidEthAddress,
} from "./hrsToken";
import { 
  initializeBlockchain, 
  recordRideToBlockchain, 
  verifyRideOnChain, 
  generateTransparencyReport, 
  getBlockchainStatus,
  calculateFeeBreakdown,
  generateRideHash,
  createRideReceipt
} from "./blockchain";
import { sendWeeklyFeedbackEmail } from "./email";
import { notifyOnlineDriversOfNewRide, notifyDriverOfNewRide, sendRideCompletionEmails, sendRideStatusEmails } from "./rideNotifications";
import { getSystemHealth } from "./healthService";
import { recordDeletionRequest, deleteAccount, deletionRequestRateLimited } from "./accountDeletion";
import { nowPaymentsService } from "./nowpayments";
import { createRideInvoices, sendRideInvoiceEmails } from "./invoiceService";
import { 
  initializeRegions,
  initializeServiceTypes,
  getRegionByCode, 
  getAllRegions, 
  calculateFare, 
  getSyriaFareCard,
  getSyriaFareRateAudits,
  updateSyriaFareCard,
  InvalidRegionalFareRatesError,
  getPhoneCodesList,
  detectRegionFromPhone,
  detectRegionFromCoordinates
} from "./regionService";
import { 
  createAndResolveDispute, 
  recordTelemetry, 
  getDisputesByRide, 
  getDisputesByUser 
} from "./disputeResolver";
import { 
  getQuickReplies, 
  sendRideMessage, 
  getRideMessages, 
  getSupportedLanguages 
} from "./translationService";
import { sendOtp, sendOtpSms, sendVerifyOtp, checkVerifyOtp, isVerifyConfigured, isTwilioConfigured, isWhatsAppConfigured, isOFACBlocked, sendSmsMessage } from "./twilioService";
import {
  initializeMexicoCityLaunch,
  getCityBySlug,
  getAllCities,
  recordDriverIntake,
  uploadDriverDocument,
  getDriverDocuments,
  reviewDocument,
  getVerificationQueue,
  getTrustProtectionStatus,
  getEducationModules,
  getDriverEducationProgress,
  startEducationModule,
  completeEducationModule,
  generateReferralCode,
  createReferral,
  getCityHealth,
  checkChampionEligibility,
  nominateChampion,
  approveChampion,
  getCityChampions,
  updateCityLaunchStatus,
  updateCityGroupLinks,
  getExpansionCities,
  getCityConfig,
} from "./cityOnboardingService";
import * as cityTestService from "./cityTestService";
import { matchDriverLeadByPhone } from "./driverLeadsRoutes";
import * as adminDashboard from "./adminDashboard";
import * as pmgthService from "./pmgthService";
import * as pmgthPayment from "./pmgthPaymentService";
import * as guaranteeService from "./guaranteeService";
import * as accountabilityService from "./accountabilityService";
import * as rematchService from "./rematchService";
import * as incentivePolicy from "./incentivePolicy";
import * as walletService from "./walletService";
import { generateCarAgentSummary } from "./carAgent";
import {
  accrueLadderForRide,
  getLadderStatus,
  changeTarget,
  claimGoal,
  listDealerClaims,
  fulfillClaim,
  getLadderLiability,
  updateLadderSettings,
  getLadderSettings,
} from "./carLadder";
import { getHubsNearLocation } from "./openClawService";
import {
  isThreeWheeler,
  joinOrCreatePool,
  getPoolStatus,
  extendPoolWindow,
  convertToSolo,
  reconcilePoolOnCancel,
  buildSharedGroupCards,
  acceptGroup,
  riderShare,
  BASE_SHARE_DISCOUNT,
} from "./sharedRideService";
import { sharedRideGroups } from "@shared/schema";
import * as intentEngine from "./intentEngine";
import * as cityBrain from "./cityBrain";
import * as antiGamingService from "./antiGamingService";
import { verifyVehicleImage, verifyMultipleVehicleImages, getVehicleCategoryInfo } from "./vehicleVerification";
import * as truthEngine from "./truthEngine";
import * as truthScoring from "./truthScoring";
import * as truthAggregation from "./truthAggregation";
import * as truthRecommendation from "./truthRecommendation";
import * as truthFraud from "./truthFraud";
import * as ghostRideService from "./ghostRideService";
import { openClawRouter } from "./hubRoutes";
import { coffeeRouter } from "./coffeeRoutes";
import { assistantRouter } from "./assistantRoutes";
import { conversationsRouter } from "./assistantConversations";
import { guestAssistantRouter } from "./assistantGuest";
import { scheduledArrivalsRouter, startScheduledArrivalsEngine } from "./scheduledArrivals";
import { momentRouter } from "./momentPlanner";
import { nameYourFareRouter, computeNamedFareBounds, clampToBounds, closeOpenBidsForRide, isOfferExpired, OFFER_WINDOW_MS } from "./nameYourFare";
import { recordRideEvent } from "./rideEventService";
import { fleetDashboardRouter } from "./fleetDashboardRoutes";
import { evRouter } from "./evRoutes";
import { initializeHubs, initializeEvHubs, initializeMosqueHubs } from "./hubSeeder";
import { prayerRidesRouter, startPrayerRidesEngine, getDriverPrayerPauseState, getMosqueHubZones, isMosqueDestination, rideDistanceKm, LONG_TRIP_KM } from "./prayerRides";
import type { Ride } from "@shared/schema";
import { rides, payments, drivers, truthRides, truthScores, truthConsent, truthProviders, ghostRides, ghostMessages, offlineSyncQueue, evDemandSignals, hubs, prayerRideDispatches, emergencyContacts } from "@shared/schema";
import { networkStatsRouter } from "./networkStats";
import { socialRouter } from "./socialRoutes";
import { matchRouter, startMatchAgent } from "./matchAgent";
import { rewardsRouter, qualifyReferralsForRide } from "./rewardsRoutes";
import { hrsRouter, awardRideCompletion } from "./hrsEconomy";
import { agoraRouter, startAgoraViewerLoop, endStreamsForRide } from "./agoraStreaming";
import { rideSafetyRouter, scheduleSafetyReport, startSafetyReportReconciler } from "./rideSafety";
import { streamHighlightsRouter } from "./streamHighlights";
import { tgStreamRouter } from "./telegramStreaming";
import { googleAuthRouter } from "./googleAuth";
import { discoveryRouter, initDiscovery, logRouteActivity } from "./discoveryRoutes";
import { carPersonaRouter } from "./carPersonaRoutes";
import { streamShareRouter } from "./streamShareRoutes";
import { streamAdRouter } from "./streamAdRoutes";
import { agentRouter } from "./agentRoutes";
import { goLiveRequestRouter } from "./goLiveRequestRoutes";
import { rideLedgerRouter } from "./rideLedger";
import { settleRide, startSettlementEngine } from "./settlement";
import { pqcLedgerRouter } from "./pqcLedger";
import { ledgerAnchorRouter, startLedgerAnchor } from "./ledgerAnchor";
import { initPqc } from "./pqcSigner";
import { serverFeatureEnabled, cryptoEnabled } from "./featureFlags";
import { notificationRouter } from "./notificationRoutes";
import { startAutopilotEngine } from "./autopilot";
import { demandForecastRouter, startDemandForecastEngine } from "./demandForecast";
import { funnelRouter, logFunnelEvent, logRideCompletedEvent } from "./funnelEvents";
import { tvRouter, startTvDirector, redeemTvCreditsForRide } from "./travonyTv";
import { db } from "./db";
import { eq, and, gte, desc, count, like, sql } from "drizzle-orm";

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  const newHash = scryptSync(password, salt, 64).toString("hex");
  // Use timing-safe comparison to prevent timing attacks
  const hashBuffer = Buffer.from(hash, "hex");
  const newHashBuffer = Buffer.from(newHash, "hex");
  if (hashBuffer.length !== newHashBuffer.length) return false;
  return timingSafeEqual(hashBuffer, newHashBuffer);
}

function getDeclineMessage(declineCode: string): string {
  const declineMessages: Record<string, string> = {
    "insufficient_funds": "Your card has insufficient funds. Please use another payment method.",
    "lost_card": "This card has been reported lost. Please use another card.",
    "stolen_card": "This card has been reported stolen. Please use another card.",
    "expired_card": "Your card has expired. Please update your card details.",
    "incorrect_cvc": "The security code (CVC) is incorrect. Please try again.",
    "processing_error": "Payment processing error. Please try again.",
    "incorrect_number": "The card number is incorrect. Please check and try again.",
    "card_velocity_exceeded": "You've exceeded the daily transaction limit on your card.",
    "do_not_honor": "Your bank declined the transaction. Please contact your bank.",
    "generic_decline": "Your card was declined. Please try another payment method.",
    "fraudulent": "This transaction was flagged as suspicious. Please contact your bank.",
    "card_not_supported": "This card type is not supported. Please use a different card.",
    "currency_not_supported": "Your card does not support this currency.",
    "duplicate_transaction": "This looks like a duplicate transaction. Please wait a moment.",
    "try_again_later": "Temporary error. Please try again in a few minutes.",
  };
  return declineMessages[declineCode] || `Payment declined (${declineCode}). Please try another method.`;
}

async function createSession(userId: string, role: string): Promise<string> {
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30 days
  await storage.createSession(token, userId, role, expiresAt);
  return token;
}

async function validateSession(token: string): Promise<{ userId: string; role: string } | null> {
  const session = await storage.getSession(token);
  if (!session) return null;
  if (new Date() > session.expiresAt) {
    await storage.deleteSession(token);
    return null;
  }
  return { userId: session.userId, role: session.role };
}

// Auth middleware
async function requireAuth(req: any, res: any, next: any) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ message: "Authentication required" });
  }
  const token = authHeader.slice(7);
  const session = await validateSession(token);
  if (!session) {
    return res.status(401).json({ message: "Invalid or expired token" });
  }
  req.userId = session.userId;
  req.userRole = session.role;
  next();
}

function requireRole(...roles: string[]) {
  return (req: any, res: any, next: any) => {
    if (!roles.includes(req.userRole)) {
      return res.status(403).json({ message: "Access denied" });
    }
    next();
  };
}

async function requireAdmin(req: any, res: any, next: any) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ message: "Authentication required" });
  }
  const token = authHeader.slice(7);
  const session = await validateSession(token);
  if (!session) {
    return res.status(401).json({ message: "Invalid or expired token" });
  }
  if (session.role !== "admin") {
    return res.status(403).json({ message: "Admin access required" });
  }
  req.userId = session.userId;
  req.userRole = session.role;
  next();
}

// Guard for /api/debug/* operational endpoints. These can read driver data and
// approve/assign drivers, so they must never be publicly callable. Requires the
// ADMIN_DEBUG_TOKEN secret to be presented via the x-admin-token header.
function requireDebugToken(req: any, res: any, next: any) {
  // ADMIN_DEBUG_TOKEN preferred; falls back to ADMIN_PASSWORD (which IS set in
  // production) so operational approvals work on the deployed server too.
  const expected = process.env.ADMIN_DEBUG_TOKEN || process.env.ADMIN_PASSWORD;
  if (!expected || req.get("x-admin-token") !== expected) {
    return res.status(403).json({ message: "Forbidden" });
  }
  next();
}

// Vehicle verification has a narrowly scoped operational recovery path. It
// remains available to normal admin sessions, while the x-admin-token fallback
// can be used when the seeded admin account password has fallen out of sync
// with the current operational secret. The verifier must still be recorded as
// the real seeded admin to satisfy vehicles.admin_verified_by's foreign key.
async function requireVehicleVerificationAdmin(req: any, res: any, next: any) {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) {
    const session = await validateSession(authHeader.slice(7));
    if (!session) {
      return res.status(401).json({ message: "Invalid or expired token" });
    }
    if (session.role !== "admin") {
      return res.status(403).json({ message: "Admin access required" });
    }
    req.userId = session.userId;
    req.userRole = session.role;
    return next();
  }

  const expected = process.env.ADMIN_DEBUG_TOKEN || process.env.ADMIN_PASSWORD;
  if (!expected || req.get("x-admin-token") !== expected) {
    return res.status(401).json({ message: "Authentication required" });
  }

  const operationalAdmin = await storage.getUserByEmail("admin@travony.com");
  if (!operationalAdmin || operationalAdmin.role !== "admin") {
    return res.status(503).json({ message: "Operational admin account is unavailable" });
  }

  req.userId = operationalAdmin.id;
  req.userRole = operationalAdmin.role;
  return next();
}

export async function registerRoutes(app: Express): Promise<Server> {
  // System wiring health check — powers the internal /admin/health page.
  app.get("/api/admin/health", requireAdmin, async (_req: any, res: any) => {
    try {
      const health = await getSystemHealth();
      res.json(health);
    } catch (error: any) {
      res.status(500).json({ message: error?.message || "Health check failed" });
    }
  });

  app.post("/api/account/delete-request", async (req, res) => {
    try {
      const { email, phone, userType, reason } = req.body;
      if (!email || !phone) {
        return res.status(400).json({ error: "Email and phone are required" });
      }
      if (deletionRequestRateLimited(req.ip || req.socket?.remoteAddress || "")) {
        return res.status(429).json({ error: "Too many requests. Please try again later." });
      }
      await recordDeletionRequest({ email, phone, userType, reason, source: "web" });
      console.log(`[ACCOUNT-DELETE] Web deletion request recorded for ${String(email).slice(0, 100)}`);
      res.json({ success: true, message: "Your account deletion request has been received. We will process it within 30 days." });
    } catch (error: any) {
      console.error("[ACCOUNT-DELETE] Failed to record web deletion request:", error?.message);
      res.status(500).json({ error: "Failed to process deletion request" });
    }
  });

  // In-app account deletion (Google Play User Data policy). Immediately
  // anonymizes the account, revokes all sessions, and records an audit entry.
  app.post("/api/account/delete", requireAuth, async (req: any, res) => {
    try {
      const result = await deleteAccount(req.userId);
      if (!result.ok) {
        return res.status(result.code).json({ message: result.message });
      }
      res.json({ success: true, message: "Your account has been deleted." });
    } catch (error: any) {
      console.error("[ACCOUNT-DELETE] In-app deletion failed:", error?.message);
      res.status(500).json({ message: "Failed to delete account. Please try again or contact support." });
    }
  });

  app.post("/api/client-error", async (req, res) => {
    try {
      const { message, stack, componentStack, screen, action, appVersion, buildNumber, platform } = req.body || {};
      console.error(
        `[CLIENT-ERROR] platform=${platform || "?"} v=${appVersion || "?"} build=${buildNumber || "?"} screen=${screen || "?"} action=${action || "?"} :: ${String(message || "no message").slice(0, 500)}`
      );
      if (componentStack) {
        console.error(`[CLIENT-ERROR] componentStack: ${String(componentStack).slice(0, 1200)}`);
      }
      if (stack) {
        console.error(`[CLIENT-ERROR] stack: ${String(stack).slice(0, 1200)}`);
      }
      res.json({ ok: true });
    } catch {
      res.json({ ok: true });
    }
  });

  app.post("/api/auth/register", async (req, res) => {
    try {
      const { email, password, name, phone, role } = req.body;
      
      if (!email || !password || !name) {
        return res.status(400).json({ message: "Email, password, and name are required" });
      }

      const existing = await storage.getUserByEmail(email);
      if (existing) {
        return res.status(400).json({ message: "Email already registered" });
      }

      // Accept "driver" or "customer" from the client; default to "customer".
      const assignedRole: "customer" | "driver" = role === "driver" ? "driver" : "customer";

      const user = await storage.createUser({
        id: uuidv4(),
        email,
        password: hashPassword(password),
        name,
        phone: phone || null,
        role: assignedRole,
      });

      // Close the loop: if this phone was a driver lead, mark it joined.
      if (phone) matchDriverLeadByPhone(phone, user.id).catch(() => {});

      const token = await createSession(user.id, user.role);

      res.json({
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          phone: user.phone,
          role: user.role,
        },
        token,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message || "Registration failed" });
    }
  });

  app.post("/api/auth/login", async (req, res) => {
    try {
      const { email, password } = req.body;

      if (!email || !password) {
        return res.status(400).json({ message: "Email and password are required" });
      }

      const user = await storage.getUserByEmail(email);
      if (!user || !user.password) {
        return res.status(401).json({ message: "Invalid credentials" });
      }

      if (!verifyPassword(password, user.password)) {
        return res.status(401).json({ message: "Invalid credentials" });
      }

      const token = await createSession(user.id, user.role);

      res.json({
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          phone: user.phone,
          role: user.role,
        },
        token,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message || "Login failed" });
    }
  });

  app.get("/api/auth/me", requireAuth, async (req: any, res) => {
    try {
      const user = await storage.getUser(req.userId);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      res.json({
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          phone: user.phone,
          role: user.role,
        },
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message || "Failed to get user" });
    }
  });

  app.post("/api/auth/guest", async (_req, res) => {
    try {
      const guestId = uuidv4();
      const guestEmail = `guest_${guestId.slice(0, 8)}@travony.local`;

      const user = await storage.createUser({
        id: guestId,
        email: guestEmail,
        name: "Guest User",
        role: "customer",
      });

      const token = await createSession(user.id, user.role);

      res.json({
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
        },
        token,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message || "Guest login failed" });
    }
  });

  // Phone-based OTP authentication (Yango-style quick signup)
  const otpStore = new Map<string, { otp: string; expiresAt: Date; attempts: number }>();
  const pendingRegistrations = new Map<string, { phone: string; expiresAt: Date }>();

  app.post("/api/auth/send-otp", async (req, res) => {
    try {
      const { phone } = req.body;
      
      if (!phone || phone.length < 10) {
        return res.status(400).json({ message: "Valid phone number is required" });
      }

      // Pre-check: OFAC-sanctioned countries (Syria, Iran, Cuba, DPRK, Crimea).
      // Twilio often ACCEPTS these messages without throwing an error but never
      // delivers them. Detect by prefix here so users get an honest message
      // instead of waiting for an SMS that will never arrive.
      if (isOFACBlocked(phone)) {
        const otp = Math.floor(100000 + Math.random() * 900000).toString();
        const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
        otpStore.set(phone, { otp, expiresAt, attempts: 0 });
        console.warn(`⚠️  OFAC-blocked number ${phone}. OTP stored for manual retrieval.`);
        console.warn(`🔑  OTP for ${phone}: ${otp} (valid 5 min)`);
        return res.json({
          success: true,
          deliveryFailed: true,
          message:
            "SMS is not available in your region. Your code has been saved — please contact support@travony.app or message @TravonySupport on Telegram with your phone number to receive it.",
          channel: "unavailable",
        });
      }

      // Track geo-blocking across BOTH channels (Verify + direct SMS) so a
      // Verify geo-rejection isn't lost when the SMS fallback fails generically.
      let verifyGeoBlocked = false;

      // Try Twilio Verify first (works globally, best for production)
      if (isVerifyConfigured()) {
        console.log(`Using Twilio Verify for ${phone}`);
        const verifyResult = await sendVerifyOtp(phone);
        
        if (verifyResult.success) {
          // Store a flag that this phone is using Verify (for verification step)
          otpStore.set(phone, { otp: 'VERIFY', expiresAt: new Date(Date.now() + 10 * 60 * 1000), attempts: 0 });
          
          return res.json({ 
            success: true, 
            message: "Verification code sent via SMS",
            channel: 'verify'
          });
        }
        verifyGeoBlocked = verifyResult.geoBlocked === true;
        console.log(`Verify failed for ${phone}${verifyGeoBlocked ? " (geo-blocked)" : ""}, falling back to direct SMS`);
      }

      // Fallback: Generate our own OTP and send via SMS
      const otp = Math.floor(100000 + Math.random() * 900000).toString();
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
      otpStore.set(phone, { otp, expiresAt, attempts: 0 });

      const otpResult = await sendOtp(phone, otp, false); // SMS only, no WhatsApp sandbox
      
      if (!otpResult.success) {
        // OTP stored for admin retrieval regardless of delivery outcome
        console.warn(`⚠️  SMS delivery failed for ${phone}. OTP stored for manual retrieval.`);
        console.warn(`🔑  OTP for ${phone}: ${otp} (valid 5 min)`);
        const isGeoBlocked = otpResult.geoBlocked === true || verifyGeoBlocked;
        return res.json({
          success: true,
          deliveryFailed: isGeoBlocked,
          message: isGeoBlocked
            ? "SMS is not available in your region. Your code has been saved — please contact support@travony.app or message @TravonySupport on Telegram with your phone number to receive it."
            : "Verification code sent via SMS",
          channel: isGeoBlocked ? 'unavailable' : 'sms',
        });
      }

      console.log(`OTP sent successfully to ${phone} via ${otpResult.channel}`);

      res.json({ 
        success: true, 
        message: "Verification code sent via SMS",
        channel: otpResult.channel
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message || "Failed to send OTP" });
    }
  });

  // Admin endpoint to retrieve pending OTP when SMS is unavailable
  app.get("/api/admin/otp/:phone", async (req, res) => {
    const adminPassword = req.headers['x-admin-password'];
    if (adminPassword !== process.env.ADMIN_PASSWORD) {
      return res.status(401).json({ message: "Unauthorized" });
    }
    const phone = decodeURIComponent(req.params.phone);
    const stored = otpStore.get(phone);
    if (!stored || stored.otp === 'VERIFY') {
      return res.status(404).json({ message: "No pending OTP for this number" });
    }
    if (new Date() > stored.expiresAt) {
      return res.status(410).json({ message: "OTP expired" });
    }
    const secondsLeft = Math.round((stored.expiresAt.getTime() - Date.now()) / 1000);
    return res.json({ otp: stored.otp, phone, expiresInSeconds: secondsLeft });
  });

  app.post("/api/auth/verify-otp", async (req, res) => {
    try {
      const { phone, otp } = req.body;
      
      if (!phone || !otp) {
        return res.status(400).json({ message: "Phone and OTP are required" });
      }



      // Verify OTP from store
      const storedOtp = otpStore.get(phone);
      
      if (!storedOtp) {
        return res.status(400).json({ message: "No verification code found. Please request a new one." });
      }

      if (new Date() > storedOtp.expiresAt) {
        otpStore.delete(phone);
        return res.status(400).json({ message: "Verification code expired. Please request a new one." });
      }

      storedOtp.attempts += 1;
      if (storedOtp.attempts > 5) {
        otpStore.delete(phone);
        return res.status(429).json({ message: "Too many attempts. Please request a new code." });
      }

      // Check if using Twilio Verify or local OTP
      if (storedOtp.otp === 'VERIFY') {
        // Use Twilio Verify API to check
        const verifyResult = await checkVerifyOtp(phone, otp);
        if (!verifyResult.success) {
          return res.status(400).json({ message: verifyResult.error || "Invalid verification code" });
        }
      } else if (storedOtp.otp !== otp) {
        return res.status(400).json({ message: "Invalid verification code" });
      }

      // OTP verified - clean up
      otpStore.delete(phone);

      // Check if user exists with this phone. Matches every stored spelling
      // (+971…, 971…, spaced) so a rider who booked as a guest on the web, WhatsApp
      // or Telegram signs in to the SAME account and sees the same rides/receipts.
      const { findUserByPhone } = await import("./bookingBrain");
      const existingUser = await findUserByPhone(phone);
      
      if (existingUser) {
        // Existing user - create session and log them in
        const token = await createSession(existingUser.id, existingUser.role);
        
        res.json({
          success: true,
          isNewUser: false,
          user: {
            id: existingUser.id,
            email: existingUser.email || "",
            name: existingUser.name || "User",
            phone: existingUser.phone,
            role: existingUser.role,
          },
          token,
        });
      } else {
        // New user - create pending registration
        const sessionToken = randomBytes(32).toString("hex");
        pendingRegistrations.set(sessionToken, {
          phone,
          expiresAt: new Date(Date.now() + 15 * 60 * 1000), // 15 minutes
        });

        res.json({
          success: true,
          isNewUser: true,
          sessionToken,
        });
      }
    } catch (error: any) {
      res.status(500).json({ message: error.message || "OTP verification failed" });
    }
  });

  app.post("/api/auth/complete-registration", async (req, res) => {
    try {
      const { sessionToken, name, role } = req.body;
      
      if (!sessionToken) {
        return res.status(400).json({ message: "Session token is required" });
      }
      // Zero-onboarding riders: no name, no profile step — the account
      // materializes from the verified phone. A name can be set later.
      const resolvedName = typeof name === "string" && name.trim() ? name.trim() : "Travony rider";

      const pending = pendingRegistrations.get(sessionToken);
      
      if (!pending) {
        return res.status(400).json({ message: "Invalid or expired session. Please start over." });
      }

      if (new Date() > pending.expiresAt) {
        pendingRegistrations.delete(sessionToken);
        return res.status(400).json({ message: "Session expired. Please start over." });
      }

      // Validate role (only allow customer or driver)
      const validRole = role === "driver" ? "driver" : "customer";

      // Create the user
      const userId = uuidv4();
      const email = `phone_${pending.phone.replace(/\+/g, "").replace(/ /g, "")}@travony.local`;

      const user = await storage.createUser({
        id: userId,
        email,
        name: resolvedName,
        phone: pending.phone,
        role: validRole,
      });

      // Close the loop: if this phone was a driver lead, mark it joined.
      matchDriverLeadByPhone(pending.phone, userId).catch(() => {});

      // Clean up pending registration but keep session token for biometric step
      // Include userId and userRole in the stored object for finalize step
      pendingRegistrations.set(sessionToken, {
        ...pending,
        expiresAt: new Date(Date.now() + 5 * 60 * 1000), // Extend for biometric setup
      } as any);

      const token = await createSession(user.id, user.role);

      res.json({
        success: true,
        user: {
          id: user.id,
          email: user.email || "",
          name: user.name || "User",
          phone: user.phone,
          role: user.role,
        },
        token,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message || "Registration failed" });
    }
  });

  app.post("/api/auth/finalize", async (req, res) => {
    try {
      const { sessionToken } = req.body;
      
      if (!sessionToken) {
        return res.status(400).json({ message: "Session token is required" });
      }

      const pending = pendingRegistrations.get(sessionToken);
      
      if (!pending) {
        return res.status(400).json({ message: "Invalid session" });
      }

      const pendingWithUser = pending as any;
      
      if (!pendingWithUser.userId) {
        return res.status(400).json({ message: "User not found in session" });
      }

      // Get user and create session
      const user = await storage.getUser(pendingWithUser.userId);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const token = await createSession(user.id, user.role);
      
      // Clean up pending registration
      pendingRegistrations.delete(sessionToken);

      res.json({
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          phone: user.phone,
          role: user.role,
        },
        token,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message || "Finalization failed" });
    }
  });

  // Protected route - users can only access their own data
  app.get("/api/users/:id", requireAuth, async (req: any, res) => {
    try {
      // Users can only access their own profile unless admin
      if (req.params.id !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      const user = await storage.getUser(req.params.id);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      res.json({
        id: user.id,
        email: user.email,
        name: user.name,
        phone: user.phone,
        avatar: user.avatar,
        role: user.role,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Allowed fields users can update on their own profile
  const ALLOWED_USER_UPDATES = ["name", "phone", "avatar", "bio"];
  
  app.patch("/api/users/:id", requireAuth, async (req: any, res) => {
    try {
      // Users can only update their own profile
      if (req.params.id !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      
      // Filter allowed fields only (prevent role/wallet manipulation)
      const updates: Record<string, any> = {};
      for (const key of ALLOWED_USER_UPDATES) {
        if (req.body[key] !== undefined) {
          updates[key] = req.body[key];
        }
      }

      // Bio is a short public profile line — keep it plain text and short.
      if (updates.bio !== undefined) {
        if (typeof updates.bio !== "string") {
          return res.status(400).json({ message: "Bio must be text" });
        }
        updates.bio = updates.bio.replace(/\s+/g, " ").trim().slice(0, 80);
      }
      
      // Admins can update role
      if (req.userRole === "admin" && req.body.role) {
        updates.role = req.body.role;
      }
      
      const user = await storage.updateUser(req.params.id, updates);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      res.json({
        id: user.id,
        email: user.email,
        name: user.name,
        phone: user.phone,
        avatar: user.avatar,
        bio: user.bio,
        role: user.role,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Smart Rider Destination Suggestions — returns the rider's likely
  // destinations right now, ranked by frequency + recency + time/day context,
  // merged with saved Home/Work. Derived entirely from existing ride history.
  // MUST be registered before "/api/rides/:id" so it isn't captured by :id.
  app.get("/api/rides/destination-suggestions", requireAuth, async (req: any, res) => {
    try {
      const parseIntParam = (v: any, fallback: number) => {
        const n = parseInt(String(v), 10);
        return Number.isFinite(n) ? n : fallback;
      };
      const serverNow = new Date();
      let hour = parseIntParam(req.query.hour, serverNow.getHours());
      let dow = parseIntParam(req.query.dow, serverNow.getDay());
      const tzOffset = parseIntParam(req.query.tzOffset, -serverNow.getTimezoneOffset());
      hour = Math.max(0, Math.min(23, hour));
      dow = Math.max(0, Math.min(6, dow));

      const result = await intentEngine.getRiderDestinationSuggestions(
        req.userId,
        hour,
        dow,
        tzOffset
      );
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ message: error.message || "Failed to load suggestions" });
    }
  });

  app.get("/api/rides/:id", async (req, res) => {
    try {
      const ride = await storage.getRide(req.params.id);
      if (!ride) {
        return res.status(404).json({ message: "Ride not found" });
      }
      // Corridor / arrival-deadline terms and the payout locked at booking.
      const { driverRideTerms } = await import("./corridors");
      res.json({ ...ride, ...driverRideTerms(ride) });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/rides", async (req, res) => {
    try {
      const { customerId, driverId } = req.query;
      // Auto-close abandoned rides so a rider is never permanently shown as
      // "on a ride" (which blocks new bookings) by leftover stale records.
      await storage.expireStaleRides().catch(() => {});
      let rides: Ride[] = [];
      if (customerId) {
        rides = await storage.getRidesByCustomer(customerId as string);
      } else if (driverId) {
        rides = await storage.getRidesByDriver(driverId as string);
      }
      res.json(rides);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/rides", requireAuth, async (req: any, res) => {
    try {
      // Log the incoming ride request for debugging
      console.log("POST /api/rides - serviceTypeId:", req.body.serviceTypeId, "body:", JSON.stringify(req.body).substring(0, 500));
      
      // Users can only create rides for themselves
      if (req.body.customerId && req.body.customerId !== req.userId) {
        return res.status(403).json({ message: "Cannot create ride for another user" });
      }
      logFunnelEvent({ userId: req.userId, role: "rider", eventName: "ride_booking_started", metadata: { channel: "app" } }).catch(() => {});
      
      // Payment validation - ensure rider can pay for the ride
      const customerId = req.body.customerId || req.userId;
      const riderUser = await storage.getUser(customerId);
      if (!riderUser) {
        return res.status(404).json({ 
          code: "USER_NOT_FOUND",
          message: "User account not found" 
        });
      }

      // Idempotency window: a voice "yes" and a card Confirm tap can race and
      // POST the same quote twice. If this customer already has an active ride
      // to the same dropoff created seconds ago, return THAT ride instead of
      // creating a duplicate — both clients converge on the same rideId.
      const DUP_WINDOW_MS = 15_000;
      const DUP_ACTIVE = ["pending", "accepted", "arriving", "in_progress", "started"];
      const recentRides = await storage.getRidesByCustomer(customerId);
      const dup = recentRides.find(
        (r) =>
          DUP_ACTIVE.includes(r.status) &&
          r.createdAt &&
          Date.now() - new Date(r.createdAt).getTime() < DUP_WINDOW_MS &&
          (r.dropoffAddress || "") === (req.body.dropoffAddress || ""),
      );
      if (dup) {
        console.log(`POST /api/rides - duplicate booking within ${DUP_WINDOW_MS}ms, returning existing ride ${dup.id}`);
        return res.status(200).json(dup);
      }

      const paymentMethod = req.body.paymentMethod;
      
      // LIVE MODE: Require valid payment method (no free rides)
      if (!paymentMethod) {
        return res.status(400).json({
          code: "PAYMENT_METHOD_REQUIRED",
          message: "Please select a payment method before booking.",
        });
      }
      
      if ((paymentMethod === "usdt" || paymentMethod === "hrs") && !cryptoEnabled()) {
        return res.status(400).json({
          code: "CRYPTO_DISABLED",
          message: "Crypto payments are not available. Please pay with cash or your wallet.",
        });
      }

      if (paymentMethod === "wallet") {
        // Balance is checked below after the final server-authoritative fare
        // has been calculated (including regional pricing, pooling, or a
        // named-fare clamp). Never compare against a client-supplied amount.
      } else if (paymentMethod === "usdt") {
        console.log("USDT payment selected - will be processed via NOWPayments at ride end");
      } else if (paymentMethod === "hrs") {
        console.log("HRS payment selected - HorseChain token, trust-first settlement at ride end");
      } else if (paymentMethod === "cash") {
        console.log("Cash payment selected - rider will pay driver directly");
      } else {
        return res.status(400).json({
          code: "INVALID_PAYMENT_METHOD",
          message: cryptoEnabled()
            ? "Invalid payment method. Please use wallet, USDT, HRS, or cash."
            : "Invalid payment method. Please use wallet or cash.",
        });
      }
      
      // Capture the rider's original vehicle choice BEFORE it is normalized to a
      // standard st-* service type. Pooling needs the real three-wheeler type
      // (cng/rickshaw/tuktuk/moto) to keep tuktuks pooling only with tuktuks.
      const originalServiceType = req.body.serviceTypeId;

      // Validate and normalize serviceTypeId
      if (req.body.serviceTypeId) {
        const validServiceTypes = ["st-economy", "st-comfort", "st-premium", "st-xl"];
        const regionalVehicleTypes = ["cng", "rickshaw", "tuktuk", "moto", "economy", "comfort", "premium", "xl", "minibus", "safe_driver"];
        const serviceTypeMap: Record<string, string> = {
          "economy": "st-economy",
          "comfort": "st-comfort", 
          "premium": "st-premium",
          "xl": "st-xl",
          "cng": "st-economy",
          "rickshaw": "st-economy",
          "tuktuk": "st-economy",
          "moto": "st-economy",
          "minibus": "st-xl",
          // Safe Driver (driver drives the rider's own car) settles under the
          // economy service-type FK; the ride itself carries isSafeDriver.
          "safe_driver": "st-economy"
        };
        
        // If it's already a valid st- format, use it directly
        if (validServiceTypes.includes(req.body.serviceTypeId)) {
          console.log("Valid serviceTypeId:", req.body.serviceTypeId);
        } else if (serviceTypeMap[req.body.serviceTypeId]) {
          // Map regional vehicle types to standard service types
          req.body.serviceTypeId = serviceTypeMap[req.body.serviceTypeId];
          console.log("Mapped serviceTypeId to:", req.body.serviceTypeId);
        } else if (regionalVehicleTypes.includes(req.body.serviceTypeId)) {
          // Default mapping for unknown regional types
          req.body.serviceTypeId = "st-economy";
          console.log("Defaulted regional serviceTypeId to:", req.body.serviceTypeId);
        } else {
          console.error("Invalid serviceTypeId:", req.body.serviceTypeId);
          return res.status(400).json({ message: `Invalid service type: ${req.body.serviceTypeId}` });
        }
      }
      
      const rideId = uuidv4();
      // customerId already declared above for payment validation
      const estimatedFare = parseFloat(req.body.estimatedFare || "0");
      // Region-aware fee so the persisted platformFee/driverEarnings + blockchain
      // hash reflect the market's real cut (e.g. 5% for budget markets like BD).
      // The backend is AUTHORITATIVE: region/currency are derived from pickup
      // coordinates server-side, NOT trusted from the client, so a rider cannot
      // spoof regionCode="BD" to obtain the cheaper 5% fee on a non-BD ride.
      const pLat = parseFloat(req.body.pickupLat);
      const pLng = parseFloat(req.body.pickupLng);
      // Never trust a client-supplied region. If coordinates are missing/invalid
      // we fall back to the platform default ("AE", full 10% fee) rather than the
      // client's regionCode, so the cheaper budget fee can't be spoofed.
      const createRegionCode = Number.isFinite(pLat) && Number.isFinite(pLng)
        ? detectRegionFromCoordinates(pLat, pLng)
        : "AE";
      const createRegion = await getRegionByCode(createRegionCode).catch(() => null);
      const createFeePercent = createRegion ? createRegion.platformFeePercent : 10;
      // Persist the server-derived region + its currency, overriding client input.
      req.body.regionCode = createRegionCode;
      req.body.currency = createRegion?.currency || req.body.currency || "AED";

      // Syria's rate card is operator-managed and can change between the
      // client preview and the rider pressing Book. Recompute the normal fare
      // from pickup/dropoff coordinates immediately before persisting it, then
      // freeze that calculated amount on the new ride. Existing rides are
      // never touched by later card activations.
      const dLat = parseFloat(req.body.dropoffLat);
      const dLng = parseFloat(req.body.dropoffLng);
      if (createRegionCode === "SY") {
        if (![pLat, pLng, dLat, dLng].every(Number.isFinite)) {
          return res.status(400).json({ message: "Valid pickup and drop-off coordinates are required for Syria pricing" });
        }
        const regionalVehicleType =
          originalServiceType === "st-economy" ? "economy" :
          originalServiceType === "st-comfort" ? "comfort" :
          originalServiceType === "st-premium" ? "premium" :
          originalServiceType === "st-xl" ? "minibus" :
          originalServiceType || "economy";
        const pricing = await calculateOptimalPrice(
          pLat,
          pLng,
          dLat,
          dLng,
          regionalVehicleType,
          createRegionCode,
        );
        req.body.estimatedFare = pricing.total.toFixed(2);
      }

      // Multi-stop: extra stops between pickup and the final drop-off. They are
      // validated here and the whole route is re-priced on the server, so the
      // client's estimatedFare is never trusted for a multi-stop ride.
      const extraStops = parseStops(req.body.stops);
      req.body.stops = null;
      if (extraStops.length > 0) {
        if (![pLat, pLng, dLat, dLng].every(Number.isFinite)) {
          return res.status(400).json({ message: "Valid pickup and drop-off coordinates are required for a ride with stops." });
        }
        const routePrice = await priceRoute(
          [
            { address: String(req.body.pickupAddress || "Pickup"), lat: pLat, lng: pLng },
            ...extraStops,
            { address: String(req.body.dropoffAddress || "Drop-off"), lat: dLat, lng: dLng },
          ],
          pricingVehicleType(originalServiceType),
          createRegionCode,
        );
        req.body.estimatedFare = routePrice.fare.toFixed(2);
        req.body.distance = routePrice.distanceKm.toFixed(2);
        req.body.duration = routePrice.durationMin;
        req.body.stops = JSON.stringify(extraStops);
      }

      // Safe Driver (Gulf): a vetted driver drives the RIDER'S OWN car. This is
      // strictly region-gated — the SERVER-derived region config must actually
      // offer an active safe_driver type, so a client can't request it in a
      // market where it's switched off. The flag is derived from the rider's
      // service-type choice, never trusted from the request body.
      const isSafeDriverRide = originalServiceType === "safe_driver";
      if (isSafeDriverRide) {
        const sdAvailable = createRegion?.vehicleTypes?.some((v: any) => v.type === "safe_driver");
        if (!sdAvailable) {
          return res.status(400).json({
            code: "SAFE_DRIVER_NOT_AVAILABLE",
            message: "Safe Driver is not available in your area yet.",
          });
        }
      }
      req.body.isSafeDriver = isSafeDriverRide;

      // Talk-to-the-car targeted dispatch: the rider asked a SPECIFIC driver's
      // car (via car chat). Validate server-side — never trust the raw body:
      // the target must be an approved, online driver. Invalid targets degrade
      // silently to normal broadcast matching. targetExpiresAt is always
      // server-set; a client-supplied value is stripped. Runs BEFORE the
      // share/pool block so targeted rides are always solo — pooled cards have
      // their own visibility path that would bypass the target reservation.
      const CAR_TARGET_WINDOW_MS = 75 * 1000;
      delete req.body.targetExpiresAt;
      let targetDriver: any = null;
      if (req.body.targetDriverId) {
        const requestedTargetId = String(req.body.targetDriverId);
        delete req.body.targetDriverId;
        const td = await storage.getDriver(requestedTargetId);
        if (td && td.status === "approved" && td.isOnline && isHeartbeatFresh(td.lastHeartbeatAt) && td.activeSessionId) targetDriver = td;
      }

      // Shared / pooled three-wheeler handling (fare split). Backend-authoritative:
      // only enable for a genuine three-wheeler in a region whose vehicle type
      // seats >= 2, and derive the discounted upfront fare from the solo fare
      // server-side so the share price cannot be spoofed by the client. The fee
      // breakdown is computed on whatever fare is actually persisted.
      let shareEligible = false;
      let shareMaxSeats = 3;
      let shareVehicleType = "";
      const shareSoloFare = parseFloat(req.body.soloFare || req.body.estimatedFare || "0");
      const wantsShare = req.body.isShared === true || req.body.isShared === "true";
      // Targeted rides are mutually exclusive with pooling (targetDriver check).
      if (wantsShare && !targetDriver && isThreeWheeler(originalServiceType)) {
        const vt = createRegion?.vehicleTypes?.find((v: any) => v.type === originalServiceType);
        const seats = vt?.maxPassengers ?? 0;
        if (seats >= 2) {
          shareEligible = true;
          shareMaxSeats = seats;
          shareVehicleType = originalServiceType;
        }
      }
      if (shareEligible) {
        const preview = riderShare(shareSoloFare, 2);
        req.body.isShared = true;
        req.body.soloFare = shareSoloFare.toFixed(2);
        req.body.estimatedFare = preview.toFixed(2);
        req.body.sharedDiscountPercent = (BASE_SHARE_DISCOUNT * 100).toFixed(2);
      } else {
        // Not eligible (wrong vehicle/region) — strip any share flag so it books
        // as a normal solo ride and the existing flow is untouched.
        req.body.isShared = false;
        delete req.body.soloFare;
      }
      // Name Your Fare (rider-proposed pricing). Only for standard solo rides —
      // shared pools, Safe Driver and PMGTH keep fixed pricing. The proposed
      // fare is clamped server-side between the region minimum fare and the
      // surge-capped server estimate, and that ceiling is frozen onto the ride
      // so later raises/counters can never push it higher.
      const wantsNamedFare = req.body.isNamedFare === true || req.body.isNamedFare === "true";
      const namedFareProposed = parseFloat(req.body.proposedFare || "0");
      delete req.body.proposedFare;
      // These are server-derived fields — never trust them from the client.
      delete req.body.riderProposedFare;
      delete req.body.offerExpiresAt;
      delete req.body.offerCeiling;
      req.body.isNamedFare = false;
      if (wantsNamedFare && !shareEligible && !isSafeDriverRide && namedFareProposed > 0) {
        // One open offer per rider: a second named-fare booking while one is
        // still pending would fragment driver attention and enable spam.
        const [openOffer] = await db.select({ id: rides.id }).from(rides)
          .where(and(
            eq(rides.customerId, customerId),
            eq(rides.status, "pending"),
            eq(rides.isNamedFare, true),
          )).limit(1);
        if (openOffer) {
          return res.status(409).json({
            code: "OFFER_ALREADY_OPEN",
            message: "You already have an open fare offer. Cancel it or wait for it to close before making another.",
          });
        }
        const nfBounds = await computeNamedFareBounds(
          createRegionCode,
          originalServiceType,
          parseFloat(req.body.distance || "0"),
          parseInt(req.body.duration || "0", 10) || 0,
          parseFloat(req.body.estimatedFare || "0"),
        );
        const clampedOffer = Math.round(clampToBounds(namedFareProposed, nfBounds) * 100) / 100;
        req.body.isNamedFare = true;
        req.body.riderProposedFare = clampedOffer.toFixed(2);
        req.body.estimatedFare = clampedOffer.toFixed(2);
        req.body.offerCeiling = nfBounds.ceiling.toFixed(2);
        req.body.offerExpiresAt = new Date(Date.now() + OFFER_WINDOW_MS);
      }
      // Recompute the fare actually persisted (discounted preview for shared rides).
      const fareToPersist = parseFloat(req.body.estimatedFare || "0");
      if (paymentMethod === "wallet") {
        const walletBalance = parseFloat(riderUser.walletBalance || "0");
        if (walletBalance < fareToPersist) {
          const walletCur = req.body.currency || "AED";
          return res.status(400).json({
            code: "INSUFFICIENT_WALLET_BALANCE",
            message: `Insufficient wallet balance. You have ${walletCur} ${walletBalance.toFixed(2)} but need ${walletCur} ${fareToPersist.toFixed(2)}. Please top up your wallet first.`,
            walletBalance,
            requiredAmount: fareToPersist,
          });
        }
      }
      const feeBreakdown = calculateFeeBreakdown(fareToPersist, createFeePercent);
      
      // Intent-based matching
      const priority = req.body.priority || "reliable";
      const evPreferred = req.body.isEvRide === true || req.body.isEvRide === "true";
      let intentData: any = {};
      let evFulfilled = false;

      if (targetDriver) {
        // Rider chose this car explicitly — skip AI matching entirely.
        intentData = {
          driverId: targetDriver.id,
          matchType: "rider_requested_car",
          aiMatchScore: "0",
        };
      } else if (req.body.pickupLat && req.body.pickupLng && req.body.dropoffLat && req.body.dropoffLng) {
        const pickupLat = parseFloat(req.body.pickupLat);
        const pickupLng = parseFloat(req.body.pickupLng);
        const dropoffLat = parseFloat(req.body.dropoffLat);
        const dropoffLng = parseFloat(req.body.dropoffLng);

        // If EV ride requested, use AI engine with EV filter first
        if (evPreferred) {
          const evDrivers = await findOptimalDrivers(
            pickupLat, pickupLng, dropoffLat, dropoffLng,
            undefined, true
          );
          if (evDrivers.length > 0) {
            intentData = {
              driverId: evDrivers[0].driverId,
              matchType: "ev_preferred",
              aiMatchScore: evDrivers[0].score.toFixed(2),
            };
            evFulfilled = true;
            console.log(`EV match: Driver ${evDrivers[0].driverId} (score ${evDrivers[0].score.toFixed(1)})`);
          } else {
            console.log("EV ride requested but no EV drivers available — falling back to standard matching");
          }
        }

        // Standard intent-based matching (runs if not already matched by EV filter)
        if (!intentData.driverId) {
          const bestMatch = await intentEngine.getBestAlignedDriver(
            customerId,
            pickupLat, pickupLng, dropoffLat, dropoffLng,
            priority
          );
          
          if (bestMatch) {
            intentData = {
              driverId: bestMatch.driverId,
              intentAlignmentScore: bestMatch.alignment.score.toFixed(2),
              matchType: bestMatch.alignment.matchType,
              aiMatchScore: (bestMatch.alignment.confidence * 100).toFixed(2),
            };
          } else {
            // Fallback: Find nearest online approved driver within 50km (for early launch)
            const onlineDrivers = await db.select().from(drivers)
              .where(dispatchableDriverSql());
            
            let nearestDriver: any = null;
            let nearestDistance = 50; // Max 50km
            
            for (const driver of onlineDrivers) {
              const driverLat = parseFloat(driver.currentLat || "0");
              const driverLng = parseFloat(driver.currentLng || "0");
              if (driverLat === 0 && driverLng === 0) continue;
              
              // Haversine distance calculation
              const R = 6371;
              const dLat = (pickupLat - driverLat) * Math.PI / 180;
              const dLon = (pickupLng - driverLng) * Math.PI / 180;
              const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
                Math.cos(driverLat * Math.PI / 180) * Math.cos(pickupLat * Math.PI / 180) *
                Math.sin(dLon/2) * Math.sin(dLon/2);
              const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
              const distance = R * c;
              
              if (distance < nearestDistance) {
                nearestDistance = distance;
                nearestDriver = driver;
              }
            }
            
            if (nearestDriver) {
              intentData = {
                driverId: nearestDriver.id,
                matchType: "proximity_fallback",
                aiMatchScore: "0",
              };
              console.log(`Fallback match: Driver ${nearestDriver.id} at ${nearestDistance.toFixed(1)}km`);
            }
          }
        }
      }
      
      const blockchainHash = generateRideHash({
        rideId,
        customerId,
        driverId: intentData.driverId || "pending",
        pickupAddress: req.body.pickupAddress || "",
        dropoffAddress: req.body.dropoffAddress || "",
        fare: fareToPersist,
        platformFee: feeBreakdown.platformFee,
        driverShare: feeBreakdown.driverShare,
        timestamp: new Date(),
      });

      // Atomic duplicate guard: the early read-only check above closes the
      // common case, but two truly concurrent POSTs could both pass it. Take
      // the SAME per-user advisory lock the booking brain uses
      // (hashtext(customerId)) and re-check inside the critical section, so
      // check + insert are mutually exclusive across requests AND across
      // booking paths, even on multiple server instances.
      const ride = await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${customerId}))`);
        const lockedRecent = await storage.getRidesByCustomer(customerId);
        const lockedDup = lockedRecent.find(
          (r) =>
            DUP_ACTIVE.includes(r.status) &&
            r.createdAt &&
            Date.now() - new Date(r.createdAt).getTime() < DUP_WINDOW_MS &&
            (r.dropoffAddress || "") === (req.body.dropoffAddress || ""),
        );
        if (lockedDup) return lockedDup;
        return storage.createRide({
          ...req.body,
          id: rideId,
          customerId,
          status: "pending",
          blockchainHash,
          platformFee: feeBreakdown.platformFee.toFixed(2),
          driverEarnings: feeBreakdown.driverShare.toFixed(2),
          riderPriority: priority,
          // isEvRide captures rider intent (demand signal) — true whenever rider requested EV.
          // Actual EV fulfillment is tracked via matchType: "ev_preferred" on intentData.
          isEvRide: evPreferred,
          isSafeDriver: isSafeDriverRide,
          ...intentData,
          // Targeted window: reserved for the requested driver until expiry,
          // then automatically visible/broadcast to the whole pool.
          targetDriverId: targetDriver ? targetDriver.id : null,
          targetExpiresAt: targetDriver ? new Date(Date.now() + CAR_TARGET_WINDOW_MS) : null,
        });
      });

      // Lost the race: an identical ride was created concurrently. Return it
      // and skip every post-create side effect (events, broadcast, pooling) —
      // they already ran for the winning request.
      if (ride.id !== rideId) {
        console.log(`POST /api/rides - concurrent duplicate, returning existing ride ${ride.id}`);
        return res.status(200).json(ride);
      }

      if (ride.isNamedFare) {
        recordRideEvent({
          rideId: ride.id,
          eventType: "offer_created",
          actorId: customerId,
          actorRole: "rider",
          payload: {
            proposedFare: ride.riderProposedFare,
            ceiling: ride.offerCeiling,
            expiresAt: ride.offerExpiresAt,
          },
        }).catch(console.error);
      }

      // Broadcast the new ride to EVERY approved, online driver across all
      // channels (Telegram, SMS, WhatsApp, email) so it surfaces instantly
      // instead of waiting for the T Driver app's 5s poll. Pending rides use a
      // broadcast/claim model — any approved online driver can accept, first
      // wins — matching the Telegram booking path and the pending-rides poll.
      // Previously this only pinged a single pre-matched driver (or nobody when
      // unmatched), so app-booked rides reached no drivers on any channel.
      //
      // Shared rides are special: a lone forming pool must NOT be broadcast — it
      // waits for a co-rider during the matching window. Only once a co-rider
      // joins (pool flips to "ready") do we surface the combined trip to drivers.
      if (shareEligible) {
        try {
          const poolResult = await joinOrCreatePool({
            rideId: ride.id,
            pickupLat: parseFloat(req.body.pickupLat),
            pickupLng: parseFloat(req.body.pickupLng),
            dropoffLat: parseFloat(req.body.dropoffLat),
            dropoffLng: parseFloat(req.body.dropoffLng),
            regionCode: createRegionCode,
            currency: req.body.currency,
            serviceTypeId: req.body.serviceTypeId,
            vehicleType: shareVehicleType,
            maxSeats: shareMaxSeats,
            soloFare: shareSoloFare,
          });
          (ride as any).poolGroupId = poolResult.groupId;
          if (poolResult.ready) {
            notifyOnlineDriversOfNewRide(ride.id).catch(console.error);
          }
        } catch (poolErr) {
          // If pooling fails for any reason, never strand the rider — fall back
          // to broadcasting the request as a normal solo ride.
          console.error("Shared pool error, broadcasting as solo:", poolErr);
          notifyOnlineDriversOfNewRide(ride.id).catch(console.error);
        }
      } else if (targetDriver) {
        // Targeted first: ping ONLY the requested driver now. If the ride is
        // still pending when the window lapses, broadcast to everyone. The
        // pending-rides feed enforces the same window via targetExpiresAt, so
        // even if this in-process timer is lost (restart), other drivers see
        // the ride on their next poll once the window has passed.
        notifyDriverOfNewRide(ride.id).catch(console.error);
        setTimeout(async () => {
          try {
            const fresh = await storage.getRide(ride.id);
            if (fresh && fresh.status === "pending") {
              notifyOnlineDriversOfNewRide(ride.id).catch(console.error);
            }
          } catch (err) {
            console.error("[car-target] broadcast fallback failed:", err);
          }
        }, CAR_TARGET_WINDOW_MS);
      } else {
        notifyOnlineDriversOfNewRide(ride.id).catch(console.error);
      }

      // Log EV demand signal for fleet operator analytics
      if (evPreferred) {
        try {
          const pickupLat = req.body.pickupLat ? String(req.body.pickupLat) : null;
          const pickupLng = req.body.pickupLng ? String(req.body.pickupLng) : null;
          const evMatchFound = intentData.matchType === "ev_preferred";
          const evDriversCount = evMatchFound ? 1 : 0;

          // Find nearest EV hub for signal enrichment
          let nearestEvHubId: string | null = null;
          if (pickupLat && pickupLng) {
            const pLat = parseFloat(pickupLat);
            const pLng = parseFloat(pickupLng);
            const evHubs = await db.select().from(hubs).where(eq(hubs.isEvHub, true));
            let minDist = Infinity;
            for (const h of evHubs) {
              const R = 6371;
              const dLat = (parseFloat(h.lat) - pLat) * Math.PI / 180;
              const dLng = (parseFloat(h.lng) - pLng) * Math.PI / 180;
              const a = Math.sin(dLat/2)**2 + Math.cos(pLat * Math.PI / 180) * Math.cos(parseFloat(h.lat) * Math.PI / 180) * Math.sin(dLng/2)**2;
              const dist = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
              if (dist < minDist) { minDist = dist; nearestEvHubId = h.id; }
            }
          }

          await db.insert(evDemandSignals).values({
            userId: customerId,
            pickupLat,
            pickupLng,
            regionCode: typeof req.body.regionCode === "string" ? req.body.regionCode : null,
            matchFound: evMatchFound,
            evDriversAvailable: evDriversCount,
            nearestHubId: nearestEvHubId,
            requestedAt: new Date(),
          });
        } catch (evSignalErr) {
          console.warn("Failed to log EV demand signal:", evSignalErr);
        }
      }

      res.json(ride);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ---- Shared / pooled ride status & rider controls --------------------------

  // Live pool status for the rider's tracking screen (lazily evaluated, no
  // server timers): waiting for co-riders, matched, accepted, or no_match (the
  // window expired with no co-rider, prompting the solo / keep-waiting choice).
  app.get("/api/rides/:id/pool", requireAuth, async (req: any, res) => {
    try {
      const ride = await storage.getRide(req.params.id);
      if (!ride) return res.status(404).json({ message: "Ride not found" });
      if (ride.customerId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Not authorized for this ride" });
      }
      const status = await getPoolStatus(ride);
      if (!status) return res.json({ isShared: false });
      res.json(status);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Rider gives up waiting for a co-rider and takes the tuktuk privately at the
  // full solo fare. Detaches from the (now empty) pool and broadcasts as normal.
  app.post("/api/rides/:id/pool/go-solo", requireAuth, async (req: any, res) => {
    try {
      const ride = await storage.getRide(req.params.id);
      if (!ride) return res.status(404).json({ message: "Ride not found" });
      if (ride.customerId !== req.userId) {
        return res.status(403).json({ message: "Not authorized for this ride" });
      }
      if (!ride.isShared || ride.status !== "pending") {
        return res.status(400).json({ message: "This ride can no longer switch to solo." });
      }
      const result = await convertToSolo(ride);
      if (!result) return res.status(400).json({ message: "This ride is not in a pool." });
      notifyOnlineDriversOfNewRide(ride.id).catch(console.error);
      const updated = await storage.getRide(ride.id);
      res.json(updated);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Rider chooses to keep waiting — extend the pool's matching window.
  app.post("/api/rides/:id/pool/extend", requireAuth, async (req: any, res) => {
    try {
      const ride = await storage.getRide(req.params.id);
      if (!ride) return res.status(404).json({ message: "Ride not found" });
      if (ride.customerId !== req.userId) {
        return res.status(403).json({ message: "Not authorized for this ride" });
      }
      if (!ride.isShared || !ride.poolGroupId) {
        return res.status(400).json({ message: "This ride is not in a pool." });
      }
      const ok = await extendPoolWindow(ride.poolGroupId);
      if (!ok) return res.status(409).json({ message: "Pool can no longer be extended." });
      const status = await getPoolStatus(ride);
      res.json(status);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // The assigned driver fetches every leg of a claimed pool so the active-ride
  // screen can show the full stop queue and progress each rider in turn.
  app.get("/api/rides/shared/:groupId/legs", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) return res.status(404).json({ message: "Driver profile not found" });
      const legs = await storage.getRidesByPoolGroup(req.params.groupId);
      if (legs.length === 0) return res.json([]);
      // Legs are only meaningful once a driver has claimed the group, and only
      // that driver may read them. Deny unassigned pools and other drivers.
      const assignedDriverId = legs.find((l) => l.driverId)?.driverId;
      if (!assignedDriverId || assignedDriverId !== driver.id) {
        return res.status(403).json({ message: "Not authorized for this shared ride." });
      }
      res.json(legs);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // A driver claims an entire ready pool atomically. Locks each rider's fare at
  // the final occupancy and assigns the group to the driver/vehicle so the
  // existing per-ride completion pipeline settles each leg unchanged.
  app.post("/api/rides/shared/:groupId/accept", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) return res.status(404).json({ message: "Driver profile not found" });
      if (driver.status !== "approved") {
        return res.status(403).json({ message: "Your driver account is not approved yet." });
      }
      // Pooled trips always run in the DRIVER'S vehicle — carless drivers
      // (Safe Driver only) must not claim a pool, even by calling this
      // endpoint directly (the pending list already hides pools from them).
      const groupAcceptVehicles = await storage.getDriverVehicles(driver.id);
      if (!groupAcceptVehicles.some((v: any) => v.isActive)) {
        return res.status(403).json({
          code: "VEHICLE_REQUIRED",
          message: "You need a registered vehicle to accept shared rides.",
        });
      }
      const result = await acceptGroup(req.params.groupId, driver.id);
      if (!result.ok) {
        return res.status(409).json({ code: result.code, message: result.message });
      }
      const memberRides = await Promise.all((result.rideIds || []).map((id) => storage.getRide(id)));
      res.json({ groupId: result.groupId, rideIds: result.rideIds || [], rides: memberRides.filter(Boolean) });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Ride updates - require auth with role-based access
  app.patch("/api/rides/:id", requireAuth, async (req: any, res) => {
    try {
      console.log("PATCH /api/rides/:id - Request body:", JSON.stringify(req.body));
      console.log("PATCH /api/rides/:id - User:", req.userId, "Role:", req.userRole);
      const existingRide = await storage.getRide(req.params.id);
      if (!existingRide) {
        return res.status(404).json({ message: "Ride not found" });
      }
      
      // Verify user is customer, assigned driver, or admin
      const isCustomer = existingRide.customerId === req.userId;
      const isAdmin = req.userRole === "admin";
      
      // Check if user is the assigned driver or an approved driver accepting a pending ride
      let isDriver = false;
      let driverRecord: any = null;
      if (req.userRole === "driver") {
        driverRecord = await storage.getDriverByUserId(req.userId);
        // Driver is either assigned to this ride OR accepting a pending ride
        const isAssignedDriver = driverRecord?.id === existingRide.driverId;
        const canAcceptPendingRide = existingRide.status === "pending" && 
                                     driverRecord?.status === "approved" &&
                                     req.body.status === "accepted";
        isDriver = isAssignedDriver || canAcceptPendingRide;
      }
      
      if (!isCustomer && !isDriver && !isAdmin) {
        return res.status(403).json({ message: "Access denied" });
      }


      
      // Restrict what fields customers can update vs drivers
      const allowedUpdates: Record<string, any> = {};
      if (isCustomer && !isDriver && !isAdmin) {
        // Customers can only cancel their ride
        if (req.body.status === "cancelled") {
          allowedUpdates.status = "cancelled";
        }
      } else if (isDriver || isAdmin) {
        // Drivers and admins can update more fields
        Object.assign(allowedUpdates, req.body);

        // Monetary trust fields are set authoritatively at ride creation and must
        // never be mutated by a driver via a status update — otherwise a driver
        // could send status:"completed" + regionCode:"BD" to settle a non-BD ride
        // at the cheaper 5% budget fee. Strip them for non-admin actors.
        if (!isAdmin) {
          for (const f of ["regionCode", "currency", "platformFee", "driverEarnings", "estimatedFare", "actualFare", "paymentMethod"]) {
            delete allowedUpdates[f];
          }
          // Server-derived trust flags: isSafeDriver is derived from the
          // service type at creation and isShared from the pooling flow. A
          // driver must never be able to flip them via a status update.
          delete allowedUpdates.isSafeDriver;
          delete allowedUpdates.isShared;
        }
        
        // Corridor terms, arrival deadline, locked payout and rebate are server-set at
        // booking/grouping and frozen: no caller (admin included) may rewrite them
        // through a status update. The locked fare is immutable after dispatch.
        for (const f of ["corridorId", "corridorName", "corridorGroupId", "arrivalDeadline", "hubType", "lockedDriverPayout", "corridorRebate"]) {
          delete allowedUpdates[f];
        }
        if (existingRide.corridorId) { delete allowedUpdates.estimatedFare; delete allowedUpdates.actualFare; }

        // Convert date strings to Date objects for Drizzle timestamp columns
        if (allowedUpdates.completedAt && typeof allowedUpdates.completedAt === 'string') {
          allowedUpdates.completedAt = new Date(allowedUpdates.completedAt);
        }
        if (allowedUpdates.cancelledAt && typeof allowedUpdates.cancelledAt === 'string') {
          allowedUpdates.cancelledAt = new Date(allowedUpdates.cancelledAt);
        }
        if (allowedUpdates.startedAt && typeof allowedUpdates.startedAt === 'string') {
          allowedUpdates.startedAt = new Date(allowedUpdates.startedAt);
        }
        
        // Safe Driver rides use the RIDER'S OWN car — never attach a driver
        // vehicle to the ride (keeps payout on the driver wallet and prevents
        // the driver's own vehicle showing on receipts for this service).
        if (existingRide.isSafeDriver) {
          delete allowedUpdates.vehicleId;
        }

        // If driver is accepting a pending ride, atomically claim it so two
        // drivers can't accept the same request (broadcast model race guard).
        if (driverRecord && existingRide.status === "pending" && req.body.status === "accepted") {
          // Carless drivers may ONLY take Safe Driver jobs (they drive the
          // rider's car). Standard rides still require an active registered
          // vehicle — this keeps driver-labour decoupling gated strictly to
          // the Safe Driver service type.
          if (!existingRide.isSafeDriver) {
            const acceptVehicles = await storage.getDriverVehicles(driverRecord.id);
            const hasActiveVehicle = acceptVehicles.some((v: any) => v.isActive);
            if (!hasActiveVehicle) {
              return res.status(403).json({
                code: "VEHICLE_REQUIRED",
                message: "You need a registered vehicle to accept standard rides. You can still accept Safe Driver jobs.",
              });
            }
          }
          // Name Your Fare: an expired offer is invisible to drivers — reject a
          // straggling accept so the rider can raise or rebook cleanly.
          if (existingRide.isNamedFare && isOfferExpired(existingRide)) {
            return res.status(409).json({ message: "This fare offer has expired." });
          }
          // Talk-to-the-car: while the target window is open, only the
          // requested driver may claim the ride.
          if (
            existingRide.targetDriverId &&
            existingRide.targetDriverId !== driverRecord.id &&
            existingRide.targetExpiresAt &&
            new Date(existingRide.targetExpiresAt).getTime() > Date.now()
          ) {
            return res.status(409).json({ message: "This ride is reserved for a requested driver right now." });
          }
          // GMP-1: zones an admin has switched on can require a permit, insurance and a fare inside the tariff.
          // Rides outside every enforced zone (all of them until a zone is created) pass straight through.
          const zoneGate = await (await import("./zoneCompliance")).driverMayTakeRide(existingRide, driverRecord.id);
          if (!zoneGate.allowed) {
            return res.status(403).json({ message: zoneGate.message, code: "ZONE_RULES_NOT_MET", reasons: zoneGate.reasons });
          }
          const claimed = await storage.claimPendingRide(existingRide.id, driverRecord.id);
          if (!claimed) {
            return res.status(409).json({ message: "This ride was just accepted by another driver." });
          }
          allowedUpdates.driverId = driverRecord.id;
          allowedUpdates.acceptedAt = claimed.acceptedAt ?? new Date();

          // Corridor groups ride together: close the group, freeze the rebate
          // at the real occupancy and take every pending co-rider for this driver.
          if (existingRide.corridorGroupId) {
            const { acceptCorridorGroup } = await import("./corridors");
            await acceptCorridorGroup(existingRide.id, driverRecord.id).catch((err) =>
              console.error("[Corridors] group accept error:", err));
          }

          // Driver accepted a named-fare offer at the rider's asking price —
          // close every open counter-bid instantly (losing drivers see
          // "offer closed" on their next poll).
          if (existingRide.isNamedFare) {
            closeOpenBidsForRide(existingRide.id).catch(console.error);
          }
          
          guaranteeService.fulfillByRide(driverRecord.id, existingRide.id).catch(console.error);
        }
      }
      
      const ride = await storage.updateRide(req.params.id, allowedUpdates);
      if (!ride) {
        return res.status(404).json({ message: "Ride not found" });
      }

      // The ride is the stage: when it ends (completed or cancelled), end any
      // live in-app streams attached to it so no ghost "live" cards remain.
      // Fire-and-forget — stream teardown must never fail the status update.
      if (
        (ride.status === "completed" || ride.status === "cancelled") &&
        existingRide.status !== ride.status
      ) {
        endStreamsForRide(ride.id)
          .catch((err) =>
            console.error("[Agora] end streams on ride end failed:", err?.message || err),
          )
          .finally(() => {
            // AI safety layer: completed streamed rides get a post-ride safety
            // report (no-op for rides that never streamed). Chained after the
            // stream teardown so the report never snapshots a live stream;
            // generation itself also refuses to run while a stream is still
            // being finalized (and the GET path lazily retries).
            if (ride.status === "completed") {
              scheduleSafetyReport(ride.id);
            }
          });
      }

      if (req.body.status === "cancelled" && existingRide.status !== "cancelled") {
        // Keep the shared pool consistent when a pooled leg is cancelled so a
        // lone remaining rider is never stranded on the pooled discount path.
        // Awaited so a co-rider's immediate status read sees the reconciled pool.
        if (existingRide.isShared && existingRide.poolGroupId) {
          await reconcilePoolOnCancel(existingRide).catch(console.error);
        }
        if (existingRide.corridorGroupId) {
          const { reconcileCorridorOnCancel } = await import("./corridors");
          await reconcileCorridorOnCancel(existingRide).catch(console.error);
        }
        const acceptedAt = existingRide.acceptedAt ? new Date(existingRide.acceptedAt) : null;
        const minutesAfterAccept = acceptedAt 
          ? (Date.now() - acceptedAt.getTime()) / 60000 
          : 0;

        if (isDriver && existingRide.customerId && existingRide.driverId) {
          // Auto-rematch: find new driver for rider at same guaranteed price
          rematchService.initiateRematch(
            existingRide.id,
            existingRide.driverId,
            minutesAfterAccept
          ).then(result => {
            if (result.success) {
              console.log(`Auto-rematch successful for ride ${existingRide.id} -> ${result.newRideId}`);
            } else {
              console.log(`Auto-rematch failed for ride ${existingRide.id}: ${result.message}`);
              // Credit already issued by rematch service if it failed
            }
          }).catch(console.error);
        } else if (isCustomer && existingRide.driverId) {
          accountabilityService.processRiderLateCancellation(
            existingRide.id,
            minutesAfterAccept
          ).catch(console.error);
        }
      }

      if (req.body.status === "started" && existingRide.status === "arriving") {
        const acceptedAt = existingRide.acceptedAt ? new Date(existingRide.acceptedAt) : null;
        
        if (acceptedAt) {
          const estimatedEtaMinutes = 5;
          const actualArrivalMinutes = (Date.now() - acceptedAt.getTime()) / 60000;
          
          if (actualArrivalMinutes > estimatedEtaMinutes + 5) {
            accountabilityService.processEtaBreach(
              existingRide.id,
              estimatedEtaMinutes,
              actualArrivalMinutes
            ).catch(console.error);
          }
          
          const waitStartApprox = new Date(acceptedAt.getTime() + estimatedEtaMinutes * 60 * 1000);
          const waitMinutes = (Date.now() - waitStartApprox.getTime()) / 60000;
          if (waitMinutes > 3) {
            accountabilityService.processPickupWait(
              existingRide.id,
              waitMinutes
            ).catch(console.error);
          }
        }
      }

      // Gate on the PERSISTED, authorized transition (allowedUpdates only carries
      // status:"completed" for drivers/admins; customers are restricted to cancel).
      // This prevents an unauthorized caller from triggering payouts/ledger/emails
      // by simply POSTing status:"completed", and makes the side effects fire once.
      if (
        allowedUpdates.status === "completed" &&
        ride.status === "completed" &&
        existingRide.status !== "completed"
      ) {
        // Travony Live: feed the trending engine (fire-and-forget, idempotent).
        logRouteActivity(ride).catch((err) =>
          console.error("[discovery] route activity log failed:", err),
        );

        logRideCompletedEvent(ride).catch(() => {});

        // All money movement, the stored split, and the signed ledger entry
        // happen inside the settlement engine: one atomic, idempotent step per
        // ride (a duplicate or concurrent completion is a no-op). If it fails,
        // the ride stays completed and the reconciler retries — the driver's
        // request must not fail because of a settlement hiccup.
        try {
          const settled = await settleRide(ride.id, { source: "patch" });
          if (settled.status === "skipped" && settled.reason !== "free_ride") {
            console.warn(`[Settlement] ride ${ride.id} skipped: ${settled.reason}`);
          }
        } catch (settleErr: any) {
          console.error(`[Settlement] ride ${ride.id} settlement failed (reconciler will retry):`, settleErr?.message || settleErr);
        }

        // HRS ride rewards: only for a real, paid, completed ride (same gate as
        // settlement); fire-and-forget, idempotent, capped. Off unless "hrs" is on.
        awardRideCompletion(ride.id).catch((err) =>
          console.error("[HRS] ride reward failed:", err?.message || err),
        );

        // Dedicated-driver contracts: count this real completed ride toward
        // the driver's open contract, if any (fire-and-forget; never blocks
        // completion or payout).
        import("./driverContracts")
          .then((m) => m.attachCompletedRideIfContracted(ride.driverId, ride.id))
          .catch((err) => console.error("[DriverContracts] attach failed:", err?.message || err));
      }

      if (req.body.status && req.body.status !== existingRide.status) {
        import("./telegramRiderBot")
          .then((m) => m.notifyRiderRideUpdate(ride.id))
          .catch((err) => console.error("[Telegram] rider notify error:", err));
        import("./whatsappRiderBot")
          .then((m) => m.notifyWhatsAppRiderRideUpdate(ride.id))
          .catch((err) => console.error("[WhatsApp] rider notify error:", err));
        sendRideStatusEmails(ride.id).catch((err) =>
          console.error("[Email] ride status notify error:", err),
        );
        import("./agentGateway")
          .then((m) => m.notifyAgentRideUpdate(ride.id))
          .catch((err) => console.error("[AgentGateway] notify error:", err));
      }

      res.json(ride);
    } catch (error: any) {
      console.error("PATCH /api/rides/:id ERROR:", error.message, error.stack);
      res.status(500).json({ message: error.message });
    }
  });

  // Get rematch status for a ride
  app.get("/api/rides/:id/rematch-status", async (req, res) => {
    try {
      const status = await rematchService.getRematchStatus(req.params.id);
      res.json(status);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Driver pay formula transparency endpoint
  app.get("/api/driver/pay-formula", async (req, res) => {
    try {
      const regionCode = (req.query.region as string) || "AE";
      
      // Region-aware pricing config so budget markets show their real lower fee.
      const region = await getRegionByCode(regionCode).catch(() => null);
      const feePercent = region ? region.platformFeePercent : 10;
      const driverPercent = 100 - feePercent;
      const feePctLabel = feePercent % 1 === 0 ? feePercent.toFixed(0) : feePercent.toFixed(1);
      const driverPctLabel = driverPercent % 1 === 0 ? driverPercent.toFixed(0) : driverPercent.toFixed(1);
      const currencyCode = region?.currency || (regionCode === "PK" ? "PKR" : regionCode === "BD" ? "BDT" : "AED");
      const regionConfig = { currencyCode };
      const serviceTypes = await storage.getServiceTypes();
      
      const payFormula = {
        platformCommission: `${feePctLabel}%`,
        commissionDescription: `Flat ${feePctLabel}% platform fee on all rides`,
        driverShare: `${driverPctLabel}%`,
        driverShareDescription: `You keep ${driverPctLabel}% of the fare`,
        
        fareCalculation: {
          description: "Your guaranteed earnings are calculated before you accept",
          formula: `Driver Earnings = (Base Fare + Distance × Per-km Rate + Time × Per-minute Rate) × ${(driverPercent / 100).toFixed(2)}`,
          components: [
            { name: "Base Fare", description: "Fixed starting amount per vehicle type" },
            { name: "Distance Rate", description: "Per kilometer charge based on route" },
            { name: "Time Rate", description: "Per minute charge for trip duration" },
            { name: "Surge Multiplier", description: "Applied during high demand (you see this before accepting)" }
          ]
        },
        
        guarantees: [
          "Guaranteed earnings shown BEFORE you accept",
          "Fare cannot decrease after acceptance",
          "Cancellation by rider after 5 min = driver compensation",
          "No hidden fees or deductions",
          "Weekly payouts guaranteed"
        ],
        
        bonuses: {
          pmgth: {
            name: "Pay Me to Go Home",
            description: "80% of direction premium goes to you",
            example: `If rider pays 20 ${currencyCode} premium, you get 16 ${currencyCode} extra`
          },
          tips: {
            name: "Tips",
            description: "100% of tips go directly to you",
            example: "No platform cut on rider tips"
          }
        },
        
        vehicleRates: (region?.vehicleTypes && region.vehicleTypes.length > 0
          ? region.vehicleTypes.map(v => ({
              type: v.type,
              name: v.localName,
              baseFare: v.baseFare.toFixed(2),
              perKmRate: v.perKmRate.toFixed(2),
              perMinuteRate: v.perMinuteRate.toFixed(2),
              currency: currencyCode,
            }))
          : serviceTypes.map(st => ({
              type: st.type,
              name: st.name,
              baseFare: st.baseFare,
              perKmRate: st.perKmRate,
              perMinuteRate: st.perMinuteRate,
              currency: currencyCode,
            }))),
        
        payoutSchedule: {
          frequency: "Weekly",
          processingTime: "1-3 business days",
          methods: ["Bank Transfer", "USDT Crypto"]
        },
        
        trustPromises: [
          "No earnings ambiguity - you know exactly what you'll earn",
          "No clawbacks or retroactive adjustments",
          "Transparent pricing visible to both driver and rider",
          "Fair cancellation protection for non-driver-fault"
        ]
      };
      
      res.json(payFormula);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Incentive policy for a city
  app.get("/api/incentives/:cityId", async (req, res) => {
    try {
      const policy = await incentivePolicy.getIncentivePolicy(req.params.cityId);
      res.json(policy);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Incentive policy explanation (human-readable)
  app.get("/api/incentives/:cityId/explain", async (req, res) => {
    try {
      const explanation = await incentivePolicy.getPolicyExplanation(req.params.cityId);
      res.json(explanation);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Check signup bonus eligibility
  app.get("/api/incentives/:cityId/signup-bonus", async (req, res) => {
    try {
      const bonus = await incentivePolicy.shouldOfferSignupBonus(req.params.cityId);
      res.json(bonus);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Calculate boost multiplier for current conditions
  app.post("/api/incentives/:cityId/boost", async (req, res) => {
    try {
      const { isRaining, isEmergency, isPeakHour, currentDemand, currentSupply } = req.body;
      const boost = await incentivePolicy.calculateBoostMultiplier(req.params.cityId, {
        isRaining: Boolean(isRaining),
        isEmergency: Boolean(isEmergency),
        isPeakHour: Boolean(isPeakHour),
        currentDemand: Number(currentDemand) || 0,
        currentSupply: Number(currentSupply) || 0
      });
      res.json(boost);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/rides/:id/telemetry", async (req, res) => {
    try {
      const ride = await storage.getRide(req.params.id);
      if (!ride) {
        return res.status(404).json({ message: "Ride not found" });
      }

      const driver = ride.driverId ? await storage.getDriver(ride.driverId) : null;
      
      const pickupLat = parseFloat(ride.pickupLat || "0");
      const pickupLng = parseFloat(ride.pickupLng || "0");
      const dropoffLat = parseFloat(ride.dropoffLat || "0");
      const dropoffLng = parseFloat(ride.dropoffLng || "0");

      const calculateDistance = (lat1: number, lng1: number, lat2: number, lng2: number) => {
        const R = 6371;
        const dLat = (lat2 - lat1) * Math.PI / 180;
        const dLng = (lng2 - lng1) * Math.PI / 180;
        const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
                  Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
                  Math.sin(dLng/2) * Math.sin(dLng/2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
        return R * c;
      };

      let driverLocation = null;
      let eta = null;
      let routeCoordinates: Array<{ latitude: number; longitude: number }> = [];
      let hasRealLocation = false;

      if (driver && ride.status !== "pending" && ride.status !== "completed") {
        const driverLat = parseFloat(driver.currentLat || "0");
        const driverLng = parseFloat(driver.currentLng || "0");
        hasRealLocation = driverLat !== 0 && driverLng !== 0;

        if (hasRealLocation) {
          driverLocation = { lat: driverLat, lng: driverLng };
          
          if (ride.status === "accepted" || ride.status === "arriving") {
            const distanceToPickup = calculateDistance(driverLat, driverLng, pickupLat, pickupLng);
            eta = Math.max(1, Math.round(distanceToPickup * 3));
            routeCoordinates = [
              { latitude: driverLat, longitude: driverLng },
              { latitude: pickupLat, longitude: pickupLng },
            ];
          } else {
            const remainingDistance = calculateDistance(driverLat, driverLng, dropoffLat, dropoffLng);
            eta = Math.max(1, Math.round(remainingDistance * 2.5));
            routeCoordinates = [
              { latitude: driverLat, longitude: driverLng },
              { latitude: dropoffLat, longitude: dropoffLng },
            ];
          }
        } else {
          const statusProgress: Record<string, number> = {
            accepted: 0.3,
            arriving: 0.6,
            started: 0.1,
            in_progress: 0.5,
          };
          const progress = statusProgress[ride.status] || 0;

          if (ride.status === "accepted" || ride.status === "arriving") {
            driverLocation = {
              lat: pickupLat + (dropoffLat - pickupLat) * -0.1 * (1 - progress),
              lng: pickupLng + (dropoffLng - pickupLng) * -0.1 * (1 - progress),
            };
            const distanceToPickup = calculateDistance(
              driverLocation.lat, driverLocation.lng, pickupLat, pickupLng
            );
            eta = Math.max(1, Math.round(distanceToPickup * 3));
            routeCoordinates = [
              { latitude: driverLocation.lat, longitude: driverLocation.lng },
              { latitude: pickupLat, longitude: pickupLng },
            ];
          } else {
            driverLocation = {
              lat: pickupLat + (dropoffLat - pickupLat) * progress,
              lng: pickupLng + (dropoffLng - pickupLng) * progress,
            };
            const remainingDistance = calculateDistance(
              driverLocation.lat, driverLocation.lng, dropoffLat, dropoffLng
            );
            eta = Math.max(1, Math.round(remainingDistance * 2.5));
            routeCoordinates = [
              { latitude: driverLocation.lat, longitude: driverLocation.lng },
              { latitude: dropoffLat, longitude: dropoffLng },
            ];
          }
        }
      }

      const fullRouteCoordinates = [
        { latitude: pickupLat, longitude: pickupLng },
        { latitude: dropoffLat, longitude: dropoffLng },
      ];

      res.json({
        rideId: ride.id,
        status: ride.status,
        driverLocation,
        eta,
        isLiveLocation: hasRealLocation,
        routeCoordinates: fullRouteCoordinates,
        driverRouteCoordinates: routeCoordinates,
        pickup: {
          lat: pickupLat,
          lng: pickupLng,
          address: ride.pickupAddress,
        },
        dropoff: {
          lat: dropoffLat,
          lng: dropoffLng,
          address: ride.dropoffAddress,
        },
        isSafeDriver: !!(ride as any).isSafeDriver,
        driver: await (async () => {
          if (!driver) return null;
          const driverUser = await storage.getUser(driver.userId);
          // Safe Driver rides use the RIDER'S OWN car — never surface the
          // driver's personal vehicle details to the rider for this service.
          if ((ride as any).isSafeDriver) {
            return {
              id: driver.id,
              name: driverUser?.name || "Driver",
              phone: driverUser?.phone || null,
              rating: driver.rating || "4.9",
              vehicleType: "safe_driver",
              licensePlate: "",
              vehicleMake: "",
              vehicleModel: "",
              vehicleColor: "",
              vehicleVerified: false,
              isElectric: false,
            };
          }
          const vehicles = await storage.getDriverVehicles(driver.id);
          const vehicle = vehicles[0];
          return {
            id: driver.id,
            name: driverUser?.name || "Driver",
            phone: driverUser?.phone || null,
            rating: driver.rating || "4.9",
            vehicleType: vehicle?.type || "economy",
            licensePlate: vehicle?.plateNumber || "",
            vehicleMake: vehicle?.make || "",
            vehicleModel: vehicle?.model || "",
            vehicleColor: vehicle?.color || "",
            vehicleVerified: vehicle?.verificationStatus === "ai_verified" || vehicle?.verificationStatus === "admin_verified",
            isElectric: vehicle?.isElectric || false,
          };
        })(),
        updatedAt: new Date().toISOString(),
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Rider's live device GPS while waiting for pickup. Lets the driver navigate
  // to exactly where the rider is standing right now, replacing the "call/text
  // to ask where you are" step with a direct, continuously-updating point sent
  // by the rider's own phone. Only the ride's own rider may post to it, and
  // only before the trip actually starts — once a driver and rider are moving
  // together, this signal has no further purpose.
  const RIDER_LIVE_LOCATION_STATUSES = ["pending", "accepted", "arriving"];
  app.post("/api/rides/:id/rider-location", requireAuth, async (req: any, res) => {
    try {
      const { lat, lng } = req.body;
      if (typeof lat !== "number" || typeof lng !== "number" || Number.isNaN(lat) || Number.isNaN(lng)) {
        return res.status(400).json({ message: "lat and lng must be numbers" });
      }
      const ride = await storage.getRide(req.params.id);
      if (!ride) return res.status(404).json({ message: "Ride not found" });
      if (ride.customerId !== req.userId) {
        return res.status(403).json({ message: "Not your ride" });
      }
      if (!RIDER_LIVE_LOCATION_STATUSES.includes(ride.status)) {
        // Not an error — the rider app may still be sending one last update
        // right as the trip starts; just stop being authoritative silently.
        return res.json({ ok: true, accepted: false });
      }
      await storage.updateRide(ride.id, {
        riderLiveLat: lat.toString(),
        riderLiveLng: lng.toString(),
        riderLiveUpdatedAt: new Date(),
      } as any);
      res.json({ ok: true, accepted: true });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Driver location updates - require auth, drivers can only update their own location
  app.post("/api/drivers/:id/location", requireAuth, async (req: any, res) => {
    try {
      const { lat, lng, heading } = req.body;
      if (typeof lat !== "number" || typeof lng !== "number") {
        return res.status(400).json({ message: "Invalid location" });
      }

      const driver = await storage.getDriver(req.params.id);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      
      // Verify user owns this driver profile
      if (driver.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }

      const updateData: any = {
        currentLat: lat.toString(),
        currentLng: lng.toString(),
        lastOnlineAt: new Date(),
      };
      
      if (typeof heading === "number") {
        updateData.currentHeading = heading.toString();
      }

      await storage.updateDriver(req.params.id, updateData);

      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Intent-based matching endpoints
  app.get("/api/intent/aligned-drivers", requireAuth, async (req: any, res) => {
    try {
      const { pickupLat, pickupLng, dropoffLat, dropoffLng, priority } = req.query;
      
      if (!pickupLat || !pickupLng || !dropoffLat || !dropoffLng) {
        return res.status(400).json({ message: "Missing location parameters" });
      }
      
      const alignedDrivers = await intentEngine.findAlignedDrivers(
        req.userId,
        parseFloat(pickupLat as string),
        parseFloat(pickupLng as string),
        parseFloat(dropoffLat as string),
        parseFloat(dropoffLng as string),
        (priority as "fastest" | "cheapest" | "reliable") || "reliable"
      );
      
      res.json({
        drivers: alignedDrivers.map(d => ({
          driverId: d.driverId,
          alignmentScore: d.alignment.score,
          matchType: d.alignment.matchType,
          confidence: d.alignment.confidence,
          distance: d.distance,
        })),
        totalFound: alignedDrivers.length,
        instantMatches: alignedDrivers.filter(d => d.alignment.matchType === "instant").length,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/intent/city-density", async (req, res) => {
    try {
      const density = await cityBrain.getCityDensityType();
      res.json(density);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/intent/zone-metrics", async (req, res) => {
    try {
      const { lat, lng } = req.query;
      
      if (!lat || !lng) {
        return res.status(400).json({ message: "Missing location parameters" });
      }
      
      const metrics = await cityBrain.getZoneMetrics(
        parseFloat(lat as string),
        parseFloat(lng as string)
      );
      
      res.json(metrics);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/intent/flow-recommendation", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      
      const lat = parseFloat(driver.currentLat || "0");
      const lng = parseFloat(driver.currentLng || "0");
      
      if (lat === 0 && lng === 0) {
        return res.json({ recommendedZone: null, reason: "Location not available" });
      }
      
      const recommendation = await cityBrain.getFlowRecommendation(lat, lng);
      res.json(recommendation);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/drivers/:id/home-address", requireAuth, async (req: any, res) => {
    try {
      const { lat, lng, address } = req.body;
      
      const driver = await storage.getDriver(req.params.id);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      
      if (driver.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      
      await storage.updateDriver(req.params.id, {
        homeAddress: JSON.stringify({ lat, lng, address }),
      });
      
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Anti-gaming status for drivers
  app.get("/api/drivers/:id/anti-gaming-status", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriver(req.params.id);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      
      if (driver.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      
      const flags = await antiGamingService.getAntiGamingFlags(req.params.id);
      const guaranteeEligibility = await antiGamingService.isEligibleForGuarantee(req.params.id);
      
      res.json({
        ...flags,
        guaranteeEligible: guaranteeEligibility.eligible,
        guaranteeIneligibleReason: guaranteeEligibility.reason,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Saved addresses - require auth, users can only access their own
  app.get("/api/saved-addresses/:userId", requireAuth, async (req: any, res) => {
    try {
      if (req.params.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      const addresses = await storage.getSavedAddresses(req.params.userId);
      res.json(addresses);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/saved-addresses", requireAuth, async (req: any, res) => {
    try {
      if (req.body.userId !== req.userId) {
        return res.status(403).json({ message: "Access denied" });
      }
      const address = await storage.createSavedAddress({
        ...req.body,
        id: uuidv4(),
      });
      res.json(address);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.delete("/api/saved-addresses/:id", requireAuth, async (req: any, res) => {
    try {
      // In production, should verify ownership before deletion
      await storage.deleteSavedAddress(req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Emergency contacts - require auth, users can only access their own
  app.get("/api/emergency-contacts/:userId", requireAuth, async (req: any, res) => {
    try {
      if (req.params.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      const contacts = await storage.getEmergencyContacts(req.params.userId);
      res.json(contacts);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/emergency-contacts", requireAuth, async (req: any, res) => {
    try {
      if (req.body.userId !== req.userId) {
        return res.status(403).json({ message: "Access denied" });
      }
      const contact = await storage.createEmergencyContact({
        ...req.body,
        id: uuidv4(),
      });
      res.json(contact);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.delete("/api/emergency-contacts/:id", requireAuth, async (req: any, res) => {
    try {
      // In production, should verify ownership before deletion
      await storage.deleteEmergencyContact(req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Payment methods - require auth, users can only access their own
  app.get("/api/payment-methods/:userId", requireAuth, async (req: any, res) => {
    try {
      if (req.params.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      const methods = await storage.getPaymentMethods(req.params.userId);
      res.json(methods);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/payment-methods", requireAuth, async (req: any, res) => {
    try {
      if (req.body.userId !== req.userId) {
        return res.status(403).json({ message: "Access denied" });
      }
      const method = await storage.createPaymentMethod({
        ...req.body,
        id: uuidv4(),
      });
      res.json(method);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/service-types", async (_req, res) => {
    try {
      const types = await storage.getServiceTypes();
      res.json(types);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/coupons/validate", async (req, res) => {
    try {
      const { code } = req.query;
      if (!code) {
        return res.status(400).json({ message: "Coupon code required" });
      }
      const coupon = await storage.getCoupon(code as string);
      if (!coupon) {
        return res.status(404).json({ message: "Invalid or expired coupon" });
      }
      res.json(coupon);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/ratings", async (req, res) => {
    try {
      const token = req.headers.authorization?.split(" ")[1];
      if (!token) {
        return res.status(401).json({ message: "Authentication required" });
      }
      
      const session = await storage.getSession(token);
      if (!session) {
        return res.status(401).json({ message: "Invalid or expired token" });
      }

      const { rideId, toDriverId, rating: ratingValue, comment, tip } = req.body;
      
      const ratingData = await storage.createRating({
        id: uuidv4(),
        rideId,
        fromUserId: session.userId,
        toDriverId,
        rating: ratingValue,
        comment: comment || null,
      });
      
      // Process tip if provided
      if (tip && tip > 0) {
        const ride = await storage.getRide(rideId);
        if (ride && ride.driverId) {
          // Update ride with tip
          await storage.updateRide(rideId, { tipAmount: tip.toString() });
          
          // Credit driver wallet
          const driver = await storage.getDriver(ride.driverId);
          if (driver) {
            const currentBalance = parseFloat(driver.walletBalance || "0");
            await storage.updateDriver(ride.driverId, {
              walletBalance: (currentBalance + tip).toString(),
            });
            
            // Record transaction
            await storage.createWalletTransaction({
              id: uuidv4(),
              driverId: ride.driverId,
              rideId: ride.id,
              type: "ride_payment",
              amount: tip.toString(),
              currency: ride.currency || "AED",
              status: "completed",
              description: `Tip from rider for ride ${ride.id.substring(0, 8)}`,
            });
          }
        }
      }
      
      res.json({ ...ratingData, tipProcessed: tip > 0 });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/drivers/available", async (req, res) => {
    try {
      const { lat, lng, radius } = req.query;
      const drivers = await storage.getAvailableDrivers(
        parseFloat(lat as string) || 25.2048,
        parseFloat(lng as string) || 55.2708,
        parseFloat(radius as string) || 5
      );
      res.json(drivers);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/ai/ev-availability", async (req, res) => {
    try {
      const { lat, lng } = req.query;
      if (!lat || !lng) {
        return res.status(400).json({ message: "lat and lng are required" });
      }
      const parsedLat = parseFloat(lat as string);
      const parsedLng = parseFloat(lng as string);
      const evCount = await storage.getAvailableEvDriversCount(parsedLat, parsedLng, 15);

      // Log an EV demand signal at search/pricing time (non-blocking, optional auth)
      try {
        const authHeader = req.headers.authorization;
        const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
        const searchSession = token ? await validateSession(token) : null;
        if (searchSession) {
          const allEvHubs = await db.select({ id: hubs.id, lat: hubs.lat, lng: hubs.lng, regionCode: hubs.regionCode })
            .from(hubs).where(and(eq(hubs.isEvHub, true), eq(hubs.status, "active")));
          let nearestEvHubId: string | null = null;
          let nearestRegionCode: string | null = (req.query.region as string) || null;
          let minDist = Infinity;
          for (const h of allEvHubs) {
            const dLat = (parseFloat(h.lat) - parsedLat) * (Math.PI / 180);
            const dLng = (parseFloat(h.lng) - parsedLng) * (Math.PI / 180);
            const a = Math.sin(dLat / 2) ** 2 + Math.cos(parsedLat * (Math.PI / 180)) * Math.cos(parseFloat(h.lat) * (Math.PI / 180)) * Math.sin(dLng / 2) ** 2;
            const dist = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
            if (dist < minDist) { minDist = dist; nearestEvHubId = h.id; nearestRegionCode = h.regionCode || nearestRegionCode; }
          }
          await db.insert(evDemandSignals).values({
            userId: searchSession.userId,
            pickupLat: String(parsedLat),
            pickupLng: String(parsedLng),
            regionCode: nearestRegionCode,
            matchFound: evCount > 0,
            evDriversAvailable: evCount,
            nearestHubId: nearestEvHubId,
            requestedAt: new Date(),
          });
        }
      } catch (signalErr) {
        console.warn("Failed to log EV search demand signal:", signalErr);
      }

      res.json({ evDriversAvailable: evCount, available: evCount > 0 });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/ai/optimal-match", async (req, res) => {
    try {
      const { pickupLat, pickupLng, dropoffLat, dropoffLng, vehicleType, evPreferred } = req.body;
      
      if (!pickupLat || !pickupLng || !dropoffLat || !dropoffLng) {
        return res.status(400).json({ message: "Pickup and dropoff coordinates are required" });
      }

      const parsedPickupLat = parseFloat(pickupLat);
      const parsedPickupLng = parseFloat(pickupLng);
      const parsedDropoffLat = parseFloat(dropoffLat);
      const parsedDropoffLng = parseFloat(dropoffLng);
      if (![parsedPickupLat, parsedPickupLng, parsedDropoffLat, parsedDropoffLng].every(Number.isFinite)) {
        return res.status(400).json({ message: "Coordinates must be valid numbers" });
      }
      const detectedRegionCode = detectRegionFromCoordinates(parsedPickupLat, parsedPickupLng);
      const result = await getOptimalRideMatch(
        parsedPickupLat,
        parsedPickupLng,
        parsedDropoffLat,
        parsedDropoffLng,
        vehicleType,
        evPreferred === true || evPreferred === "true",
        detectedRegionCode
      );

      res.json({
        success: true,
        ...result,
        aiPowered: true,
        optimizationType: "cost_and_match",
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/ai/calculate-price", async (req, res) => {
    try {
      const { pickupLat, pickupLng, dropoffLat, dropoffLng, vehicleType } = req.body;
      
      if (!pickupLat || !pickupLng || !dropoffLat || !dropoffLng) {
        return res.status(400).json({ message: "Pickup and dropoff coordinates are required" });
      }

      const parsedPickupLat = parseFloat(pickupLat);
      const parsedPickupLng = parseFloat(pickupLng);
      const parsedDropoffLat = parseFloat(dropoffLat);
      const parsedDropoffLng = parseFloat(dropoffLng);
      if (![parsedPickupLat, parsedPickupLng, parsedDropoffLat, parsedDropoffLng].every(Number.isFinite)) {
        return res.status(400).json({ message: "Coordinates must be valid numbers" });
      }
      const detectedRegionCode = detectRegionFromCoordinates(parsedPickupLat, parsedPickupLng);
      const pricing = await calculateOptimalPrice(
        parsedPickupLat,
        parsedPickupLng,
        parsedDropoffLat,
        parsedDropoffLng,
        vehicleType || "economy",
        detectedRegionCode,
      );

      res.json({
        success: true,
        pricing,
        regionCode: detectedRegionCode,
        aiPowered: true,
        transparency: pricing.priceExplanation,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/ai/optimal-drivers", async (req, res) => {
    try {
      const { pickupLat, pickupLng, dropoffLat, dropoffLng, vehicleType } = req.query;
      
      if (!pickupLat || !pickupLng || !dropoffLat || !dropoffLng) {
        return res.status(400).json({ message: "Coordinates are required" });
      }

      const drivers = await findOptimalDrivers(
        parseFloat(pickupLat as string),
        parseFloat(pickupLng as string),
        parseFloat(dropoffLat as string),
        parseFloat(dropoffLng as string),
        vehicleType as string | undefined
      );

      res.json({
        success: true,
        drivers,
        totalFound: drivers.length,
        aiRanked: true,
        scoringFactors: ["distance", "rating", "experience", "availability"],
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/ai/price", async (req, res) => {
    try {
      const { pickupLat, pickupLng, dropoffLat, dropoffLng, vehicleType } = req.query;
      
      if (!pickupLat || !pickupLng || !dropoffLat || !dropoffLng) {
        return res.status(400).json({ message: "Coordinates are required" });
      }

      const parsedPickupLat = parseFloat(pickupLat as string);
      const parsedPickupLng = parseFloat(pickupLng as string);
      const parsedDropoffLat = parseFloat(dropoffLat as string);
      const parsedDropoffLng = parseFloat(dropoffLng as string);
      if (![parsedPickupLat, parsedPickupLng, parsedDropoffLat, parsedDropoffLng].every(Number.isFinite)) {
        return res.status(400).json({ message: "Coordinates must be valid numbers" });
      }
      const detectedRegionCode = detectRegionFromCoordinates(parsedPickupLat, parsedPickupLng);
      const pricing = await calculateOptimalPrice(
        parsedPickupLat,
        parsedPickupLng,
        parsedDropoffLat,
        parsedDropoffLng,
        (vehicleType as string) || "economy",
        detectedRegionCode,
      );

      const combinedMultiplier = Math.min(
        pricing.demandMultiplier * pricing.timeOfDayMultiplier * pricing.trafficMultiplier,
        pricing.surgeCap
      );
      const subtotal = pricing.baseFare + pricing.distanceCharge + pricing.timeCharge;
      const surgeCharge = combinedMultiplier > 1 ? subtotal * (combinedMultiplier - 1) : 0;

      res.json({
        success: true,
        baseFare: pricing.baseFare,
        distanceCharge: pricing.distanceCharge,
        timeCharge: pricing.timeCharge,
        surgeMultiplier: combinedMultiplier,
        surgeCharge: Math.round(surgeCharge * 100) / 100,
        finalPrice: pricing.total,
        platformFee: pricing.platformFee,
        driverEarnings: pricing.driverEarnings,
        priceExplanation: pricing.priceExplanation,
        currency: pricing.currency,
        regionCode: detectedRegionCode,
        aiPowered: true,
        maxSurgeCap: pricing.surgeCap,
        surgeCapped: combinedMultiplier >= pricing.surgeCap,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/blockchain/status", async (_req, res) => {
    try {
      const status = getBlockchainStatus();
      res.json({
        success: true,
        ...status,
        features: {
          transparentPricing: true,
          verifiableReceipts: true,
          onChainRecording: status.contractConfigured,
        },
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/blockchain/record-ride", async (req, res) => {
    if (!cryptoEnabled()) {
      return res.status(410).json({ message: "On-chain recording is switched off. Completed rides are recorded in the signed ML-DSA-65 ledger." });
    }
    try {
      const { rideId, customerId, driverId, pickupAddress, dropoffAddress, fare } = req.body;
      
      if (!rideId || !fare) {
        return res.status(400).json({ message: "Ride ID and fare are required" });
      }

      const blkRide = await storage.getRide(rideId).catch(() => null);
      const blkRegion = await getRegionByCode((blkRide as any)?.regionCode || "AE").catch(() => null);
      const blkFeePercent = blkRegion ? blkRegion.platformFeePercent : 10;
      const feeBreakdown = calculateFeeBreakdown(parseFloat(fare), blkFeePercent);

      const result = await recordRideToBlockchain({
        rideId,
        customerId: customerId || "anonymous",
        driverId: driverId || "pending",
        pickupAddress: pickupAddress || "",
        dropoffAddress: dropoffAddress || "",
        fare: parseFloat(fare),
        platformFee: feeBreakdown.platformFee,
        driverShare: feeBreakdown.driverShare,
        timestamp: new Date(),
      });

      res.json({
        ...result,
        feeBreakdown,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/blockchain/verify/:rideHash", async (req, res) => {
    try {
      const { rideHash } = req.params;
      const verification = await verifyRideOnChain(rideHash);
      res.json({
        success: true,
        ...verification,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/blockchain/transparency-report", async (req, res) => {
    try {
      const { rideId, pricing } = req.body;
      
      if (!rideId || !pricing) {
        return res.status(400).json({ message: "Ride ID and pricing data are required" });
      }

      const report = generateTransparencyReport(rideId, pricing);
      res.json({
        success: true,
        report,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/auth/register-driver", async (req, res) => {
    try {
      const { email, password, name, phone, licenseNumber } = req.body;
      
      if (!email || !password || !name) {
        return res.status(400).json({ message: "Email, password, and name are required" });
      }

      const existing = await storage.getUserByEmail(email);
      if (existing) {
        return res.status(400).json({ message: "Email already registered" });
      }

      const user = await storage.createUser({
        id: uuidv4(),
        email,
        password: hashPassword(password),
        name,
        phone: phone || null,
        role: "driver",
      });

      // Close the loop: if this phone was a driver lead, mark it joined.
      if (phone) matchDriverLeadByPhone(phone, user.id).catch(() => {});

      const driver = await storage.createDriver({
        id: uuidv4(),
        userId: user.id,
        licenseNumber: licenseNumber || null,
      });

      const token = randomBytes(32).toString("hex");
      
      import("./telegramBot").then(({ sendDriverWelcomeSequence }) => {
        sendDriverWelcomeSequence(driver.id, name).catch(console.error);
      });
      import("./whatsappBot").then(({ sendDriverWelcomeSequenceWhatsApp }) => {
        sendDriverWelcomeSequenceWhatsApp(driver.id, name).catch(console.error);
      });

      res.json({
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          phone: user.phone,
          role: user.role,
        },
        driver,
        token,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message || "Driver registration failed" });
    }
  });

  app.get("/api/drivers/me", requireAuth, async (req: any, res) => {
    try {
      const userId = req.userId;
      let driver = await storage.getDriverByUserId(userId);
      // Phone-signup drivers get role "driver" before a driver record exists.
      // Auto-create a pending record so the driver dashboard loads instead of 404ing.
      if (!driver && req.userRole === "driver") {
        driver = await storage.getOrCreateDriver(userId, { status: "pending", isOnline: false });
      }
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      const vehicles = await storage.getDriverVehicles(driver.id);
      const vehicle = vehicles.find((v) => v.isActive) || vehicles[0] || null;
      // Completed FREE prayer rides — shown as a badge on the driver profile.
      let prayerRideCount = 0;
      try {
        const [prayerStats] = await db
          .select({ n: count() })
          .from(prayerRideDispatches)
          .innerJoin(rides, eq(rides.id, prayerRideDispatches.rideId))
          .where(and(eq(rides.driverId, driver.id), eq(rides.status, "completed")));
        prayerRideCount = Number(prayerStats?.n || 0);
      } catch {}
      res.json({ ...driver, vehicle, vehicles, prayerRideCount });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.patch("/api/drivers/status", requireAuth, async (req: any, res) => {
    try {
      const { isOnline, lat, lng, evReady } = req.body;
      let driver = await storage.getDriverByUserId(req.userId);
      // Phone-signup drivers get role "driver" before a driver record exists.
      // Auto-create a pending record so they can come online instead of 404ing.
      if (!driver && req.userRole === "driver") {
        driver = await storage.getOrCreateDriver(req.userId, {
          status: "pending",
          isOnline: false,
          currentLat: lat != null ? lat.toString() : null,
          currentLng: lng != null ? lng.toString() : null,
        });
      }
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }

      const wasOffline = !driver.isOnline;
      const updateData: any = {
        isOnline,
        currentLat: lat,
        currentLng: lng,
      };
      // EV-ready mode: set when going online as EV-ready, always cleared when going offline.
      if (!isOnline) {
        updateData.evReady = false;
        updateData.evReadyAt = null;
      } else if (typeof evReady === "boolean") {
        updateData.evReady = evReady;
        updateData.evReadyAt = evReady ? new Date() : null;
      }
      const updatedDriver = await storage.updateDriver(driver.id, updateData);
      // Going online counts as the first heartbeat of this authenticated session.
      if (isOnline) {
        await recordDriverHeartbeat(req.userId, String(req.headers.authorization || "").slice(7)).catch(() => {});
      }

      let guarantee = null;
      if (isOnline && wasOffline) {
        const result = await guaranteeService.startGuarantee(driver.id, "AE");
        if (result.started && result.guarantee) {
          guarantee = result.guarantee;
        }
      } else if (!isOnline) {
        await guaranteeService.cancelGuarantee(driver.id);
      }

      res.json({ ...updatedDriver, guarantee });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Presence heartbeat from the authenticated T Driver app (every ~15s while online).
  app.post("/api/drivers/heartbeat", requireAuth, async (req: any, res) => {
    try {
      const ok = await recordDriverHeartbeat(req.userId, String(req.headers.authorization || "").slice(7));
      if (!ok) return res.status(404).json({ message: "Driver not found" });
      res.json({ ok: true, freshForMs: 30000 });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Temporary debug endpoint to check and approve driver
  app.get("/api/debug/driver-status/:phone", requireDebugToken, async (req, res) => {
    try {
      const { phone } = req.params;
      const user = await storage.getUserByPhone(phone);
      if (!user) {
        return res.json({ error: "User not found", phone });
      }
      const driver = await storage.getDriverByUserId(user.id);
      if (!driver) {
        return res.json({ error: "Driver record not found", phone, userId: user.id });
      }
      res.json({
        userId: user.id,
        driverId: driver.id,
        phone: user.phone,
        role: user.role,
        driverStatus: driver.status,
        isOnline: driver.isOnline,
        name: user.name
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Approve a driver by phone number OR email (DEBUG/ADMIN ONLY)
  app.post("/api/debug/approve-driver/:identifier", requireDebugToken, async (req, res) => {
    try {
      const { identifier } = req.params;
      const user = identifier.includes("@")
        ? await storage.getUserByEmail(identifier.toLowerCase())
        : await storage.getUserByPhone(identifier);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }
      // Google-signup riders switching to driving may still be role=customer.
      if (user.role === "customer") {
        await storage.updateUser(user.id, { role: "driver" } as any);
      }
      // Create the driver record if the user signed up as a driver but never
      // got one (phone-signup accounts create the record lazily).
      const existing = await storage.getDriverByUserId(user.id);
      const created = !existing;
      const driver = await storage.getOrCreateDriver(user.id, { status: "pending", isOnline: false });
      const updated = await storage.updateDriver(driver.id, { status: "approved", isOnline: true });
      res.json({ success: true, created, driver: updated });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Assign pending rides to a driver (DEBUG ONLY)
  app.post("/api/debug/assign-rides/:driverId", requireDebugToken, async (req, res) => {
    try {
      const { driverId } = req.params;
      const pendingRides = await storage.getPendingRides();
      const unassigned = pendingRides.filter(r => !r.driverId);
      let assigned = 0;
      for (const ride of unassigned.slice(0, 10)) {
        await storage.updateRide(ride.id, { driverId });
        assigned++;
      }
      res.json({ success: true, assigned, total: unassigned.length });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Temporary debug endpoint to test pending rides
  app.get("/api/debug/pending-rides/:driverId", requireDebugToken, async (req, res) => {
    try {
      const { driverId } = req.params;
      const allRides = await storage.getPendingRides();
      const driverRides = allRides.filter(ride => ride.driverId === driverId);
      // Show unique driver IDs in all pending rides
      const uniqueDriverIds = [...new Set(allRides.map(r => r.driverId || 'null'))];
      res.json({
        total: allRides.length,
        forDriver: driverRides.length,
        driverId,
        uniqueDriverIdsInRides: uniqueDriverIds,
        sampleRides: allRides.slice(0, 5).map(r => ({ id: r.id, driverId: r.driverId, pickup: r.pickupAddress?.substring(0, 30) }))
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/drivers/pending-rides", requireAuth, async (req: any, res) => {
    try {
      // Verify user is an approved driver
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver || driver.status !== "approved") {
        return res.status(403).json({ message: "Only approved drivers can view pending rides" });
      }

      // Clear out abandoned/stale rides first so drivers never see dead requests.
      await storage.expireStaleRides();

      const allRides = await storage.getPendingRides();
      
      console.log(`[PENDING-RIDES] Driver ${driver.id} requesting rides. Total pending: ${allRides.length}`);
      console.log(`[PENDING-RIDES] Sample ride driverIds: ${allRides.slice(0,3).map(r => r.driverId).join(', ')}`);
      
      // Broadcast model: any approved driver can see open ride requests, not just
      // the single driver a ride was auto-matched to. This ensures rides booked
      // via the app OR Telegram always reach an available driver instead of being
      // stranded on one (possibly offline) account. First driver to accept wins.
      //
      // Shared/pooled rides are collapsed into ONE card per ready pool (combined
      // earnings + every stop) so a driver sees a single "2 riders sharing"
      // entry rather than separate cards. Still-forming pools (no co-rider yet)
      // are held back from the pool entirely.
      const { soloRides, sharedCards } = await buildSharedGroupCards(allRides);

      // Carless drivers (no active registered vehicle) only see Safe Driver
      // jobs — they drive the rider's own car. Drivers WITH a vehicle see
      // everything, including Safe Driver jobs.
      const pendingVehicles = await storage.getDriverVehicles(driver.id);
      const driverHasActiveVehicle = pendingVehicles.some((v: any) => v.isActive);
      let driverRides = driverHasActiveVehicle
        ? soloRides
        : soloRides.filter((r: any) => r.isSafeDriver);

      // Name Your Fare: expired offers disappear from the driver feed until
      // the rider raises their offer (which resets the expiry window).
      driverRides = driverRides.filter((r: any) => !(r.isNamedFare && isOfferExpired(r)));

      // Talk-to-the-car: a targeted ride stays reserved for its requested
      // driver until the window lapses — other drivers don't see it. After
      // expiry it joins the normal broadcast pool automatically.
      const targetNowMs = Date.now();
      driverRides = driverRides.filter((r: any) =>
        !r.targetDriverId ||
        r.targetDriverId === driver.id ||
        (r.targetExpiresAt && new Date(r.targetExpiresAt).getTime() <= targetNowMs)
      );
      
      console.log(`[PENDING-RIDES] Filtered rides for this driver: ${driverRides.length} solo + ${sharedCards.length} shared`);
      
      // Check if driver has an active PMGTH (Going Home) session
      const pmgthSession = await pmgthService.getActivePmgthSession(driver.id);
      
      let ridesToShow = driverRides;
      let pmgthCompatibilityMap: Map<string, { premiumAmount: number; premiumPercent: number; directionScore: number }> = new Map();
      
      // If driver has active PMGTH session, ONLY show direction-compatible rides
      if (pmgthSession) {
        // Only include rides that have valid coordinates for compatibility checking
        const ridesWithCoords = driverRides.filter(r => 
          r.pickupLat && r.pickupLng && r.dropoffLat && r.dropoffLng
        );
        
        const compatibleRides = await pmgthService.findCompatibleRides(
          pmgthSession,
          ridesWithCoords.map(r => ({
            id: r.id,
            pickupLat: String(r.pickupLat),
            pickupLng: String(r.pickupLng),
            dropoffLat: String(r.dropoffLat),
            dropoffLng: String(r.dropoffLng),
            estimatedFare: r.estimatedFare,
          }))
        );
        
        // Build a map of compatible ride IDs with their premium info
        const compatibleRideIds = new Set(compatibleRides.map(cr => cr.rideId));
        compatibleRides.forEach(cr => {
          pmgthCompatibilityMap.set(cr.rideId, {
            premiumAmount: cr.premiumAmount,
            premiumPercent: cr.premiumPercent,
            directionScore: cr.directionScore,
          });
        });
        
        // Filter to only show compatible rides from driver's assigned rides
        ridesToShow = driverRides.filter(ride => compatibleRideIds.has(ride.id));
      }

      // Prayer-Pause: within 30 min of a prayer the driver opted into, hide
      // long trips (they'd overlap prayer time) and float mosque-bound rides
      // to the top so the driver can still serve worshippers on the way.
      const prayerPause = await getDriverPrayerPauseState(driver);
      if (prayerPause.active) {
        const mosqueZones = await getMosqueHubZones();
        const isMosqueRide = (r: any) => isMosqueDestination(r.dropoffLat, r.dropoffLng, mosqueZones);
        ridesToShow = ridesToShow
          .filter((r: any) => isMosqueRide(r) || rideDistanceKm(r) <= LONG_TRIP_KM)
          .sort((a: any, b: any) => Number(isMosqueRide(b)) - Number(isMosqueRide(a)));
        console.log(`[PENDING-RIDES] Prayer-Pause active for driver ${driver.id} (${prayerPause.prayerLabel}) — ${ridesToShow.length} rides after filter`);
      }
      
      // Corridor group members collapse into ONE card carrying group pay terms.
      const { collapseCorridorGroups, driverRideTerms } = await import("./corridors");
      ridesToShow = (await collapseCorridorGroups(ridesToShow as any)) as any;

      // Enrich rides with customer info and PMGTH premium
      const enrichedRides = await Promise.all(ridesToShow.map(async (ride) => {
        let customerName = "Customer";
        let customerRating = 5.0;
        let customerTotalRides = 0;
        if (ride.customerId) {
          const customer = await storage.getUser(ride.customerId);
          customerName = customer?.name || customer?.email?.split("@")[0] || "Customer";
          // Rating from completed rides (default 5.0 for new customers)
          customerRating = 5.0;
          customerTotalRides = 0;
        }
        
        // Calculate distance if coordinates are available
        let distanceNum = 0;
        const pLat = parseFloat(String(ride.pickupLat || 0));
        const pLng = parseFloat(String(ride.pickupLng || 0));
        const dLat = parseFloat(String(ride.dropoffLat || 0));
        const dLng = parseFloat(String(ride.dropoffLng || 0));
        if (pLat && pLng && dLat && dLng) {
          const R = 6371;
          const latDiff = ((dLat - pLat) * Math.PI) / 180;
          const lngDiff = ((dLng - pLng) * Math.PI) / 180;
          const a = Math.sin(latDiff / 2) ** 2 + Math.cos((pLat * Math.PI) / 180) * Math.cos((dLat * Math.PI) / 180) * Math.sin(lngDiff / 2) ** 2;
          const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
          distanceNum = R * c;
        }
        
        // Calculate estimated duration (3 min/km average)
        const estimatedDuration = Math.round(distanceNum * 3);
        
        // Calculate fare per km
        const fare = parseFloat(String(ride.estimatedFare || 0));
        const farePerKm = distanceNum > 0 ? (fare / distanceNum).toFixed(2) : "0";
        
        // Get PMGTH premium info if applicable
        const pmgthInfo = pmgthCompatibilityMap.get(ride.id);
        
        return {
          id: ride.id,
          pickupAddress: ride.pickupAddress,
          dropoffAddress: ride.dropoffAddress,
          estimatedFare: ride.estimatedFare || "0",
          distance: distanceNum.toFixed(1) + " km",
          duration: estimatedDuration.toString(),
          farePerKm,
          customerName,
          customerRating,
          customerTotalRides,
          pickupLat: ride.pickupLat,
          pickupLng: ride.pickupLng,
          dropoffLat: ride.dropoffLat,
          dropoffLng: ride.dropoffLng,
          // Safe Driver job: the driver goes to the rider and drives the
          // RIDER'S OWN car to the destination (no driver vehicle needed).
          isSafeDriver: !!(ride as any).isSafeDriver,
          // Name Your Fare: rider proposed this price — driver can accept
          // as-is or send a counter-offer.
          isNamedFare: !!(ride as any).isNamedFare,
          riderProposedFare: (ride as any).riderProposedFare || null,
          offerExpiresAt: (ride as any).offerExpiresAt || null,
          // PMGTH premium info - driver earns this extra for direction-compatible rides
          isPmgthRide: !!pmgthInfo,
          pmgthPremiumAmount: pmgthInfo?.premiumAmount || 0,
          pmgthPremiumPercent: pmgthInfo?.premiumPercent || 0,
          pmgthDirectionScore: pmgthInfo?.directionScore || 0,
          // Corridor / arrival-deadline terms and the payout locked at booking.
          ...driverRideTerms(ride, {
            groupRiders: (ride as any).groupRiders || undefined,
            groupDriverPayMinor: (ride as any).groupDriverPayMinor ?? undefined,
          }),
        };
      }));
      
      // Append shared/pooled trips as combined cards. Skipped while the driver is
      // in a Going Home (PMGTH) session, which targets single direction-matched
      // solo rides rather than multi-stop pools. Carless drivers can't take
      // pooled trips either — those need the driver's own vehicle.
      const sharedEnriched = pmgthSession || !driverHasActiveVehicle
        ? []
        : await Promise.all(
            sharedCards.map(async (card) => {
              const stops = await Promise.all(
                card.stops.map(async (s, idx) => {
                  const m = await storage.getRide(s.rideId);
                  let riderName = `Rider ${idx + 1}`;
                  if (m?.customerId) {
                    const u = await storage.getUser(m.customerId);
                    riderName = u?.name || u?.email?.split("@")[0] || riderName;
                  }
                  return { ...s, riderName };
                }),
              );
              return {
                id: card.id,
                poolGroupId: card.poolGroupId,
                isShared: true,
                riderCount: card.riderCount,
                maxSeats: card.maxSeats,
                pickupAddress: card.pickupAddress,
                dropoffAddress: card.dropoffAddress,
                estimatedFare: card.combinedFare.toFixed(2),
                combinedFare: card.combinedFare,
                combinedDriverEarnings: card.combinedDriverEarnings,
                currency: card.currency,
                stops,
                pickupLat: card.pickupLat,
                pickupLng: card.pickupLng,
                dropoffLat: card.dropoffLat,
                dropoffLng: card.dropoffLng,
                customerName: `${card.riderCount} riders sharing`,
                customerRating: 5.0,
                customerTotalRides: 0,
                distance: "—",
                duration: "—",
                farePerKm: "0",
                isPmgthRide: false,
                pmgthPremiumAmount: 0,
                pmgthPremiumPercent: 0,
                pmgthDirectionScore: 0,
              };
            }),
          );

      res.json([...sharedEnriched, ...enrichedRides]);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/drivers/earnings", requireAuth, async (req: any, res) => {
    try {
      const { period } = req.query;
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      const earnings = await storage.getDriverEarnings(
        driver.id,
        period as string || "today"
      );
      res.json(earnings);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/drivers/monthly-yield", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      const earnings = await storage.getDriverEarnings(driver.id, "month");
      const monthlyYield = earnings?.totalEarnings || "0.00";
      res.json({ monthlyYield });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Admin routes - require admin role
  app.get("/api/admin/stats", requireAuth, requireRole("admin"), async (_req: any, res) => {
    try {
      const stats = await storage.getAdminStats();
      res.json(stats);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/users", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { role, page, limit } = req.query;
      const users = await storage.getAllUsers(
        role as string,
        parseInt(page as string) || 1,
        parseInt(limit as string) || 20
      );
      res.json(users);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/drivers", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { status, page, limit } = req.query;
      const drivers = await storage.getAllDrivers(
        status as string,
        parseInt(page as string) || 1,
        parseInt(limit as string) || 20
      );
      res.json(drivers);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.patch("/api/admin/drivers/:id/status", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { status } = req.body;
      const driver = await storage.updateDriver(req.params.id, { status });
      res.json(driver);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/rides", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { status, page, limit } = req.query;
      const rides = await storage.getAllRides(
        status as string,
        parseInt(page as string) || 1,
        parseInt(limit as string) || 20
      );
      res.json(rides);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.delete("/api/payment-methods/:id", async (req, res) => {
    try {
      await storage.deletePaymentMethod(req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/payment-methods/:id/default", async (req, res) => {
    try {
      const { userId } = req.body;
      await storage.setDefaultPaymentMethod(userId, req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Wallet routes - require auth and only allow access to own wallet
  app.post("/api/wallet/topup", requireAuth, async (req: any, res) => {
    try {
      const { amount, currency } = req.body;
      if (!amount || amount <= 0) {
        return res.status(400).json({ message: "Invalid amount" });
      }
      const result = await walletService.topUpWallet(req.userId, amount, currency || "AED");
      res.json({ success: true, newBalance: result.newBalance });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/wallet/balance/:userId", requireAuth, async (req: any, res) => {
    try {
      if (req.params.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      const user = await storage.getUser(req.params.userId);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      res.json({ balance: user.walletBalance || "0.00" });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/wallet/transactions/:userId", requireAuth, async (req: any, res) => {
    try {
      if (req.params.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      const transactions = await storage.getWalletTransactions(req.params.userId);
      res.json(transactions);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/wallet/summary/:userId", requireAuth, async (req: any, res) => {
    try {
      if (req.params.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      const summary = await walletService.getWalletSummary(req.params.userId, undefined);
      res.json(summary);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // HRS (HorseChain) token endpoints
  app.get("/api/hrs/token-info", async (_req, res) => {
    res.json(getHrsTokenInfo());
  });

  app.get("/api/wallet/hrs-balance", requireAuth, async (req: any, res) => {
    try {
      const user = await storage.getUser(req.userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      const walletAddress = (user as any).ethWalletAddress;
      if (!walletAddress) {
        return res.json({
          linked: false,
          balance: "0",
          balanceFormatted: "0.00",
          tokenInfo: getHrsTokenInfo(),
          message: "No Ethereum wallet linked. Add your wallet address to see your HRS balance.",
        });
      }

      const result = await getHrsBalance(walletAddress);
      return res.json({
        linked: true,
        walletAddress,
        ...result,
        tokenInfo: getHrsTokenInfo(),
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/wallet/link-eth-wallet", requireAuth, async (req: any, res) => {
    try {
      const { ethWalletAddress } = req.body;
      if (!ethWalletAddress) {
        return res.status(400).json({ message: "ethWalletAddress is required" });
      }
      if (!isValidEthAddress(ethWalletAddress)) {
        return res.status(400).json({ message: "Invalid Ethereum address format (must start with 0x, 42 characters)" });
      }
      await storage.updateUser(req.userId, { ethWalletAddress } as any);
      const result = await getHrsBalance(ethWalletAddress);
      return res.json({
        success: true,
        ethWalletAddress,
        hrsBalance: result.balance,
        hrsBalanceFormatted: result.balanceFormatted,
        tokenInfo: getHrsTokenInfo(),
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/wallet/hrs-platform-balance", requireAuth, async (req: any, res) => {
    try {
      const user = await storage.getUser(req.userId);
      if (!user || (user as any).role !== "admin") {
        return res.status(403).json({ message: "Admin access required" });
      }
      const result = await getPlatformHrsBalance();
      return res.json(result);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/drivers/:driverId/withdraw", requireAuth, async (req: any, res) => {
    try {
      const { driverId } = req.params;
      const { amount, currency } = req.body;
      
      const driver = await storage.getDriver(driverId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      if (driver.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      if (!amount || amount <= 0) {
        return res.status(400).json({ message: "Invalid withdrawal amount" });
      }

      const result = await walletService.processDriverWithdrawal(driverId, amount, currency || "AED");
      
      if (!result.success) {
        if (result.insufficientFunds) {
          return res.status(400).json({ message: "Insufficient wallet balance" });
        }
        return res.status(500).json({ message: "Withdrawal failed" });
      }

      res.json({ success: true, newBalance: result.newBalance });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/drivers/:driverId/wallet-summary", requireAuth, async (req: any, res) => {
    try {
      const { driverId } = req.params;
      const driver = await storage.getDriver(driverId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      if (driver.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      
      const summary = await walletService.getWalletSummary(undefined, driverId);
      res.json(summary);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/platform-financials", requireAuth, async (req: any, res) => {
    try {
      if (req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      const financials = await walletService.getPlatformFinancials();
      res.json(financials);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/rides/:id/pay", async (req, res) => {
    try {
      const { paymentMethod } = req.body;
      const ride = await storage.getRide(req.params.id);
      
      if (!ride) {
        return res.status(404).json({ message: "Ride not found" });
      }

      const existingPayment = await storage.getPaymentByRideId(ride.id);
      if (existingPayment && existingPayment.status === "completed") {
        return res.status(409).json({ 
          code: "ALREADY_PAID",
          message: "This ride has already been paid for" 
        });
      }

      const fare = parseFloat(ride.actualFare || ride.estimatedFare || "0");
      const user = await storage.getUser(ride.customerId);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      let paymentStatus = 'completed';

      if (paymentMethod === 'wallet') {
        const balance = parseFloat(user.walletBalance || "0");
        if (balance < fare) {
          return res.status(400).json({ message: "Insufficient wallet balance" });
        }
        await storage.updateUserWalletBalance(ride.customerId, -fare);

        await storage.createWalletTransaction({
          id: uuidv4(),
          userId: ride.customerId,
          rideId: ride.id,
          type: 'ride_payment',
          amount: (-fare).toFixed(2),
          status: 'completed',
          description: `Payment for ride to ${ride.dropoffAddress}`,
          completedAt: new Date(),
        });
      } else if (paymentMethod === 'usdt') {
        try {
          const minAmount = await nowPaymentsService.getMinimumPaymentAmount("usdttrc20");
          const estimatedUsdt = fare / 3.67;
          if (estimatedUsdt < minAmount) {
            return res.status(400).json({
              code: "AMOUNT_TOO_SMALL",
              message: `This fare is too small for USDT payment (minimum ~${(minAmount * 3.67).toFixed(0)} AED). Please use cash or wallet instead.`,
              minimumUsdt: minAmount,
            });
          }

          const orderId = `ride_${ride.id}_${Date.now()}`;
          const currency = (ride.currency || "AED").toLowerCase();
          
          const baseUrl = process.env.REPLIT_DEV_DOMAIN 
            ? `https://${process.env.REPLIT_DEV_DOMAIN}`
            : `https://${process.env.REPLIT_DOMAINS?.split(",")[0] || "localhost:5000"}`;

          const invoice = await nowPaymentsService.createInvoice({
            price: fare,
            currency: currency,
            orderId: orderId,
            description: `Ride payment: ${ride.pickupAddress} to ${ride.dropoffAddress}`,
            callbackUrl: `${baseUrl}/api/payments/nowpayments/ipn`,
            successUrl: `${baseUrl}/payment-success?type=${paymentMethod}`,
            cancelUrl: `${baseUrl}/payment-cancelled`,
          });

          paymentStatus = 'pending_crypto';

          await storage.createWalletTransaction({
            id: uuidv4(),
            userId: ride.customerId,
            rideId: ride.id,
            type: 'ride_payment',
            amount: (-fare).toFixed(2),
            status: 'pending',
            description: `USDT payment pending for ride to ${ride.dropoffAddress}`,
          });
        } catch (paymentError: any) {
          console.error("NOWPayments ride payment error:", paymentError);
          
          return res.status(402).json({ 
            code: "PAYMENT_ERROR",
            message: paymentError.message || "Payment processing failed. Please try another payment method.",
          });
        }
      } else if (paymentMethod === 'hrs') {
        // HRS (HorseChain ERC-20) — trust-first settlement.
        // The rider transfers HRS from their linked Ethereum wallet.
        // Platform records the payment as completed immediately.
        paymentStatus = 'completed';
        await storage.createWalletTransaction({
          id: uuidv4(),
          userId: ride.customerId,
          rideId: ride.id,
          type: 'ride_payment',
          amount: (-fare).toFixed(2),
          status: 'completed',
          description: `HRS token payment for ride to ${ride.dropoffAddress}`,
          completedAt: new Date(),
        });
      }

      const payment = await storage.createPayment({
        id: uuidv4(),
        rideId: ride.id,
        userId: ride.customerId,
        amount: fare.toFixed(2),
        method: paymentMethod,
        status: paymentStatus,
      });

      res.json({ success: true, payment });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Driver routes - require auth
  app.get("/api/drivers/by-user/:userId", requireAuth, async (req: any, res) => {
    try {
      // Users can only access their own driver info
      if (req.params.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      const driver = await storage.getDriverByUserId(req.params.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      res.json(driver);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/drivers/:driverId/wallet", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriver(req.params.driverId);
      if (!driver) {
        return res.status(404).json({ 
          code: "DRIVER_NOT_FOUND",
          message: "Driver not found" 
        });
      }
      // Verify driver owns this wallet
      if (driver.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ 
          code: "ACCESS_DENIED",
          message: "Access denied" 
        });
      }
      const transactions = await storage.getDriverTransactions(req.params.driverId);
      const payouts = await storage.getDriverPayouts(req.params.driverId);
      // Withdrawable balance is sourced from the vehicle wallet(s).
      const operatorBalance = await storage.getOperatorWalletBalance(req.params.driverId);
      
      // Calculate earnings breakdown
      const rideEarnings = transactions
        .filter(t => t.type === "ride_payment" && t.status === "completed")
        .reduce((sum, t) => sum + parseFloat(t.amount || "0"), 0);
      
      const tips = transactions
        .filter(t => t.type === "tip" && t.status === "completed")
        .reduce((sum, t) => sum + parseFloat(t.amount || "0"), 0);
      
      const bonuses = transactions
        .filter(t => (t.type as string) === "bonus" && t.status === "completed")
        .reduce((sum, t) => sum + parseFloat(t.amount || "0"), 0);
      
      const withdrawals = payouts
        .filter(p => p.status === "completed" || p.status === "processing")
        .reduce((sum, p) => sum + parseFloat(p.amount || "0"), 0);
      
      const pendingPayouts = payouts
        .filter(p => p.status === "pending" || (p.status as string) === "pending_bank_setup")
        .reduce((sum, p) => sum + parseFloat(p.amount || "0"), 0);
      
      // Derive the driver's operating region from their most recent ride so the
      // displayed commission split matches their market (e.g. BD = 5% fee).
      const driverRides = await storage.getRidesByDriver(req.params.driverId).catch(() => []);
      const driverRegionCode = driverRides.find(r => (r as any).regionCode)?.regionCode || "AE";
      const driverRegion = await getRegionByCode(driverRegionCode).catch(() => null);
      const walletFeePct = driverRegion?.platformFeePercent ?? 10;
      
      res.json({
        balance: operatorBalance.toFixed(2),
        totalEarnings: driver.totalEarnings || "0.00",
        totalTrips: driver.totalTrips || 0,
        cryptoWalletAddress: driver.cryptoWalletAddress || null,
        
        earningsBreakdown: {
          rideEarnings: rideEarnings.toFixed(2),
          tips: tips.toFixed(2),
          bonuses: bonuses.toFixed(2),
          totalWithdrawals: withdrawals.toFixed(2),
          pendingPayouts: pendingPayouts.toFixed(2),
        },
        
        platformInfo: {
          platformFeePercent: walletFeePct,
          driverSharePercent: 100 - walletFeePct,
          minPayoutAmount: 50,
          payoutMethods: ["bank", "crypto"],
        },
        
        transactions: transactions.slice(0, 50), // Last 50 transactions
        payouts: payouts.slice(0, 20), // Last 20 payouts
      });
    } catch (error: any) {
      res.status(500).json({ 
        code: "WALLET_ERROR",
        message: error.message 
      });
    }
  });

  // The vehicle is a programmable economic asset: its own wallet, identity and
  // reputation. Owner (operator who controls the vehicle's driver) or admin only.
  app.get("/api/vehicles/:vehicleId/wallet", requireAuth, async (req: any, res) => {
    try {
      const vehicle = await storage.getVehicle(req.params.vehicleId);
      if (!vehicle) {
        return res.status(404).json({ code: "VEHICLE_NOT_FOUND", message: "Vehicle not found" });
      }
      const driver = vehicle.driverId ? await storage.getDriver(vehicle.driverId) : undefined;
      if ((!driver || driver.userId !== req.userId) && req.userRole !== "admin") {
        return res.status(403).json({ code: "ACCESS_DENIED", message: "Access denied" });
      }
      const transactions = await storage.getVehicleTransactions(req.params.vehicleId);
      res.json({
        identity: {
          id: vehicle.id,
          publicHandle: vehicle.publicHandle,
          nickname: vehicle.nickname,
          make: vehicle.make,
          model: vehicle.model,
          year: vehicle.year,
          color: vehicle.color,
          plateNumber: vehicle.plateNumber,
          type: vehicle.type,
          isElectric: vehicle.isElectric,
        },
        balance: vehicle.walletBalance || "0.00",
        totalEarnings: vehicle.totalEarnings || "0.00",
        totalTrips: vehicle.totalTrips || 0,
        reputationScore: vehicle.reputationScore || "5.00",
        ratingCount: vehicle.ratingCount || 0,
        transactions: transactions.slice(0, 50),
      });
    } catch (error: any) {
      res.status(500).json({ code: "VEHICLE_WALLET_ERROR", message: error.message });
    }
  });

  // AI car agent: the car speaks to its owner as a warm, first-person partner,
  // narrating real earnings, where it did well, what to do next, and its rank.
  // Owner (operator who controls the vehicle's driver) or admin only.
  app.get("/api/vehicles/:vehicleId/agent", requireAuth, async (req: any, res) => {
    try {
      const vehicle = await storage.getVehicle(req.params.vehicleId);
      if (!vehicle) {
        return res.status(404).json({ code: "VEHICLE_NOT_FOUND", message: "Vehicle not found" });
      }
      const driver = vehicle.driverId ? await storage.getDriver(vehicle.driverId) : undefined;
      if ((!driver || driver.userId !== req.userId) && req.userRole !== "admin") {
        return res.status(403).json({ code: "ACCESS_DENIED", message: "Access denied" });
      }

      const recentRides = await storage.getRecentVehicleRides(req.params.vehicleId, 15);
      const latest = recentRides[0];
      const regionCode = latest?.regionCode || "AE";

      // The car buckets its own hours in local time. UAE/Oman are UTC+4; the
      // other Gulf markets (KSA, Kuwait, Bahrain, Qatar) are UTC+3.
      const region = regionCode.toUpperCase();
      const utcOffsetMinutes = region.startsWith("AE") || region.startsWith("OM") ? 240 : 180;

      const [earnings, rank, milestones, earningPatterns] = await Promise.all([
        storage.getVehicleEarningsStats(req.params.vehicleId),
        storage.getVehicleWeeklyRank(req.params.vehicleId, regionCode),
        storage.getVehicleMilestones(req.params.vehicleId),
        storage.getVehicleEarningPatterns(req.params.vehicleId, utcOffsetMinutes),
      ]);

      // Real nearby hub demand signals. Prefer the car's latest known dropoff; for a
      // car with little/no ride history, fall back to the driver's current location,
      // then to the busiest hubs in its region — so even a brand-new car gets
      // nearby-hub guidance (busy hubs + their peak hours) for its first shift.
      let hubLat: number | null = null;
      let hubLng: number | null = null;
      if (latest?.dropoffLat && latest?.dropoffLng) {
        const la = parseFloat(latest.dropoffLat);
        const ln = parseFloat(latest.dropoffLng);
        if (!isNaN(la) && !isNaN(ln)) { hubLat = la; hubLng = ln; }
      }
      if ((hubLat === null || hubLng === null) && driver?.currentLat && driver?.currentLng) {
        const la = parseFloat(driver.currentLat);
        const ln = parseFloat(driver.currentLng);
        if (!isNaN(la) && !isNaN(ln)) { hubLat = la; hubLng = ln; }
      }

      let hubDemand: Array<{ name: string; distanceKm: number; recentRideCount: number; demandLevel: "high" | "medium" | "quiet"; peakHours?: string | null }> = [];
      try {
        if (hubLat !== null && hubLng !== null) {
          const nearby = await getHubsNearLocation(hubLat, hubLng, 15);
          hubDemand = nearby.slice(0, 3).map((h) => {
            const score = parseFloat((h as any).avgDemandScore || "0");
            const demandLevel: "high" | "medium" | "quiet" =
              h.recentRideCount >= 3 || score >= 70 ? "high" : h.recentRideCount >= 1 || score >= 40 ? "medium" : "quiet";
            return {
              name: h.name,
              distanceKm: Math.round(h.distance * 10) / 10,
              recentRideCount: h.recentRideCount,
              demandLevel,
              peakHours: (h as any).peakHours ?? null,
            };
          });
        }
        // No usable coordinates yet (brand-new car, driver hasn't shared location):
        // surface the busiest known hubs in the car's country as a starting point.
        // Hub region codes are emirate/city level ("AE-DU", "SA-RY"), so we match on
        // the country prefix taken from the car's region ("AE-DU" or "AE" -> "AE").
        if (hubDemand.length === 0) {
          const countryPrefix = region.split("-")[0];
          const regionHubs = await db
            .select()
            .from(hubs)
            .where(and(like(hubs.regionCode, `${countryPrefix}%`), eq(hubs.status, "active")))
            .orderBy(desc(hubs.avgDemandScore))
            .limit(3);
          hubDemand = regionHubs.map((h) => {
            const score = parseFloat(h.avgDemandScore || "0");
            const demandLevel: "high" | "medium" | "quiet" =
              score >= 70 ? "high" : score >= 40 ? "medium" : "quiet";
            return {
              name: h.name,
              distanceKm: 0,
              recentRideCount: 0,
              demandLevel,
              peakHours: h.peakHours ?? null,
            };
          });
        }
      } catch (err) {
        console.error("[carAgent] hub demand lookup failed:", err);
      }

      // Car Ladder: deterministic ring numbers computed server-side; the LLM
      // only ever phrases around them (honesty guard covers ladder figures).
      let ladder: Awaited<ReturnType<typeof getLadderStatus>> | null = null;
      if (driver) {
        ladder = await getLadderStatus(driver.id, regionCode).catch(() => null);
      }

      const summary = await generateCarAgentSummary({ vehicle, earnings, recentRides, rank, regionCode, hubDemand, milestones, earningPatterns, ladder: ladder || undefined });
      res.json({
        name: (vehicle.nickname && vehicle.nickname.trim()) || `${vehicle.make} ${vehicle.model}`,
        nickname: vehicle.nickname,
        publicHandle: vehicle.publicHandle,
        latestMilestone: milestones[0] ?? null,
        ladder,
        ...summary,
      });
    } catch (error: any) {
      res.status(500).json({ code: "CAR_AGENT_ERROR", message: error.message });
    }
  });

  // ===================== The Car Ladder =====================
  // Driver-facing: ring status, target change, claim. Deterministic engine in
  // server/carLadder.ts; accrual fires only from the persisted completion
  // transition in PATCH /api/rides/:id.

  app.get("/api/ladder/me", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) return res.status(404).json({ code: "DRIVER_NOT_FOUND", message: "Driver profile not found" });
      const me = await storage.getUser(req.userId);
      const status = await getLadderStatus(driver.id, me?.regionCode || "AE");
      res.json(status);
    } catch (error: any) {
      res.status(500).json({ code: "LADDER_ERROR", message: error.message });
    }
  });

  app.post("/api/ladder/me/target", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) return res.status(404).json({ code: "DRIVER_NOT_FOUND", message: "Driver profile not found" });
      const { vehicleId } = req.body || {};
      if (!vehicleId || typeof vehicleId !== "string") {
        return res.status(400).json({ code: "BAD_REQUEST", message: "vehicleId is required" });
      }
      const me = await storage.getUser(req.userId);
      const result = await changeTarget(driver.id, vehicleId, me?.regionCode || "AE");
      if (!result.ok) return res.status(400).json({ code: "TARGET_CHANGE_FAILED", message: result.error });
      res.json(await getLadderStatus(driver.id, me?.regionCode || "AE"));
    } catch (error: any) {
      res.status(500).json({ code: "LADDER_ERROR", message: error.message });
    }
  });

  app.post("/api/ladder/me/claim", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) return res.status(404).json({ code: "DRIVER_NOT_FOUND", message: "Driver profile not found" });
      const result = await claimGoal(driver.id);
      if (!result.ok) return res.status(400).json({ code: "CLAIM_FAILED", message: result.error });
      const me = await storage.getUser(req.userId);
      const status = await getLadderStatus(driver.id, me?.regionCode || "AE");
      res.json({
        ...status,
        hrsPayout: result.txHash ? {
          txHash: result.txHash,
          explorerUrl: result.explorerUrl,
          amount: result.hrsAmount,
          toAddress: result.ethAddress,
        } : null,
      });
    } catch (error: any) {
      res.status(500).json({ code: "LADDER_ERROR", message: error.message });
    }
  });

  // Admin: total goal liability, economics config, and the accrual kill-switch.
  app.get("/api/ladder/admin/liability", requireAdmin, async (_req: any, res) => {
    try {
      res.json(await getLadderLiability());
    } catch (error: any) {
      res.status(500).json({ code: "LADDER_ERROR", message: error.message });
    }
  });

  app.get("/api/ladder/admin/settings", requireAdmin, async (_req: any, res) => {
    try {
      res.json(await getLadderSettings());
    } catch (error: any) {
      res.status(500).json({ code: "LADDER_ERROR", message: error.message });
    }
  });

  app.patch("/api/ladder/admin/settings", requireAdmin, async (req: any, res) => {
    try {
      const { savePercent, unitsPerCurrency, accrualPaused } = req.body || {};
      const updated = await updateLadderSettings({
        savePercent: savePercent !== undefined ? parseFloat(savePercent) : undefined,
        unitsPerCurrency: unitsPerCurrency !== undefined ? parseFloat(unitsPerCurrency) : undefined,
        accrualPaused: accrualPaused !== undefined ? !!accrualPaused : undefined,
      });
      res.json(updated);
    } catch (error: any) {
      res.status(500).json({ code: "LADDER_ERROR", message: error.message });
    }
  });

  // Dealer handoff: list pre-qualified claims + mark fulfilled. Guarded the
  // same way as the other back-office APIs (admin bearer session); the /dealer
  // web page authenticates client-side against these, like /admin does.
  app.get("/api/ladder/dealer/claims", requireAdmin, async (_req: any, res) => {
    try {
      res.json({ claims: await listDealerClaims() });
    } catch (error: any) {
      res.status(500).json({ code: "LADDER_ERROR", message: error.message });
    }
  });

  app.post("/api/ladder/dealer/claims/:goalId/fulfill", requireAdmin, async (req: any, res) => {
    try {
      const note = typeof req.body?.note === "string" ? req.body.note.slice(0, 500) : undefined;
      const result = await fulfillClaim(req.params.goalId, note);
      if (!result.ok) return res.status(400).json({ code: "FULFILL_FAILED", message: result.error });
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ code: "LADDER_ERROR", message: error.message });
    }
  });

  // The car's living-profile timeline: real milestones derived from completed
  // rides and ratings (first trip, trip-count badges, best earning day, the area
  // it knows best, reputation). Owner (operator) or admin only.
  app.get("/api/vehicles/:vehicleId/milestones", requireAuth, async (req: any, res) => {
    try {
      const vehicle = await storage.getVehicle(req.params.vehicleId);
      if (!vehicle) {
        return res.status(404).json({ code: "VEHICLE_NOT_FOUND", message: "Vehicle not found" });
      }
      const driver = vehicle.driverId ? await storage.getDriver(vehicle.driverId) : undefined;
      if ((!driver || driver.userId !== req.userId) && req.userRole !== "admin") {
        return res.status(403).json({ code: "ACCESS_DENIED", message: "Access denied" });
      }
      const milestones = await storage.getVehicleMilestones(req.params.vehicleId);
      res.json({ milestones });
    } catch (error: any) {
      res.status(500).json({ code: "VEHICLE_MILESTONES_ERROR", message: error.message });
    }
  });

  // Let an operator name their car so the agent speaks as that named car.
  app.patch("/api/vehicles/:vehicleId/nickname", requireAuth, async (req: any, res) => {
    try {
      const vehicle = await storage.getVehicle(req.params.vehicleId);
      if (!vehicle) {
        return res.status(404).json({ code: "VEHICLE_NOT_FOUND", message: "Vehicle not found" });
      }
      const driver = vehicle.driverId ? await storage.getDriver(vehicle.driverId) : undefined;
      if ((!driver || driver.userId !== req.userId) && req.userRole !== "admin") {
        return res.status(403).json({ code: "ACCESS_DENIED", message: "Access denied" });
      }

      const raw = typeof req.body?.nickname === "string" ? req.body.nickname.trim() : "";
      if (raw.length > 40) {
        return res.status(400).json({ code: "VALIDATION_ERROR", message: "Nickname must be 40 characters or fewer" });
      }
      const nickname = raw.length > 0 ? raw : null;
      const updated = await storage.updateVehicle(req.params.vehicleId, { nickname });
      res.json({ nickname: updated?.nickname ?? null });
    } catch (error: any) {
      res.status(500).json({ code: "VEHICLE_NICKNAME_ERROR", message: error.message });
    }
  });

  app.post("/api/drivers/:driverId/payout", requireAuth, async (req: any, res) => {
    try {
      const { amount, method = "bank" } = req.body;
      const driver = await storage.getDriver(req.params.driverId);
      
      if (!driver) {
        return res.status(404).json({ 
          code: "DRIVER_NOT_FOUND",
          message: "Driver account not found" 
        });
      }
      
      // Verify driver owns this wallet
      if (driver.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ 
          code: "ACCESS_DENIED",
          message: "You can only withdraw from your own wallet" 
        });
      }

      const balance = await storage.getOperatorWalletBalance(req.params.driverId);
      const requestedAmount = parseFloat(amount);

      // Validation with comprehensive error codes
      if (isNaN(requestedAmount) || requestedAmount <= 0) {
        return res.status(400).json({ 
          code: "INVALID_AMOUNT",
          message: "Please enter a valid withdrawal amount" 
        });
      }

      const MIN_PAYOUT = 50; // Minimum 50 AED
      if (requestedAmount < MIN_PAYOUT) {
        return res.status(400).json({ 
          code: "BELOW_MINIMUM",
          message: `Minimum withdrawal is AED ${MIN_PAYOUT}`,
          minimumAmount: MIN_PAYOUT,
        });
      }

      if (balance < requestedAmount) {
        return res.status(400).json({ 
          code: "INSUFFICIENT_BALANCE",
          message: `Insufficient balance. You have AED ${balance.toFixed(2)} available.`,
          availableBalance: balance,
          requestedAmount,
        });
      }

      let payoutStatus: "pending" | "completed" | "failed" | "processing" = "pending";

      if (method === "usdt") {
        payoutStatus = "processing";
      } else if (method === "bank") {
        payoutStatus = "pending";
      }

      // Deduct from the vehicle wallet(s) — the operator's source of truth.
      await storage.debitOperatorWallet(req.params.driverId, requestedAmount);

      const payout = await storage.createDriverPayout({
        id: uuidv4(),
        driverId: req.params.driverId,
        amount: requestedAmount.toFixed(2),
        method: method,
        status: payoutStatus,
        stripePayoutId: null,
      });

      await storage.createWalletTransaction({
        id: uuidv4(),
        driverId: req.params.driverId,
        type: 'withdrawal',
        amount: requestedAmount.toFixed(2),
        status: payoutStatus === "processing" ? "completed" : "pending",
        description: method === "bank" 
          ? `Bank withdrawal - ${payoutStatus === "pending_bank_setup" ? "awaiting bank setup" : "processing"}`
          : `Withdrawal request`,
        completedAt: payoutStatus === "processing" ? new Date() : undefined,
      });

      res.json({ 
        success: true, 
        payout,
        message: payoutStatus === "pending_bank_setup" 
          ? "Payout requested. Please set up your bank account to receive funds."
          : payoutStatus === "processing"
          ? "Payout is being processed and will arrive in 2-3 business days."
          : "Payout request submitted for review.",
        newBalance: (balance - requestedAmount).toFixed(2),
      });
    } catch (error: any) {
      console.error("Payout error:", error);
      res.status(500).json({ 
        code: "PAYOUT_ERROR",
        message: "Failed to process payout. Please try again." 
      });
    }
  });

  // USDT Crypto Payout for Drivers
  app.post("/api/drivers/:driverId/crypto-payout", requireAuth, async (req: any, res) => {
    try {
      if (!cryptoEnabled()) {
        return res.status(503).json({
          code: "CRYPTO_DISABLED",
          message: "Crypto payouts are currently off. Please use a bank withdrawal instead.",
        });
      }
      const { amount, walletAddress } = req.body;
      const driver = await storage.getDriver(req.params.driverId);
      
      if (!driver) {
        return res.status(404).json({ 
          code: "DRIVER_NOT_FOUND",
          message: "Driver account not found" 
        });
      }
      
      if (driver.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ 
          code: "ACCESS_DENIED",
          message: "You can only withdraw from your own wallet" 
        });
      }

      const balance = await storage.getOperatorWalletBalance(req.params.driverId);
      const requestedAmount = parseFloat(amount);

      const MIN_CRYPTO_PAYOUT = 10;
      if (isNaN(requestedAmount) || requestedAmount < MIN_CRYPTO_PAYOUT) {
        return res.status(400).json({ 
          code: "BELOW_MINIMUM",
          message: `Minimum USDT withdrawal is ${MIN_CRYPTO_PAYOUT} USDT`,
          minimumAmount: MIN_CRYPTO_PAYOUT,
        });
      }

      if (balance < requestedAmount) {
        return res.status(400).json({ 
          code: "INSUFFICIENT_BALANCE",
          message: `Insufficient balance. You have AED ${balance.toFixed(2)} available.`,
          availableBalance: balance,
          requestedAmount,
        });
      }

      const { sendUsdtPayout, isWalletConfigured } = await import("./blockchain");
      
      if (!isWalletConfigured()) {
        return res.status(503).json({ 
          code: "CRYPTO_NOT_CONFIGURED",
          message: "USDT payouts are temporarily unavailable. Please try bank withdrawal or contact support." 
        });
      }

      const targetAddress = walletAddress || driver.cryptoWalletAddress;
      if (!targetAddress) {
        return res.status(400).json({ 
          code: "NO_WALLET_ADDRESS",
          message: "Please add your USDT wallet address in settings first" 
        });
      }

      // Validate wallet address format (basic Ethereum/Polygon address check)
      if (!/^0x[a-fA-F0-9]{40}$/.test(targetAddress)) {
        return res.status(400).json({ 
          code: "INVALID_WALLET_ADDRESS",
          message: "Invalid wallet address format. Please enter a valid Polygon (MATIC) address." 
        });
      }

      await storage.debitOperatorWallet(req.params.driverId, requestedAmount);

      const payout = await storage.createDriverPayout({
        id: uuidv4(),
        driverId: req.params.driverId,
        amount: requestedAmount.toString(),
        method: 'crypto',
        status: 'processing',
        cryptoWalletAddress: targetAddress,
      });

      const result = await sendUsdtPayout(targetAddress, requestedAmount);

      if (result.success) {
        await storage.updateDriverPayout(payout.id, {
          status: 'completed',
          txHash: result.txHash,
          completedAt: new Date(),
        });

        await storage.createWalletTransaction({
          id: uuidv4(),
          driverId: req.params.driverId,
          type: 'withdrawal',
          amount: requestedAmount.toString(),
          status: 'completed',
          description: `USDT withdrawal to ${targetAddress.slice(0, 8)}...${targetAddress.slice(-6)}`,
        });

        res.json({ 
          success: true, 
          payout: { ...payout, txHash: result.txHash, status: 'completed' },
          explorerUrl: result.explorerUrl,
          message: `Successfully sent ${requestedAmount} USDT`,
        });
      } else {
        await storage.creditOperatorWallet(req.params.driverId, requestedAmount);
        await storage.updateDriverPayout(payout.id, {
          status: 'failed',
          failureReason: result.message,
        });

        res.status(500).json({ message: result.message });
      }
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.patch("/api/drivers/:driverId/crypto-wallet", requireAuth, async (req: any, res) => {
    try {
      const { walletAddress } = req.body;
      const driver = await storage.getDriver(req.params.driverId);
      
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      
      if (driver.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }

      const { ethers } = await import("ethers");
      if (!ethers.isAddress(walletAddress)) {
        return res.status(400).json({ message: "Invalid wallet address format" });
      }

      await storage.updateDriver(req.params.driverId, { cryptoWalletAddress: walletAddress });
      res.json({ success: true, message: "Crypto wallet address updated" });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.patch("/api/drivers/vehicle", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver profile not found" });
      }

      const { make, model, year, color, plateNumber, type, photoFront, photoSide, autoVerify, isElectric } = req.body;
      
      const vehicles = await storage.getDriverVehicles(driver.id);
      let vehicle = vehicles[0];

      const user = await storage.getUser(driver.userId);
      const regionCode = user?.regionCode || "BD";

      const { verifyMultipleVehicleImages, mapCategoryToVehicleType } = await import("./vehicleVerification");

      let aiResult = null;
      if (autoVerify && photoFront) {
        const imagesToVerify = [photoFront, photoSide].filter(Boolean) as string[];
        if (imagesToVerify.length > 0) {
          aiResult = await verifyMultipleVehicleImages(imagesToVerify, regionCode);
        }
      }
      const ranAi = !!aiResult;

      // When a fresh scan ran, the AI-detected values win for identity fields - a
      // driver cannot override what the photo actually shows. The driver may only
      // fill in fields the AI left blank (e.g. a plate the camera couldn't read).
      const resolvedMake = aiResult?.make || make;
      const resolvedModel = aiResult?.model || model;
      const resolvedYear = aiResult?.year || year;
      const resolvedColor = aiResult?.color || color;
      const resolvedPlate = aiResult?.plateNumber || plateNumber;
      const resolvedType = (aiResult ? mapCategoryToVehicleType(aiResult.category) : undefined) || type;

      // A brand-new vehicle needs the required fields. If the photo didn't give us
      // enough, tell the app what's missing (with whatever we did detect) so the
      // driver can fill the gaps instead of seeing a generic failure.
      if (!vehicle) {
        const missing: string[] = [];
        if (!resolvedMake) missing.push("make");
        if (!resolvedModel) missing.push("model");
        if (!resolvedPlate) missing.push("plateNumber");
        if (!resolvedType) missing.push("type");
        if (missing.length > 0) {
          return res.status(422).json({
            message: "We found your car but couldn't read every detail from the photo. Please add the missing details and try again.",
            code: "VEHICLE_DETAILS_INCOMPLETE",
            details: {
              missingFields: missing,
              detected: aiResult ? {
                make: aiResult.make,
                model: aiResult.model,
                year: aiResult.year,
                color: aiResult.color,
                plateNumber: aiResult.plateNumber,
                type: mapCategoryToVehicleType(aiResult.category),
              } : null,
            },
          });
        }
      }

      // Verification-status integrity: a manual identity edit on an already-verified
      // vehicle drops it back to pending so details can't be silently spoofed.
      // Auto-grant: if no AI scan ran but all minimum required fields are present,
      // grant ai_verified so the driver can start receiving rides immediately —
      // this matches the intent of "auto-approve when details are submitted."
      const previousVerificationStatus: string = vehicle?.verificationStatus || "pending";
      let verificationStatus: "pending" | "ai_verified" | "admin_verified" | "rejected" =
        (vehicle?.verificationStatus as any) || "pending";
      let downgraded = false;
      if (ranAi) {
        verificationStatus = aiResult!.isValid ? "ai_verified" : "pending";
      } else if (vehicle) {
        const identityChanged =
          (!!resolvedMake && resolvedMake !== vehicle.make) ||
          (!!resolvedModel && resolvedModel !== vehicle.model) ||
          (!!resolvedPlate && resolvedPlate !== vehicle.plateNumber) ||
          (!!resolvedType && resolvedType !== vehicle.type);
        if (identityChanged && (verificationStatus === "ai_verified" || verificationStatus === "admin_verified")) {
          verificationStatus = "pending";
          downgraded = true;
        }
      }

      // Auto-grant verification when minimum required fields are present and no AI
      // scan ran (e.g. driver submits text details without uploading photos, or the
      // AI call was skipped). This lets drivers self-declare their vehicle and get
      // approved immediately rather than waiting for a manual admin review.
      if (!ranAi && !downgraded && verificationStatus === "pending") {
        const hasMinFields = !!(resolvedMake && resolvedModel && resolvedPlate && resolvedType);
        if (hasMinFields) {
          verificationStatus = "ai_verified";
        }
      }

      // Only set the verified timestamp on a fresh pass; clear it on a downgrade.
      // Leave it untouched (undefined) when nothing about verification changed.
      let aiVerifiedAt: Date | null | undefined = undefined;
      if (ranAi) {
        aiVerifiedAt = verificationStatus === "ai_verified" ? new Date() : null;
      } else if (downgraded) {
        aiVerifiedAt = null;
      }

      const vehicleData: any = {
        make: resolvedMake,
        model: resolvedModel,
        year: resolvedYear,
        color: resolvedColor,
        plateNumber: resolvedPlate,
        type: resolvedType,
        photoFront,
        photoSide,
        verificationStatus,
        aiCategory: aiResult?.category,
        aiConfidence: aiResult ? String(aiResult.confidence) : undefined,
        aiConditionScore: aiResult?.conditionScore,
        aiPassengerCapacity: aiResult?.passengerCapacity,
        aiIssues: aiResult?.issues?.length ? aiResult.issues.join("; ") : undefined,
        aiVerifiedAt,
        isElectric: typeof isElectric === "boolean" ? isElectric : undefined,
      };

      if (vehicle) {
        vehicle = await storage.updateVehicle(vehicle.id!, vehicleData);
      } else {
        const { v4: uuidv4 } = await import("uuid");
        vehicle = await storage.createVehicle({
          id: uuidv4(),
          driverId: driver.id,
          ...vehicleData,
        });
      }

      // Instant activation: verified vehicle status (AI scan OR self-declared details)
      // is the approval gate — the driver goes straight to "approved" and can receive
      // rides immediately, exactly like the admin-approval path does. No manual wait.
      let driverActivated = false;
      let driverStatus = driver.status;
      if (verificationStatus === "ai_verified" && driver.status === "pending") {
        await storage.updateDriver(driver.id, { status: "approved" });
        driverActivated = true;
        driverStatus = "approved";
      }

      // Drivers are auto-approved (owner decision), so losing vehicle verification
      // no longer drops a driver back to pending.

      res.json({ 
        ...vehicle, 
        verificationStatus,
        driverActivated,
        driverStatus,
        aiResult: aiResult ? {
          isValid: aiResult.isValid,
          confidence: aiResult.confidence,
          detected: {
            make: aiResult.make,
            model: aiResult.model,
            year: aiResult.year,
            color: aiResult.color,
            plateNumber: aiResult.plateNumber,
            type: mapCategoryToVehicleType(aiResult.category),
          },
          notes: aiResult.issues,
        } : null,
      });
    } catch (error: any) {
      console.error("Vehicle update error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/drivers/:driverId/payouts", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriver(req.params.driverId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      if (driver.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      const payouts = await storage.getDriverPayouts(req.params.driverId);
      res.json(payouts);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/drivers/:driverId/bank-accounts", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriver(req.params.driverId);
      if (driver && driver.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      const accounts = await storage.getDriverBankAccounts(req.params.driverId);
      res.json(accounts);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/drivers/:driverId/bank-accounts", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriver(req.params.driverId);
      if (driver && driver.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      const { bankName, last4, accountHolderName } = req.body;
      const account = await storage.createDriverBankAccount({
        id: uuidv4(),
        driverId: req.params.driverId,
        bankName,
        last4,
        accountHolderName,
        isDefault: true,
      });
      res.json(account);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Vehicle Verification AI Endpoints
  app.post("/api/vehicles/verify", requireAuth, async (req: any, res) => {
    try {
      const { imageUrl, imageUrls, regionCode = "BD" } = req.body;
      
      if (!imageUrl && (!imageUrls || imageUrls.length === 0)) {
        return res.status(400).json({ message: "At least one image URL is required" });
      }

      let result;
      if (imageUrls && imageUrls.length > 1) {
        result = await verifyMultipleVehicleImages(imageUrls, regionCode);
      } else {
        result = await verifyVehicleImage(imageUrl || imageUrls[0], regionCode);
      }

      res.json(result);
    } catch (error: any) {
      console.error("Vehicle verification error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/drivers/:driverId/vehicles", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriver(req.params.driverId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      if (driver.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }

      const { 
        type, make, model, year, color, plateNumber, 
        photo, photoFront, photoSide, photoInterior,
        autoVerify = true
      } = req.body;

      if (!type || !make || !model || !plateNumber) {
        return res.status(400).json({ message: "Type, make, model, and plate number are required" });
      }

      const user = await storage.getUser(driver.userId);
      const regionCode = user?.regionCode || "BD";

      let aiResult = null;
      let verificationStatus: "pending" | "ai_verified" | "admin_verified" | "rejected" = "pending";
      
      if (autoVerify && (photoFront || photo)) {
        const imagesToVerify = [photoFront, photoSide, photo].filter(Boolean) as string[];
        if (imagesToVerify.length > 0) {
          aiResult = await verifyMultipleVehicleImages(imagesToVerify, regionCode);
          verificationStatus = aiResult.isValid ? "ai_verified" : "pending";
        }
      }

      const vehicleId = uuidv4();
      const vehicle = await storage.createVehicle({
        id: vehicleId,
        driverId: req.params.driverId,
        type,
        make: aiResult?.make || make,
        model: aiResult?.model || model,
        year: aiResult?.year || year,
        color: aiResult?.color || color,
        plateNumber,
        photo,
        photoFront,
        photoSide,
        photoInterior,
        verificationStatus,
        aiCategory: aiResult?.category,
        aiConfidence: aiResult?.confidence?.toString(),
        aiConditionScore: aiResult?.conditionScore,
        aiPassengerCapacity: aiResult?.passengerCapacity,
        aiIssues: aiResult?.issues?.join(", "),
        aiVerifiedAt: aiResult?.isValid ? new Date() : null,
      });

      // Auto-approve the driver when AI verifies their first vehicle
      let driverActivated = false;
      if (verificationStatus === "ai_verified" && driver.status === "pending") {
        await storage.updateDriver(req.params.driverId, { status: "approved" });
        driverActivated = true;
      }

      res.json({ 
        vehicle, 
        verification: aiResult,
        driverActivated,
        driverStatus: driverActivated ? "approved" : driver.status,
        message: aiResult?.isValid 
          ? "Vehicle verified by AI successfully" 
          : "Vehicle submitted for manual review"
      });
    } catch (error: any) {
      console.error("Create vehicle error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/drivers/:driverId/vehicles", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriver(req.params.driverId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      if (driver.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }

      const vehicles = await storage.getDriverVehicles(req.params.driverId);
      res.json(vehicles);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.patch("/api/vehicles/:vehicleId", requireAuth, async (req: any, res) => {
    try {
      const vehicle = await storage.getVehicle(req.params.vehicleId);
      if (!vehicle) {
        return res.status(404).json({ message: "Vehicle not found" });
      }

      const driver = await storage.getDriver(vehicle.driverId);
      if (!driver || (driver.userId !== req.userId && req.userRole !== "admin")) {
        return res.status(403).json({ message: "Access denied" });
      }

      const { reVerify, ...updates } = req.body;

      if (reVerify && (updates.photoFront || updates.photo)) {
        const user = await storage.getUser(driver.userId);
        const imagesToVerify = [updates.photoFront, updates.photoSide, updates.photo].filter(Boolean) as string[];
        if (imagesToVerify.length > 0) {
          const aiResult = await verifyMultipleVehicleImages(imagesToVerify, user?.regionCode || "BD");
          updates.aiCategory = aiResult.category;
          updates.aiConfidence = aiResult.confidence?.toString();
          updates.aiConditionScore = aiResult.conditionScore;
          updates.aiPassengerCapacity = aiResult.passengerCapacity;
          updates.aiIssues = aiResult.issues?.join(", ");
          updates.verificationStatus = aiResult.isValid ? "ai_verified" : "pending";
          updates.aiVerifiedAt = aiResult.isValid ? new Date() : null;
          if (aiResult.make) updates.make = aiResult.make;
          if (aiResult.model) updates.model = aiResult.model;
          if (aiResult.color) updates.color = aiResult.color;
          if (aiResult.year) updates.year = aiResult.year;
        }
      }

      const updated = await storage.updateVehicle(req.params.vehicleId, updates);

      // Auto-approve the driver when AI re-verifies their vehicle
      let driverActivated = false;
      if (reVerify && updates.verificationStatus === "ai_verified" && driver.status === "pending") {
        await storage.updateDriver(vehicle.driverId, { status: "approved" });
        driverActivated = true;
      }

      res.json({ ...updated, driverActivated, driverStatus: driverActivated ? "approved" : driver.status });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Admin vehicle verification queue
  app.get("/api/admin/vehicles/pending", requireAdmin, async (req: any, res) => {
    try {
      const pendingVehicles = await storage.getPendingVehicleVerifications();
      
      const vehiclesWithDriverInfo = await Promise.all(
        pendingVehicles.map(async (vehicle) => {
          const driver = await storage.getDriver(vehicle.driverId);
          const user = driver ? await storage.getUser(driver.userId) : null;
          return {
            ...vehicle,
            driverName: user?.name,
            driverPhone: user?.phone,
            driverEmail: user?.email,
            regionCode: user?.regionCode,
          };
        })
      );

      res.json(vehiclesWithDriverInfo);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/admin/vehicles/:vehicleId/verify", requireVehicleVerificationAdmin, async (req: any, res) => {
    try {
      const { approved, notes, overrideType } = req.body;
      
      const vehicle = await storage.getVehicle(req.params.vehicleId);
      if (!vehicle) {
        return res.status(404).json({ message: "Vehicle not found" });
      }

      const updates: any = {
        verificationStatus: approved ? "admin_verified" : "rejected",
        adminVerifiedBy: req.userId,
        adminVerifiedAt: new Date(),
        adminNotes: notes,
      };

      if (overrideType) {
        updates.type = overrideType;
      }

      const updated = await storage.updateVehicle(req.params.vehicleId, updates);

      if (approved) {
        const driver = await storage.getDriver(vehicle.driverId);
        if (driver && driver.status === "pending") {
          await storage.updateDriver(vehicle.driverId, { status: "approved" });
        }
      }

      res.json({ 
        vehicle: updated, 
        message: approved ? "Vehicle approved" : "Vehicle rejected"
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/vehicles/stats", requireAdmin, async (req: any, res) => {
    try {
      const stats = await storage.getVehicleVerificationStats();
      res.json(stats);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/vehicles/by-region", requireAdmin, async (req: any, res) => {
    try {
      const regionStats = await storage.getVehiclesByRegion();
      res.json(regionStats);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/revenue", requireAdmin, async (req: any, res) => {
    try {
      const period = req.query.period as string || "week";
      
      let startDate: Date;
      const now = new Date();
      
      switch (period) {
        case "today":
          startDate = new Date(now.setHours(0, 0, 0, 0));
          break;
        case "week":
          startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
          break;
        case "month":
          startDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
          break;
        default:
          startDate = new Date(0);
      }

      const completedRides = await db.select()
        .from(rides)
        .where(
          and(
            eq(rides.status, "completed"),
            gte(rides.createdAt, startDate)
          )
        );

      let totalRevenue = 0;
      let cardRevenue = 0;
      let cryptoRevenue = 0;
      let cashRevenue = 0;
      const cityRevenue: Record<string, number> = {};

      const transactions: any[] = [];

      for (const ride of completedRides) {
        const platformFee = parseFloat(ride.platformFee || "0");
        totalRevenue += platformFee;

        const payment = await db.select().from(payments).where(eq(payments.rideId, ride.id)).limit(1);
        const paymentMethod = payment[0]?.method || "card";

        if (paymentMethod === "card") {
          cardRevenue += platformFee;
        } else if (paymentMethod === "usdt") {
          cryptoRevenue += platformFee;
        } else if (paymentMethod === "cash") {
          cashRevenue += platformFee;
        }

        const cityName = (ride as any).pickupCity || "Unknown";
        cityRevenue[cityName] = (cityRevenue[cityName] || 0) + platformFee;

        if (transactions.length < 20) {
          transactions.push({
            date: ride.completedAt || ride.createdAt,
            rideId: ride.id,
            totalFare: ride.estimatedFare,
            platformFee: platformFee,
            paymentMethod: paymentMethod
          });
        }
      }

      const cityBreakdown = Object.entries(cityRevenue)
        .map(([city, revenue]) => ({ city, revenue }))
        .sort((a, b) => b.revenue - a.revenue);

      res.json({
        totalRevenue,
        cardRevenue,
        cryptoRevenue,
        cashRevenue,
        totalRides: completedRides.length,
        cityBreakdown,
        transactions: transactions.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/vehicle-types", async (req, res) => {
    try {
      const regionCode = req.query.region as string || "BD";
      const vehicleTypes = [
        { id: "motorcycle", name: "Motorcycle", capacity: 1, icon: "motorcycle", regions: ["BD", "IN", "PK"] },
        { id: "cng", name: "CNG Auto", capacity: 3, icon: "car-outline", regions: ["BD"] },
        { id: "auto_rickshaw", name: "Auto Rickshaw", capacity: 3, icon: "car-outline", regions: ["IN", "PK"] },
        { id: "tuktuk", name: "Tuk-Tuk", capacity: 3, icon: "car-outline", regions: ["TH", "LK"] },
        { id: "economy", name: "Economy", capacity: 4, icon: "car", regions: ["all"] },
        { id: "comfort", name: "Comfort", capacity: 4, icon: "car-sport", regions: ["all"] },
        { id: "premium", name: "Premium", capacity: 4, icon: "car-sport-outline", regions: ["AE", "IN"] },
        { id: "suv", name: "SUV", capacity: 6, icon: "car", regions: ["all"] },
        { id: "minivan", name: "Minivan", capacity: 7, icon: "bus", regions: ["all"] },
        { id: "minibus", name: "Minibus", capacity: 12, icon: "bus", regions: ["all"] },
      ];

      const filtered = vehicleTypes.filter(
        v => v.regions.includes("all") || v.regions.includes(regionCode)
      );

      res.json(filtered);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/drivers/:driverId/ratings", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriver(req.params.driverId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      if (driver.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }
      
      const driverRatings = await storage.getDriverRatings(req.params.driverId);
      
      const ratingBreakdown: { [key: number]: number } = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
      driverRatings.forEach((r) => {
        if (r.rating >= 1 && r.rating <= 5) {
          ratingBreakdown[r.rating]++;
        }
      });
      
      // Batch fetch all unique customer IDs
      const uniqueUserIds = [...new Set(driverRatings.map(r => r.fromUserId))];
      const usersMap = new Map<string, { name?: string; email?: string }>();
      await Promise.all(uniqueUserIds.map(async (userId) => {
        const user = await storage.getUser(userId);
        if (user) {
          usersMap.set(userId, { name: user.name, email: user.email });
        }
      }));
      
      const enrichedRatings = driverRatings.map((rating) => {
        const customer = usersMap.get(rating.fromUserId);
        return {
          ...rating,
          customer: {
            name: customer?.name || customer?.email?.split("@")[0] || "Customer",
          },
        };
      });
      
      res.json({
        ratings: enrichedRatings,
        averageRating: driver.rating || "5.00",
        totalRatings: driverRatings.length,
        ratingBreakdown,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // NOWPayments Wallet Top-up (Card & USDT) — a crypto payment gateway; off
  // while ENABLE_FEATURES=crypto is unset, same as every other crypto surface.
  app.post("/api/payments/nowpayments/wallet-topup", requireAuth, async (req: any, res) => {
    try {
      if (!cryptoEnabled()) {
        return res.status(503).json({ message: "Crypto top-up is currently off. Please use cash or a bank transfer instead." });
      }
      const { amount, currency = "AED" } = req.body;
      
      if (!amount || amount <= 0) {
        return res.status(400).json({ message: "Valid amount is required" });
      }

      if (!nowPaymentsService.isAvailable()) {
        return res.status(503).json({ message: "USDT payments are not configured yet. Please use cash payment." });
      }

      const baseUrl = process.env.REPLIT_DEV_DOMAIN 
        ? `https://${process.env.REPLIT_DEV_DOMAIN}`
        : `https://${process.env.REPLIT_DOMAINS?.split(",")[0] || "localhost:5000"}`;

      const orderId = `wallet_${req.userId}_${Date.now()}`;
      
      const invoice = await nowPaymentsService.createInvoice({
        price: parseFloat(amount),
        currency: currency.toLowerCase(),
        orderId: orderId,
        description: `Travony Wallet Top-up: ${currency} ${amount}`,
        callbackUrl: `${baseUrl}/api/payments/nowpayments/ipn`,
        successUrl: `${baseUrl}/payment-success?type=usdt`,
        cancelUrl: `${baseUrl}/payment-cancelled`,
      });

      if (!invoice) {
        return res.status(500).json({ message: "Failed to create USDT payment invoice" });
      }

      res.json({
        invoiceId: invoice.id,
        invoiceUrl: invoice.invoice_url,
        amount: amount,
        currency: currency,
      });
    } catch (error: any) {
      console.error("NOWPayments wallet topup error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  // NOWPayments IPN (Instant Payment Notification) Webhook
  app.post("/api/payments/nowpayments/ipn", async (req, res) => {
    try {
      const payload = req.body;
      console.log("NOWPayments IPN received:", JSON.stringify(payload));

      // Webhook auth: the IPN now triggers ride dispatch + financial state, so when
      // an IPN secret is configured we REQUIRE a valid signature (reject missing or
      // bad ones). Without a secret (dev only) we accept but warn loudly.
      const signature = req.headers["x-nowpayments-sig"] as string;
      if (process.env.NOWPAYMENTS_IPN_SECRET) {
        if (!signature || !nowPaymentsService.verifyIpnSignature(payload, signature)) {
          console.warn("[IPN] Rejected: missing or invalid signature");
          return res.status(401).json({ message: "Invalid IPN signature" });
        }
      } else {
        console.warn("[IPN] NOWPAYMENTS_IPN_SECRET not set — accepting unsigned IPN (dev only)");
      }

      const status = payload.payment_status;
      const orderId = payload.order_id;

      if (!status || !orderId) {
        return res.status(400).json({ message: "Missing payment data" });
      }

      if (status === "finished" || status === "confirmed") {
        const parts = orderId.split("_");
        if (parts[0] === "wallet" && parts[1]) {
          const userId = parts[1];
          const amount = payload.price_amount || payload.outcome_amount;
          if (amount) {
            await walletService.topUpWallet(userId, parseFloat(amount), "AED");
            console.log(`Wallet topped up via NOWPayments: userId=${userId}, amount=${amount}`);
          }
        } else if (parts[0] === "ride" && parts[1]) {
          const rideId = parts[1];
          const ride = await storage.getRide(rideId);
          if (ride && ride.paymentStatus === "awaiting_payment") {
            // Up-front crypto booking (Telegram). Record the payment, then only
            // dispatch if the ride is still pending. The driver is credited later
            // at trip completion (shared PATCH handler) — never here — to avoid a
            // double payout. The status check makes this idempotent (a repeat IPN
            // finds paymentStatus already "paid" and does nothing).
            await storage.updateRide(rideId, { paymentStatus: "paid" });
            if (ride.status === "pending") {
              await notifyOnlineDriversOfNewRide(rideId).catch((e) =>
                console.error("[IPN] release broadcast error:", e),
              );
              import("./telegramRiderBot")
                .then((m) => m.notifyRiderPaymentConfirmed(rideId))
                .catch((e) => console.error("[IPN] rider confirm error:", e));
              console.log(`USDT ride prepaid & released to drivers: rideId=${rideId}`);
            } else {
              // Payment landed after the ride had already expired/cancelled. Do NOT
              // dispatch a dead ride; tell the rider so they can get a refund/rebook.
              import("./telegramRiderBot")
                .then((m) => m.notifyRiderPaymentExpired(rideId))
                .catch((e) => console.error("[IPN] rider expired-notify error:", e));
              console.warn(`USDT payment received for non-pending ride ${rideId} (status=${ride.status}) — not dispatching`);
            }
          } else if (ride && ride.driverId) {
            // Legacy/app USDT settlement: the driver is credited at trip completion
            // (PATCH /api/rides/:id). Here we only mark the payment record settled —
            // we deliberately do NOT credit the driver again to avoid a double payout.
            const existingPayment = await storage.getPaymentByRideId(rideId);
            if (existingPayment && existingPayment.status !== "completed") {
              await storage.updatePayment(existingPayment.id, { status: "completed" });
              console.log(`USDT ride payment marked settled (credit handled at completion): rideId=${rideId}`);
            }
          }
        }
      }

      res.json({ received: true });
    } catch (error: any) {
      console.error("NOWPayments IPN error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  // NOWPayments status check
  app.get("/api/payments/nowpayments/status", requireAuth, async (req: any, res) => {
    res.json({ 
      available: nowPaymentsService.isAvailable(),
      provider: "nowpayments",
    });
  });


  app.get("/api/payments/methods", async (req, res) => {
    res.json({
      methods: [
        { id: "cash", name: "Cash", icon: "cash-outline", available: true, description: "Pay driver directly" },
        { id: "wallet", name: "Wallet", icon: "wallet-outline", available: true, description: "Pay from your wallet balance" },
        { id: "card", name: "Card", icon: "card-outline", available: true, description: "Pay with debit or credit card via NOWPayments" },
        ...(cryptoEnabled() ? [{ id: "usdt", name: "USDT (Crypto)", icon: "logo-usd", available: true, description: "Pay with USDT stablecoin via NOWPayments" }] : []),
      ],
    });
  });

  // Driver crypto settings
  app.get("/api/driver/crypto-settings", requireAuth, requireRole("driver"), async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }

      const settings = await storage.getDriverCryptoSettings(driver.id);
      if (!settings) {
        return res.json({
          driverId: driver.id,
          usdtWalletAddress: null,
          preferredCurrency: "AED",
          isVerified: false,
        });
      }

      res.json(settings);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.put("/api/driver/crypto-settings", requireAuth, requireRole("driver"), async (req: any, res) => {
    try {
      const { usdtWalletAddress, preferredCurrency } = req.body;
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }

      let settings = await storage.getDriverCryptoSettings(driver.id);
      if (!settings) {
        settings = await storage.createDriverCryptoSettings({
          driverId: driver.id,
          usdtWalletAddress: usdtWalletAddress || null,
          preferredCurrency: preferredCurrency || "AED",
          isVerified: false,
        });
      } else {
        settings = await storage.updateDriverCryptoSettings(driver.id, {
          usdtWalletAddress: usdtWalletAddress || null,
          preferredCurrency: preferredCurrency || settings.preferredCurrency,
        });
      }

      res.json(settings);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Driver USDT balance
  app.get("/api/driver/usdt-balance", requireAuth, requireRole("driver"), async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }

      const balance = await storage.getDriverUsdtBalance(driver.id);
      res.json({ balance, currency: "USDT" });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Driver USDT withdrawal
  app.post("/api/driver/withdraw-usdt", requireAuth, requireRole("driver"), async (req: any, res) => {
    if (!cryptoEnabled()) {
      return res.status(410).json({ message: "USDT withdrawals are not available." });
    }
    try {
      const { amount } = req.body;
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }

      const cryptoSettings = await storage.getDriverCryptoSettings(driver.id);
      if (!cryptoSettings?.usdtWalletAddress) {
        return res.status(400).json({ message: "Please set up your USDT wallet address first" });
      }

      const balance = await storage.getDriverUsdtBalance(driver.id);
      if (amount <= 0 || amount > balance) {
        return res.status(400).json({ message: "Invalid withdrawal amount" });
      }

      const dbPayout = await storage.createDriverPayout({
        driverId: driver.id,
        amount: amount.toFixed(2),
        currency: "USDT",
        method: "crypto",
        status: "processing",
        cryptoWalletAddress: cryptoSettings.usdtWalletAddress,
        bitpayPayoutId: null,
      });

      await storage.createWalletTransaction({
        id: uuidv4(),
        driverId: driver.id,
        type: "withdrawal",
        amount: amount.toFixed(2),
        currency: "USDT",
        status: "pending",
        description: `USDT withdrawal to ${cryptoSettings.usdtWalletAddress.slice(0, 10)}...`,
        metadata: JSON.stringify({ payoutId: dbPayout.id }),
      });

      res.json({
        message: "Withdrawal initiated",
        payout: {
          id: dbPayout.id,
          amount,
          status: "processing",
          walletAddress: cryptoSettings.usdtWalletAddress,
        },
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Simulate payout complete (dev only)
  app.post("/api/driver/simulate-payout/:payoutId", requireAuth, requireRole("driver"), async (req: any, res) => {
    const isDev = process.env.NODE_ENV === "development";
    if (!isDev) {
      return res.status(403).json({ message: "Only available in development mode" });
    }

    try {
      const payout = await storage.getDriverPayout(req.params.payoutId);
      if (!payout) {
        return res.status(404).json({ message: "Payout not found" });
      }

      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver || payout.driverId !== driver.id) {
        return res.status(403).json({ message: "Access denied" });
      }

      const txHash = `0x${uuidv4().replace(/-/g, "")}`;
      await storage.updateDriverPayout(payout.id, {
        status: "completed",
        txHash,
        completedAt: new Date(),
      });

      res.json({ message: "Payout simulated", txHash });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Driver payouts history
  app.get("/api/driver/payouts", requireAuth, requireRole("driver"), async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }

      const payouts = await storage.getDriverPayouts(driver.id);
      res.json(payouts);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Comprehensive ride receipt endpoint
  app.get("/api/rides/:rideId/receipt", requireAuth, async (req: any, res) => {
    try {
      const ride = await storage.getRide(req.params.rideId);
      if (!ride) {
        return res.status(404).json({ 
          code: "RIDE_NOT_FOUND",
          message: "Ride not found" 
        });
      }

      // Access control
      const driver = await storage.getDriverByUserId(req.userId);
      const isCustomer = ride.customerId === req.userId;
      const isDriver = driver && ride.driverId === driver.id;
      const isAdmin = req.userRole === "admin";

      if (!isCustomer && !isDriver && !isAdmin) {
        return res.status(403).json({ 
          code: "ACCESS_DENIED",
          message: "You don't have access to this receipt" 
        });
      }

      if (ride.status !== "completed") {
        return res.status(400).json({ 
          code: "RIDE_NOT_COMPLETED",
          message: "Receipt only available for completed rides" 
        });
      }

      // Get payment record
      const paymentRecords = await db.select().from(payments).where(eq(payments.rideId, ride.id));
      const payment = paymentRecords[0];

      // Get user and driver info
      const customer = await storage.getUser(ride.customerId);
      const driverUser = ride.driverId ? await storage.getDriver(ride.driverId) : null;
      const driverProfile = driverUser ? await storage.getUser(driverUser.userId) : null;

      // Calculate fare breakdown (region-aware platform fee)
      const totalFare = parseFloat(ride.actualFare || ride.estimatedFare || "0");
      const receiptRegion = await getRegionByCode(ride.regionCode || "AE").catch(() => null);
      const receiptFeeRate = (receiptRegion ? receiptRegion.platformFeePercent : 10) / 100;
      const platformFee = totalFare * receiptFeeRate;
      const driverEarnings = totalFare * (1 - receiptFeeRate);
      
      // Get invoices
      const invoices = await storage.getRideInvoicesByRide(ride.id);
      const customerInvoice = invoices.find(i => i.invoiceType === "customer");

      const receipt = {
        receiptId: customerInvoice?.invoiceNumber || `RCP-${ride.id.substring(0, 8).toUpperCase()}`,
        rideId: ride.id,
        status: "paid",
        createdAt: ride.completedAt || ride.createdAt,
        
        trip: {
          pickupAddress: ride.pickupAddress,
          dropoffAddress: ride.dropoffAddress,
          distance: ride.distance,
          duration: ride.duration,
          startedAt: ride.startedAt,
          completedAt: ride.completedAt,
        },
        
        rider: {
          name: customer?.name || "Rider",
          phone: customer?.phone,
        },
        
        driver: driverProfile ? {
          name: driverProfile.name,
          phone: driverProfile.phone,
          rating: driverUser?.rating,
        } : null,
        
        payment: {
          method: payment?.method || ride.paymentMethod || "cash",
          status: payment?.status || "completed",
          processedAt: payment?.createdAt,
          paymentId: payment?.id,
        },
        
        fareBreakdown: {
          baseFare: totalFare,
          discount: 0,
          totalFare: totalFare,
          currency: ride.currency || "AED",
        },
        
        blockchain: ride.blockchainHash ? {
          hash: ride.blockchainHash,
          verified: !!ride.blockchainTxHash,
          txHash: ride.blockchainTxHash,
        } : null,
        
        invoiceNumber: customerInvoice?.invoiceNumber,
      };

      res.json(receipt);
    } catch (error: any) {
      res.status(500).json({ 
        code: "RECEIPT_ERROR",
        message: error.message 
      });
    }
  });

  // Invoice endpoints
  app.get("/api/invoices/ride/:rideId", requireAuth, async (req: any, res) => {
    try {
      const { rideId } = req.params;
      const invoices = await storage.getRideInvoicesByRide(rideId);
      
      // Filter based on user role
      const ride = await storage.getRide(rideId);
      if (!ride) {
        return res.status(404).json({ message: "Ride not found" });
      }

      const driver = await storage.getDriverByUserId(req.userId);
      const isCustomer = ride.customerId === req.userId;
      const isDriver = driver && ride.driverId === driver.id;

      if (!isCustomer && !isDriver) {
        return res.status(403).json({ message: "Access denied" });
      }

      const filteredInvoices = invoices.filter(inv => {
        if (isCustomer && inv.invoiceType === "customer") return true;
        if (isDriver && inv.invoiceType === "driver") return true;
        return false;
      });

      res.json(filteredInvoices);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/invoices/:invoiceId", requireAuth, async (req: any, res) => {
    try {
      const invoice = await storage.getRideInvoice(req.params.invoiceId);
      if (!invoice) {
        return res.status(404).json({ message: "Invoice not found" });
      }

      // Verify access
      const driver = await storage.getDriverByUserId(req.userId);
      const isRecipient = invoice.recipientId === req.userId || 
                          (driver && invoice.recipientId === driver.id);

      if (!isRecipient) {
        return res.status(403).json({ message: "Access denied" });
      }

      res.json(invoice);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/invoices/my/customer", requireAuth, async (req: any, res) => {
    try {
      const invoices = await storage.getRideInvoicesByRecipient(req.userId, "customer");
      res.json(invoices);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/invoices/my/driver", requireAuth, requireRole("driver"), async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }

      const invoices = await storage.getRideInvoicesByRecipient(driver.id, "driver");
      res.json(invoices);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // HTML Invoice endpoint
  app.get("/api/invoices/:invoiceId/html", requireAuth, async (req: any, res) => {
    try {
      const invoice = await storage.getRideInvoice(req.params.invoiceId);
      if (!invoice) {
        return res.status(404).send("<html><body><h1>Invoice not found</h1></body></html>");
      }

      // Verify access - same validation as JSON endpoint
      const driver = await storage.getDriverByUserId(req.userId);
      const isRecipient = invoice.recipientId === req.userId || 
                          (driver && invoice.recipientId === driver.id);

      if (!isRecipient) {
        return res.status(403).send("<html><body><h1>Access Denied</h1><p>You do not have permission to view this invoice.</p></body></html>");
      }

      // Generate HTML invoice
      const ride = await storage.getRide(invoice.rideId);
      const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Travony Invoice ${invoice.invoiceNumber}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; color: #333; }
    .header { text-align: center; margin-bottom: 30px; }
    .logo { font-size: 28px; font-weight: bold; color: #00B14F; }
    .invoice-number { font-size: 14px; color: #666; margin-top: 10px; }
    .section { background: #f9f9f9; padding: 15px; border-radius: 8px; margin-bottom: 15px; }
    .section-title { font-weight: 600; margin-bottom: 10px; color: #00B14F; }
    .row { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid #eee; }
    .row:last-child { border-bottom: none; }
    .total { font-size: 20px; font-weight: bold; color: #00B14F; }
    .footer { text-align: center; margin-top: 30px; font-size: 12px; color: #999; }
    .blockchain { background: #f0f0ff; padding: 10px; border-radius: 4px; font-size: 12px; word-break: break-all; }
  </style>
</head>
<body>
  <div class="header">
    <div class="logo">Travony</div>
    <div class="invoice-number">Invoice #${invoice.invoiceNumber}</div>
    <div style="font-size: 12px; color: #999;">${new Date(invoice.createdAt).toLocaleDateString()}</div>
  </div>

  <div class="section">
    <div class="section-title">Trip Details</div>
    <div class="row"><span>Pickup</span><span>${ride?.pickupAddress || 'N/A'}</span></div>
    <div class="row"><span>Dropoff</span><span>${ride?.dropoffAddress || 'N/A'}</span></div>
    <div class="row"><span>Distance</span><span>${ride?.distance || '0'} km</span></div>
    <div class="row"><span>Duration</span><span>${ride?.duration || '0'} min</span></div>
  </div>

  <div class="section">
    <div class="section-title">Payment</div>
    ${invoice.invoiceType === 'driver' ? `
    <div class="row"><span>Ride Fare</span><span>${invoice.currency} ${parseFloat(invoice.subtotal || invoice.totalAmount || '0').toFixed(2)}</span></div>
    <div class="row"><span>Platform Fee${parseFloat(invoice.subtotal || '0') > 0 ? ` (${Math.round((parseFloat(invoice.platformFee || '0') / parseFloat(invoice.subtotal || '1')) * 100)}%)` : ''}</span><span>-${invoice.currency} ${invoice.platformFee || '0.00'}</span></div>
    <div class="row"><span>Your Earnings</span><span class="total" style="color: #00B14F; font-weight: bold;">${invoice.currency} ${invoice.totalAmount}</span></div>
    ` : `
    <div class="row"><span>Total Amount</span><span class="total">${invoice.currency} ${invoice.totalAmount}</span></div>
    `}
  </div>

  ${ride?.blockchainHash ? `
  <div class="section">
    <div class="section-title">Blockchain Verification</div>
    <div class="blockchain">
      <strong>Ride Hash:</strong><br>${ride.blockchainHash}
    </div>
  </div>
  ` : ''}

  <div class="footer">
    <p>Thank you for riding with Travony!</p>
    <p>Powered by blockchain technology for transparent pricing.</p>
  </div>
</body>
</html>`;
      
      res.setHeader("Content-Type", "text/html");
      res.send(html);
    } catch (error: any) {
      res.status(500).send(`<html><body><h1>Error loading invoice</h1><p>${error.message}</p></body></html>`);
    }
  });

  // ============ INTERNATIONAL REGION ROUTES ============

  // Initialize regions and service types on startup
  initializeRegions().catch(console.error);
  initializeServiceTypes().catch(console.error);

  // Get all available regions
  app.get("/api/regions", async (req, res) => {
    try {
      const allRegions = await getAllRegions();
      res.json(allRegions);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Get region by code
  app.get("/api/regions/:code", async (req, res) => {
    try {
      const region = await getRegionByCode(req.params.code);
      if (!region) {
        return res.status(404).json({ message: "Region not found" });
      }
      res.json(region);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Get all phone codes for international numbers
  app.get("/api/phone-codes", async (req, res) => {
    try {
      const codes = getPhoneCodesList();
      res.json(codes);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Detect region from phone number
  app.post("/api/detect-region", async (req, res) => {
    try {
      const { phone } = req.body;
      const regionCode = await detectRegionFromPhone(phone || "");
      const region = await getRegionByCode(regionCode);
      res.json({ regionCode, region });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Calculate fare for a region
  app.post("/api/regions/:code/calculate-fare", async (req, res) => {
    try {
      const { vehicleType, distanceKm, durationMinutes, surgeMultiplier } = req.body;
      const result = await calculateFare(
        req.params.code,
        vehicleType,
        distanceKm,
        durationMinutes,
        surgeMultiplier
      );
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Syria's active economy rate card is global pricing configuration, so only
  // an authenticated administrator may inspect or activate changes. The
  // update itself validates all four rates before entering the transaction and
  // writes an immutable audit record alongside the active card.
  app.get("/api/admin/regions/SY/fare-card", requireAdmin, async (_req: any, res) => {
    try {
      const [fareCard, audits] = await Promise.all([
        getSyriaFareCard(),
        getSyriaFareRateAudits(),
      ]);
      res.json({ fareCard, audits });
    } catch (error: any) {
      res.status(500).json({ message: error?.message || "Unable to load Syria fare card" });
    }
  });

  app.put("/api/admin/regions/SY/fare-card", requireAdmin, async (req: any, res) => {
    try {
      const result = await updateSyriaFareCard(req.body || {}, req.userId);
      res.json(result);
    } catch (error: any) {
      if (error instanceof InvalidRegionalFareRatesError) {
        return res.status(400).json({ message: error.message });
      }
      console.error("[regions] Syria fare-card update failed:", error);
      res.status(500).json({ message: error?.message || "Unable to activate Syria fare card" });
    }
  });

  // ============ DISPUTE ROUTES ============

  // Create a dispute
  app.post("/api/disputes", requireAuth, async (req: any, res) => {
    try {
      const { rideId, type, description } = req.body;
      
      if (!rideId || !type) {
        return res.status(400).json({ message: "Ride ID and dispute type are required" });
      }

      const result = await createAndResolveDispute(
        rideId,
        req.userId,
        req.userRole,
        type,
        description || ""
      );

      res.json({
        disputeId: result.disputeId,
        status: result.resolved ? "resolved" : "investigating",
        analysis: result.analysis,
        message: result.resolved 
          ? "Your dispute has been automatically resolved based on our AI analysis." 
          : "Your dispute is being reviewed. We'll update you shortly.",
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Get disputes for a ride
  app.get("/api/rides/:id/disputes", requireAuth, async (req: any, res) => {
    try {
      const disputes = await getDisputesByRide(req.params.id);
      res.json(disputes);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Get user's disputes
  app.get("/api/my-disputes", requireAuth, async (req: any, res) => {
    try {
      const disputes = await getDisputesByUser(req.userId);
      res.json(disputes);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Record telemetry for a ride (for GPS tracking)
  app.post("/api/rides/:id/telemetry", requireAuth, async (req: any, res) => {
    try {
      const { lat, lng, speed, heading, accuracy } = req.body;
      await recordTelemetry(req.params.id, lat, lng, speed, heading, accuracy);
      import("./federationApi").then((m) => m.emitTripTelemetry(req.params.id, Number(lat), Number(lng), Number(speed))).catch(() => {});
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ============ TRANSLATION & MESSAGING ROUTES ============

  // Get supported languages
  app.get("/api/languages", async (req, res) => {
    try {
      const languages = getSupportedLanguages();
      res.json(languages);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Get quick replies for a language
  app.get("/api/quick-replies/:language", async (req, res) => {
    try {
      const replies = getQuickReplies(req.params.language);
      res.json(replies);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Save the signed-in user's preferred chat language so the other party can
  // have messages translated into the language this user actually speaks.
  app.post("/api/me/language", requireAuth, async (req: any, res) => {
    try {
      const { language } = req.body;
      const supported = getSupportedLanguages().map((l) => l.code);
      if (!language || !supported.includes(language)) {
        return res.status(400).json({ message: "Unsupported language" });
      }
      await storage.updateUser(req.userId, { preferredLanguage: language });
      res.json({ ok: true, language });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Send a message in a ride
  app.post("/api/rides/:id/messages", requireAuth, async (req: any, res) => {
    try {
      const { message, isQuickReply } = req.body;

      // Only the ride's customer, its assigned driver, or an admin may message on a ride.
      const messageRide = await storage.getRide(req.params.id);
      if (!messageRide) {
        return res.status(404).json({ message: "Ride not found" });
      }
      let isParticipant = req.userRole === "admin" || messageRide.customerId === req.userId;
      if (!isParticipant && messageRide.driverId) {
        const msgDriver = await storage.getDriver(messageRide.driverId);
        isParticipant = !!msgDriver && msgDriver.userId === req.userId;
      }
      if (!isParticipant) {
        return res.status(403).json({ message: "You are not a participant in this ride" });
      }

      // Resolve each side's language from their stored profile (server-
      // authoritative) so quick replies are shown to the recipient in the
      // language they actually speak. Client-supplied language is ignored.
      const senderUser = await storage.getUser(req.userId);
      const senderLang = senderUser?.preferredLanguage || "en";

      let recipientUser;
      if (messageRide.customerId === req.userId) {
        if (messageRide.driverId) {
          const recipDriver = await storage.getDriver(messageRide.driverId);
          if (recipDriver) recipientUser = await storage.getUser(recipDriver.userId);
        }
      } else {
        recipientUser = await storage.getUser(messageRide.customerId);
      }
      const recipientLang = recipientUser?.preferredLanguage || "en";

      const result = await sendRideMessage(
        req.params.id,
        req.userId,
        req.userRole,
        message,
        senderLang,
        recipientLang,
        isQuickReply || false
      );

      if (req.userRole === "driver") {
        import("./telegramRiderBot")
          .then((m) => m.pushDriverMessageToRider(req.params.id, result.translatedMessage))
          .catch((err) => console.error("[Telegram] rider message push error:", err));
      }

      res.json(result);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Get messages for a ride
  app.get("/api/rides/:id/messages", requireAuth, async (req: any, res) => {
    try {
      // Only the ride's customer, its assigned driver, or an admin may read messages.
      const messageRide = await storage.getRide(req.params.id);
      if (!messageRide) {
        return res.status(404).json({ message: "Ride not found" });
      }
      let isParticipant = req.userRole === "admin" || messageRide.customerId === req.userId;
      if (!isParticipant && messageRide.driverId) {
        const msgDriver = await storage.getDriver(messageRide.driverId);
        isParticipant = !!msgDriver && msgDriver.userId === req.userId;
      }
      if (!isParticipant) {
        return res.status(403).json({ message: "You are not a participant in this ride" });
      }

      const messages = await getRideMessages(req.params.id);
      res.json(messages);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Returns the authenticated user's current active trip (as rider or driver),
  // including the other person's name, so the standalone Messages screen can open
  // the live conversation without the caller needing to know ride ids or roles.
  // Only trips with an assigned driver count as a conversation (pending excluded).
  app.get("/api/me/active-ride", requireAuth, async (req: any, res) => {
    try {
      const CONVERSATION_STATUSES = ["accepted", "arriving", "in_progress", "started"];
      const userId = req.userId;

      const customerRides = await storage.getRidesByCustomer(userId);
      let ride = customerRides.find((r) => CONVERSATION_STATUSES.includes(r.status));
      let myRole: "customer" | "driver" = "customer";

      if (!ride) {
        const driverRecord = await storage.getDriverByUserId(userId);
        if (driverRecord) {
          const driverRides = await storage.getRidesByDriver(driverRecord.id);
          ride = driverRides.find((r) => CONVERSATION_STATUSES.includes(r.status));
          myRole = "driver";
        }
      }

      if (!ride) {
        return res.json(null);
      }

      let otherPartyName = myRole === "customer" ? "your driver" : "your rider";
      try {
        if (myRole === "customer") {
          if (ride.driverId) {
            const rideDriver = await storage.getDriver(ride.driverId);
            if (rideDriver?.userId) {
              const driverUser = await storage.getUser(rideDriver.userId);
              if (driverUser?.name) otherPartyName = driverUser.name;
            }
          }
        } else if (ride.customerId) {
          const customerUser = await storage.getUser(ride.customerId);
          if (customerUser?.name) otherPartyName = customerUser.name;
        }
      } catch {
        // Name is best-effort; fall back to the generic label.
      }

      res.json({ id: ride.id, status: ride.status, myRole, otherPartyName });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // The rider's current trip for the chat sidebar: a ride still being arranged
  // or under way, or one that finished/was cancelled in the last 24 hours (so the
  // completion is visible after the driver ends the trip, even after a refresh).
  app.get("/api/me/current-ride", requireAuth, async (req: any, res) => {
    try {
      const userId = req.userId;
      const LIVE = ["pending", "accepted", "arriving", "in_progress", "started"];
      const rides = await storage.getRidesByCustomer(userId);
      const ts = (r: any) => new Date(r.completedAt || r.cancelledAt || r.createdAt || 0).getTime();
      const live = rides
        .filter((r) => LIVE.includes(r.status))
        .sort((a, b) => new Date(b.createdAt as any).getTime() - new Date(a.createdAt as any).getTime())[0];
      const recent = rides
        .filter((r) => (r.status === "completed" || r.status === "cancelled") && Date.now() - ts(r) < 24 * 3600 * 1000)
        .sort((a, b) => ts(b) - ts(a))[0];
      const ride: any = live || recent;
      if (!ride) return res.json({ ride: null });

      let driverName: string | null = null;
      let vehicle: string | null = null;
      if (ride.driverId) {
        try {
          const d = await storage.getDriver(ride.driverId);
          if (d?.userId) driverName = (await storage.getUser(d.userId))?.name || null;
          if (ride.vehicleId) {
            const v: any = await storage.getVehicle(ride.vehicleId);
            if (v) vehicle = [v.color, v.make, v.model].filter(Boolean).join(" ") || null;
          }
        } catch {
          // Driver details are best-effort.
        }
      }
      const receipt = ride.status === "completed" ? await (await import("./riderReceipts")).getRideReceipt(ride.id).catch(() => null) : null;
      res.json({
        ride: {
          id: ride.id,
          receipt,
          status: ride.status,
          pickupAddress: ride.pickupAddress,
          dropoffAddress: ride.dropoffAddress,
          stops: parseStops(ride.stops),
          fare: ride.actualFare || ride.estimatedFare || null,
          currency: ride.currency || "AED",
          paymentMethod: ride.paymentMethod,
          distanceKm: ride.distance ? Number(ride.distance) : null,
          driverName,
          vehicle,
          createdAt: ride.createdAt,
          completedAt: ride.completedAt,
          cancelledAt: ride.cancelledAt,
        },
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Trips the rider can open a receipt and record check for (web chat "Verified trips" drawer)
  app.get("/api/me/verified-trips", requireAuth, async (req: any, res) => {
    try {
      res.json({ trips: await (await import("./riderReceipts")).getVerifiedTrips(req.userId) });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ============ QUICK WIN FEATURES ============

  // Trip Sharing - Generate shareable link for ride tracking
  app.post("/api/rides/:id/share", requireAuth, async (req: any, res) => {
    try {
      const ride = await storage.getRide(req.params.id);
      if (!ride) {
        return res.status(404).json({ message: "Ride not found" });
      }
      if (ride.customerId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }

      // Generate or return existing share token
      let shareToken = ride.shareToken;
      if (!shareToken) {
        shareToken = `share_${uuidv4().replace(/-/g, '').substring(0, 16)}`;
        await storage.updateRide(req.params.id, { shareToken });
      }

      const baseUrl = process.env.EXPO_PUBLIC_DOMAIN || 'https://travony.replit.app';
      const shareUrl = `${baseUrl}/track/${shareToken}`;

      res.json({
        shareToken,
        shareUrl,
        message: "Share this link with friends or family to let them track your ride in real-time",
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Public ride tracking via share token (no auth required)
  app.get("/api/rides/track/:shareToken", async (req, res) => {
    try {
      const { rides } = await storage.getAllRides();
      const ride = rides.find((r: any) => r.shareToken === req.params.shareToken);
      
      if (!ride) {
        return res.status(404).json({ message: "Invalid or expired tracking link" });
      }

      // Return limited ride info for safety
      res.json({
        id: ride.id,
        status: ride.status,
        pickupAddress: ride.pickupAddress,
        dropoffAddress: ride.dropoffAddress,
        pickupLat: ride.pickupLat,
        pickupLng: ride.pickupLng,
        dropoffLat: ride.dropoffLat,
        dropoffLng: ride.dropoffLng,
        estimatedFare: ride.estimatedFare,
        startedAt: ride.startedAt,
        completedAt: ride.completedAt,
        carbonFootprintKg: ride.carbonFootprintKg,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Panic alert — texts all of the rider's emergency contacts with a tracking link
  app.post("/api/rides/:id/panic", requireAuth, async (req: any, res) => {
    try {
      const ride = await storage.getRide(req.params.id);
      if (!ride) return res.status(404).json({ message: "Ride not found" });
      if (ride.customerId !== req.userId) return res.status(403).json({ message: "Access denied" });

      const rider = await storage.getUser(req.userId);
      const contacts = await db.select().from(emergencyContacts).where(eq(emergencyContacts.userId, req.userId));

      // Generate or reuse share token so contacts get a tracking link
      let shareToken = ride.shareToken;
      if (!shareToken) {
        shareToken = `share_${uuidv4().replace(/-/g, "").substring(0, 16)}`;
        await storage.updateRide(req.params.id, { shareToken });
      }
      const baseUrl = process.env.REPLIT_DOMAINS
        ? `https://${process.env.REPLIT_DOMAINS.split(",")[0].trim()}`
        : process.env.APP_URL ?? `https://${process.env.REPLIT_DEV_DOMAIN ?? "travony.replit.app"}`;
      const trackUrl = `${baseUrl}/track/${shareToken}`;
      const riderName = rider?.name ?? "Your contact";
      const message = `🚨 Emergency alert from ${riderName} (Travony ride). Track their live location: ${trackUrl}`;

      let contacted = 0;
      for (const contact of contacts) {
        try {
          await sendSmsMessage(contact.phone, message);
          contacted++;
        } catch {
          // best-effort — don't fail the whole request if one contact can't be reached
        }
      }

      res.json({ ok: true, contacted, trackUrl });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Add tip to completed ride
  app.post("/api/rides/:id/tip", requireAuth, async (req: any, res) => {
    try {
      const { amount } = req.body;
      const ride = await storage.getRide(req.params.id);
      
      if (!ride) {
        return res.status(404).json({ message: "Ride not found" });
      }
      if (ride.customerId !== req.userId) {
        return res.status(403).json({ message: "Only the rider can add a tip" });
      }
      if (ride.status !== "completed") {
        return res.status(400).json({ message: "Can only tip completed rides" });
      }
      if (!amount || amount <= 0) {
        return res.status(400).json({ message: "Invalid tip amount" });
      }
      if (amount > 100) {
        const tipCur = ride.currency || "AED";
        return res.status(400).json({ message: `Maximum tip is 100 ${tipCur}` });
      }

      // Update ride with tip
      await storage.updateRide(req.params.id, { tipAmount: amount.toString() });

      // Credit driver wallet with tip
      if (ride.driverId) {
        const driver = await storage.getDriver(ride.driverId);
        if (driver) {
          const currentBalance = parseFloat(driver.walletBalance || "0");
          await storage.updateDriver(ride.driverId, {
            walletBalance: (currentBalance + amount).toString(),
          });

          await storage.createWalletTransaction({
            id: uuidv4(),
            driverId: ride.driverId,
            rideId: ride.id,
            type: "tip",
            amount: amount.toString(),
            currency: ride.currency || "AED",
            status: "completed",
            description: `Tip from rider (100% yours, no platform cut)`,
            completedAt: new Date(),
          });
        }
      }

      res.json({ 
        success: true, 
        message: "Thank you for your generosity!",
        tipAmount: amount 
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Update driver minimum rider rating preference
  app.patch("/api/drivers/:driverId/rating-filter", requireAuth, async (req: any, res) => {
    try {
      const { driverId } = req.params;
      const { minRiderRating, enabled } = req.body;

      const driver = await storage.getDriver(driverId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      if (driver.userId !== req.userId && req.userRole !== "admin") {
        return res.status(403).json({ message: "Access denied" });
      }

      const updates: any = {};
      if (typeof enabled === "boolean") {
        updates.minRiderRatingEnabled = enabled;
      }
      if (typeof minRiderRating === "number" && minRiderRating >= 1 && minRiderRating <= 5) {
        updates.minRiderRating = minRiderRating.toFixed(2);
      }

      await storage.updateDriver(driverId, updates);
      
      res.json({ 
        success: true,
        minRiderRating: updates.minRiderRating || driver.minRiderRating,
        minRiderRatingEnabled: updates.minRiderRatingEnabled ?? driver.minRiderRatingEnabled,
        message: enabled ? "Minimum rating filter enabled" : "Minimum rating filter disabled"
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Get carbon footprint for a ride (calculated based on distance)
  app.get("/api/rides/:id/carbon", async (req, res) => {
    try {
      const ride = await storage.getRide(req.params.id);
      if (!ride) {
        return res.status(404).json({ message: "Ride not found" });
      }

      const distanceKm = parseFloat(ride.distance || "0");
      // Average car emits ~120g CO2 per km
      // Ridesharing reduces per-person emissions by ~50%
      const carbonKg = (distanceKm * 0.12 * 0.5).toFixed(3);
      const treesEquivalent = (parseFloat(carbonKg) / 21).toFixed(2); // 21kg CO2 per tree per year

      res.json({
        rideId: ride.id,
        distanceKm: distanceKm.toFixed(2),
        carbonFootprintKg: carbonKg,
        carbonSavedKg: (distanceKm * 0.12 * 0.5).toFixed(3), // Saved vs driving alone
        treesEquivalent,
        ecoMessage: `This shared ride saved ${carbonKg}kg of CO2 - equivalent to ${treesEquivalent} trees absorbing for a day!`
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Driver demand heatmap - shows high demand zones
  app.get("/api/drivers/heatmap", requireAuth, async (req: any, res) => {
    try {
      if (req.userRole !== "driver" && req.userRole !== "admin") {
        return res.status(403).json({ message: "Only drivers can access heatmap" });
      }

      // Get recent pending rides to calculate demand
      const { rides: allRides } = await storage.getAllRides();
      const recentRides = allRides.filter((r: any) => {
        const createdAt = new Date(r.createdAt);
        const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
        return createdAt > hourAgo && (r.status === "pending" || r.status === "accepted");
      });

      // Group by approximate zones (0.01 degree ~= 1km)
      const zones: Record<string, { lat: number; lng: number; demand: number; avgFare: number }> = {};
      
      for (const ride of recentRides) {
        const lat = Math.round(parseFloat(ride.pickupLat) * 100) / 100;
        const lng = Math.round(parseFloat(ride.pickupLng) * 100) / 100;
        const key = `${lat},${lng}`;
        
        if (!zones[key]) {
          zones[key] = { lat, lng, demand: 0, avgFare: 0 };
        }
        zones[key].demand++;
        zones[key].avgFare += parseFloat(ride.estimatedFare || "0");
      }

      // Calculate average fares
      Object.values(zones).forEach(zone => {
        if (zone.demand > 0) {
          zone.avgFare = Math.round(zone.avgFare / zone.demand);
        }
      });

      // Sort by demand and return top zones
      const hotspots = Object.values(zones)
        .sort((a, b) => b.demand - a.demand)
        .slice(0, 20)
        .map(zone => ({
          ...zone,
          intensity: zone.demand >= 5 ? "high" : zone.demand >= 2 ? "medium" : "low",
          color: zone.demand >= 5 ? "#ef4444" : zone.demand >= 2 ? "#f59e0b" : "#22c55e"
        }));

      res.json({
        hotspots,
        updatedAt: new Date().toISOString(),
        message: hotspots.length > 0 
          ? `${hotspots.length} active demand zones found` 
          : "No high demand areas right now"
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ============ CITY LAUNCH & ONBOARDING ROUTES ============

  initializeMexicoCityLaunch().then(() => initializeHubs()).then(() => initializeEvHubs()).then(() => initializeMosqueHubs()).catch(console.error);

  app.get("/api/expansion-cities", async (req, res) => {
    try {
      const cities = getExpansionCities();
      const tierGroups = {
        tier1: cities.filter(c => c.tier === 1),
        tier2: cities.filter(c => c.tier === 2),
        tier3: cities.filter(c => c.tier === 3),
      };
      res.json({
        total: cities.length,
        tiers: tierGroups,
        rolloutOrder: cities.sort((a, b) => a.launchOrder - b.launchOrder).map(c => ({
          order: c.launchOrder,
          name: c.name,
          slug: c.slug,
          region: c.regionCode,
          tier: c.tier,
        })),
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/expansion-cities/:slug/config", async (req, res) => {
    try {
      const config = getCityConfig(req.params.slug);
      if (!config) {
        return res.status(404).json({ message: "City configuration not found" });
      }
      res.json(config);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/cities", async (req, res) => {
    try {
      const allCities = await getAllCities();
      res.json(allCities);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/cities/:slug", async (req, res) => {
    try {
      const city = await getCityBySlug(req.params.slug);
      if (!city) {
        return res.status(404).json({ message: "City not found" });
      }
      res.json(city);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/cities/:cityId/health", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const health = await getCityHealth(req.params.cityId);
      if (!health) {
        return res.status(404).json({ message: "City not found" });
      }
      res.json(health);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/driver-intake", async (req, res) => {
    try {
      const { citySlug, channel, phone, name, referralCode } = req.body;
      if (!citySlug || !channel || !phone) {
        return res.status(400).json({ message: "City, channel, and phone are required" });
      }
      const intake = await recordDriverIntake({ citySlug, channel, phone, name, referralCode });
      res.json(intake);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/driver-documents", requireAuth, requireRole("driver"), async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver profile not found" });
      }
      const { type, fileUrl, fileName, fileSize, mimeType } = req.body;
      if (!type || !fileUrl) {
        return res.status(400).json({ message: "Document type and file URL are required" });
      }
      const doc = await uploadDriverDocument(driver.id, type, fileUrl, fileName, fileSize, mimeType);
      res.json(doc);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/driver-documents", requireAuth, requireRole("driver"), async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver profile not found" });
      }
      const docs = await getDriverDocuments(driver.id);
      res.json(docs);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/admin/documents/:documentId/review", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { status, notes } = req.body;
      if (!status || !["approved", "rejected"].includes(status)) {
        return res.status(400).json({ message: "Valid status (approved/rejected) is required" });
      }
      const doc = await reviewDocument(req.params.documentId, req.userId, status, notes);
      res.json(doc);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/verification-queue", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { cityId, status } = req.query;
      const queue = await getVerificationQueue(cityId as string, status as string);
      res.json(queue);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/driver/trust-protection", requireAuth, requireRole("driver"), async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver profile not found" });
      }
      const protection = await getTrustProtectionStatus(driver.id);
      res.json(protection || { isActive: false, message: "No protection plan active" });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/education/modules", async (req, res) => {
    try {
      const { cityId } = req.query;
      const modules = await getEducationModules(cityId as string);
      res.json(modules);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/driver/education/progress", requireAuth, requireRole("driver"), async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver profile not found" });
      }
      const progress = await getDriverEducationProgress(driver.id);
      const modules = await getEducationModules();
      res.json({
        modules,
        progress,
        completedCount: progress.filter(p => p.status === "completed").length,
        totalRequired: modules.filter(m => m.isRequired).length,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/driver/education/:moduleId/start", requireAuth, requireRole("driver"), async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver profile not found" });
      }
      const { moduleName } = req.body;
      const record = await startEducationModule(driver.id, req.params.moduleId, moduleName || req.params.moduleId);
      res.json(record);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/driver/education/:moduleId/complete", requireAuth, requireRole("driver"), async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver profile not found" });
      }
      const { score } = req.body;
      const record = await completeEducationModule(driver.id, req.params.moduleId, score);
      res.json(record);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/driver/referral-code", requireAuth, requireRole("driver"), async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver profile not found" });
      }
      const code = await generateReferralCode(driver.id);
      res.json({ referralCode: code });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/driver/champion-eligibility", requireAuth, requireRole("driver"), async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver profile not found" });
      }
      const eligibility = await checkChampionEligibility(driver.id);
      res.json(eligibility);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/driver/apply-champion", requireAuth, requireRole("driver"), async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver profile not found" });
      }
      const { cityId } = req.body;
      if (!cityId) {
        return res.status(400).json({ message: "City ID is required" });
      }
      const champion = await nominateChampion(driver.id, cityId);
      res.json(champion);
    } catch (error: any) {
      res.status(400).json({ message: error.message });
    }
  });

  app.get("/api/cities/:cityId/champions", requireAuth, async (req: any, res) => {
    try {
      const champions = await getCityChampions(req.params.cityId);
      res.json(champions);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/admin/champions/:championId/approve", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const champion = await approveChampion(req.params.championId);
      res.json(champion);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/admin/cities/:cityId/launch-status", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { status } = req.body;
      if (!status) {
        return res.status(400).json({ message: "Launch status is required" });
      }
      const city = await updateCityLaunchStatus(req.params.cityId, status);
      res.json(city);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/admin/cities/:cityId/group-links", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { telegramLink, whatsappLink } = req.body;
      const city = await updateCityGroupLinks(req.params.cityId, telegramLink, whatsappLink);
      res.json(city);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Weekly feedback emails for drivers
  app.post("/api/admin/send-weekly-feedback", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const driversResult = await storage.getAllDrivers();
      const weekEnd = new Date();
      const weekStart = new Date();
      weekStart.setDate(weekStart.getDate() - 7);
      
      let sent = 0;
      let failed = 0;
      
      for (const driver of driversResult.drivers) {
        if (driver.status !== "approved") continue;
        
        const user = await storage.getUser(driver.userId);
        if (!user?.email) continue;
        
        // Get driver's rides from the past week
        const allRides = await storage.getRidesByDriver(driver.id);
        const weekRides = allRides.filter((r: any) => {
          const rideDate = new Date(r.completedAt || r.createdAt);
          return rideDate >= weekStart && rideDate <= weekEnd && r.status === "completed";
        });
        
        if (weekRides.length === 0) continue;
        
        // Calculate stats
        const totalEarnings = weekRides.reduce((sum: number, r: any) => {
          const fare = parseFloat(String(r.finalFare || r.estimatedFare || 0));
          return sum + (fare * 0.9);
        }, 0);
        
        // Get ratings for this week
        const ratings: { count: number; stars: number }[] = [];
        for (let i = 5; i >= 1; i--) {
          const count = weekRides.filter((r: any) => Math.round(r.driverRating || 0) === i).length;
          if (count > 0) ratings.push({ stars: i, count });
        }
        
        const ratedRides = weekRides.filter((r: any) => r.driverRating);
        const avgRating = ratedRides.length > 0
          ? ratedRides.reduce((sum: number, r: any) => sum + parseFloat(String(r.driverRating)), 0) / ratedRides.length
          : 5.0;
        
        // Get comments
        const recentComments = weekRides
          .filter((r: any) => r.driverFeedback)
          .slice(0, 5)
          .map((r: any) => ({
            comment: r.driverFeedback,
            rating: Math.round(r.driverRating || 5),
            date: new Date(r.completedAt || r.createdAt).toLocaleDateString()
          }));
        
        // Analyze strengths
        const topStrengths: string[] = [];
        if (avgRating >= 4.5) topStrengths.push("Excellent Service");
        if (weekRides.length >= 10) topStrengths.push("High Activity");
        const onTimeRatio = weekRides.filter((r: any) => !r.wasLate).length / weekRides.length;
        if (onTimeRatio >= 0.9) topStrengths.push("Punctual Pickups");
        
        const improvementAreas: string[] = [];
        if (avgRating < 4.0) improvementAreas.push("Work on improving customer satisfaction");
        if (onTimeRatio < 0.7) improvementAreas.push("Focus on arriving on time for pickups");
        
        const success = await sendWeeklyFeedbackEmail({
          driverName: user.name || user.email.split("@")[0],
          driverEmail: user.email,
          weekStartDate: weekStart.toLocaleDateString(),
          weekEndDate: weekEnd.toLocaleDateString(),
          totalRides: weekRides.length,
          totalEarnings: totalEarnings.toFixed(2),
          averageRating: avgRating,
          ratings,
          recentComments,
          topStrengths,
          improvementAreas
        });
        
        if (success) sent++;
        else failed++;
      }
      
      res.json({ message: `Weekly feedback emails: ${sent} sent, ${failed} failed` });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ============ CITY TEST & LAUNCH MODE ROUTES ============

  app.post("/api/admin/cities/:cityId/transition-mode", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { mode } = req.body;
      if (!mode) {
        return res.status(400).json({ message: "Mode is required" });
      }
      const result = await cityTestService.transitionCityLaunchMode(req.params.cityId, mode);
      res.json(result);
    } catch (error: any) {
      res.status(400).json({ message: error.message });
    }
  });

  app.get("/api/cities/:cityId/launch-status", async (req, res) => {
    try {
      const status = await cityTestService.getCityLaunchStatus(req.params.cityId);
      res.json(status);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/cities/:cityId/test-progress", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const progress = await cityTestService.getCityTestProgress(req.params.cityId);
      res.json(progress);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/admin/cities/:cityId/test/:testName", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { status, failureReason } = req.body;
      if (!status || !["passed", "failed"].includes(status)) {
        return res.status(400).json({ message: "Status must be 'passed' or 'failed'" });
      }
      const progress = await cityTestService.updateTestStatus(
        req.params.cityId,
        req.params.testName,
        status,
        failureReason,
        req.userId
      );
      res.json(progress);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/admin/cities/:cityId/founding-driver", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { driverId } = req.body;
      if (!driverId) {
        return res.status(400).json({ message: "Driver ID is required" });
      }
      const tag = await cityTestService.tagDriverAsFounder(driverId, req.params.cityId, req.userId);
      res.json(tag);
    } catch (error: any) {
      res.status(400).json({ message: error.message });
    }
  });

  app.get("/api/cities/:cityId/founding-drivers", async (req, res) => {
    try {
      const drivers = await cityTestService.getFoundingDrivers(req.params.cityId);
      res.json(drivers);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/driver/invite-code", requireAuth, requireRole("driver"), async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver profile not found" });
      }
      const { cityId } = req.body;
      if (!cityId) {
        return res.status(400).json({ message: "City ID is required" });
      }
      const inviteCode = await cityTestService.generateRiderInviteCode(driver.id, cityId);
      res.json(inviteCode);
    } catch (error: any) {
      res.status(400).json({ message: error.message });
    }
  });

  app.post("/api/rider/use-invite-code", requireAuth, async (req: any, res) => {
    try {
      const { code } = req.body;
      if (!code) {
        return res.status(400).json({ message: "Invite code is required" });
      }
      const result = await cityTestService.useRiderInviteCode(code, req.userId);
      res.json(result);
    } catch (error: any) {
      res.status(400).json({ message: error.message });
    }
  });

  app.post("/api/driver/feedback", requireAuth, requireRole("driver"), async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver profile not found" });
      }
      const { cityId, category, feedback, confusionLevel, screenName, actionAttempted, question } = req.body;
      if (!category || !feedback) {
        return res.status(400).json({ message: "Category and feedback are required" });
      }
      const record = await cityTestService.submitDriverFeedback(
        driver.id,
        cityId,
        category,
        feedback,
        confusionLevel,
        screenName,
        actionAttempted,
        question
      );
      res.json(record);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/cities/:cityId/feedback", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const feedback = await cityTestService.getUnresolvedFeedback(req.params.cityId);
      res.json(feedback);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/admin/feedback/:feedbackId/resolve", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { resolution } = req.body;
      if (!resolution) {
        return res.status(400).json({ message: "Resolution is required" });
      }
      await cityTestService.resolveFeedback(req.params.feedbackId, resolution, req.userId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/admin/cities/:cityId/simulated-driver", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { name } = req.body;
      const driver = await cityTestService.createSimulatedDriver(req.params.cityId, name || "Test Driver");
      res.json(driver);
    } catch (error: any) {
      res.status(400).json({ message: error.message });
    }
  });

  app.post("/api/admin/cities/:cityId/simulated-rider", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { name } = req.body;
      const rider = await cityTestService.createSimulatedRider(req.params.cityId, name || "Test Rider");
      res.json(rider);
    } catch (error: any) {
      res.status(400).json({ message: error.message });
    }
  });

  app.get("/api/admin/cities/:cityId/simulated-entities", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { type } = req.query;
      const entities = await cityTestService.getSimulatedEntities(req.params.cityId, type as string | undefined);
      res.json(entities);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ============ ADMIN DASHBOARD API ROUTES ============

  app.get("/api/admin/dashboard/overview", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const overview = await adminDashboard.getDashboardOverview();
      res.json(overview);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/dashboard/riders", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const riders = await adminDashboard.getRidersList(page, limit);
      res.json(riders);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/dashboard/drivers", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const status = req.query.status as string | undefined;
      const drivers = await adminDashboard.getDriversList(page, limit, status);
      res.json(drivers);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/dashboard/drivers/:driverId", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const driver = await adminDashboard.getDriverDetails(req.params.driverId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }
      res.json(driver);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/admin/dashboard/drivers/:driverId/approve", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const result = await adminDashboard.approveDriver(req.params.driverId);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/admin/dashboard/drivers/:driverId/reject", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { reason } = req.body;
      const result = await adminDashboard.rejectDriver(req.params.driverId, reason);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/admin/dashboard/drivers/:driverId/suspend", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { reason } = req.body;
      const result = await adminDashboard.suspendDriver(req.params.driverId, reason);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/dashboard/rides", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const status = req.query.status as string | undefined;
      const rides = await adminDashboard.getRidesList(page, limit, status);
      res.json(rides);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/dashboard/disputes", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const disputes = await adminDashboard.getDisputesList(page, limit);
      res.json(disputes);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/dashboard/cities", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const cities = await adminDashboard.getCitiesList();
      res.json(cities);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/dashboard/analytics", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const period = (req.query.period as "day" | "week" | "month") || "week";
      const analytics = await adminDashboard.getAnalytics(period);
      res.json(analytics);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/dashboard/verification-queue", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const queue = await adminDashboard.getVerificationQueue();
      res.json(queue);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/dashboard/driver-feedback", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const cityId = req.query.cityId as string | undefined;
      const feedback = await adminDashboard.getDriverFeedbackList(cityId);
      res.json(feedback);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/admin", (req, res) => {
    res.sendFile("admin-dashboard.html", { root: "./server/templates" });
  });

  app.get("/delete-account", (req, res) => {
    res.sendFile("data-deletion.html", { root: "./server/templates" });
  });

  app.get("/data-deletion", (req, res) => {
    res.sendFile("data-deletion.html", { root: "./server/templates" });
  });

  app.get("/privacy", (req, res) => {
    res.sendFile("privacy-policy.html", { root: "./server/templates" });
  });

  app.get("/terms", (req, res) => {
    res.sendFile("terms-of-service.html", { root: "./server/templates" });
  });

  app.get("/support", (req, res) => {
    res.sendFile("support.html", { root: "./server/templates" });
  });

  app.get("/ledger", (req, res) => {
    res.sendFile("ride-ledger.html", { root: "./server/templates" });
  });

  app.get("/drive", (req, res) => {
    res.sendFile("drive-with-us.html", { root: "./server/templates" });
  });

  // Book a driver landing page — linked from the /live/:postId watch page CTA.
  // Opens the rider app via deep link; falls back to app store links.
  app.get("/book", (req, res) => {
    const driverId = typeof req.query.driverId === "string" ? req.query.driverId : "";
    const safeDriverId = driverId.replace(/[^a-zA-Z0-9_-]/g, "");
    const deepLink = safeDriverId
      ? `travony-rider://book?driverId=${safeDriverId}`
      : "travony-rider://";
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0">
  <title>Book a Travony Driver</title>
  <meta property="og:title" content="Book a ride on Travony" />
  <meta property="og:description" content="Open the Travony Rider app to book this driver instantly." />
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { height: 100%; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0d1117; color: #fff; }
    .wrap { display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 100%; padding: 40px 24px; text-align: center; gap: 20px; }
    .logo { font-size: 13px; font-weight: 800; color: #00d4ff; letter-spacing: 3px; }
    h1 { font-size: 24px; font-weight: 700; line-height: 1.3; }
    p { font-size: 15px; color: rgba(255,255,255,0.6); line-height: 1.6; max-width: 340px; }
    .btn { display: inline-block; padding: 14px 32px; border-radius: 999px; font-size: 15px; font-weight: 700; text-decoration: none; transition: opacity .15s; }
    .btn-primary { background: #00d4ff; color: #000; }
    .btn-primary:hover { opacity: 0.85; }
    .btn-ghost { background: rgba(255,255,255,0.08); color: #fff; border: 1px solid rgba(255,255,255,0.15); }
    .stores { display: flex; flex-wrap: wrap; gap: 12px; justify-content: center; margin-top: 8px; }
    .divider { font-size: 12px; color: rgba(255,255,255,0.3); }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="logo">TRAVONY</div>
    <h1>Book this driver</h1>
    <p>Open the Travony Rider app to book instantly, or download it to get started.</p>
    <a class="btn btn-primary" id="open-btn" href="${deepLink}">Open Travony Rider</a>
    <div class="divider">— or download —</div>
    <div class="stores">
      <a class="btn btn-ghost" href="https://apps.apple.com/app/travony/id6743427980" target="_blank" rel="noopener">App Store (iOS)</a>
      <a class="btn btn-ghost" href="https://play.google.com/store/apps/details?id=com.travoney_1.travride" target="_blank" rel="noopener">Google Play</a>
    </div>
  </div>
  <script>
    // Attempt to open the app immediately; if it doesn't open within 2 s fall back gracefully.
    var opened = false;
    window.addEventListener("blur", function() { opened = true; });
    setTimeout(function() {
      if (!opened) {
        // App not installed — the download buttons are already visible, nothing more to do.
      }
    }, 2000);
    window.location.href = ${JSON.stringify(deepLink).replace(/</g, "\\u003c")};
  </script>
</body>
</html>`);
  });

  // Travony TV — the always-on public live channel. Zero-install browser page.
  // It lives at /live; the old /tv links keep working through a permanent redirect.
  app.get("/live", (req, res) => {
    res.sendFile("tv.html", { root: "./server/templates" });
  });
  app.get("/tv", (req, res) => {
    res.redirect(301, "/live");
  });

  app.get("/ontime", (req, res) => {
    res.redirect(301, "/");
  });

  app.get("/drive-with-us", (req, res) => {
    res.redirect(301, "/drive");
  });

  app.post("/api/driver-interest", async (req, res) => {
    try {
      const { name, phone, city, vehicleType, currentPlatform, referralCode } = req.body;
      console.log("[Driver Interest]", { name, phone, city, vehicleType, currentPlatform, referralCode });
      res.json({ success: true, message: "Interest registered successfully" });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/telegram/setup", async (req, res) => {
    try {
      const telegramBot = await import("./telegramBot");
      const webhookUrl = `https://travony.replit.app/api/webhook/telegram`;
      const webhookSet = await telegramBot.setWebhook(webhookUrl);
      const commandsSet = await telegramBot.setBotCommands();
      res.json({ success: true, webhook: webhookSet, commands: commandsSet });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/telegram/broadcast", async (req, res) => {
    try {
      const { message } = req.body;
      if (!message) return res.status(400).json({ message: "Message required" });
      const telegramBot = await import("./telegramBot");
      const sent = await telegramBot.broadcastCampaignMessage(message);
      res.json({ success: true, sent });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/campaign", (req, res) => {
    res.sendFile("campaign-hub.html", { root: "./server/templates" });
  });

  app.get("/api/meta/status", async (req, res) => {
    const GRAPH_API_URL = "https://graph.facebook.com/v21.0";
    const token = process.env.META_ACCESS_TOKEN;
    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    const requiredPermissions = ["instagram_basic", "instagram_content_publish", "pages_show_list", "pages_read_engagement"];

    if (!token) {
      return res.json({
        tokenValid: false,
        tokenExpires: null,
        userName: null,
        pages: [],
        instagramConnected: false,
        instagramAccountId: null,
        permissions: [],
        missingPermissions: requiredPermissions,
      });
    }

    try {
      const [meRes, permRes, pagesRes] = await Promise.all([
        fetch(`${GRAPH_API_URL}/me?fields=id,name&access_token=${token}`),
        fetch(`${GRAPH_API_URL}/me/permissions?access_token=${token}`),
        fetch(`${GRAPH_API_URL}/me/accounts?fields=id,name,instagram_business_account{id,username}&access_token=${token}`),
      ]);

      const meData = await meRes.json();
      const permData = await permRes.json();
      const pagesData = await pagesRes.json();

      const tokenValid = !meData.error;
      const userName = meData.name || null;

      const grantedPermissions: string[] = [];
      if (permData.data) {
        for (const p of permData.data) {
          if (p.status === "granted") grantedPermissions.push(p.permission);
        }
      }
      const missingPermissions = requiredPermissions.filter(
        (p) => !grantedPermissions.includes(p)
      );

      const pages: any[] = [];
      let instagramConnected = false;
      let instagramAccountId: string | null = null;

      if (pagesData.data) {
        for (const page of pagesData.data) {
          const hasInstagram = !!page.instagram_business_account;
          const igUsername = page.instagram_business_account?.username || null;
          if (hasInstagram) {
            instagramConnected = true;
            instagramAccountId = page.instagram_business_account.id;
          }
          pages.push({ id: page.id, name: page.name, hasInstagram, igUsername });
        }
      }

      let tokenExpires: string | null = null;
      if (appId && appSecret) {
        try {
          const debugRes = await fetch(
            `${GRAPH_API_URL}/debug_token?input_token=${token}&access_token=${appId}|${appSecret}`
          );
          const debugData = await debugRes.json();
          if (debugData.data?.expires_at) {
            tokenExpires = new Date(debugData.data.expires_at * 1000).toISOString();
          }
        } catch (e) {}
      }

      res.json({
        appId: appId || null,
        tokenValid,
        tokenExpires,
        userName,
        pages,
        instagramConnected,
        instagramAccountId,
        permissions: grantedPermissions,
        missingPermissions,
      });
    } catch (error: any) {
      res.json({
        appId: appId || null,
        tokenValid: false,
        tokenExpires: null,
        userName: null,
        pages: [],
        instagramConnected: false,
        instagramAccountId: null,
        permissions: [],
        missingPermissions: requiredPermissions,
        error: error.message,
      });
    }
  });

  app.get("/connect-instagram", (req, res) => {
    res.sendFile("instagram-connect.html", { root: "./server/templates" });
  });

  app.get("/facebook-posts", (req, res) => {
    res.sendFile("facebook-post.html", { root: "./server/templates" });
  });

  app.get("/facebook-login", (req, res) => {
    const appId = process.env.META_APP_ID;
    if (!appId) return res.send("META_APP_ID not configured");
    const redirectUri = `https://travony.replit.app/facebook-callback`;
    const scopes = "pages_show_list,pages_manage_posts,pages_read_engagement";
    const url = `https://www.facebook.com/v21.0/dialog/oauth?client_id=${appId}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${scopes}&response_type=code&auth_type=rerequest`;
    res.redirect(url);
  });

  app.get("/facebook-callback", async (req, res) => {
    const code = req.query.code as string;
    const error = req.query.error as string;
    if (error) {
      return res.send(`<html><body style="background:#0f0f0f;color:white;font-family:sans-serif;padding:40px;text-align:center;"><h2 style="color:#ff6b6b;">Facebook Login Error</h2><p>${req.query.error_description || error}</p><a href="/facebook-login" style="color:#1877F2;">Try Again</a></body></html>`);
    }
    if (!code) {
      return res.send(`<html><body style="background:#0f0f0f;color:white;font-family:sans-serif;padding:40px;text-align:center;"><h2 style="color:#ff6b6b;">No authorization code received</h2><a href="/facebook-login" style="color:#1877F2;">Try Again</a></body></html>`);
    }
    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    if (!appId || !appSecret) {
      return res.send("META_APP_ID or META_APP_SECRET not configured");
    }
    const redirectUri = `https://travony.replit.app/facebook-callback`;
    try {
      const tokenRes = await fetch(`https://graph.facebook.com/v21.0/oauth/access_token?client_id=${appId}&redirect_uri=${encodeURIComponent(redirectUri)}&client_secret=${appSecret}&code=${code}`);
      const tokenData = await tokenRes.json() as any;
      if (tokenData.error) {
        return res.send(`<html><body style="background:#0f0f0f;color:white;font-family:sans-serif;padding:40px;text-align:center;"><h2 style="color:#ff6b6b;">Token Error</h2><p>${tokenData.error.message}</p><a href="/facebook-login" style="color:#1877F2;">Try Again</a></body></html>`);
      }
      const userToken = tokenData.access_token;
      const longRes = await fetch(`https://graph.facebook.com/v21.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${appId}&client_secret=${appSecret}&fb_exchange_token=${userToken}`);
      const longData = await longRes.json() as any;
      const longToken = longData.access_token || userToken;
      const pagesRes = await fetch(`https://graph.facebook.com/v21.0/me/accounts?fields=id,name,access_token,fan_count,category&limit=100&access_token=${longToken}`);
      const pagesData = await pagesRes.json() as any;
      const ig = await import("./instagramService");
      if (pagesData.data && pagesData.data.length > 0) {
        const travoneyPage = pagesData.data.find((p: any) => p.name?.toLowerCase().includes("travon")) || pagesData.data[0];
        let pageToken = travoneyPage.access_token;
        try {
          const longPageRes = await fetch(`https://graph.facebook.com/v21.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${appId}&client_secret=${appSecret}&fb_exchange_token=${pageToken}`);
          const longPageData = await longPageRes.json() as any;
          if (longPageData.access_token) pageToken = longPageData.access_token;
        } catch (e) {}
        ig.setPageToken(pageToken);
        ig.setPageInfo(travoneyPage.id, travoneyPage.name);
        const allPages = pagesData.data.map((p: any) => `${p.name} (${p.id}) - ${p.fan_count || 0} fans`).join("<br>");
        return res.send(`<html><body style="background:#0f0f0f;color:white;font-family:sans-serif;padding:40px;text-align:center;">
          <h2 style="color:#4ade80;">Connected Successfully!</h2>
          <p style="color:#b0b0b0;">Page: <strong style="color:white;">${travoneyPage.name}</strong> (ID: ${travoneyPage.id})</p>
          <p style="color:#b0b0b0;">Fans: ${travoneyPage.fan_count || 'N/A'}</p>
          <p style="color:#888;font-size:0.85rem;">All pages found:<br>${allPages}</p>
          <br><a href="/campaign" style="color:#1877F2;font-size:1.1rem;">Go to Campaign Hub</a>
        </body></html>`);
      } else {
        return res.send(`<html><body style="background:#0f0f0f;color:white;font-family:sans-serif;padding:40px;text-align:center;">
          <h2 style="color:#ff6b6b;">No Pages Found</h2>
          <p style="color:#b0b0b0;">Your Facebook account doesn't have any pages, or you didn't select a page during login.</p>
          <p style="color:#888;">Make sure you're logged into the Facebook account that manages the <strong>travoney</strong> page, and select it when prompted.</p>
          <br><a href="/facebook-login" style="color:#1877F2;">Try Again</a>
        </body></html>`);
      }
    } catch (err: any) {
      return res.send(`<html><body style="background:#0f0f0f;color:white;font-family:sans-serif;padding:40px;text-align:center;"><h2 style="color:#ff6b6b;">Error</h2><p>${err.message}</p><a href="/facebook-login" style="color:#1877F2;">Try Again</a></body></html>`);
    }
  });

  app.post("/api/facebook/save-page-token", async (req, res) => {
    try {
      const { token } = req.body;
      if (!token) return res.status(400).json({ success: false, error: "Token is required" });
      const ig = await import("./instagramService");
      const result = await ig.saveAndValidatePageToken(token);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get("/api/facebook/page-status", async (req, res) => {
    try {
      const ig = await import("./instagramService");
      const result = await ig.getPageStatus();
      res.json(result);
    } catch (error: any) {
      res.json({ connected: false, error: error.message });
    }
  });

  app.post("/api/facebook/test-post", async (req, res) => {
    try {
      const { message } = req.body;
      if (!message) return res.status(400).json({ success: false, error: "Message is required" });
      const ig = await import("./instagramService");
      const result = await ig.postToFacebookPage(message);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post("/api/facebook/post", async (req, res) => {
    try {
      const { message, link, imageUrl } = req.body;
      if (!message) return res.status(400).json({ success: false, error: "Message is required" });
      const ig = await import("./instagramService");
      const result = await ig.postToFacebookPage(message, link, imageUrl);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post("/api/instagram/save-token", async (req, res) => {
    try {
      const { token } = req.body;
      if (!token) return res.status(400).json({ success: false, error: "Token is required" });
      const ig = await import("./instagramService");
      ig.setToken(token);

      const refreshResult = await ig.refreshAccessToken();
      const discoverResult = await ig.discoverInstagramAccount();

      res.json({
        success: true,
        tokenExchanged: refreshResult.success,
        instagramDiscovered: discoverResult.success,
        igAccountId: discoverResult.igAccountId || null,
        message: discoverResult.success
          ? `Connected! Instagram account ${discoverResult.igAccountId} linked.`
          : `Token saved but: ${discoverResult.error || "Could not find Instagram Business Account"}`
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post("/api/instagram/post", async (req, res) => {
    try {
      const { imageUrl, caption } = req.body;
      if (!imageUrl || !caption) return res.status(400).json({ message: "imageUrl and caption required" });
      const ig = await import("./instagramService");
      const result = await ig.postImageToInstagram(imageUrl, caption);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post("/api/instagram/carousel", async (req, res) => {
    try {
      const { imageUrls, caption } = req.body;
      if (!imageUrls || !caption) return res.status(400).json({ message: "imageUrls and caption required" });
      const ig = await import("./instagramService");
      const result = await ig.postCarouselToInstagram(imageUrls, caption);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post("/api/instagram/reel", async (req, res) => {
    try {
      const { videoUrl, caption } = req.body;
      if (!videoUrl || !caption) return res.status(400).json({ message: "videoUrl and caption required" });
      const ig = await import("./instagramService");
      const result = await ig.postReelToInstagram(videoUrl, caption);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post("/api/instagram/refresh-token", async (req, res) => {
    try {
      const ig = await import("./instagramService");
      const result = await ig.refreshAccessToken();
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get("/api/instagram/auth", async (req, res) => {
    try {
      const ig = await import("./instagramService");
      const redirectUri = `https://travony.replit.app/api/instagram/callback`;
      const authUrl = ig.getOAuthUrl(redirectUri);
      if (!authUrl) return res.status(500).json({ error: "Meta App ID not configured" });
      res.redirect(authUrl);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/instagram/callback", async (req, res) => {
    try {
      const { code, error: oauthError } = req.query;
      if (oauthError) return res.status(400).send(`OAuth error: ${oauthError}`);
      if (!code) return res.status(400).send("No authorization code received");

      const ig = await import("./instagramService");
      const redirectUri = `https://travony.replit.app/api/instagram/callback`;
      const result = await ig.exchangeCodeForToken(code as string, redirectUri);

      if (result.success && result.accessToken) {
        const pageResult = await ig.saveAndValidatePageToken(result.accessToken);
        const pageName = pageResult.pageName || "your account";

        res.send(`<html><body style="font-family:sans-serif;text-align:center;padding:60px;background:#f5f7fa;">
          <div style="max-width:500px;margin:0 auto;background:white;padding:40px;border-radius:16px;box-shadow:0 2px 12px rgba(0,0,0,0.08);">
          <h1 style="color:#25D366;font-size:1.5rem;">Facebook Connected!</h1>
          <p style="color:#666;margin:12px 0;">Connected to <strong>${pageName}</strong></p>
          <p style="color:#888;font-size:0.9rem;">${pageResult.error || "Page token saved and ready for posting."}</p>
          <a href="/connect-instagram" style="display:inline-block;padding:12px 24px;background:#25D366;color:white;text-decoration:none;border-radius:8px;margin-top:20px;font-weight:600;">View Status</a>
          <a href="/campaign" style="display:inline-block;padding:12px 24px;background:#1877F2;color:white;text-decoration:none;border-radius:8px;margin-top:20px;margin-left:8px;font-weight:600;">Campaign Hub</a>
          </div>
        </body></html>`);
      } else {
        res.status(500).send(`<html><body style="font-family:sans-serif;text-align:center;padding:60px;">
          <h1 style="color:red;">Connection Failed</h1>
          <p>${result.error}</p>
          <a href="/connect-instagram">Try Again</a>
        </body></html>`);
      }
    } catch (error: any) {
      res.status(500).send(`Error: ${error.message}`);
    }
  });

  app.get("/api/instagram/insights", async (req, res) => {
    try {
      const ig = await import("./instagramService");
      const result = await ig.getInstagramInsights();
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/auth/tiktok", async (req, res) => {
    try {
      const tt = await import("./tiktokService");
      const redirectUri = `https://travony.replit.app/api/auth/tiktok/callback`;
      const authUrl = tt.getAuthUrl(redirectUri);
      if (!authUrl) return res.status(500).json({ error: "TikTok not configured" });
      res.json({ authUrl });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/auth/tiktok/callback", async (req, res) => {
    try {
      const { code, error: authError } = req.query;
      if (authError || !code) {
        return res.redirect("/campaign?tiktok=error&msg=" + encodeURIComponent(String(authError || "No code")));
      }
      const tt = await import("./tiktokService");
      const redirectUri = `https://travony.replit.app/api/auth/tiktok/callback`;
      const result = await tt.exchangeCodeForToken(String(code), redirectUri);
      if (result.success) {
        res.redirect("/campaign?tiktok=connected");
      } else {
        res.redirect("/campaign?tiktok=error&msg=" + encodeURIComponent(result.error || "Failed"));
      }
    } catch (error: any) {
      res.redirect("/campaign?tiktok=error&msg=" + encodeURIComponent(error.message));
    }
  });

  app.get("/api/tiktok/status", async (req, res) => {
    try {
      const tt = await import("./tiktokService");
      if (!tt.isConnected()) {
        return res.json({ connected: false });
      }
      const info = await tt.getUserInfo();
      res.json(info);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/tiktok/post-photo", async (req, res) => {
    try {
      const { imageUrls, title } = req.body;
      if (!imageUrls || !title) return res.status(400).json({ error: "imageUrls and title required" });
      const tt = await import("./tiktokService");
      const result = await tt.postPhotoToTikTok(imageUrls, title);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post("/api/tiktok/post-video", async (req, res) => {
    try {
      const { videoUrl, title } = req.body;
      if (!videoUrl || !title) return res.status(400).json({ error: "videoUrl and title required" });
      const tt = await import("./tiktokService");
      const result = await tt.postVideoToTikTok(videoUrl, title);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // Telegram Bot Webhook — secret-token gated (see telegramBot.getWebhookSecret)
  app.post("/api/webhook/telegram", async (req, res) => {
    try {
      const telegramBot = await import("./telegramBot");
      const secret = telegramBot.getWebhookSecret();
      if (secret && req.headers["x-telegram-bot-api-secret-token"] !== secret) {
        telegramBot.scheduleWebhookSelfHeal();
        return res.sendStatus(403);
      }
      await telegramBot.processTelegramUpdate(req.body);
      res.sendStatus(200);
    } catch (error: any) {
      console.error("[Telegram Webhook] Error:", error);
      res.sendStatus(200);
    }
  });

  // WhatsApp Bot Webhook (Twilio) — signature-verified
  app.post("/api/webhook/whatsapp", async (req, res) => {
    try {
      const whatsappBot = await import("./whatsappBot");
      if (!whatsappBot.validateTwilioSignature(req)) {
        console.warn("[WhatsApp Webhook] rejected: invalid Twilio signature");
        return res.sendStatus(403);
      }
      const response = await whatsappBot.processWhatsAppWebhook(req.body);
      if (response) {
        res.set("Content-Type", "text/xml");
        res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Message>${response}</Message></Response>`);
      } else {
        res.sendStatus(200);
      }
    } catch (error: any) {
      console.error("[WhatsApp Webhook] Error:", error);
      res.sendStatus(200);
    }
  });

  // Twilio inbound SMS webhook — honors STOP/UNSUBSCRIBE/opt-out replies from
  // driver-recruitment leads (TCPA/GDPR compliance: the platform must never
  // text a number again after it opts out). Reuses the WhatsApp webhook's
  // signature verification since both are plain Twilio-signed form POSTs.
  // Twilio's own "Advanced Opt-Out" on the number/messaging service may also
  // auto-reply and suppress delivery at their end; this webhook is the
  // platform-side guarantee that does not depend on that being configured.
  const SMS_OPT_OUT_KEYWORDS = new Set([
    "STOP",
    "STOPALL",
    "UNSUBSCRIBE",
    "OPT-OUT",
    "OPTOUT",
    "CANCEL",
    "END",
    "QUIT",
  ]);
  app.post("/api/webhooks/twilio/sms-status", async (req, res) => {
    try {
      const whatsappBot = await import("./whatsappBot");
      if (!whatsappBot.validateTwilioSignature(req)) {
        console.warn("[Twilio SMS Webhook] rejected: invalid Twilio signature");
        return res.sendStatus(403);
      }
      const from = String(req.body?.From || "");
      // Twilio's inbound-SMS field is `Body`; match the whole trimmed message
      // (Twilio's own opt-out keyword matching works the same way) so normal
      // conversational text containing the word "stop" doesn't false-positive.
      const body = String(req.body?.Body || "").trim().toUpperCase();
      if (from && SMS_OPT_OUT_KEYWORDS.has(body)) {
        const { markLeadOptedOut } = await import("./driverLeadsRoutes");
        const updated = await markLeadOptedOut(from);
        console.log(`[Twilio SMS Webhook] opt-out from ${from}: ${updated ? "lead marked opted_out" : "no matching lead"}`);
      }
      res.set("Content-Type", "text/xml");
      res.send(`<?xml version="1.0" encoding="UTF-8"?><Response></Response>`);
    } catch (error: any) {
      console.error("[Twilio SMS Webhook] Error:", error);
      // Always 200 an empty TwiML response — Twilio retries on non-2xx, and a
      // retry storm from a transient DB blip is worse than one missed opt-out.
      res.set("Content-Type", "text/xml");
      res.send(`<?xml version="1.0" encoding="UTF-8"?><Response></Response>`);
    }
  });

  // Bot Admin Endpoints
  app.post("/api/admin/telegram/set-webhook", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const telegramBot = await import("./telegramBot");
      const domain = process.env.REPLIT_DEV_DOMAIN || process.env.REPLIT_DOMAINS?.split(",")[0];
      const webhookUrl = `https://${domain}/api/webhook/telegram`;
      const success = await telegramBot.setWebhook(webhookUrl);
      res.json({ success, webhookUrl });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/admin/broadcast", requireAuth, requireRole("admin"), async (req: any, res) => {
    try {
      const { message, channel } = req.body;
      if (!message) {
        return res.status(400).json({ message: "Message is required" });
      }
      
      let telegramSent = 0;
      let whatsappSent = 0;
      
      if (channel === "telegram" || channel === "all") {
        const telegramBot = await import("./telegramBot");
        telegramSent = await telegramBot.broadcastToDrivers("mexico-city", message);
      }
      
      res.json({ success: true, sent: { telegram: telegramSent, whatsapp: whatsappSent } });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ==================== PMGTH (Pay Me to Go Home) ROUTES ====================

  app.post("/api/pmgth/activate", requireAuth, async (req: any, res) => {
    try {
      const { userId } = req;
      const { destinationAddress, destinationLat, destinationLng, timeWindowMinutes, maxDetourPercent } = req.body;

      const driver = await storage.getDriverByUserId(userId);
      if (!driver) {
        return res.status(403).json({ message: "Only drivers can use Going Home mode" });
      }

      if (!destinationAddress || !destinationLat || !destinationLng) {
        return res.status(400).json({ message: "Destination is required" });
      }

      const session = await pmgthService.activatePmgthSession(
        driver.id,
        destinationAddress,
        parseFloat(destinationLat),
        parseFloat(destinationLng),
        timeWindowMinutes || 45,
        maxDetourPercent || 15
      );

      res.json({ 
        success: true, 
        session,
        message: "Going Home mode activated! You'll only receive rides heading your way."
      });
    } catch (error: any) {
      res.status(400).json({ message: error.message });
    }
  });

  app.post("/api/pmgth/deactivate", requireAuth, async (req: any, res) => {
    try {
      const { userId } = req;
      const { reason } = req.body;

      const driver = await storage.getDriverByUserId(userId);
      if (!driver) {
        return res.status(403).json({ message: "Only drivers can use this feature" });
      }

      const session = await pmgthService.deactivatePmgthSession(driver.id, reason || "cancelled");

      if (session) {
        res.json({ 
          success: true, 
          session,
          message: "Going Home mode deactivated"
        });
      } else {
        res.json({ success: false, message: "No active session found" });
      }
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/pmgth/session", requireAuth, async (req: any, res) => {
    try {
      const { userId } = req;

      const driver = await storage.getDriverByUserId(userId);
      if (!driver) {
        return res.json({ active: false, session: null });
      }

      const session = await pmgthService.getActivePmgthSession(driver.id);

      if (session) {
        const stats = await pmgthService.getPmgthSessionStats(session.id);
        res.json({ 
          active: true, 
          session,
          stats
        });
      } else {
        res.json({ active: false, session: null });
      }
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/pmgth/home-address", requireAuth, async (req: any, res) => {
    try {
      const { userId } = req;

      const driver = await storage.getDriverByUserId(userId);
      if (!driver) {
        return res.status(403).json({ message: "Only drivers can access this" });
      }

      const homeAddress = await pmgthService.getDriverHomeAddress(driver.id);
      res.json({ homeAddress });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/pmgth/home-address", requireAuth, async (req: any, res) => {
    try {
      const { userId, userRole } = req;
      const { address, lat, lng } = req.body;

      console.log("POST /api/pmgth/home-address - userId:", userId, "role:", userRole);

      if (!address || lat === undefined || lng === undefined) {
        return res.status(400).json({ message: "Address, lat, and lng are required" });
      }

      // Check if user is a driver by role OR has a driver record
      let driver = await storage.getDriverByUserId(userId);
      if (!driver && userRole !== 'driver') {
        return res.status(403).json({ message: "Only drivers can save home address" });
      }
      
      // If user has driver role but no driver record, create one
      if (!driver && userRole === 'driver') {
        console.log("Creating driver record for user:", userId);
        driver = await storage.createDriver({
          userId,
          status: 'pending',
          isOnline: false,
          currentLat: lat.toString(),
          currentLng: lng.toString(),
        });
      }

      const homeAddress = await pmgthService.saveDriverHomeAddress(userId, {
        address,
        lat: parseFloat(lat),
        lng: parseFloat(lng),
      });
      
      res.json({ success: true, homeAddress });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/pmgth/compatible-rides", requireAuth, async (req: any, res) => {
    try {
      const { userId } = req;

      const driver = await storage.getDriverByUserId(userId);
      if (!driver) {
        return res.status(403).json({ message: "Only drivers can access this" });
      }

      const session = await pmgthService.getActivePmgthSession(driver.id);
      if (!session) {
        return res.json({ rides: [], message: "No active Going Home session" });
      }

      const pendingRides = await storage.getPendingRides();
      const compatibleRides = await pmgthService.findCompatibleRides(
        session,
        pendingRides.map(r => ({
          id: r.id,
          pickupLat: r.pickupLat,
          pickupLng: r.pickupLng,
          dropoffLat: r.dropoffLat,
          dropoffLng: r.dropoffLng,
          estimatedFare: r.estimatedFare,
        }))
      );

      res.json({ 
        rides: compatibleRides,
        sessionStats: await pmgthService.getPmgthSessionStats(session.id)
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/pmgth/drivers-for-ride/:rideId", requireAuth, async (req: any, res) => {
    try {
      const { rideId } = req.params;
      
      const ride = await storage.getRide(rideId);
      if (!ride) {
        return res.status(404).json({ message: "Ride not found" });
      }

      const pmgthDrivers = await pmgthService.findPmgthDriversForRide(
        parseFloat(ride.pickupLat),
        parseFloat(ride.pickupLng),
        parseFloat(ride.dropoffLat),
        parseFloat(ride.dropoffLng),
        parseFloat(ride.estimatedFare || "0")
      );

      if (pmgthDrivers.length > 0) {
        res.json({
          available: true,
          drivers: pmgthDrivers,
          bestOption: pmgthDrivers[0],
          message: `Faster pickup available! Driver heading your way (+${pmgthDrivers[0].premiumPercent}% premium)`
        });
      } else {
        res.json({ available: false, drivers: [] });
      }
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/pmgth/accept-match", requireAuth, async (req: any, res) => {
    try {
      const { userId } = req;
      const { rideId, sessionId } = req.body;

      const driver = await storage.getDriverByUserId(userId);
      if (!driver) {
        return res.status(403).json({ message: "Only drivers can accept matches" });
      }

      const session = await pmgthService.getActivePmgthSession(driver.id);
      if (!session || session.id !== sessionId) {
        return res.status(400).json({ message: "Invalid session" });
      }

      const ride = await storage.getRide(rideId);
      if (!ride) {
        return res.status(404).json({ message: "Ride not found" });
      }

      const pendingRides = [{
        id: ride.id,
        pickupLat: ride.pickupLat,
        pickupLng: ride.pickupLng,
        dropoffLat: ride.dropoffLat,
        dropoffLng: ride.dropoffLng,
        estimatedFare: ride.estimatedFare,
      }];

      const [compatibility] = await pmgthService.findCompatibleRides(session, pendingRides);
      
      if (!compatibility) {
        return res.status(400).json({ message: "This ride is no longer compatible with your route" });
      }

      await pmgthService.recordPmgthRideMatch(session.id, rideId, compatibility, true);

      res.json({ 
        success: true,
        premiumAmount: compatibility.premiumAmount,
        message: `Ride accepted! You'll earn +$${compatibility.premiumAmount.toFixed(2)} premium.`
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/pmgth/config", async (req, res) => {
    res.json({
      maxAngleDeviation: pmgthService.DEFAULT_CONFIG.maxAngleDeviation,
      defaultDetourPercent: pmgthService.DEFAULT_CONFIG.defaultDetourPercent,
      minPremiumPercent: pmgthService.DEFAULT_CONFIG.minPremiumPercent,
      maxPremiumPercent: pmgthService.DEFAULT_CONFIG.maxPremiumPercent,
      maxPremiumCap: pmgthService.DEFAULT_CONFIG.maxPremiumCap,
      driverPremiumSharePercent: pmgthService.DEFAULT_CONFIG.driverPremiumSharePercent,
      maxDailySessions: pmgthService.DEFAULT_CONFIG.maxDailySessionsDefault,
      timeWindowOptions: [15, 30, 45, 60, 90, 120],
      detourOptions: [10, 15, 20, 25],
    });
  });

  app.get("/api/pmgth/check-availability", async (req, res) => {
    try {
      const { pickupLat, pickupLng, dropoffLat, dropoffLng, baseFare } = req.query;
      
      if (!pickupLat || !pickupLng || !dropoffLat || !dropoffLng) {
        return res.status(400).json({ available: false, drivers: [], message: "Missing coordinates" });
      }

      const pmgthDrivers = await pmgthService.findPmgthDriversForRide(
        parseFloat(pickupLat as string),
        parseFloat(pickupLng as string),
        parseFloat(dropoffLat as string),
        parseFloat(dropoffLng as string),
        parseFloat(baseFare as string || "0")
      );

      if (pmgthDrivers.length > 0) {
        res.json({
          available: true,
          drivers: pmgthDrivers,
          bestOption: pmgthDrivers[0],
          message: `Faster pickup available! Driver heading your way (+${pmgthDrivers[0].premiumPercent}% premium)`
        });
      } else {
        res.json({ available: false, drivers: [] });
      }
    } catch (error: any) {
      res.status(500).json({ available: false, drivers: [], message: error.message });
    }
  });

  app.get("/api/guarantee/status", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(403).json({ message: "Only drivers can access this" });
      }

      const status = await guaranteeService.getGuaranteeStatus(driver.id);
      const recentPayout = await guaranteeService.getRecentPayout(driver.id);

      res.json({
        ...status,
        recentPayout,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/credits/recent", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      
      const credits = await accountabilityService.getRecentCredits(
        driver ? undefined : req.userId,
        driver?.id
      );
      
      const unseenCount = await accountabilityService.getUnseenCreditsCount(
        driver ? undefined : req.userId,
        driver?.id
      );

      res.json({ credits, unseenCount });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/credits/mark-seen", requireAuth, async (req: any, res) => {
    try {
      const { creditIds } = req.body;
      if (!creditIds || !Array.isArray(creditIds)) {
        return res.status(400).json({ message: "creditIds array required" });
      }
      
      await accountabilityService.markCreditsSeen(creditIds);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/payments/fx-rates", async (req, res) => {
    try {
      const rates = await pmgthPayment.fetchFxRates();
      res.json({ rates, timestamp: Date.now() });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/payments/pmgth/intent", requireAuth, async (req: any, res) => {
    try {
      const { rideId, driverId, baseFareUsd, premiumUsd, localCurrency } = req.body;
      
      if (!rideId || !driverId || baseFareUsd === undefined) {
        return res.status(400).json({ message: "Missing required fields: rideId, driverId, baseFareUsd" });
      }

      const intent = await pmgthPayment.createPaymentIntent(
        rideId,
        req.userId,
        driverId,
        parseFloat(baseFareUsd),
        parseFloat(premiumUsd || 0),
        localCurrency || "USD"
      );

      res.json({
        intentId: intent.intentId,
        displayAmount: pmgthPayment.formatLocalCurrency(intent.totalLocal, intent.localCurrency),
        breakdown: {
          baseFare: pmgthPayment.formatLocalCurrency(intent.baseFareLocal, intent.localCurrency),
          premium: intent.premiumLocal > 0 
            ? pmgthPayment.formatLocalCurrency(intent.premiumLocal, intent.localCurrency)
            : null,
          total: pmgthPayment.formatLocalCurrency(intent.totalLocal, intent.localCurrency),
        },
        premiumInfo: intent.premiumUsd > 0 ? {
          recipient: "Your driver",
          guaranteed: true,
          message: "Premium goes directly to the driver who is heading your way"
        } : null,
        expiresAt: intent.expiresAt,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/payments/pmgth/confirm", requireAuth, async (req: any, res) => {
    try {
      const { intentId } = req.body;
      
      if (!intentId) {
        return res.status(400).json({ message: "Missing intentId" });
      }

      const result = await pmgthPayment.fundEscrow(intentId);

      if (!result.success) {
        return res.status(400).json({ message: result.message });
      }

      res.json({
        success: true,
        message: "Payment confirmed",
        premiumPaidInstantly: result.premiumPaidInstantly,
        escrowStatus: "funded",
        userMessage: result.premiumPaidInstantly 
          ? "Payment received. Your driver has received the faster pickup bonus."
          : "Payment received. Funds secured for your ride.",
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/payments/pmgth/release", async (req, res) => {
    try {
      const { intentId } = req.body;
      
      if (!intentId) {
        return res.status(400).json({ message: "Missing intentId" });
      }

      const result = await pmgthPayment.releaseEscrow(intentId);

      if (!result.success) {
        return res.status(400).json({ message: result.message });
      }

      res.json({
        success: true,
        message: "Ride completed. Payment released.",
        driverPayout: result.driverPayout,
        platformFee: result.platformFee,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/payments/pmgth/cancel", requireAuth, async (req: any, res) => {
    try {
      const { intentId, reason } = req.body;
      
      if (!intentId) {
        return res.status(400).json({ message: "Missing intentId" });
      }

      const result = await pmgthPayment.cancelEscrow(intentId, "rider", reason);

      res.json({
        success: true,
        riderRefund: result.riderRefund,
        driverKeepsPremium: result.driverKeepsPremium,
        message: result.driverKeepsPremium 
          ? "Ride cancelled. The faster pickup bonus remains with the driver as compensation."
          : "Ride cancelled. Full refund processed.",
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/payments/pmgth/status/:intentId", async (req, res) => {
    try {
      const status = await pmgthPayment.getEscrowStatus(req.params.intentId);
      
      if (!status) {
        return res.status(404).json({ message: "Payment not found" });
      }

      res.json({
        status: status.status,
        displayTotal: pmgthPayment.formatLocalCurrency(status.totalLocal, status.localCurrency),
        premiumPaid: status.premiumPaid,
        currency: status.localCurrency,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/driver/pmgth-earnings", requireAuth, async (req: any, res) => {
    try {
      const driver = await storage.getDriverByUserId(req.userId);
      if (!driver) {
        return res.status(404).json({ message: "Driver not found" });
      }

      const earnings = await pmgthPayment.getDriverPmgthEarnings(driver.id);
      
      res.json({
        totalEarned: `$${earnings.totalPremiumsEarned.toFixed(2)}`,
        ridesWithBonus: earnings.ridesWithPremium,
        averageBonus: `$${earnings.averagePremium.toFixed(2)}`,
        message: earnings.ridesWithPremium > 0 
          ? `You've earned $${earnings.totalPremiumsEarned.toFixed(2)} in faster pickup bonuses from ${earnings.ridesWithPremium} rides.`
          : "Activate Going Home mode to earn bonuses on rides heading your way.",
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ===== RIDE TRUTH ENGINE API =====

  app.post("/api/truth/consent", requireAuth, async (req: any, res) => {
    try {
      const { screenshots, notifications, gpsTrace, screenshotCapture, notificationParsing, gpsTracking, postRideConfirmation } = req.body;
      await truthFraud.grantConsent(req.userId, {
        screenshotCapture: screenshotCapture ?? screenshots ?? false,
        notificationParsing: notificationParsing ?? notifications ?? false,
        gpsTracking: gpsTracking ?? gpsTrace ?? false,
        postRideConfirmation: postRideConfirmation ?? true,
      });
      res.json({ message: "Consent updated successfully" });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/truth/consent", requireAuth, async (req: any, res) => {
    try {
      const result = await truthEngine.checkUserConsent(req.userId);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.delete("/api/truth/consent", requireAuth, async (req: any, res) => {
    try {
      await truthFraud.revokeConsent(req.userId);
      res.json({ message: "Consent revoked" });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.delete("/api/truth/data", requireAuth, async (req: any, res) => {
    try {
      const result = await truthFraud.deleteUserTruthData(req.userId);
      res.json({ message: `Deleted ${result.deletedRides} rides and all associated data` });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/truth/rides", requireAuth, async (req: any, res) => {
    try {
      const consent = await truthEngine.checkUserConsent(req.userId);
      if (!consent.hasConsent) {
        return res.status(403).json({ message: "Truth Engine consent required. Please grant consent first." });
      }

      const { providerName, screenshotBase64, notificationText, gpsTrace, rideDate, postRideAnswers, cityName } = req.body;

      let signals: any = {};
      let extractionMethod = "manual";

      if (screenshotBase64) {
        signals = await truthEngine.extractSignalsFromScreenshot(screenshotBase64);
        extractionMethod = "screenshot_ai";
      }

      if (notificationText) {
        const notifSignals = truthEngine.extractSignalsFromNotification(notificationText);
        signals = { ...signals, ...notifSignals };
        extractionMethod = extractionMethod === "screenshot_ai" ? "screenshot_ai+notification" : "notification";
      }

      if (postRideAnswers) {
        if (postRideAnswers.priceMatched === false) signals.quotedPrice = signals.quotedPrice || postRideAnswers.quotedPrice;
        if (postRideAnswers.driverCancelled === true) signals.driverCancelled = true;
        if (postRideAnswers.arrivedOnTime === false && postRideAnswers.actualWaitMin) {
          signals.actualPickupMinutes = postRideAnswers.actualWaitMin;
        }
      }

      let gpsAnalysis = null;
      if (gpsTrace && Array.isArray(gpsTrace) && gpsTrace.length > 0) {
        gpsAnalysis = truthEngine.analyzeGpsTrace(gpsTrace);
        if (gpsAnalysis.distanceKm > 0) {
          signals.actualDistanceKm = gpsAnalysis.distanceKm;
          signals.actualDurationMin = gpsAnalysis.durationMin;
        }
      }

      const resolvedProviderName = signals.providerName || providerName || "Unknown";
      const providerId = await truthEngine.getOrCreateProvider(resolvedProviderName);

      const fraudCheck = await truthFraud.validateRideSubmission(
        req.userId, providerId, cityName || "Unknown", gpsTrace
      );

      const rideDateObj = rideDate ? new Date(rideDate) : new Date();
      const timeBlock = truthEngine.getTimeBlock(rideDateObj);
      const distance = signals.actualDistanceKm || signals.expectedDistanceKm;
      const routeType = distance ? truthEngine.getRouteType(distance) : undefined;

      const [truthRide] = await db.insert(truthRides).values({
        userId: req.userId,
        providerId,
        cityName: cityName || "Unknown",
        routeType,
        timeBlock,
        rideDate: rideDateObj,
        quotedPrice: signals.quotedPrice?.toString(),
        finalPrice: signals.finalPrice?.toString(),
        quotedEtaMinutes: signals.quotedEtaMinutes?.toString(),
        actualPickupMinutes: signals.actualPickupMinutes?.toString(),
        driverCancelled: signals.driverCancelled,
        cancellationCount: signals.cancellationCount || 0,
        expectedDistanceKm: signals.expectedDistanceKm?.toString(),
        actualDistanceKm: signals.actualDistanceKm?.toString(),
        expectedDurationMin: signals.expectedDurationMin?.toString(),
        actualDurationMin: signals.actualDurationMin?.toString(),
        supportResolved: signals.supportResolved,
        supportOutcome: signals.supportOutcome,
        screenshotUrl: screenshotBase64 ? "stored" : null,
        gpsTraceJson: gpsTrace ? JSON.stringify(gpsTrace) : null,
        notificationData: notificationText,
        proofOfRide: !!(gpsAnalysis?.isConsistent) || !!screenshotBase64,
        pickupLat: gpsTrace?.[0]?.lat?.toString(),
        pickupLng: gpsTrace?.[0]?.lng?.toString(),
        dropoffLat: gpsTrace?.[gpsTrace.length - 1]?.lat?.toString(),
        dropoffLng: gpsTrace?.[gpsTrace.length - 1]?.lng?.toString(),
      }).returning();

      await truthEngine.storeSignals(truthRide.id, signals, extractionMethod);

      const score = await truthScoring.computeAndStorePRTS(truthRide.id);

      await truthAggregation.updateAggregationCache(providerId, cityName || "Unknown", timeBlock, routeType);

      res.json({
        truthRideId: truthRide.id,
        score: score.totalScore,
        explanation: score.explanation,
        breakdown: {
          priceIntegrity: score.priceIntegrityScore,
          pickupReliability: score.pickupReliabilityScore,
          cancellation: score.cancellationScore,
          routeIntegrity: score.routeIntegrityScore,
          supportResolution: score.supportResolutionScore,
        },
        fraudFlags: fraudCheck.flags,
        provider: resolvedProviderName,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/truth/rides/:id/score", requireAuth, async (req: any, res) => {
    try {
      const [score] = await db.select().from(truthScores)
        .where(eq(truthScores.truthRideId, req.params.id))
        .limit(1);

      if (!score) return res.status(404).json({ message: "Score not found" });

      res.json({
        totalScore: parseFloat(score.totalScore),
        priceIntegrity: parseFloat(score.priceIntegrityScore || "0"),
        pickupReliability: parseFloat(score.pickupReliabilityScore || "0"),
        cancellation: parseFloat(score.cancellationScore || "0"),
        routeIntegrity: parseFloat(score.routeIntegrityScore || "0"),
        supportResolution: parseFloat(score.supportResolutionScore || "0"),
        explanation: score.explanation,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/truth/rankings", requireAuth, async (req: any, res) => {
    try {
      const { city, timeBlock, routeType } = req.query;
      if (!city) return res.status(400).json({ message: "City parameter required" });

      const result = await truthRecommendation.getContextualRankings(
        city as string,
        timeBlock as string | undefined,
        routeType as string | undefined
      );

      res.json(result);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/truth/recommend", requireAuth, async (req: any, res) => {
    try {
      const { city, timeBlock, routeType } = req.query;
      if (!city) return res.status(400).json({ message: "City parameter required" });

      const recommendation = await truthRecommendation.getRecommendation(
        city as string,
        timeBlock as string | undefined,
        routeType as string | undefined
      );

      if (!recommendation) {
        return res.json({ hasRecommendation: false, message: "Not enough data for a recommendation yet." });
      }

      res.json({ hasRecommendation: true, recommendation });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/truth/providers", async (_req, res) => {
    try {
      const providers = await db.select().from(truthProviders).where(eq(truthProviders.isActive, true));
      res.json(providers);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/truth/my-rides", requireAuth, async (req: any, res) => {
    try {
      const userRides = await db.select({
        ride: truthRides,
        score: truthScores,
      })
        .from(truthRides)
        .leftJoin(truthScores, eq(truthScores.truthRideId, truthRides.id))
        .where(eq(truthRides.userId, req.userId))
        .orderBy(desc(truthRides.rideDate))
        .limit(50);

      res.json(userRides.map(r => ({
        id: r.ride.id,
        providerId: r.ride.providerId,
        cityName: r.ride.cityName,
        rideDate: r.ride.rideDate,
        quotedPrice: r.ride.quotedPrice,
        finalPrice: r.ride.finalPrice,
        score: r.score ? parseFloat(r.score.totalScore) : null,
        explanation: r.score?.explanation,
        isFromTravony: r.ride.isFromTravony,
      })));
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ===== GHOST MODE API =====

  app.post("/api/ghost/rides", requireAuth, async (req: any, res) => {
    try {
      const rideId = await ghostRideService.createGhostRide({
        ...req.body,
        riderId: req.userId,
      });
      res.json({ ghostRideId: rideId, message: "Ghost ride created" });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/ghost/rides/accept", requireAuth, async (req: any, res) => {
    try {
      await ghostRideService.acceptGhostRide(req.body);
      res.json({ message: "Ghost ride accepted" });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/ghost/rides/start", requireAuth, async (req: any, res) => {
    try {
      await ghostRideService.startGhostRide(req.body.localId);
      res.json({ message: "Ghost ride started" });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/ghost/rides/complete", requireAuth, async (req: any, res) => {
    try {
      await ghostRideService.completeGhostRide(req.body);
      res.json({ message: "Ghost ride completed" });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/ghost/sync", requireAuth, async (req: any, res) => {
    try {
      const rideResults = await ghostRideService.syncAllPendingGhostRides(req.userId);
      const queueResults = await ghostRideService.processSyncQueue(req.userId);

      res.json({
        rides: rideResults,
        queue: queueResults,
        message: `Synced ${rideResults.filter(r => r.success).length} rides`,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/ghost/rides", requireAuth, async (req: any, res) => {
    try {
      const userGhostRides = await db.select()
        .from(ghostRides)
        .where(eq(ghostRides.riderId, req.userId))
        .orderBy(desc(ghostRides.createdAt))
        .limit(50);

      res.json(userGhostRides);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/ghost/pricing/:city", requireAuth, async (req: any, res) => {
    try {
      const pricing = await ghostRideService.getCachedPricingForCity(req.params.city);
      res.json(pricing);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/ghost/estimate", requireAuth, async (req: any, res) => {
    try {
      const { cityName, vehicleType, distanceKm, durationMin } = req.body;
      const estimate = await ghostRideService.calculateOfflineFare(
        cityName, vehicleType, distanceKm, durationMin
      );
      res.json(estimate);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ===== AUTO-FEED TRAVONY RIDES TO TRUTH ENGINE =====

  app.post("/api/truth/auto-feed/:rideId", requireAuth, async (req: any, res) => {
    try {
      const [ride] = await db.select().from(rides)
        .where(and(eq(rides.id, req.params.rideId), eq(rides.status, "completed")))
        .limit(1);

      if (!ride) return res.status(404).json({ message: "Completed ride not found" });

      const providerId = await truthEngine.getOrCreateProvider("Travony");
      const rideDateObj = ride.completedAt || ride.createdAt;
      const timeBlock = truthEngine.getTimeBlock(rideDateObj);
      const distance = ride.distance ? parseFloat(ride.distance) : undefined;
      const routeType = distance ? truthEngine.getRouteType(distance) : undefined;

      const [truthRide] = await db.insert(truthRides).values({
        userId: ride.customerId,
        providerId,
        cityName: ride.regionCode || "Unknown",
        routeType,
        timeBlock,
        rideDate: rideDateObj,
        quotedPrice: ride.estimatedFare,
        finalPrice: ride.actualFare,
        expectedDistanceKm: ride.distance,
        actualDistanceKm: ride.distance,
        driverCancelled: false,
        proofOfRide: true,
        isFromTravony: true,
        travonyRideId: ride.id,
        pickupLat: ride.pickupLat,
        pickupLng: ride.pickupLng,
        dropoffLat: ride.dropoffLat,
        dropoffLng: ride.dropoffLng,
      }).returning();

      const score = await truthScoring.computeAndStorePRTS(truthRide.id);

      res.json({
        truthRideId: truthRide.id,
        score: score.totalScore,
        message: "Travony ride auto-fed to Truth Engine",
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ===== ADMIN: TRUTH ENGINE & GHOST MODE DASHBOARD =====

  app.get("/api/admin/truth/stats", requireAuth, async (req: any, res) => {
    try {
      const [totalRides] = await db.select({ count: count() }).from(truthRides);
      const [totalScores] = await db.select({ count: count() }).from(truthScores);
      const [totalProviders] = await db.select({ count: count() }).from(truthProviders);
      const [totalConsents] = await db.select({ count: count() }).from(truthConsent);
      const [totalGhost] = await db.select({ count: count() }).from(ghostRides);
      const [pendingSync] = await db.select({ count: count() })
        .from(ghostRides)
        .where(eq(ghostRides.syncStatus, "pending"));

      res.json({
        truthRides: totalRides?.count || 0,
        scoredRides: totalScores?.count || 0,
        providers: totalProviders?.count || 0,
        consentedUsers: totalConsents?.count || 0,
        ghostRides: totalGhost?.count || 0,
        pendingGhostSync: pendingSync?.count || 0,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/truth/rankings/:city", requireAuth, async (req: any, res) => {
    try {
      const rankings = await truthAggregation.getRankings(req.params.city);
      res.json(rankings);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/ghost/rides", requireAuth, async (req: any, res) => {
    try {
      const allGhost = await db.select()
        .from(ghostRides)
        .orderBy(desc(ghostRides.createdAt))
        .limit(100);

      res.json(allGhost);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.use(googleAuthRouter);
  app.use(openClawRouter);
  if (serverFeatureEnabled("coffee")) app.use(coffeeRouter);
  app.use(assistantRouter);
  app.use(conversationsRouter);
  app.use(guestAssistantRouter);
  const { voiceRouter } = await import("./voiceAssistant");
  app.use(voiceRouter);
  // Read-only/landing endpoints stay mounted (the landing page and the apps
  // call them); only the background dispatch engine is switchable.
  app.use(scheduledArrivalsRouter);
  app.use(momentRouter);
  if (serverFeatureEnabled("onTimeArrivals")) startScheduledArrivalsEngine();
  app.use(prayerRidesRouter);
  app.use(networkStatsRouter);
  app.use(socialRouter);
  app.use(matchRouter);
  startMatchAgent();
  app.use(rewardsRouter);
  app.use(hrsRouter);
  app.use(agoraRouter);
  app.use(rideSafetyRouter);
  startSafetyReportReconciler();
  app.use(streamHighlightsRouter);
  app.use(tgStreamRouter);
  startAgoraViewerLoop();
  if (serverFeatureEnabled("prayerRides")) startPrayerRidesEngine();
  if (serverFeatureEnabled("nameYourFare")) app.use(nameYourFareRouter);
  app.use(fleetDashboardRouter);
  const { corridorRouter } = await import("./corridors");
  app.use(corridorRouter);
  if (serverFeatureEnabled("ev")) app.use(evRouter);
  app.use(discoveryRouter);
  app.use(carPersonaRouter);
  app.use(streamShareRouter);
  // Zero-install booking: /ride page, /track/:token live tracking, /api/ridelink/*
  const { rideLinkRouter } = await import("./rideLinkRoutes");
  app.use(rideLinkRouter);

  // AI Onboarding Agent: secure WhatsApp ride-accept links (/go/a/:token) and
  // the one-nudge sweep for stalled driver interviews + abandoned quotes.
  const { registerRideAcceptRoutes } = await import("./rideAcceptRoutes");
  registerRideAcceptRoutes(app);
  const { startOnboardingNudgeSweep } = await import("./onboardingAgent");
  startOnboardingNudgeSweep();

  // Agent Gateway: external AIs book rides via REST + MCP (partner API keys).
  const { agentGatewayRouter, startAgentWebhookWorker } = await import("./agentGateway");
  app.use(agentGatewayRouter);
  startAgentWebhookWorker();
  const { setupMcpServer } = await import("./mcpServer");
  setupMcpServer(app);
  // Self-serve partner portal (/partners), organisation hubs (/hub-partner, /hub/<slug>), voucher pools.
  const { partnerPortalRouter } = await import("./partnerPortal");
  app.use(partnerPortalRouter);
  const { partnerHubRouter } = await import("./partnerHubs");
  app.use(partnerHubRouter);
  const { driverContractRouter } = await import("./driverContracts");
  app.use(driverContractRouter);
  app.use(streamAdRouter);
  initDiscovery();
  app.use(agentRouter);
  app.use(goLiveRequestRouter);
  app.use(rideLedgerRouter);
  app.use(pqcLedgerRouter);
  app.use(ledgerAnchorRouter);
  {
    const { tripKernelRouter, startTripKernel } = await import("./tripKernel");
    app.use(tripKernelRouter);
    startTripKernel();
    const { federationRouter } = await import("./federationApi");
    app.use(federationRouter);
    const { gmpAdminRouter } = await import("./gmpAdmin");
    app.use(gmpAdminRouter);
    (await import("./fareGuardian")).startFareGuardian();
    const { merkleRouter, startMerkleBatcher } = await import("./merkleBatches");
    app.use(merkleRouter);
    startMerkleBatcher();
  }
  initPqc().then(() => { startSettlementEngine(); startLedgerAnchor(); });
  app.use(notificationRouter);
  startAutopilotEngine();
  app.use(funnelRouter);
  app.use(tvRouter);
  // Owner decision: all drivers are auto-approved. Approve existing pending ones
  // (rejected/suspended are left alone). Idempotent.
  db.execute(sql`UPDATE drivers SET status = 'approved', updated_at = now() WHERE status = 'pending'`)
    .then((r: any) => console.log(`[drivers] auto-approved ${r.rowCount ?? 0} pending driver(s)`))
    .catch((e: any) => console.error("[drivers] auto-approve failed:", e?.message || e));
  cleanupStaleOnlineFlags().catch((e) => console.error("[presence] startup cleanup failed:", e?.message || e));
  startTvDirector();
  app.use(demandForecastRouter);
  startDemandForecastEngine();

  const httpServer = createServer(app);

  return httpServer;
}
