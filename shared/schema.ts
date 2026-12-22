import { sql, relations } from "drizzle-orm";
import { doublePrecision, pgTable, text, varchar, integer, bigint, decimal, boolean, timestamp, pgEnum, primaryKey, unique, uniqueIndex, index, jsonb } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

export const userRoleEnum = pgEnum("user_role", ["customer", "driver", "admin", "fleet_owner"]);
export const rideStatusEnum = pgEnum("ride_status", ["pending", "accepted", "arriving", "started", "in_progress", "completed", "cancelled"]);
export const riderPriorityEnum = pgEnum("rider_priority", ["fastest", "cheapest", "reliable"]);
export const paymentMethodEnum = pgEnum("payment_method", ["card", "cash", "wallet", "usdt", "hrs"]);
export const driverStatusEnum = pgEnum("driver_status", ["pending", "approved", "rejected", "suspended"]);
export const vehicleTypeEnum = pgEnum("vehicle_type", ["economy", "comfort", "premium", "xl", "moto", "rickshaw", "tuktuk", "minibus", "cng", "auto_rickshaw", "motorcycle", "suv", "minivan", "safe_driver"]);
export const transactionTypeEnum = pgEnum("transaction_type", [
  "ride_payment",
  "wallet_topup",
  "refund",
  "withdrawal",
  "payout",
  "platform_fee",
  "guarantee_payout",
  "directional_premium",
  "accountability_credit",
  "ride_fare_debit",
  "tip",
  "coin_purchase",
  "reward_cashout",
  "squad_credit"
]);
export const transactionStatusEnum = pgEnum("transaction_status", ["pending", "completed", "failed", "cancelled"]);
export const payoutStatusEnum = pgEnum("payout_status", ["pending", "processing", "completed", "failed"]);
export const payoutMethodEnum = pgEnum("payout_method", ["bank", "crypto"]);
export const currencyEnum = pgEnum("currency", ["AED", "USDT", "USD", "EUR", "GBP", "RUB", "INR", "NGN", "KES", "ZAR", "CNY", "JPY", "KRW", "SGD", "THB", "VND", "IDR", "PHP", "MYR", "PKR", "BDT", "SYP", "EGP", "TRY", "BRL", "MXN"]);
export const invoiceTypeEnum = pgEnum("invoice_type", ["customer", "driver"]);
export const disputeStatusEnum = pgEnum("dispute_status", ["open", "investigating", "resolved_rider_favor", "resolved_driver_favor", "resolved_partial", "closed"]);
export const evStagingStatusEnum = pgEnum("ev_staging_status_enum", ["charging", "ready", "departing"]);
export const evConnectionStatusEnum = pgEnum("ev_connection_status_enum", ["connected", "expired", "error", "disconnected"]);
export const disputeTypeEnum = pgEnum("dispute_type", ["fare", "route", "rating", "payment", "safety", "behavior", "damage"]);
export const disputeResolutionEnum = pgEnum("dispute_resolution", ["refund_full", "refund_partial", "no_action", "warning_driver", "warning_rider", "suspend_driver", "suspend_rider", "rating_removed"]);
export const vehicleVerificationStatusEnum = pgEnum("vehicle_verification_status", ["pending", "ai_verified", "admin_verified", "rejected"]);

export const sessions = pgTable("sessions", {
  token: varchar("token").primaryKey(),
  userId: varchar("user_id").references(() => users.id).notNull(),
  role: text("role").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const users = pgTable("users", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  email: text("email").notNull().unique(),
  password: text("password"),
  name: text("name").notNull(),
  phone: text("phone"),
  avatar: text("avatar"),
  role: userRoleEnum("role").default("customer").notNull(),
  isGuest: boolean("is_guest").default(false),
  stripeCustomerId: text("stripe_customer_id"),
  // Saved rider card: only Stripe's payment-method id plus brand/last 4 for display. Card numbers never touch us.
  cardPaymentMethodId: text("card_payment_method_id"),
  cardBrand: text("card_brand"),
  cardLast4: text("card_last4"),
  walletBalance: decimal("wallet_balance", { precision: 12, scale: 2 }).default("0.00"),
  regionCode: text("region_code").default("AE"),
  preferredLanguage: text("preferred_language").default("en"),
  telegramChatId: text("telegram_chat_id"),
  whatsappOptIn: boolean("whatsapp_opt_in").default(false),
  // Talk-to-the-car personalization: when true, a car the rider chats with may
  // greet them using their OWN coarse ride history (ride count with that car,
  // frequent-destination labels). Toggleable from the car chat screen.
  carChatPersonalization: boolean("car_chat_personalization").default(true),
  // Legacy column from the removed Twitch integration; unused.
  twitchChannel: text("twitch_channel"),
  // Short public bio shown on the TikTok-style profile (max 80 chars, enforced server-side).
  bio: text("bio"),
  ethWalletAddress: text("eth_wallet_address"),
  // Set when the user deletes their account (Google Play account-deletion
  // requirement). PII fields are scrubbed at the same time; the row is kept
  // so ride/payment history stays referentially intact but anonymized.
  deletedAt: timestamp("deleted_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Audit trail for account-deletion requests (web form + in-app button).
// Required by Google Play's User Data / Account Deletion policy.
export const accountDeletionRequests = pgTable("account_deletion_requests", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id),
  email: text("email").notNull(),
  phone: text("phone"),
  userType: text("user_type"),
  reason: text("reason"),
  source: text("source").default("web").notNull(), // "web" | "in_app"
  status: text("status").default("pending").notNull(), // "pending" | "completed"
  createdAt: timestamp("created_at").defaultNow().notNull(),
  processedAt: timestamp("processed_at"),
});

export type AccountDeletionRequest = typeof accountDeletionRequests.$inferSelect;

export const drivers = pgTable("drivers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull().unique(),
  licenseNumber: text("license_number"),
  licensePhoto: text("license_photo"),
  insurancePhoto: text("insurance_photo"),
  registrationPhoto: text("registration_photo"),
  status: driverStatusEnum("status").default("pending").notNull(),
  isOnline: boolean("is_online").default(false),
  currentLat: decimal("current_lat", { precision: 10, scale: 8 }),
  currentLng: decimal("current_lng", { precision: 11, scale: 8 }),
  currentHeading: decimal("current_heading", { precision: 5, scale: 2 }),
  lastOnlineAt: timestamp("last_online_at"),
  // Presence: a driver counts as online only with a heartbeat in the last 30s.
  lastHeartbeatAt: timestamp("last_heartbeat_at"),
  // sha256 of the authenticated T Driver session token that sent the last heartbeat.
  activeSessionId: varchar("active_session_id"),
  homeAddress: text("home_address"),
  cryptoWalletAddress: text("crypto_wallet_address"),
  rating: decimal("rating", { precision: 3, scale: 2 }).default("5.00"),
  totalTrips: integer("total_trips").default(0),
  totalEarnings: decimal("total_earnings", { precision: 12, scale: 2 }).default("0.00"),
  walletBalance: decimal("wallet_balance", { precision: 12, scale: 2 }).default("0.00"),
  minRiderRating: decimal("min_rider_rating", { precision: 3, scale: 2 }),
  minRiderRatingEnabled: boolean("min_rider_rating_enabled").default(false),
  evReady: boolean("ev_ready").default(false),
  evReadyAt: timestamp("ev_ready_at"),
  prayerPauseEnabled: boolean("prayer_pause_enabled").default(false),
  prayerPausePrayers: text("prayer_pause_prayers"),
  // Travony TV — driver has opted in to having their live streams featured
  // on the public /tv channel. Off by default (explicit opt-in per task spec).
  tvOptIn: boolean("tv_opt_in").default(true).notNull(),
  fleetOwnerId: varchar("fleet_owner_id").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const vehicles = pgTable("vehicles", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  type: vehicleTypeEnum("type").notNull(),
  make: text("make").notNull(),
  model: text("model").notNull(),
  year: integer("year"),
  color: text("color"),
  plateNumber: text("plate_number").notNull(),
  photo: text("photo"),
  photoFront: text("photo_front"),
  photoSide: text("photo_side"),
  photoInterior: text("photo_interior"),
  publicHandle: text("public_handle").unique(),
  nickname: text("nickname"),
  // Car persona — public "talking car" identity. personaBlurb is AI-drafted
  // from REAL stats only and must pass the server-side honesty guard (no
  // invented numbers, no crypto vocab); the driver previews/regenerates and
  // explicitly saves. personaTone: warm | playful | professional.
  personaName: text("persona_name"),
  personaBlurb: text("persona_blurb"),
  personaTone: text("persona_tone").default("warm"),
  personaUpdatedAt: timestamp("persona_updated_at"),
  walletBalance: decimal("wallet_balance", { precision: 12, scale: 2 }).default("0.00"),
  totalEarnings: decimal("total_earnings", { precision: 12, scale: 2 }).default("0.00"),
  totalTrips: integer("total_trips").default(0),
  reputationScore: decimal("reputation_score", { precision: 3, scale: 2 }).default("5.00"),
  ratingCount: integer("rating_count").default(0),
  verificationStatus: vehicleVerificationStatusEnum("verification_status").default("pending"),
  aiCategory: text("ai_category"),
  aiConfidence: decimal("ai_confidence", { precision: 5, scale: 4 }),
  aiConditionScore: integer("ai_condition_score"),
  aiPassengerCapacity: integer("ai_passenger_capacity"),
  aiIssues: text("ai_issues"),
  aiVerifiedAt: timestamp("ai_verified_at"),
  adminVerifiedBy: varchar("admin_verified_by").references(() => users.id),
  adminVerifiedAt: timestamp("admin_verified_at"),
  adminNotes: text("admin_notes"),
  isActive: boolean("is_active").default(true),
  isElectric: boolean("is_electric").default(false),
  evBatteryCapacityKwh: decimal("ev_battery_capacity_kwh", { precision: 6, scale: 2 }),
  evRatedRangeKm: integer("ev_rated_range_km"),
  manualBatteryPercent: integer("manual_battery_percent"),
  manualBatteryUpdatedAt: timestamp("manual_battery_updated_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const savedAddresses = pgTable("saved_addresses", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  label: text("label").notNull(),
  address: text("address").notNull(),
  lat: decimal("lat", { precision: 10, scale: 8 }).notNull(),
  lng: decimal("lng", { precision: 11, scale: 8 }).notNull(),
  isDefault: boolean("is_default").default(false),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const serviceTypes = pgTable("service_types", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  type: vehicleTypeEnum("type").notNull().unique(),
  baseFare: decimal("base_fare", { precision: 10, scale: 2 }).notNull(),
  perKmRate: decimal("per_km_rate", { precision: 10, scale: 2 }).notNull(),
  perMinuteRate: decimal("per_minute_rate", { precision: 10, scale: 2 }).notNull(),
  icon: text("icon"),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const rides = pgTable("rides", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  customerId: varchar("customer_id").references(() => users.id).notNull(),
  driverId: varchar("driver_id").references(() => drivers.id),
  vehicleId: varchar("vehicle_id").references(() => vehicles.id),
  serviceTypeId: varchar("service_type_id").references(() => serviceTypes.id),
  pickupAddress: text("pickup_address").notNull(),
  pickupLat: decimal("pickup_lat", { precision: 10, scale: 8 }).notNull(),
  pickupLng: decimal("pickup_lng", { precision: 11, scale: 8 }).notNull(),
  dropoffAddress: text("dropoff_address").notNull(),
  dropoffLat: decimal("dropoff_lat", { precision: 10, scale: 8 }).notNull(),
  dropoffLng: decimal("dropoff_lng", { precision: 11, scale: 8 }).notNull(),
  // Extra stops between pickup and dropoff, as JSON [{address,lat,lng}]. Server-validated and
  // priced at booking; null for ordinary two-point rides.
  stops: text("stops"),
  status: rideStatusEnum("status").default("pending").notNull(),
  estimatedFare: decimal("estimated_fare", { precision: 10, scale: 2 }),
  actualFare: decimal("actual_fare", { precision: 10, scale: 2 }),
  distance: decimal("distance", { precision: 10, scale: 2 }),
  duration: integer("duration"),
  surgeMultiplier: decimal("surge_multiplier", { precision: 3, scale: 2 }).default("1.00"),
  otp: text("otp"),
  paymentMethod: paymentMethodEnum("payment_method").default("cash"),
  paymentStatus: text("payment_status").default("pending"),
  bitpayInvoiceId: text("bitpay_invoice_id"),
  bitpayInvoiceUrl: text("bitpay_invoice_url"),
  scheduledAt: timestamp("scheduled_at"),
  acceptedAt: timestamp("accepted_at"),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  cancelledAt: timestamp("cancelled_at"),
  cancellationReason: text("cancellation_reason"),
  blockchainHash: text("blockchain_hash"),
  blockchainTxHash: text("blockchain_tx_hash"),
  aiMatchScore: decimal("ai_match_score", { precision: 5, scale: 2 }),
  priceBreakdown: text("price_breakdown"),
  platformFee: decimal("platform_fee", { precision: 10, scale: 2 }),
  driverEarnings: decimal("driver_earnings", { precision: 10, scale: 2 }),
  regionCode: text("region_code").default("AE"),
  currency: currencyEnum("currency").default("AED"),
  isEvRide: boolean("is_ev_ride").default(false),
  // Safe Driver (Gulf): a vetted driver drives the RIDER'S OWN car. No driver
  // vehicle is attached to the ride; payout falls back to the driver wallet.
  isSafeDriver: boolean("is_safe_driver").default(false),
  isPmgthRide: boolean("is_pmgth_ride").default(false),
  pmgthPremiumAmount: decimal("pmgth_premium_amount", { precision: 10, scale: 2 }),
  pmgthPremiumPercent: decimal("pmgth_premium_percent", { precision: 5, scale: 2 }),
  riderPriority: riderPriorityEnum("rider_priority").default("reliable"),
  intentAlignmentScore: decimal("intent_alignment_score", { precision: 5, scale: 2 }),
  matchType: text("match_type"),
  tipAmount: decimal("tip_amount", { precision: 10, scale: 2 }).default("0.00"),
  shareToken: text("share_token"),
  carbonFootprintKg: decimal("carbon_footprint_kg", { precision: 6, scale: 3 }),
  originalGuaranteedFare: decimal("original_guaranteed_fare", { precision: 10, scale: 2 }),
  rematchCount: integer("rematch_count").default(0),
  rematchFromRideId: varchar("rematch_from_ride_id"),
  isRematchInProgress: boolean("is_rematch_in_progress").default(false),
  isGhostRide: boolean("is_ghost_ride").default(false),
  ghostRideLocalId: text("ghost_ride_local_id"),
  // Shared/pooled three-wheeler rides (fare split). isShared flags a poolable
  // tuktuk request; poolGroupId links riders sharing one vehicle. soloFare is the
  // full private fare (used for savings display + no-match fallback), and
  // sharedDiscountPercent is the per-rider discount locked when a driver accepts.
  isShared: boolean("is_shared").default(false),
  poolGroupId: varchar("pool_group_id"),
  soloFare: decimal("solo_fare", { precision: 10, scale: 2 }),
  sharedDiscountPercent: decimal("shared_discount_percent", { precision: 5, scale: 2 }).default("0.00"),
  // Name Your Fare (rider-proposed pricing). isNamedFare flags a negotiated
  // booking; riderProposedFare is the rider's current open offer (server-clamped
  // between region minFare and the surge-capped server estimate); offerExpiresAt
  // gates driver visibility — expired offers vanish from the driver feed until
  // the rider raises (which resets the window). Once a bid is accepted the
  // agreed price is frozen into estimatedFare and flows downstream unchanged.
  isNamedFare: boolean("is_named_fare").default(false),
  riderProposedFare: decimal("rider_proposed_fare", { precision: 10, scale: 2 }),
  offerExpiresAt: timestamp("offer_expires_at"),
  // Surge-capped server estimate frozen at booking — the immutable upper bound
  // for offers/counters so repeated raises can't compound the ceiling upward.
  offerCeiling: decimal("offer_ceiling", { precision: 10, scale: 2 }),
  // Talk-to-the-car targeted dispatch: the rider asked THIS driver's car.
  // Until targetExpiresAt the pending ride is reserved for targetDriverId
  // (invisible to other drivers, accepts by others rejected); after the
  // window it falls back to the normal broadcast pool automatically.
  targetDriverId: varchar("target_driver_id").references(() => drivers.id),
  targetExpiresAt: timestamp("target_expires_at"),
  // Settlement engine: the partner / AI-agent API key that booked this ride
  // (null for direct bookings) and that partner's commission, both written by
  // the settlement engine at completion — never from client input.
  partnerKeyId: varchar("partner_key_id"),
  partnerPayout: decimal("partner_payout", { precision: 10, scale: 2 }),
  // Corridors / arrival deadlines. All server-derived at booking; the fare in
  // estimatedFare is locked before dispatch and never recomputed. The rebate is
  // a separate amount applied at settlement (never a fare change).
  corridorId: varchar("corridor_id"),
  corridorName: text("corridor_name"),
  corridorGroupId: varchar("corridor_group_id"),
  arrivalDeadline: timestamp("arrival_deadline"),
  hubType: text("hub_type"),
  lockedDriverPayout: decimal("locked_driver_payout", { precision: 10, scale: 2 }),
  corridorRebate: decimal("corridor_rebate", { precision: 10, scale: 2 }).default("0.00"),
  // Rider's live device GPS while waiting for pickup (accepted/arriving only).
  // Lets the driver navigate to exactly where the rider is standing right now
  // instead of calling/texting to ask — this is reported directly by the
  // rider's phone, never typed in, and is cleared once the trip starts.
  riderLiveLat: decimal("rider_live_lat", { precision: 10, scale: 8 }),
  riderLiveLng: decimal("rider_live_lng", { precision: 11, scale: 8 }),
  riderLiveUpdatedAt: timestamp("rider_live_updated_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const payments = pgTable("payments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  rideId: varchar("ride_id").references(() => rides.id).notNull(),
  userId: varchar("user_id").references(() => users.id).notNull(),
  amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
  method: paymentMethodEnum("method").notNull(),
  status: text("status").default("pending").notNull(),
  stripePaymentId: text("stripe_payment_id"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const ratings = pgTable("ratings", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  rideId: varchar("ride_id").references(() => rides.id).notNull(),
  fromUserId: varchar("from_user_id").references(() => users.id).notNull(),
  toDriverId: varchar("to_driver_id").references(() => drivers.id).notNull(),
  rating: integer("rating").notNull(),
  comment: text("comment"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const coupons = pgTable("coupons", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  code: text("code").notNull().unique(),
  discountType: text("discount_type").notNull(),
  discountValue: decimal("discount_value", { precision: 10, scale: 2 }).notNull(),
  minOrderValue: decimal("min_order_value", { precision: 10, scale: 2 }),
  maxDiscount: decimal("max_discount", { precision: 10, scale: 2 }),
  usageLimit: integer("usage_limit"),
  usedCount: integer("used_count").default(0),
  expiresAt: timestamp("expires_at"),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const userCoupons = pgTable("user_coupons", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  couponId: varchar("coupon_id").references(() => coupons.id).notNull(),
  rideId: varchar("ride_id").references(() => rides.id),
  usedAt: timestamp("used_at").defaultNow().notNull(),
});

export const emergencyContacts = pgTable("emergency_contacts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  name: text("name").notNull(),
  phone: text("phone").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const paymentMethods = pgTable("payment_methods", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  type: text("type").notNull(),
  last4: text("last4"),
  brand: text("brand"),
  stripePaymentMethodId: text("stripe_payment_method_id"),
  isDefault: boolean("is_default").default(false),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const walletTransactions = pgTable("wallet_transactions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id),
  driverId: varchar("driver_id").references(() => drivers.id),
  vehicleId: varchar("vehicle_id").references(() => vehicles.id),
  rideId: varchar("ride_id").references(() => rides.id),
  type: transactionTypeEnum("type").notNull(),
  amount: decimal("amount", { precision: 12, scale: 2 }).notNull(),
  currency: currencyEnum("currency").default("AED"),
  status: transactionStatusEnum("status").default("pending").notNull(),
  description: text("description"),
  stripePaymentIntentId: text("stripe_payment_intent_id"),
  stripeTransferId: text("stripe_transfer_id"),
  metadata: text("metadata"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  completedAt: timestamp("completed_at"),
});

export const driverPayouts = pgTable("driver_payouts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  amount: decimal("amount", { precision: 12, scale: 2 }).notNull(),
  currency: currencyEnum("currency").default("AED"),
  method: payoutMethodEnum("method").default("bank"),
  status: payoutStatusEnum("status").default("pending").notNull(),
  stripePayoutId: text("stripe_payout_id"),
  stripeAccountId: text("stripe_account_id"),
  bankLast4: text("bank_last4"),
  bankName: text("bank_name"),
  cryptoWalletAddress: text("crypto_wallet_address"),
  bitpayPayoutId: text("bitpay_payout_id"),
  txHash: text("tx_hash"),
  failureReason: text("failure_reason"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  processedAt: timestamp("processed_at"),
  completedAt: timestamp("completed_at"),
});

export const driverCryptoSettings = pgTable("driver_crypto_settings", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull().unique(),
  usdtWalletAddress: text("usdt_wallet_address"),
  preferredCurrency: currencyEnum("preferred_currency").default("AED"),
  isVerified: boolean("is_verified").default(false),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const rideInvoices = pgTable("ride_invoices", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  rideId: varchar("ride_id").references(() => rides.id).notNull(),
  invoiceType: invoiceTypeEnum("invoice_type").notNull(),
  recipientId: varchar("recipient_id").notNull(),
  invoiceNumber: text("invoice_number").notNull(),
  subtotal: decimal("subtotal", { precision: 12, scale: 2 }).notNull(),
  platformFee: decimal("platform_fee", { precision: 12, scale: 2 }),
  totalAmount: decimal("total_amount", { precision: 12, scale: 2 }).notNull(),
  currency: currencyEnum("currency").default("AED"),
  paymentMethod: paymentMethodEnum("payment_method"),
  blockchainHash: text("blockchain_hash"),
  pickupAddress: text("pickup_address"),
  dropoffAddress: text("dropoff_address"),
  distance: decimal("distance", { precision: 10, scale: 2 }),
  duration: integer("duration"),
  rideCompletedAt: timestamp("ride_completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const driverBankAccounts = pgTable("driver_bank_accounts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  stripeExternalAccountId: text("stripe_external_account_id"),
  bankName: text("bank_name"),
  last4: text("last4"),
  accountHolderName: text("account_holder_name"),
  isDefault: boolean("is_default").default(false),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const regions = pgTable("regions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  currency: currencyEnum("currency").notNull(),
  currencySymbol: text("currency_symbol").notNull(),
  phoneCode: text("phone_code").notNull(),
  timezone: text("timezone").notNull(),
  language: text("language").default("en"),
  surgeCap: decimal("surge_cap", { precision: 3, scale: 2 }).default("1.50"),
  platformFeePercent: decimal("platform_fee_percent", { precision: 5, scale: 2 }).default("10.00"),
  minFare: decimal("min_fare", { precision: 10, scale: 2 }).default("5.00"),
  emergencyNumber: text("emergency_number"),
  supportedPaymentMethods: text("supported_payment_methods").default("cash,usdt"),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const regionalVehicleTypes = pgTable("regional_vehicle_types", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  regionId: varchar("region_id").references(() => regions.id).notNull(),
  type: vehicleTypeEnum("type").notNull(),
  localName: text("local_name").notNull(),
  description: text("description"),
  icon: text("icon"),
  baseFare: decimal("base_fare", { precision: 10, scale: 2 }).notNull(),
  perKmRate: decimal("per_km_rate", { precision: 10, scale: 2 }).notNull(),
  perMinuteRate: decimal("per_minute_rate", { precision: 10, scale: 2 }).notNull(),
  minFare: decimal("min_fare", { precision: 10, scale: 2 }),
  maxPassengers: integer("max_passengers").default(4),
  isActive: boolean("is_active").default(true),
  sortOrder: integer("sort_order").default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// The live values remain on regional_vehicle_types so all quote surfaces read
// one source of truth. This append-only table preserves each operator change.
export const regionalFareRateAudits = pgTable("regional_fare_rate_audits", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  regionId: varchar("region_id").references(() => regions.id).notNull(),
  vehicleType: vehicleTypeEnum("vehicle_type").notNull(),
  previousRates: jsonb("previous_rates").notNull(),
  nextRates: jsonb("next_rates").notNull(),
  changedBy: varchar("changed_by").references(() => users.id).notNull(),
  activatedAt: timestamp("activated_at").defaultNow().notNull(),
}, (t) => [
  index("regional_fare_rate_audits_region_activated_idx").on(t.regionId, t.activatedAt),
]);

export const disputes = pgTable("disputes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  rideId: varchar("ride_id").references(() => rides.id).notNull(),
  reporterId: varchar("reporter_id").references(() => users.id).notNull(),
  reporterRole: text("reporter_role").notNull(),
  type: disputeTypeEnum("type").notNull(),
  status: disputeStatusEnum("status").default("open").notNull(),
  description: text("description"),
  evidenceGps: text("evidence_gps"),
  evidenceBlockchain: text("evidence_blockchain"),
  estimatedFare: decimal("estimated_fare", { precision: 10, scale: 2 }),
  actualFare: decimal("actual_fare", { precision: 10, scale: 2 }),
  expectedRoute: text("expected_route"),
  actualRoute: text("actual_route"),
  aiAnalysis: text("ai_analysis"),
  aiConfidence: decimal("ai_confidence", { precision: 5, scale: 2 }),
  aiRecommendation: disputeResolutionEnum("ai_recommendation"),
  resolution: disputeResolutionEnum("resolution"),
  resolutionNotes: text("resolution_notes"),
  refundAmount: decimal("refund_amount", { precision: 10, scale: 2 }),
  resolvedBy: varchar("resolved_by"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  resolvedAt: timestamp("resolved_at"),
});

export const rideTelemetry = pgTable("ride_telemetry", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  rideId: varchar("ride_id").references(() => rides.id).notNull(),
  lat: decimal("lat", { precision: 10, scale: 8 }).notNull(),
  lng: decimal("lng", { precision: 11, scale: 8 }).notNull(),
  speed: decimal("speed", { precision: 6, scale: 2 }),
  heading: decimal("heading", { precision: 5, scale: 2 }),
  accuracy: decimal("accuracy", { precision: 6, scale: 2 }),
  recordedAt: timestamp("recorded_at").defaultNow().notNull(),
});

export const translations = pgTable("translations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  key: text("key").notNull(),
  language: text("language").notNull(),
  value: text("value").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const rideMessages = pgTable("ride_messages", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  rideId: varchar("ride_id").references(() => rides.id).notNull(),
  senderId: varchar("sender_id").references(() => users.id).notNull(),
  senderRole: text("sender_role").notNull(),
  originalMessage: text("original_message").notNull(),
  originalLanguage: text("original_language"),
  translatedMessage: text("translated_message"),
  translatedLanguage: text("translated_language"),
  isQuickReply: boolean("is_quick_reply").default(false),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const regionalEmergencyContacts = pgTable("regional_emergency_contacts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  regionId: varchar("region_id").references(() => regions.id).notNull(),
  name: text("name").notNull(),
  phone: text("phone").notNull(),
  type: text("type").notNull(),
  isDefault: boolean("is_default").default(false),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const exchangeRates = pgTable("exchange_rates", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  fromCurrency: currencyEnum("from_currency").notNull(),
  toCurrency: currencyEnum("to_currency").notNull(),
  rate: decimal("rate", { precision: 18, scale: 8 }).notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const usersRelations = relations(users, ({ many }) => ({
  savedAddresses: many(savedAddresses),
  rides: many(rides),
  emergencyContacts: many(emergencyContacts),
  paymentMethods: many(paymentMethods),
}));

export const driversRelations = relations(drivers, ({ one, many }) => ({
  user: one(users, { fields: [drivers.userId], references: [users.id] }),
  vehicles: many(vehicles),
  rides: many(rides),
  ratings: many(ratings),
}));

export const vehiclesRelations = relations(vehicles, ({ one }) => ({
  driver: one(drivers, { fields: [vehicles.driverId], references: [drivers.id] }),
}));

export const ridesRelations = relations(rides, ({ one }) => ({
  customer: one(users, { fields: [rides.customerId], references: [users.id] }),
  driver: one(drivers, { fields: [rides.driverId], references: [drivers.id] }),
  vehicle: one(vehicles, { fields: [rides.vehicleId], references: [vehicles.id] }),
  serviceType: one(serviceTypes, { fields: [rides.serviceTypeId], references: [serviceTypes.id] }),
}));

export const insertUserSchema = createInsertSchema(users).omit({
  createdAt: true,
  updatedAt: true,
  stripeCustomerId: true,
  cardPaymentMethodId: true,
  cardBrand: true,
  cardLast4: true,
  walletBalance: true,
  isGuest: true,
  avatar: true,
});

export const insertDriverSchema = createInsertSchema(drivers).pick({
  userId: true,
  licenseNumber: true,
});

export const insertRideSchema = createInsertSchema(rides).pick({
  customerId: true,
  pickupAddress: true,
  pickupLat: true,
  pickupLng: true,
  dropoffAddress: true,
  dropoffLat: true,
  dropoffLng: true,
  serviceTypeId: true,
  scheduledAt: true,
});

export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof users.$inferSelect;
export type Driver = typeof drivers.$inferSelect;
export type Vehicle = typeof vehicles.$inferSelect;
export type Ride = typeof rides.$inferSelect;
export type Rating = typeof ratings.$inferSelect;
export type SavedAddress = typeof savedAddresses.$inferSelect;
export type ServiceType = typeof serviceTypes.$inferSelect;
export type Coupon = typeof coupons.$inferSelect;
export type PaymentMethod = typeof paymentMethods.$inferSelect;
export type EmergencyContact = typeof emergencyContacts.$inferSelect;
export type WalletTransaction = typeof walletTransactions.$inferSelect;
export type DriverPayout = typeof driverPayouts.$inferSelect;
export type DriverBankAccount = typeof driverBankAccounts.$inferSelect;
export type DriverCryptoSettings = typeof driverCryptoSettings.$inferSelect;
export type RideInvoice = typeof rideInvoices.$inferSelect;
export type Payment = typeof payments.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type Region = typeof regions.$inferSelect;
export type RegionalVehicleType = typeof regionalVehicleTypes.$inferSelect;
export type RegionalFareRateAudit = typeof regionalFareRateAudits.$inferSelect;
export type InsertRegionalFareRateAudit = typeof regionalFareRateAudits.$inferInsert;
export type Dispute = typeof disputes.$inferSelect;
export type RideTelemetry = typeof rideTelemetry.$inferSelect;
export type Translation = typeof translations.$inferSelect;
export type RideMessage = typeof rideMessages.$inferSelect;
export type RegionalEmergencyContact = typeof regionalEmergencyContacts.$inferSelect;
export type ExchangeRate = typeof exchangeRates.$inferSelect;
export type EvCarConnection = typeof evCarConnections.$inferSelect;
export type InsertEvCarConnection = typeof evCarConnections.$inferInsert;

export const documentTypeEnum = pgEnum("document_type", ["id_card", "drivers_license", "vehicle_registration", "insurance", "selfie_video"]);
export const documentStatusEnum = pgEnum("document_status", ["pending", "approved", "rejected", "expired"]);
export const cityLaunchStatusEnum = pgEnum("city_launch_status", ["pre_launch", "internal_driver_test", "controlled_real_driver_access", "invite_only_riders", "supply_seeding", "density_validation", "soft_launch", "active", "paused"]);
export const driverTagEnum = pgEnum("driver_tag", ["founding_driver", "city_champion", "top_performer", "trusted", "new"]);
export const testCategoryEnum = pgEnum("test_category", ["account_lifecycle", "identity_verification", "education_activation", "online_offline", "ride_assignment", "pricing_earnings", "ride_flow", "ratings_feedback", "disputes", "safety_emergency", "notifications_bots", "abuse_fraud"]);
export const championStatusEnum = pgEnum("champion_status", ["pending", "active", "suspended", "retired"]);
export const educationModuleStatusEnum = pgEnum("education_module_status", ["not_started", "in_progress", "completed"]);
export const intakeChannelEnum = pgEnum("intake_channel", ["facebook", "whatsapp", "telegram", "referral", "website", "other"]);
export const pmgthSessionStatusEnum = pgEnum("pmgth_session_status", ["active", "completed", "expired", "cancelled"]);

export const hubTypeEnum = pgEnum("hub_type", ["station", "park", "coworking", "coffee_shop", "mall", "market", "airport", "university", "hospital", "mosque", "custom"]);
export const hubStatusEnum = pgEnum("hub_status", ["active", "inactive", "predicted"]);
export const hubMessageStatusEnum = pgEnum("hub_message_status", ["active", "expired", "moderated"]);
export const prestigeTierEnum = pgEnum("prestige_tier", ["bronze", "silver", "gold", "platinum", "diamond"]);
export const feedbackTypeEnum = pgEnum("feedback_type", ["rating", "suggestion", "issue", "compliment"]);

export const cities = pgTable("cities", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  regionCode: text("region_code").notNull(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  timezone: text("timezone").notNull(),
  centerLat: decimal("center_lat", { precision: 10, scale: 8 }),
  centerLng: decimal("center_lng", { precision: 11, scale: 8 }),
  radiusKm: decimal("radius_km", { precision: 6, scale: 2 }).default("30"),
  launchStatus: cityLaunchStatusEnum("launch_status").default("pre_launch"),
  targetDrivers: integer("target_drivers").default(100),
  activeDrivers: integer("active_drivers").default(0),
  avgEtaMinutes: decimal("avg_eta_minutes", { precision: 5, scale: 2 }),
  rideAcceptanceRate: decimal("ride_acceptance_rate", { precision: 5, scale: 2 }),
  monthlyChurnPercent: decimal("monthly_churn_percent", { precision: 5, scale: 2 }),
  disputesPer1000: decimal("disputes_per_1000", { precision: 6, scale: 2 }),
  telegramGroupLink: text("telegram_group_link"),
  whatsappGroupLink: text("whatsapp_group_link"),
  maxFoundingDrivers: integer("max_founding_drivers").default(10),
  foundingDriverCount: integer("founding_driver_count").default(0),
  testChecklistPassed: boolean("test_checklist_passed").default(false),
  isActive: boolean("is_active").default(true),
  launchedAt: timestamp("launched_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const driverDocuments = pgTable("driver_documents", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  type: documentTypeEnum("type").notNull(),
  fileUrl: text("file_url").notNull(),
  fileName: text("file_name"),
  fileSize: integer("file_size"),
  mimeType: text("mime_type"),
  status: documentStatusEnum("status").default("pending"),
  reviewedBy: varchar("reviewed_by"),
  reviewNotes: text("review_notes"),
  expiresAt: timestamp("expires_at"),
  uploadedAt: timestamp("uploaded_at").defaultNow().notNull(),
  reviewedAt: timestamp("reviewed_at"),
});

export const driverVerificationQueue = pgTable("driver_verification_queue", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  cityId: varchar("city_id").references(() => cities.id),
  priority: integer("priority").default(0),
  status: text("status").default("pending").notNull(),
  documentsComplete: boolean("documents_complete").default(false),
  idVerified: boolean("id_verified").default(false),
  licenseVerified: boolean("license_verified").default(false),
  vehicleVerified: boolean("vehicle_verified").default(false),
  selfieVerified: boolean("selfie_verified").default(false),
  educationCompleted: boolean("education_completed").default(false),
  notes: text("notes"),
  assignedTo: varchar("assigned_to"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  completedAt: timestamp("completed_at"),
});

export const cityChampions = pgTable("city_champions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  cityId: varchar("city_id").references(() => cities.id).notNull(),
  status: championStatusEnum("status").default("pending"),
  appointedAt: timestamp("appointed_at"),
  retiredAt: timestamp("retired_at"),
  totalReferrals: integer("total_referrals").default(0),
  activeReferrals: integer("active_referrals").default(0),
  referralEarnings: decimal("referral_earnings", { precision: 12, scale: 2 }).default("0.00"),
  commissionReduction: decimal("commission_reduction", { precision: 5, scale: 2 }).default("2.00"),
  monthlyBonus: decimal("monthly_bonus", { precision: 10, scale: 2 }).default("0.00"),
  isModerator: boolean("is_moderator").default(true),
  canOnboardDrivers: boolean("can_onboard_drivers").default(true),
  canEscalateIssues: boolean("can_escalate_issues").default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const driverReferrals = pgTable("driver_referrals", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  referrerId: varchar("referrer_id").references(() => drivers.id).notNull(),
  referredDriverId: varchar("referred_driver_id").references(() => drivers.id).notNull(),
  cityId: varchar("city_id").references(() => cities.id),
  referralCode: text("referral_code").notNull(),
  status: text("status").default("pending").notNull(),
  bonusPaid: boolean("bonus_paid").default(false),
  bonusAmount: decimal("bonus_amount", { precision: 10, scale: 2 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  activatedAt: timestamp("activated_at"),
});

export const driverEducation = pgTable("driver_education", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  moduleId: text("module_id").notNull(),
  moduleName: text("module_name").notNull(),
  status: educationModuleStatusEnum("status").default("not_started"),
  progress: integer("progress").default(0),
  score: integer("score"),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const driverIntake = pgTable("driver_intake", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id),
  userId: varchar("user_id").references(() => users.id),
  cityId: varchar("city_id").references(() => cities.id),
  channel: intakeChannelEnum("channel").notNull(),
  referralCode: text("referral_code"),
  phone: text("phone"),
  name: text("name"),
  status: text("status").default("lead").notNull(),
  conversionStep: text("conversion_step").default("signup"),
  metadata: text("metadata"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  convertedAt: timestamp("converted_at"),
});

export const driverTrustProtection = pgTable("driver_trust_protection", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull().unique(),
  protectionActive: boolean("protection_active").default(true),
  ridesCompleted: integer("rides_completed").default(0),
  protectionEndsAtRides: integer("protection_ends_at_rides").default(20),
  earningsFloorActive: boolean("earnings_floor_active").default(true),
  earningsFloorAmount: decimal("earnings_floor_amount", { precision: 10, scale: 2 }),
  manualDisputeOverride: boolean("manual_dispute_override").default(true),
  protectionStartedAt: timestamp("protection_started_at").defaultNow().notNull(),
  protectionEndsAt: timestamp("protection_ends_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const educationModules = pgTable("education_modules", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  moduleId: text("module_id").notNull().unique(),
  title: text("title").notNull(),
  description: text("description"),
  content: text("content"),
  durationMinutes: integer("duration_minutes").default(2),
  sortOrder: integer("sort_order").default(0),
  isRequired: boolean("is_required").default(true),
  regionCode: text("region_code"),
  cityId: varchar("city_id").references(() => cities.id),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const driverTags = pgTable("driver_tags", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  cityId: varchar("city_id").references(() => cities.id),
  tag: driverTagEnum("tag").notNull(),
  assignedBy: varchar("assigned_by"),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  expiresAt: timestamp("expires_at"),
});

export const cityTestChecklist = pgTable("city_test_checklist", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  cityId: varchar("city_id").references(() => cities.id).notNull(),
  category: testCategoryEnum("category").notNull(),
  testName: text("test_name").notNull(),
  description: text("description"),
  status: text("status").default("pending").notNull(),
  passedAt: timestamp("passed_at"),
  failedAt: timestamp("failed_at"),
  failureReason: text("failure_reason"),
  testedBy: varchar("tested_by"),
  isBlocking: boolean("is_blocking").default(true),
  sortOrder: integer("sort_order").default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const riderInviteCodes = pgTable("rider_invite_codes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  code: text("code").notNull().unique(),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  cityId: varchar("city_id").references(() => cities.id).notNull(),
  maxUses: integer("max_uses").default(5),
  usedCount: integer("used_count").default(0),
  isActive: boolean("is_active").default(true),
  expiresAt: timestamp("expires_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const riderInviteUses = pgTable("rider_invite_uses", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  inviteCodeId: varchar("invite_code_id").references(() => riderInviteCodes.id).notNull(),
  riderId: varchar("rider_id").references(() => users.id).notNull(),
  usedAt: timestamp("used_at").defaultNow().notNull(),
});

export const driverFeedback = pgTable("driver_feedback", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  cityId: varchar("city_id").references(() => cities.id),
  category: text("category").notNull(),
  question: text("question"),
  feedback: text("feedback").notNull(),
  confusionLevel: integer("confusion_level"),
  screenName: text("screen_name"),
  actionAttempted: text("action_attempted"),
  resolved: boolean("resolved").default(false),
  resolvedBy: varchar("resolved_by"),
  resolution: text("resolution"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  resolvedAt: timestamp("resolved_at"),
});

export const simulatedEntities = pgTable("simulated_entities", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  cityId: varchar("city_id").references(() => cities.id).notNull(),
  entityType: text("entity_type").notNull(),
  entityId: varchar("entity_id").notNull(),
  name: text("name"),
  metadata: text("metadata"),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const pmgthSessions = pgTable("pmgth_sessions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  destinationAddress: text("destination_address").notNull(),
  destinationLat: decimal("destination_lat", { precision: 10, scale: 8 }).notNull(),
  destinationLng: decimal("destination_lng", { precision: 11, scale: 8 }).notNull(),
  startLat: decimal("start_lat", { precision: 10, scale: 8 }).notNull(),
  startLng: decimal("start_lng", { precision: 11, scale: 8 }).notNull(),
  timeWindowMinutes: integer("time_window_minutes").default(45),
  maxDetourPercent: decimal("max_detour_percent", { precision: 5, scale: 2 }).default("15.00"),
  status: pmgthSessionStatusEnum("status").default("active"),
  ridesCompleted: integer("rides_completed").default(0),
  totalEarnings: decimal("total_earnings", { precision: 12, scale: 2 }).default("0.00"),
  totalPremiumEarnings: decimal("total_premium_earnings", { precision: 12, scale: 2 }).default("0.00"),
  expiresAt: timestamp("expires_at").notNull(),
  completedAt: timestamp("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const pmgthRideMatches = pgTable("pmgth_ride_matches", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  sessionId: varchar("session_id").references(() => pmgthSessions.id).notNull(),
  rideId: varchar("ride_id").references(() => rides.id).notNull(),
  directionScore: decimal("direction_score", { precision: 5, scale: 2 }).notNull(),
  detourPercent: decimal("detour_percent", { precision: 5, scale: 2 }).notNull(),
  pickupProximityKm: decimal("pickup_proximity_km", { precision: 6, scale: 2 }),
  premiumAmount: decimal("premium_amount", { precision: 10, scale: 2 }).notNull(),
  premiumPercent: decimal("premium_percent", { precision: 5, scale: 2 }).notNull(),
  driverPremiumShare: decimal("driver_premium_share", { precision: 10, scale: 2 }).notNull(),
  platformPremiumShare: decimal("platform_premium_share", { precision: 10, scale: 2 }).notNull(),
  estimatedArrivalMinutes: integer("estimated_arrival_minutes"),
  wasAccepted: boolean("was_accepted").default(false),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const pmgthDailyUsage = pgTable("pmgth_daily_usage", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  date: timestamp("date").notNull(),
  sessionsStarted: integer("sessions_started").default(0),
  sessionsCompleted: integer("sessions_completed").default(0),
  totalActiveMinutes: integer("total_active_minutes").default(0),
  ridesMatched: integer("rides_matched").default(0),
  premiumEarnings: decimal("premium_earnings", { precision: 12, scale: 2 }).default("0.00"),
  noMatchCount: integer("no_match_count").default(0),
  cooldownUntil: timestamp("cooldown_until"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const pmgthEscrow = pgTable("pmgth_escrow", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  intentId: varchar("intent_id").unique().notNull(),
  rideId: varchar("ride_id").notNull(),
  riderId: varchar("rider_id").notNull(),
  driverId: varchar("driver_id").notNull(),
  baseFareUsdt: decimal("base_fare_usdt", { precision: 12, scale: 6 }),
  premiumUsdt: decimal("premium_usdt", { precision: 12, scale: 6 }),
  platformFeeUsdt: decimal("platform_fee_usdt", { precision: 12, scale: 6 }),
  driverEarningsUsdt: decimal("driver_earnings_usdt", { precision: 12, scale: 6 }),
  totalUsdt: decimal("total_usdt", { precision: 12, scale: 6 }),
  localCurrency: varchar("local_currency", { length: 3 }),
  fxRate: decimal("fx_rate", { precision: 12, scale: 6 }),
  status: varchar("status", { length: 50 }).default("pending"),
  premiumPaid: boolean("premium_paid").default(false),
  premiumTxHash: varchar("premium_tx_hash", { length: 100 }),
  fundedAt: timestamp("funded_at"),
  completedAt: timestamp("completed_at"),
  cancelledAt: timestamp("cancelled_at"),
  cancellationReason: text("cancellation_reason"),
  releaseTxHash: varchar("release_tx_hash", { length: 100 }),
  riderWalletAddress: varchar("rider_wallet_address", { length: 50 }),
  driverWalletAddress: varchar("driver_wallet_address", { length: 50 }),
  createdAt: timestamp("created_at").defaultNow(),
  expiresAt: timestamp("expires_at"),
});

export type City = typeof cities.$inferSelect;
export type DriverDocument = typeof driverDocuments.$inferSelect;
export type DriverVerificationQueue = typeof driverVerificationQueue.$inferSelect;
export type CityChampion = typeof cityChampions.$inferSelect;
export type DriverReferral = typeof driverReferrals.$inferSelect;
export type DriverEducationRecord = typeof driverEducation.$inferSelect;
export type DriverIntake = typeof driverIntake.$inferSelect;
export type DriverTrustProtection = typeof driverTrustProtection.$inferSelect;
export type EducationModule = typeof educationModules.$inferSelect;
export type DriverTag = typeof driverTags.$inferSelect;
export type CityTestChecklist = typeof cityTestChecklist.$inferSelect;
export type RiderInviteCode = typeof riderInviteCodes.$inferSelect;
export type RiderInviteUse = typeof riderInviteUses.$inferSelect;
export type DriverFeedback = typeof driverFeedback.$inferSelect;
export type SimulatedEntity = typeof simulatedEntities.$inferSelect;
export type PmgthSession = typeof pmgthSessions.$inferSelect;
export type PmgthRideMatch = typeof pmgthRideMatches.$inferSelect;
export type PmgthDailyUsage = typeof pmgthDailyUsage.$inferSelect;
export type PmgthEscrow = typeof pmgthEscrow.$inferSelect;

export const guaranteeStatusEnum = pgEnum("guarantee_status", ["pending", "fulfilled_by_ride", "paid", "expired", "cancelled"]);

export const firstRideGuarantees = pgTable("first_ride_guarantees", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  sessionStartedAt: timestamp("session_started_at").notNull(),
  status: guaranteeStatusEnum("status").default("pending").notNull(),
  guaranteeAmount: decimal("guarantee_amount", { precision: 10, scale: 2 }).default("15.00").notNull(),
  currency: currencyEnum("currency").default("AED").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  fulfilledAt: timestamp("fulfilled_at"),
  rideId: varchar("ride_id").references(() => rides.id),
  paidAt: timestamp("paid_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type FirstRideGuarantee = typeof firstRideGuarantees.$inferSelect;

export const accountabilityCreditTypeEnum = pgEnum("accountability_credit_type", [
  "eta_breach",
  "pickup_wait",
  "driver_cancel",
  "rider_cancel_late",
  "no_show",
  "ride_delay",
  "system_failure"
]);

export const accountabilityCredits = pgTable("accountability_credits", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id),
  driverId: varchar("driver_id").references(() => drivers.id),
  rideId: varchar("ride_id").references(() => rides.id),
  creditType: accountabilityCreditTypeEnum("credit_type").notNull(),
  amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
  currency: currencyEnum("currency").default("AED").notNull(),
  reason: text("reason"),
  metricsSnapshot: text("metrics_snapshot"),
  creditedAt: timestamp("credited_at").defaultNow().notNull(),
  appliedToWallet: boolean("applied_to_wallet").default(false),
  seenByUser: boolean("seen_by_user").default(false),
});

export type AccountabilityCredit = typeof accountabilityCredits.$inferSelect;

export const platformLedgerTypeEnum = pgEnum("platform_ledger_type", [
  "platform_fee_income",
  "guarantee_payout",
  "accountability_payout",
  "operational_expense",
  "adjustment"
]);

export const platformLedger = pgTable("platform_ledger", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  type: platformLedgerTypeEnum("type").notNull(),
  amount: decimal("amount", { precision: 12, scale: 2 }).notNull(),
  currency: currencyEnum("currency").default("AED").notNull(),
  rideId: varchar("ride_id").references(() => rides.id),
  driverId: varchar("driver_id").references(() => drivers.id),
  userId: varchar("user_id").references(() => users.id),
  description: text("description"),
  balanceBefore: decimal("balance_before", { precision: 12, scale: 2 }),
  balanceAfter: decimal("balance_after", { precision: 12, scale: 2 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type PlatformLedger = typeof platformLedger.$inferSelect;

export const truthSignalStatusEnum = pgEnum("truth_signal_status", ["extracted", "unknown", "invalid"]);
export const truthConsentStatusEnum = pgEnum("truth_consent_status", ["granted", "revoked"]);
export const ghostRideStatusEnum = pgEnum("ghost_ride_status", ["broadcasting", "accepted", "in_progress", "completed", "expired", "synced"]);
export const syncStatusEnum = pgEnum("sync_status", ["pending", "syncing", "synced", "failed"]);

export const truthProviders = pgTable("truth_providers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  deepLinkScheme: text("deep_link_scheme"),
  androidPackage: text("android_package"),
  iosUrlScheme: text("ios_url_scheme"),
  iconUrl: text("icon_url"),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type TruthProvider = typeof truthProviders.$inferSelect;

export const truthConsent = pgTable("truth_consent", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  screenshotCapture: boolean("screenshot_capture").default(false),
  notificationParsing: boolean("notification_parsing").default(false),
  gpsTracking: boolean("gps_tracking").default(false),
  postRideConfirmation: boolean("post_ride_confirmation").default(true),
  status: truthConsentStatusEnum("status").default("granted").notNull(),
  grantedAt: timestamp("granted_at").defaultNow().notNull(),
  revokedAt: timestamp("revoked_at"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type TruthConsent = typeof truthConsent.$inferSelect;

export const truthRides = pgTable("truth_rides", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  providerId: varchar("provider_id").references(() => truthProviders.id).notNull(),
  cityName: text("city_name"),
  routeType: text("route_type"),
  timeBlock: text("time_block"),
  rideDate: timestamp("ride_date").notNull(),
  quotedPrice: decimal("quoted_price", { precision: 10, scale: 2 }),
  finalPrice: decimal("final_price", { precision: 10, scale: 2 }),
  quotedEtaMinutes: decimal("quoted_eta_minutes", { precision: 6, scale: 2 }),
  actualPickupMinutes: decimal("actual_pickup_minutes", { precision: 6, scale: 2 }),
  driverCancelled: boolean("driver_cancelled"),
  cancellationCount: integer("cancellation_count").default(0),
  expectedDistanceKm: decimal("expected_distance_km", { precision: 8, scale: 2 }),
  actualDistanceKm: decimal("actual_distance_km", { precision: 8, scale: 2 }),
  expectedDurationMin: decimal("expected_duration_min", { precision: 6, scale: 2 }),
  actualDurationMin: decimal("actual_duration_min", { precision: 6, scale: 2 }),
  supportResolved: boolean("support_resolved"),
  supportOutcome: text("support_outcome"),
  screenshotUrl: text("screenshot_url"),
  gpsTraceJson: text("gps_trace_json"),
  notificationData: text("notification_data"),
  proofOfRide: boolean("proof_of_ride").default(false),
  pickupLat: decimal("pickup_lat", { precision: 10, scale: 8 }),
  pickupLng: decimal("pickup_lng", { precision: 11, scale: 8 }),
  dropoffLat: decimal("dropoff_lat", { precision: 10, scale: 8 }),
  dropoffLng: decimal("dropoff_lng", { precision: 11, scale: 8 }),
  isFromTravony: boolean("is_from_travony").default(false),
  travonyRideId: varchar("travony_ride_id").references(() => rides.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type TruthRide = typeof truthRides.$inferSelect;

export const truthSignals = pgTable("truth_signals", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  truthRideId: varchar("truth_ride_id").references(() => truthRides.id).notNull(),
  signalType: text("signal_type").notNull(),
  rawValue: text("raw_value"),
  normalizedScore: decimal("normalized_score", { precision: 5, scale: 2 }),
  status: truthSignalStatusEnum("status").default("extracted").notNull(),
  extractionMethod: text("extraction_method"),
  confidence: decimal("confidence", { precision: 3, scale: 2 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type TruthSignal = typeof truthSignals.$inferSelect;

export const truthScores = pgTable("truth_scores", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  truthRideId: varchar("truth_ride_id").references(() => truthRides.id).notNull(),
  priceIntegrityScore: decimal("price_integrity_score", { precision: 5, scale: 2 }),
  pickupReliabilityScore: decimal("pickup_reliability_score", { precision: 5, scale: 2 }),
  cancellationScore: decimal("cancellation_score", { precision: 5, scale: 2 }),
  routeIntegrityScore: decimal("route_integrity_score", { precision: 5, scale: 2 }),
  supportResolutionScore: decimal("support_resolution_score", { precision: 5, scale: 2 }),
  totalScore: decimal("total_score", { precision: 5, scale: 2 }).notNull(),
  explanation: text("explanation").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type TruthScore = typeof truthScores.$inferSelect;

export const truthAggregations = pgTable("truth_aggregations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  providerId: varchar("provider_id").references(() => truthProviders.id).notNull(),
  cityName: text("city_name").notNull(),
  timeBlock: text("time_block"),
  routeType: text("route_type"),
  avgScore: decimal("avg_score", { precision: 5, scale: 2 }).notNull(),
  sampleCount: integer("sample_count").notNull(),
  priceAvg: decimal("price_avg", { precision: 5, scale: 2 }),
  pickupAvg: decimal("pickup_avg", { precision: 5, scale: 2 }),
  cancellationAvg: decimal("cancellation_avg", { precision: 5, scale: 2 }),
  routeAvg: decimal("route_avg", { precision: 5, scale: 2 }),
  supportAvg: decimal("support_avg", { precision: 5, scale: 2 }),
  confidence: decimal("confidence", { precision: 3, scale: 2 }),
  lastUpdated: timestamp("last_updated").defaultNow().notNull(),
});

export type TruthAggregation = typeof truthAggregations.$inferSelect;

export const ghostRides = pgTable("ghost_rides", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  localId: text("local_id").notNull(),
  riderId: varchar("rider_id").references(() => users.id),
  driverId: varchar("driver_id").references(() => drivers.id),
  riderPeerId: text("rider_peer_id").notNull(),
  driverPeerId: text("driver_peer_id"),
  pickupAddress: text("pickup_address"),
  pickupLat: decimal("pickup_lat", { precision: 10, scale: 8 }).notNull(),
  pickupLng: decimal("pickup_lng", { precision: 11, scale: 8 }).notNull(),
  dropoffAddress: text("dropoff_address"),
  dropoffLat: decimal("dropoff_lat", { precision: 10, scale: 8 }),
  dropoffLng: decimal("dropoff_lng", { precision: 11, scale: 8 }),
  estimatedFare: decimal("estimated_fare", { precision: 10, scale: 2 }),
  agreedFare: decimal("agreed_fare", { precision: 10, scale: 2 }),
  currency: currencyEnum("currency").default("AED"),
  vehicleType: vehicleTypeEnum("vehicle_type"),
  cityName: text("city_name"),
  status: ghostRideStatusEnum("status").default("broadcasting").notNull(),
  gpsTraceJson: text("gps_trace_json"),
  chatMessagesJson: text("chat_messages_json"),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  syncStatus: syncStatusEnum("sync_status").default("pending").notNull(),
  syncedRideId: varchar("synced_ride_id").references(() => rides.id),
  syncedAt: timestamp("synced_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type GhostRide = typeof ghostRides.$inferSelect;

export const ghostMessages = pgTable("ghost_messages", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  ghostRideId: varchar("ghost_ride_id").references(() => ghostRides.id).notNull(),
  localId: text("local_id").notNull(),
  senderPeerId: text("sender_peer_id").notNull(),
  senderRole: text("sender_role").notNull(),
  content: text("content").notNull(),
  messageType: text("message_type").default("text"),
  sentAt: timestamp("sent_at").notNull(),
  syncStatus: syncStatusEnum("sync_status").default("pending").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type GhostMessage = typeof ghostMessages.$inferSelect;

export const offlineSyncQueue = pgTable("offline_sync_queue", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  entityType: text("entity_type").notNull(),
  entityLocalId: text("entity_local_id").notNull(),
  payload: text("payload").notNull(),
  syncStatus: syncStatusEnum("sync_status").default("pending").notNull(),
  retryCount: integer("retry_count").default(0),
  lastError: text("last_error"),
  queuedAt: timestamp("queued_at").defaultNow().notNull(),
  syncedAt: timestamp("synced_at"),
});

export type OfflineSyncQueue = typeof offlineSyncQueue.$inferSelect;

export const cachedPricing = pgTable("cached_pricing", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  cityName: text("city_name").notNull(),
  regionCode: text("region_code").notNull(),
  vehicleType: vehicleTypeEnum("vehicle_type").notNull(),
  baseFare: decimal("base_fare", { precision: 10, scale: 2 }).notNull(),
  perKmRate: decimal("per_km_rate", { precision: 10, scale: 4 }).notNull(),
  perMinRate: decimal("per_min_rate", { precision: 10, scale: 4 }).notNull(),
  minimumFare: decimal("minimum_fare", { precision: 10, scale: 2 }).notNull(),
  currency: currencyEnum("currency").default("AED").notNull(),
  validFrom: timestamp("valid_from").defaultNow().notNull(),
  validUntil: timestamp("valid_until"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type CachedPricing = typeof cachedPricing.$inferSelect;

export const hubs = pgTable("hubs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  type: hubTypeEnum("type").notNull(),
  status: hubStatusEnum("status").default("active"),
  lat: decimal("lat", { precision: 10, scale: 8 }).notNull(),
  lng: decimal("lng", { precision: 11, scale: 8 }).notNull(),
  radiusMeters: integer("radius_meters").default(300),
  cityId: varchar("city_id").references(() => cities.id),
  regionCode: text("region_code"),
  description: text("description"),
  address: text("address"),
  avgDemandScore: decimal("avg_demand_score", { precision: 5, scale: 2 }).default("0.00"),
  peakHours: text("peak_hours"),
  isAiDetected: boolean("is_ai_detected").default(false),
  lastActivityAt: timestamp("last_activity_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  isEvHub: boolean("is_ev_hub").default(false),
  totalChargingPorts: integer("total_charging_ports").default(0),
  availablePorts: integer("available_ports").default(0),
});

// On-Time Arrivals: "get me there on time" auto-scheduled rides. The engine
// computes pickup time = arrival deadline − travel ETA − category buffer and
// auto-creates the ride ~7 minutes before pickup. Works for malls, airports,
// universities, hotels, or any destination.
export const scheduledArrivals = pgTable("scheduled_arrivals", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  label: text("label").notNull(),
  category: text("category").notNull().default("other"),
  hubId: varchar("hub_id").references(() => hubs.id),
  destAddress: text("dest_address").notNull(),
  destLat: decimal("dest_lat", { precision: 10, scale: 8 }).notNull(),
  destLng: decimal("dest_lng", { precision: 11, scale: 8 }).notNull(),
  pickupAddress: text("pickup_address").notNull(),
  pickupLat: decimal("pickup_lat", { precision: 10, scale: 8 }).notNull(),
  pickupLng: decimal("pickup_lng", { precision: 11, scale: 8 }).notNull(),
  mode: text("mode").notNull().default("once"),
  arriveAtUtc: timestamp("arrive_at_utc"),
  daysOfWeek: text("days_of_week"),
  arriveTimeLocal: text("arrive_time_local"),
  tzOffsetMinutes: integer("tz_offset_minutes").default(0),
  bufferMinutes: integer("buffer_minutes").notNull().default(10),
  status: text("status").notNull().default("active"),
  lastScheduledKey: text("last_scheduled_key"),
  lastRideId: varchar("last_ride_id"),
  // "Name the Moment": the fare is computed once at booking and locked here;
  // dispatch uses it as-is (never re-priced, no dynamic multipliers).
  lockedFare: decimal("locked_fare", { precision: 10, scale: 2 }),
  lockedCurrency: text("locked_currency"),
  momentKind: text("moment_kind"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type ScheduledArrival = typeof scheduledArrivals.$inferSelect;
export type InsertScheduledArrival = typeof scheduledArrivals.$inferInsert;

// Prayer Rides: auto-scheduled rides to a mosque hub before each selected
// prayer. The deadline engine computes pickup = prayer time − ETA − wudu
// buffer and auto-dispatches ~7 minutes before pickup.
export const prayerRideSubscriptions = pgTable("prayer_ride_subscriptions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  hubId: varchar("hub_id").references(() => hubs.id).notNull(),
  mosqueName: text("mosque_name").notNull(),
  mosqueAddress: text("mosque_address"),
  mosqueLat: decimal("mosque_lat", { precision: 10, scale: 8 }).notNull(),
  mosqueLng: decimal("mosque_lng", { precision: 11, scale: 8 }).notNull(),
  pickupAddress: text("pickup_address").notNull(),
  pickupLat: decimal("pickup_lat", { precision: 10, scale: 8 }).notNull(),
  pickupLng: decimal("pickup_lng", { precision: 11, scale: 8 }).notNull(),
  prayers: text("prayers").notNull(), // csv: fajr,dhuhr,asr,maghrib,isha,jumuah
  bufferMinutes: integer("buffer_minutes").notNull().default(10), // wudu buffer
  status: text("status").notNull().default("active"), // active | paused
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// One row per rider/prayer/day — makes dispatch idempotent (re-runs never
// double-book) and records one-tap skips.
export const prayerRideDispatches = pgTable("prayer_ride_dispatches", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  subscriptionId: varchar("subscription_id").references(() => prayerRideSubscriptions.id, { onDelete: "cascade" }).notNull(),
  userId: varchar("user_id").references(() => users.id).notNull(),
  prayer: text("prayer").notNull(),
  dayKey: text("day_key").notNull(), // local YYYY-MM-DD at the mosque
  rideId: varchar("ride_id"),
  status: text("status").notNull().default("dispatched"), // dispatched | skipped
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  unique("prayer_dispatch_once").on(t.subscriptionId, t.prayer, t.dayKey),
]);

export type PrayerRideSubscription = typeof prayerRideSubscriptions.$inferSelect;
export type PrayerRideDispatch = typeof prayerRideDispatches.$inferSelect;

export const hotspots = pgTable("hotspots", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  hubId: varchar("hub_id").references(() => hubs.id),
  lat: decimal("lat", { precision: 10, scale: 8 }).notNull(),
  lng: decimal("lng", { precision: 11, scale: 8 }).notNull(),
  demandScore: decimal("demand_score", { precision: 5, scale: 2 }).notNull(),
  supplyCount: integer("supply_count").default(0),
  demandCount: integer("demand_count").default(0),
  avgYieldEstimate: decimal("avg_yield_estimate", { precision: 10, scale: 2 }),
  peakMultiplier: decimal("peak_multiplier", { precision: 3, scale: 2 }).default("1.00"),
  isActive: boolean("is_active").default(true),
  detectedAt: timestamp("detected_at").defaultNow().notNull(),
  expiresAt: timestamp("expires_at"),
  cityId: varchar("city_id").references(() => cities.id),
  regionCode: text("region_code"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const hubMessages = pgTable("hub_messages", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  hubId: varchar("hub_id").references(() => hubs.id).notNull(),
  authorId: varchar("author_id").references(() => users.id).notNull(),
  content: text("content").notNull(),
  category: text("category"),
  reportCount: integer("report_count").default(0),
  aiScore: decimal("ai_score", { precision: 3, scale: 2 }),
  status: hubMessageStatusEnum("status").default("active"),
  likesCount: integer("likes_count").default(0),
  isCurated: boolean("is_curated").default(false),
  moderationScore: decimal("moderation_score", { precision: 3, scale: 2 }),
  moderationReason: text("moderation_reason"),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const hubReactions = pgTable("hub_reactions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  messageId: varchar("message_id").references(() => hubMessages.id).notNull(),
  userId: varchar("user_id").references(() => users.id).notNull(),
  reactionType: text("reaction_type").default("like"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const hubCheckIns = pgTable("hub_check_ins", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  hubId: varchar("hub_id").references(() => hubs.id).notNull(),
  userId: varchar("user_id").references(() => users.id).notNull(),
  userRole: text("user_role").notNull(),
  lat: decimal("lat", { precision: 10, scale: 8 }),
  lng: decimal("lng", { precision: 11, scale: 8 }),
  checkedInAt: timestamp("checked_in_at").defaultNow().notNull(),
  checkedOutAt: timestamp("checked_out_at"),
  evStagingStatus: evStagingStatusEnum("ev_staging_status"),
  evStagingSource: text("ev_staging_source"),
});

export const evDemandSignals = pgTable("ev_demand_signals", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id),
  pickupLat: decimal("pickup_lat", { precision: 10, scale: 8 }),
  pickupLng: decimal("pickup_lng", { precision: 11, scale: 8 }),
  regionCode: text("region_code"),
  matchFound: boolean("match_found").default(false),
  evDriversAvailable: integer("ev_drivers_available").default(0),
  nearestHubId: varchar("nearest_hub_id").references(() => hubs.id),
  requestedAt: timestamp("requested_at").defaultNow().notNull(),
});

export const evCarConnections = pgTable("ev_car_connections", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull().unique(),
  vehicleId: varchar("vehicle_id").references(() => vehicles.id),
  provider: text("provider").default("smartcar").notNull(),
  status: evConnectionStatusEnum("status").default("connected").notNull(),
  isSimulated: boolean("is_simulated").default(false),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  tokenExpiresAt: timestamp("token_expires_at"),
  externalVehicleId: text("external_vehicle_id"),
  batteryPercent: integer("battery_percent"),
  rangeKm: decimal("range_km", { precision: 6, scale: 1 }),
  isCharging: boolean("is_charging").default(false),
  chargingState: text("charging_state"),
  targetChargePercent: integer("target_charge_percent").default(80),
  snapshotAt: timestamp("snapshot_at"),
  lastError: text("last_error"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const evCarConnectionsRelations = relations(evCarConnections, ({ one }) => ({
  driver: one(drivers, { fields: [evCarConnections.driverId], references: [drivers.id] }),
  vehicle: one(vehicles, { fields: [evCarConnections.vehicleId], references: [vehicles.id] }),
}));

export const communityPrestige = pgTable("community_prestige", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull().unique(),
  driverId: varchar("driver_id").references(() => drivers.id),
  tier: prestigeTierEnum("tier").default("bronze"),
  totalContributions: integer("total_contributions").default(0),
  networkParticipationScore: decimal("network_participation_score", { precision: 5, scale: 2 }).default("0.00"),
  efficiencyRating: decimal("efficiency_rating", { precision: 5, scale: 2 }).default("0.00"),
  lifetimeYield: decimal("lifetime_yield", { precision: 12, scale: 2 }).default("0.00"),
  hubMessagesCount: integer("hub_messages_count").default(0),
  helpfulReactionsReceived: integer("helpful_reactions_received").default(0),
  monthlyActiveHubs: integer("monthly_active_hubs").default(0),
  isTopContributor: boolean("is_top_contributor").default(false),
  lastActivityAt: timestamp("last_activity_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const userFeedback = pgTable("user_feedback", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  feedbackType: feedbackTypeEnum("feedback_type").notNull(),
  category: text("category"),
  content: text("content").notNull(),
  rating: integer("rating"),
  screenName: text("screen_name"),
  appVersion: text("app_version"),
  deviceInfo: text("device_info"),
  isResolved: boolean("is_resolved").default(false),
  resolvedBy: varchar("resolved_by"),
  resolution: text("resolution"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  resolvedAt: timestamp("resolved_at"),
});

export const carpoolSuggestions = pgTable("carpool_suggestions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  hubId: varchar("hub_id").references(() => hubs.id),
  riderId: varchar("rider_id").references(() => users.id).notNull(),
  matchedRiderId: varchar("matched_rider_id").references(() => users.id),
  pickupLat: decimal("pickup_lat", { precision: 10, scale: 8 }).notNull(),
  pickupLng: decimal("pickup_lng", { precision: 11, scale: 8 }).notNull(),
  dropoffLat: decimal("dropoff_lat", { precision: 10, scale: 8 }).notNull(),
  dropoffLng: decimal("dropoff_lng", { precision: 11, scale: 8 }).notNull(),
  routeOverlapPercent: decimal("route_overlap_percent", { precision: 5, scale: 2 }),
  estimatedSavings: decimal("estimated_savings", { precision: 10, scale: 2 }),
  status: text("status").default("suggested"),
  acceptedAt: timestamp("accepted_at"),
  expiresAt: timestamp("expires_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// A pool of riders sharing one three-wheeler (fare split). Each member keeps
// their own rides row (poolGroupId points here); the group is the unit a driver
// accepts. seatsFilled tracks current riders, maxSeats is the vehicle limit.
// Status: forming (waiting for co-riders) -> ready (>=2 riders, broadcast to
// drivers) -> accepted -> started -> completed | cancelled. The anchor* columns
// hold the first rider's route, used for same-direction matching.
export const sharedRideGroups = pgTable("shared_ride_groups", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  regionCode: text("region_code").notNull(),
  currency: text("currency").default("AED").notNull(),
  serviceTypeId: varchar("service_type_id"),
  vehicleType: text("vehicle_type").notNull(),
  driverId: varchar("driver_id").references(() => drivers.id),
  vehicleId: varchar("vehicle_id").references(() => vehicles.id),
  maxSeats: integer("max_seats").default(3).notNull(),
  seatsFilled: integer("seats_filled").default(1).notNull(),
  status: text("status").default("forming").notNull(),
  anchorPickupLat: decimal("anchor_pickup_lat", { precision: 10, scale: 8 }).notNull(),
  anchorPickupLng: decimal("anchor_pickup_lng", { precision: 11, scale: 8 }).notNull(),
  anchorDropoffLat: decimal("anchor_dropoff_lat", { precision: 10, scale: 8 }).notNull(),
  anchorDropoffLng: decimal("anchor_dropoff_lng", { precision: 11, scale: 8 }).notNull(),
  routeBearing: decimal("route_bearing", { precision: 6, scale: 2 }),
  combinedFare: decimal("combined_fare", { precision: 10, scale: 2 }).default("0.00"),
  matchWindowExpiresAt: timestamp("match_window_expires_at"),
  acceptedAt: timestamp("accepted_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type SharedRideGroup = typeof sharedRideGroups.$inferSelect;
export type InsertSharedRideGroup = typeof sharedRideGroups.$inferInsert;

export const rideEventTypeEnum = pgEnum("ride_event_type", [
  "requested", "matched", "accepted", "driver_arriving", "driver_arrived", 
  "started", "in_progress", "completed", "cancelled_rider", "cancelled_driver",
  "cancelled_system", "fare_updated", "route_deviated", "payment_initiated",
  "payment_completed", "payment_failed", "dispute_opened", "dispute_resolved",
  "tip_added", "rating_submitted", "rematch_initiated", "rematch_completed",
  "blockchain_recorded", "eta_updated",
  "offer_created", "offer_raised", "offer_expired",
  "bid_placed", "bid_accepted", "bids_closed"
]);

// Name Your Fare driver bids. One row per driver counter-offer on an open
// named-fare ride. status: active (open counter) → accepted (rider picked it,
// price frozen into the ride) | closed (another driver won / offer ended).
export const fareBidStatusEnum = pgEnum("fare_bid_status", [
  "active", "accepted", "closed"
]);

export const fareBids = pgTable("fare_bids", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  rideId: varchar("ride_id").references(() => rides.id).notNull(),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
  currency: text("currency").default("AED"),
  status: fareBidStatusEnum("status").default("active").notNull(),
  // How many counters this driver has sent on this ride (anti-spam cap).
  counterCount: integer("counter_count").default(1).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  // One bid row per driver per ride — counters update the same row. This is
  // the DB-level guard that makes the API's upsert race-safe.
  unique("fare_bids_ride_driver_unique").on(table.rideId, table.driverId),
]);

export type FareBid = typeof fareBids.$inferSelect;
export type InsertFareBid = typeof fareBids.$inferInsert;

export const rideEventLog = pgTable("ride_event_log", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  rideId: varchar("ride_id").references(() => rides.id).notNull(),
  eventType: rideEventTypeEnum("event_type").notNull(),
  actorId: varchar("actor_id"),
  actorRole: text("actor_role"),
  payload: text("payload"),
  previousState: text("previous_state"),
  newState: text("new_state"),
  correlationId: varchar("correlation_id"),
  metadata: text("metadata"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const coffeeOrderStatusEnum = pgEnum("coffee_order_status", [
  "pending", "accepted", "preparing", "ready", "picked_up", "delivering", "delivered", "cancelled"
]);

export const coffeeOrderTypeEnum = pgEnum("coffee_order_type", [
  "order", "buy", "gift"
]);

export const coffeeSizeEnum = pgEnum("coffee_size", ["small", "medium", "large"]);

export const coffeeOrders = pgTable("coffee_orders", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  ordererId: varchar("orderer_id").references(() => users.id).notNull(),
  recipientId: varchar("recipient_id").references(() => users.id),
  recipientPhone: text("recipient_phone"),
  recipientName: text("recipient_name"),
  driverId: varchar("driver_id").references(() => drivers.id),
  hubId: varchar("hub_id").references(() => hubs.id),
  orderType: coffeeOrderTypeEnum("order_type").notNull(),
  status: coffeeOrderStatusEnum("status").default("pending").notNull(),
  coffeeName: text("coffee_name").notNull(),
  coffeeSize: coffeeSizeEnum("coffee_size").default("medium").notNull(),
  quantity: integer("quantity").default(1).notNull(),
  specialInstructions: text("special_instructions"),
  giftMessage: text("gift_message"),
  pickupLat: decimal("pickup_lat", { precision: 10, scale: 7 }),
  pickupLng: decimal("pickup_lng", { precision: 10, scale: 7 }),
  pickupAddress: text("pickup_address"),
  deliveryLat: decimal("delivery_lat", { precision: 10, scale: 7 }),
  deliveryLng: decimal("delivery_lng", { precision: 10, scale: 7 }),
  deliveryAddress: text("delivery_address"),
  itemPrice: decimal("item_price", { precision: 10, scale: 2 }).notNull(),
  deliveryFee: decimal("delivery_fee", { precision: 10, scale: 2 }).default("0"),
  totalAmount: decimal("total_amount", { precision: 10, scale: 2 }).notNull(),
  currency: text("currency").default("AED").notNull(),
  paymentMethod: text("payment_method").default("card"),
  paymentStatus: text("payment_status").default("pending"),
  estimatedDeliveryMinutes: integer("estimated_delivery_minutes"),
  completedAt: timestamp("completed_at"),
  cancelledAt: timestamp("cancelled_at"),
  cancelReason: text("cancel_reason"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type CoffeeOrder = typeof coffeeOrders.$inferSelect;
export type InsertCoffeeOrder = typeof coffeeOrders.$inferInsert;

export type Hub = typeof hubs.$inferSelect;
export type Hotspot = typeof hotspots.$inferSelect;
export type HubMessage = typeof hubMessages.$inferSelect;
export type HubReaction = typeof hubReactions.$inferSelect;
export type HubCheckIn = typeof hubCheckIns.$inferSelect;
export type CommunityPrestige = typeof communityPrestige.$inferSelect;
export type UserFeedback = typeof userFeedback.$inferSelect;
export type CarpoolSuggestion = typeof carpoolSuggestions.$inferSelect;
export type RideEventLog = typeof rideEventLog.$inferSelect;

export const apiKeys = pgTable("api_keys", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  ownerId: varchar("owner_id").references(() => users.id).notNull(),
  name: text("name").notNull(),
  keyPrefix: varchar("key_prefix", { length: 16 }).notNull().unique(),
  keyHash: text("key_hash").notNull(),
  scopes: text("scopes").array().notNull().default(sql`'{}'::text[]`),
  isActive: boolean("is_active").default(true).notNull(),
  // Billing / plan tier — drives quota + rate limit. See PLAN_TIERS in server/partnerApi.ts
  planTier: varchar("plan_tier", { length: 24 }).notNull().default("free"),
  stripeCustomerId: text("stripe_customer_id"),
  stripeSubscriptionId: text("stripe_subscription_id"),
  // Agent Gateway: optional per-key override of the plan-tier daily spend cap
  // (approximate USD) for agent bookings. Null = use the tier default.
  agentDailySpendCapUsd: decimal("agent_daily_spend_cap_usd", { precision: 12, scale: 2 }),
  lastUsedAt: timestamp("last_used_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type ApiKey = typeof apiKeys.$inferSelect;
export type InsertApiKey = typeof apiKeys.$inferInsert;

// Immutable per-call audit log for partner API metering (which key called which
// endpoint, when, and the response status). Written fire-and-forget so a logging
// failure never blocks a partner request.
export const apiUsageEvents = pgTable("api_usage_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  keyId: varchar("key_id").references(() => apiKeys.id).notNull(),
  ownerId: varchar("owner_id").notNull(),
  endpoint: text("endpoint").notNull(),
  method: varchar("method", { length: 8 }).notNull(),
  statusCode: integer("status_code").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type ApiUsageEvent = typeof apiUsageEvents.$inferSelect;
export type InsertApiUsageEvent = typeof apiUsageEvents.$inferInsert;

// Aggregate counter per key per billing period ("YYYY-MM"). Upserted on every
// metered call so the monthly quota check is a single indexed read.
export const apiUsageCounters = pgTable("api_usage_counters", {
  keyId: varchar("key_id").references(() => apiKeys.id).notNull(),
  period: varchar("period", { length: 7 }).notNull(),
  callCount: integer("call_count").notNull().default(0),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.keyId, t.period] }),
}));

export type ApiUsageCounter = typeof apiUsageCounters.$inferSelect;
export type InsertApiUsageCounter = typeof apiUsageCounters.$inferInsert;

// Shared (Postgres-backed) fixed-window rate limiter state. One row per key per
// 60s window bucket. Replaces the old in-memory sliding window so the per-minute
// limit survives restarts/deploys and stays consistent across load-balanced
// instances. windowStart is the UTC minute boundary the hits belong to.
export const apiRateLimits = pgTable("api_rate_limits", {
  keyId: varchar("key_id").references(() => apiKeys.id).notNull(),
  windowStart: timestamp("window_start").notNull(),
  hitCount: integer("hit_count").notNull().default(0),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.keyId, t.windowStart] }),
}));

export type ApiRateLimit = typeof apiRateLimits.$inferSelect;
export type InsertApiRateLimit = typeof apiRateLimits.$inferInsert;

// Persists each Telegram rider chat's in-progress booking wizard state so that
// riders mid-booking are not lost when the backend restarts. Keyed by chat id;
// rows are deleted once the booking completes or is cancelled.
export const telegramBookingSessions = pgTable("telegram_booking_sessions", {
  chatId: varchar("chat_id").primaryKey(),
  data: text("data").notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type TelegramBookingSession = typeof telegramBookingSessions.$inferSelect;
export type InsertTelegramBookingSession = typeof telegramBookingSessions.$inferInsert;

// ---------------------------------------------------------------------------
// AI Onboarding Agent — durable conversational sessions.
// kind="driver": the chat driver interview (state machine + collected photos).
// kind="rider_quote": a priced-but-unbooked rider quote, tracked so exactly one
// well-timed nudge can be sent (nudgeSentAt claim + optOut respected).
// One row per (channel, channelKey, kind); data is a JSON string.
// ---------------------------------------------------------------------------
export const onboardingSessions = pgTable(
  "onboarding_sessions",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    channel: text("channel").notNull(), // "whatsapp" | "telegram"
    channelKey: text("channel_key").notNull(), // phone (+digits) or telegram chat id
    kind: text("kind").default("driver").notNull(), // "driver" | "rider_quote"
    state: text("state").default("started").notNull(),
    data: text("data").default("{}").notNull(),
    userId: varchar("user_id").references(() => users.id),
    driverId: varchar("driver_id").references(() => drivers.id),
    nudgeSentAt: timestamp("nudge_sent_at"),
    optOut: boolean("opt_out").default(false).notNull(),
    completedAt: timestamp("completed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [unique("onboarding_sessions_channel_key_kind").on(t.channel, t.channelKey, t.kind)],
);

export type OnboardingSession = typeof onboardingSessions.$inferSelect;
export type InsertOnboardingSession = typeof onboardingSessions.$inferInsert;

// ---------------------------------------------------------------------------
// Agent Gateway — external AIs (ChatGPT, Alexa, in-car assistants) booking
// rides through the partner API. One row per agent booking attempt keyed by
// the client-supplied idempotency key, so a retried tool call can never create
// a second ride. `responseJson` is the exact response snapshot replayed on an
// idempotent retry. `spendUsd` is an approximate USD-equivalent used ONLY for
// spend-cap enforcement (real money fields live on the ride, server-derived).
// ---------------------------------------------------------------------------

export const agentBookings = pgTable("agent_bookings", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  keyId: varchar("key_id").references(() => apiKeys.id).notNull(),
  ownerId: varchar("owner_id").notNull(),
  agentId: text("agent_id").notNull().default("unknown"),
  idempotencyKey: varchar("idempotency_key", { length: 128 }).notNull(),
  // Two-phase: an intent row (status=pending) carrying a PRE-GENERATED rideId
  // is committed BEFORE the ride is created (hence no FK — the ride does not
  // exist yet), then flipped to booked once createBrainRide inserts that exact
  // id. Recovery is bound to this id: a retry adopts the ride ONLY if a ride
  // with intent.rideId exists — never inferred from rider + time.
  status: varchar("status", { length: 16 }).notNull().default("pending"), // pending | booked
  rideId: varchar("ride_id"),
  riderUserId: varchar("rider_user_id").notNull(),
  fare: decimal("fare", { precision: 12, scale: 2 }).notNull(),
  currency: varchar("currency", { length: 8 }).notNull(),
  spendUsd: decimal("spend_usd", { precision: 12, scale: 2 }).notNull(),
  responseJson: jsonb("response_json"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  idemUnique: unique("agent_bookings_key_idem_unique").on(t.keyId, t.idempotencyKey),
  rideIdx: index("agent_bookings_ride_idx").on(t.rideId),
  spendIdx: index("agent_bookings_spend_idx").on(t.keyId, t.createdAt),
}));

export type AgentBooking = typeof agentBookings.$inferSelect;
export type InsertAgentBooking = typeof agentBookings.$inferInsert;

// Webhook endpoint registered per API key for ride status callbacks. `secret`
// signs every delivery (HMAC-SHA256, Stripe-style t=..,v1=.. header) and is
// returned exactly once at registration.
export const agentWebhooks = pgTable("agent_webhooks", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  keyId: varchar("key_id").references(() => apiKeys.id).notNull(),
  url: text("url").notNull(),
  secret: text("secret").notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  failCount: integer("fail_count").default(0).notNull(),
  lastDeliveryAt: timestamp("last_delivery_at"),
  lastError: text("last_error"),
  // GMP-1: event names this endpoint subscribed to (trip.state_changed, trip.telemetry, trip.arrival). Null = classic ride.* agent events.
  events: text("events").array(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  keyIdx: index("agent_webhooks_key_idx").on(t.keyId),
}));

export type AgentWebhook = typeof agentWebhooks.$inferSelect;
export type InsertAgentWebhook = typeof agentWebhooks.$inferInsert;

// Durable delivery queue for webhook callbacks — survives restarts so a ride
// status transition is never silently dropped. Retried with backoff until
// delivered or attempts are exhausted.
export const agentWebhookDeliveries = pgTable("agent_webhook_deliveries", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  webhookId: varchar("webhook_id").references(() => agentWebhooks.id).notNull(),
  rideId: varchar("ride_id").notNull(),
  event: varchar("event", { length: 48 }).notNull(),
  payload: jsonb("payload").notNull(),
  status: varchar("status", { length: 16 }).notNull().default("pending"), // pending | delivered | failed
  attempts: integer("attempts").default(0).notNull(),
  nextAttemptAt: timestamp("next_attempt_at").defaultNow().notNull(),
  deliveredAt: timestamp("delivered_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  dueIdx: index("agent_webhook_deliveries_due_idx").on(t.status, t.nextAttemptAt),
}));

export type AgentWebhookDelivery = typeof agentWebhookDeliveries.$inferSelect;
export type InsertAgentWebhookDelivery = typeof agentWebhookDeliveries.$inferInsert;

// ---------------------------------------------------------------------------
// Social layer: follows between users + published / Twitch-streamed rides.
// ---------------------------------------------------------------------------

export const userFollows = pgTable("user_follows", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  followerId: varchar("follower_id").references(() => users.id).notNull(),
  followingId: varchar("following_id").references(() => users.id).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  // One follow edge per pair — makes follow requests idempotent/race-safe.
  unique("user_follows_pair_unique").on(table.followerId, table.followingId),
]);

// Direct messages between two people where at least one follows the other.
// Only the sender and the recipient can read a message (server/directMessages.ts).
export const directMessages = pgTable("direct_messages", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  senderId: varchar("sender_id").references(() => users.id).notNull(),
  recipientId: varchar("recipient_id").references(() => users.id).notNull(),
  body: text("body").notNull(),
  readAt: timestamp("read_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("direct_messages_recipient_idx").on(table.recipientId, table.readAt),
  index("direct_messages_pair_idx").on(table.senderId, table.recipientId, table.createdAt),
]);

export type DirectMessage = typeof directMessages.$inferSelect;

export type UserFollow = typeof userFollows.$inferSelect;
export type InsertUserFollow = typeof userFollows.$inferInsert;

export const ridePostTypeEnum = pgEnum("ride_post_type", ["published", "stream", "clip"]);

// A ride shared to the social feed. type="published" is an after-ride card;
// type="stream" is a live in-app (Agora) broadcast of an in-progress ride.
// Privacy: only server-derived, coarse fields are stored (city name,
// distance) — never addresses or coordinates.
export const ridePosts = pgTable("ride_posts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  rideId: varchar("ride_id").references(() => rides.id),
  userId: varchar("user_id").references(() => users.id).notNull(),
  type: ridePostTypeEnum("type").notNull(),
  // Legacy column from the removed Twitch integration; kept for old rows,
  // always null on new posts.
  twitchChannel: text("twitch_channel"),
  // Live video system. "agora" (native in-app broadcast + viewer) is the only
  // provider; historical rows may still say "twitch".
  streamProvider: text("stream_provider").default("agora").notNull(),
  caption: text("caption"),
  // Optional rider photo attached when sharing a ride memory to the feed.
  // Stored inline as a compressed data URL (validated + size-capped server-side).
  photoUrl: text("photo_url"),
  cityName: text("city_name"),
  distanceKm: decimal("distance_km", { precision: 8, scale: 2 }),
  isLive: boolean("is_live").default(false).notNull(),
  // Durable host liveness: refreshed by the broadcaster's heartbeat and by
  // Agora REST presence when available. The host-grace loop ends a stream
  // only when this is stale — DB-backed so it survives restarts and replicas.
  hostLastSeenAt: timestamp("host_last_seen_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  endedAt: timestamp("ended_at"),
});

export type RidePost = typeof ridePosts.$inferSelect;
export type InsertRidePost = typeof ridePosts.$inferInsert;

// ---------------------------------------------------------------------------
// AI highlight clips — engagement signal timeline captured during Agora live
// streams, and the auto-generated candidate clips a driver reviews after the
// stream ends. Signals are display/scoring data only (no money). Clips store
// the rendered vertical video inline (base64 mp4) so they survive restarts
// and deploys like every other media blob in this project.
// ---------------------------------------------------------------------------

export const streamSignals = pgTable("stream_signals", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  postId: varchar("post_id").references(() => ridePosts.id).notNull(),
  // "viewer" (value = viewer count at ts), "gift" (value = coin amount),
  // "clip_mark" (a viewer tapped "clip that"; value = 1).
  kind: text("kind").notNull(),
  value: integer("value").notNull().default(0),
  userId: varchar("user_id"),
  ts: timestamp("ts").defaultNow().notNull(),
}, (t) => [index("stream_signals_post_idx").on(t.postId)]);

export type StreamSignal = typeof streamSignals.$inferSelect;

export const streamClips = pgTable("stream_clips", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  postId: varchar("post_id").references(() => ridePosts.id).notNull(),
  rideId: varchar("ride_id"),
  hostUserId: varchar("host_user_id").notNull(),
  vehicleId: varchar("vehicle_id"),
  // Public car handle stamped into the watermark (never driver identity).
  handle: text("handle"),
  // Window inside the stream, seconds from stream start.
  startOffsetSec: integer("start_offset_sec").notNull(),
  durationSec: integer("duration_sec").notNull(),
  score: decimal("score", { precision: 10, scale: 2 }).default("0").notNull(),
  // Deterministic scoring breakdown, e.g. {clipMarks:2, giftCoins:600, viewerPeak:5}
  reasons: jsonb("reasons"),
  title: text("title"),
  caption: text("caption"),
  cityName: text("city_name"),
  // rendering -> ready -> approved | discarded; failed on render error.
  // NOTHING is public until the driver explicitly approves.
  status: text("status").notNull().default("rendering"),
  videoData: text("video_data"),
  thumbnailData: text("thumbnail_data"),
  frameCount: integer("frame_count").default(0).notNull(),
  peakViewers: integer("peak_viewers").default(0).notNull(),
  giftCoins: integer("gift_coins").default(0).notNull(),
  clipMarks: integer("clip_marks").default(0).notNull(),
  // Feed post created when the driver approves (type="clip").
  feedPostId: varchar("feed_post_id"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  approvedAt: timestamp("approved_at"),
}, (t) => [index("stream_clips_post_idx").on(t.postId), index("stream_clips_vehicle_idx").on(t.vehicleId)]);

export type StreamClip = typeof streamClips.$inferSelect;

// ---------------------------------------------------------------------------
// Hyper-local geo stream ads — businesses registered by admins (or via the
// partner API) that are auto-pinned as a product card when a live-streaming
// driver passes within the business's radius. One ad slot per stream;
// highest-priority match wins. Manual host pins always take precedence.
// ---------------------------------------------------------------------------
export const streamAdBusinesses = pgTable("stream_ad_businesses", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  logoUrl: text("logo_url"),
  description: text("description"),
  offerText: text("offer_text").notNull(),
  lat: decimal("lat", { precision: 10, scale: 8 }).notNull(),
  lng: decimal("lng", { precision: 11, scale: 8 }).notNull(),
  radiusMetres: integer("radius_metres").notNull().default(500),
  startsAt: timestamp("starts_at"),
  endsAt: timestamp("ends_at"),
  // Higher priority = preferred when multiple businesses overlap the driver.
  priority: integer("priority").default(0).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdBy: varchar("created_by").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type StreamAdBusiness = typeof streamAdBusinesses.$inferSelect;
export type InsertStreamAdBusiness = typeof streamAdBusinesses.$inferInsert;

// A "Shop the Look" product card featured by the host during a live Agora
// stream. The snapshot (title / image / price label) is always derived
// server-side from the curated catalog — hosts can only pick a productKey,
// never author the label. One active card per stream at a time.
// adBusinessId is set when the card was auto-pinned by the geo-ad engine
// (null = manually pinned by host). Manual pins always take precedence.
export const streamProducts = pgTable("stream_products", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  postId: varchar("post_id").references(() => ridePosts.id, { onDelete: "cascade" }).notNull(),
  productKey: text("product_key").notNull(),
  title: text("title").notNull(),
  imageUrl: text("image_url"),
  priceLabel: text("price_label").notNull(),
  ttlSeconds: integer("ttl_seconds").default(45).notNull(),
  tapCount: integer("tap_count").default(0).notNull(),
  // Travony TV sponsor metrics — how many /tv viewers saw / tapped this card
  // while its stream was featured on the public channel. Separate from the
  // in-app tapCount so businesses can see TV reach distinctly.
  tvImpressions: integer("tv_impressions").default(0).notNull(),
  tvTaps: integer("tv_taps").default(0).notNull(),
  // Nullable FK — set only when this card was auto-pinned by the geo-ad engine.
  // ON DELETE SET NULL: allows admins to hard-delete a business without
  // violating the constraint when old pinned cards still reference it.
  adBusinessId: varchar("ad_business_id").references(() => streamAdBusinesses.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  clearedAt: timestamp("cleared_at"),
});

export type StreamProduct = typeof streamProducts.$inferSelect;

// A reaction on a feed post. One reaction per (post, user) — changing your
// reaction replaces the row (upsert), removing it deletes the row.
export const ridePostReactions = pgTable("ride_post_reactions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  postId: varchar("post_id").references(() => ridePosts.id, { onDelete: "cascade" }).notNull(),
  userId: varchar("user_id").references(() => users.id).notNull(),
  type: text("type").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  unique("ride_post_reactions_user_unique").on(table.postId, table.userId),
]);

export type RidePostReaction = typeof ridePostReactions.$inferSelect;
export type InsertRidePostReaction = typeof ridePostReactions.$inferInsert;

// A comment on a feed post. Kept short (server-capped) and only ever exposes
// the author's public fields (id / name / avatar).
export const ridePostComments = pgTable("ride_post_comments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  postId: varchar("post_id").references(() => ridePosts.id, { onDelete: "cascade" }).notNull(),
  userId: varchar("user_id").references(() => users.id).notNull(),
  body: text("body").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type RidePostComment = typeof ridePostComments.$inferSelect;
export type InsertRidePostComment = typeof ridePostComments.$inferInsert;

// ===================== The Car Ladder =====================
// Every driver's car quietly earns them their next, better vehicle. A small
// configurable slice of each completed ride's driver earnings accrues (as
// internal ladder credit units, HRS-denominated in Phase 1 — internal ledger
// only, no on-chain movement) toward a per-region vehicle target. The driver
// never sees crypto vocabulary: the app shows only progress % and pace.

export const ladderGoalStatusEnum = pgEnum("ladder_goal_status", [
  "active",     // saving toward the target
  "qualified",  // all thresholds met — Claim available
  "claimed",    // driver pressed Claim — visible to the dealer
  "fulfilled",  // dealer marked handoff done — ladder resets to next rung
  "cancelled",
]);

// Per-region vehicle catalog (the "rungs"). goalUnits is the ladder-credit
// target (HRS-denominated internally); ridesRequired / minRating /
// minWeeksActive are the qualification thresholds for this rung.
export const ladderVehicles = pgTable("ladder_vehicles", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  regionCode: text("region_code").notNull(), // country prefix: "AE", "BD", ...
  name: text("name").notNull(),              // e.g. "Toyota Corolla" / "Bajaj Tuktuk"
  vehicleKind: text("vehicle_kind").notNull().default("car"), // car | tuktuk | motorbike | suv
  tier: integer("tier").notNull(),            // 1 = first rung up
  priceLocal: decimal("price_local", { precision: 12, scale: 2 }).notNull(),
  currency: currencyEnum("currency").notNull(),
  goalUnits: decimal("goal_units", { precision: 18, scale: 6 }).notNull(),
  ridesRequired: integer("rides_required").notNull().default(0),
  minRating: decimal("min_rating", { precision: 3, scale: 2 }).default("4.50"),
  minWeeksActive: integer("min_weeks_active").notNull().default(0),
  isActive: boolean("is_active").default(true).notNull(),
  sortOrder: integer("sort_order").default(0).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// One goal per driver at a time (enforced in the engine: a single non-terminal
// goal). Holds the running ladder-credit balance and qualification state.
export const ladderGoals = pgTable("ladder_goals", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  targetVehicleId: varchar("target_vehicle_id").references(() => ladderVehicles.id).notNull(),
  unitsSaved: decimal("units_saved", { precision: 18, scale: 6 }).default("0").notNull(),
  ridesCounted: integer("rides_counted").default(0).notNull(),
  status: ladderGoalStatusEnum("status").default("active").notNull(),
  startedAt: timestamp("started_at").defaultNow().notNull(),
  qualifiedAt: timestamp("qualified_at"),
  claimedAt: timestamp("claimed_at"),
  fulfilledAt: timestamp("fulfilled_at"),
  dealerNote: text("dealer_note"),
  hrsPayoutTxHash: varchar("hrs_payout_tx_hash"),
  hrsPayoutAddress: varchar("hrs_payout_address"),
  hrsPayoutAmount: decimal("hrs_payout_amount", { precision: 18, scale: 6 }),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Immutable per-ride accrual audit rows. UNIQUE(ride_id) is the idempotency
// key — a ride can only ever contribute once, no matter how many times the
// completion path is retried.
export const ladderAccruals = pgTable("ladder_accruals", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  goalId: varchar("goal_id").references(() => ladderGoals.id).notNull(),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  rideId: varchar("ride_id").references(() => rides.id).notNull().unique(),
  earningsAmount: decimal("earnings_amount", { precision: 12, scale: 2 }).notNull(),
  earningsCurrency: currencyEnum("earnings_currency").default("AED"),
  savePercent: decimal("save_percent", { precision: 5, scale: 2 }).notNull(),
  unitsAccrued: decimal("units_accrued", { precision: 18, scale: 6 }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Single-row global economics config: the save-rate slice, the internal
// conversion rate (ladder-credit units per 1 unit of local currency), and the
// global accrual kill-switch.
export const ladderSettings = pgTable("ladder_settings", {
  id: varchar("id").primaryKey().default("global"),
  savePercent: decimal("save_percent", { precision: 5, scale: 2 }).default("2.00").notNull(),
  unitsPerCurrency: decimal("units_per_currency", { precision: 18, scale: 6 }).default("1.000000").notNull(),
  accrualPaused: boolean("accrual_paused").default(false).notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type LadderVehicle = typeof ladderVehicles.$inferSelect;
export type LadderGoal = typeof ladderGoals.$inferSelect;
export type LadderAccrual = typeof ladderAccruals.$inferSelect;
export type LadderSettings = typeof ladderSettings.$inferSelect;

// ===================== T Ride Assistant =====================
// Per-user log of assistant interactions (intents parsed, destinations chosen,
// suggestions accepted or declined). Feeds the user-understanding layer that
// personalizes the greeting, adaptive chips, and default proposals. Only the
// user's own history is ever read back — no cross-user analytics.
export const assistantInteractions = pgTable("assistant_interactions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  intent: text("intent").notNull(), // closed set: book_ride | go_home | order_coffee | ...
  queryText: text("query_text"), // what the user typed/tapped (trimmed, capped)
  destinationAddress: text("destination_address"),
  destinationLat: decimal("destination_lat", { precision: 10, scale: 8 }),
  destinationLng: decimal("destination_lng", { precision: 11, scale: 8 }),
  hourOfDay: integer("hour_of_day").notNull(), // user-local hour 0-23
  dayOfWeek: integer("day_of_week").notNull(), // user-local day 0-6 (Sun=0)
  accepted: boolean("accepted"), // null = just asked; true/false = acted on / declined
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type AssistantInteraction = typeof assistantInteractions.$inferSelect;
export type InsertAssistantInteraction = typeof assistantInteractions.$inferInsert;

// ===================== Assistant conversations (chat history) =====================
// One row per chat thread, owned by exactly one user. Messages keep the card
// the assistant showed so a reopened chat reads the same; the read endpoint
// strips stale-number cards (quotes, balances) before returning them.
export const assistantConversations = pgTable("assistant_conversations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  title: text("title").notNull().default("New chat"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  userUpdatedIdx: index("assistant_conversations_user_updated_idx").on(t.userId, t.updatedAt),
}));

export const assistantMessages = pgTable("assistant_messages", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  conversationId: varchar("conversation_id").references(() => assistantConversations.id, { onDelete: "cascade" }).notNull(),
  role: text("role").notNull(), // user | assistant
  text: text("text").notNull().default(""),
  cards: jsonb("cards"), // array of card payloads (assistant messages only)
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  convCreatedIdx: index("assistant_messages_conv_created_idx").on(t.conversationId, t.createdAt),
}));

export type AssistantConversation = typeof assistantConversations.$inferSelect;
export type AssistantMessageRow = typeof assistantMessages.$inferSelect;

// ===================== Travony Live: Trending & Search =====================
// route_activity is the raw signal: one row per completed ride, keyed by
// coarse zone names (never exact addresses/coords beyond rounded centroids).
// trending_cache holds pre-computed scores refreshed every ~5 minutes so the
// hot read path (GET /api/trending) never touches raw tables.
// search_queries logs every search to power "Trending Searches".

export const routeActivity = pgTable("route_activity", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  // Unique per ride — makes logging idempotent (safe to call twice).
  rideId: varchar("ride_id").references(() => rides.id).unique(),
  originZone: text("origin_zone").notNull(),
  destinationZone: text("destination_zone").notNull(),
  // Normalized "origin → destination" key used for grouping.
  routeKey: text("route_key").notNull(),
  // Rounded to ~1km precision — coarse centroids only, never exact coords.
  originLat: decimal("origin_lat", { precision: 6, scale: 2 }),
  originLng: decimal("origin_lng", { precision: 6, scale: 2 }),
  destLat: decimal("dest_lat", { precision: 6, scale: 2 }),
  destLng: decimal("dest_lng", { precision: 6, scale: 2 }),
  regionCode: text("region_code"),
  city: text("city"),
  hourBucket: integer("hour_bucket").notNull(), // 0-23 local-ish (server hour)
  dayOfWeek: integer("day_of_week").notNull(), // 0-6 (Sun=0)
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("route_activity_route_key_idx").on(table.routeKey, table.createdAt),
  index("route_activity_created_idx").on(table.createdAt),
]);

export type RouteActivity = typeof routeActivity.$inferSelect;
export type InsertRouteActivity = typeof routeActivity.$inferInsert;

export const trendingCache = pgTable("trending_cache", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  type: text("type").notNull(), // route | post | search_term
  referenceId: text("reference_id").notNull(), // routeKey / post id / term
  label: text("label").notNull(),
  score1h: decimal("score_1h", { precision: 12, scale: 2 }).default("0").notNull(),
  score6h: decimal("score_6h", { precision: 12, scale: 2 }).default("0").notNull(),
  score24h: decimal("score_24h", { precision: 12, scale: 2 }).default("0").notNull(),
  // score1h delta vs the previous refresh — rising trends surface first.
  trendVelocity: decimal("trend_velocity", { precision: 12, scale: 2 }).default("0").notNull(),
  city: text("city"),
  regionCode: text("region_code"),
  peakHour: integer("peak_hour"),
  driverCount: integer("driver_count").default(0),
  requestCount: integer("request_count").default(0),
  meta: text("meta"), // small JSON blob for type-specific extras
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  unique("trending_cache_type_ref_unique").on(table.type, table.referenceId),
  index("trending_cache_type_idx").on(table.type),
]);

export type TrendingCacheRow = typeof trendingCache.$inferSelect;
export type InsertTrendingCacheRow = typeof trendingCache.$inferInsert;

export const searchQueries = pgTable("search_queries", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id),
  queryText: text("query_text").notNull(),
  queryType: text("query_type").default("global").notNull(), // global | route | driver | post | hub
  resultCount: integer("result_count").default(0),
  clickedResultId: text("clicked_result_id"),
  clickedResultType: text("clicked_result_type"), // driver | route | post | hub
  city: text("city"),
  regionCode: text("region_code"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("search_queries_created_idx").on(table.createdAt),
]);

export type SearchQuery = typeof searchQueries.$inferSelect;
export type InsertSearchQuery = typeof searchQueries.$inferInsert;

// ---------------------------------------------------------------------------
// Travony Rewards — TikTok-style coins / gifts / diamonds + earn hub.
// Coins are the spend-side currency (bought from the AED wallet or earned via
// check-ins, missions and referrals). Gifts convert to diamonds for the
// recipient; diamonds cash out to the AED wallet. All amounts are integers of
// whole coins/diamonds — money math happens only in deterministic server code.
// ---------------------------------------------------------------------------

export const rewardAccounts = pgTable("reward_accounts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull().unique(),
  coins: integer("coins").default(0).notNull(),
  diamonds: integer("diamonds").default(0).notNull(),
  streakDay: integer("streak_day").default(0).notNull(),
  lastCheckInDate: text("last_check_in_date"), // YYYY-MM-DD (UTC)
  referralCode: text("referral_code").unique(),
  referredBy: varchar("referred_by").references(() => users.id),
  referralQualified: boolean("referral_qualified").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type RewardAccount = typeof rewardAccounts.$inferSelect;
export type InsertRewardAccount = typeof rewardAccounts.$inferInsert;

// Immutable ledger of every coin/diamond movement. UNIQUE(user, kind, ref)
// is the idempotency wall: refId is the date for check-ins,
// "<missionKey>:<date>" for missions, the invitee's user id for referral
// bonuses, "milestone:<n>" for milestone bonuses, and a UUID for
// purchases/gifts/cashouts.
export const rewardTransactions = pgTable("reward_transactions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  kind: text("kind").notNull(), // coin_purchase | checkin | mission | referral_invitee | referral_qualified | referral_milestone | gift_sent | gift_received | cashout
  coinsDelta: integer("coins_delta").default(0).notNull(),
  diamondsDelta: integer("diamonds_delta").default(0).notNull(),
  refId: text("ref_id").notNull(),
  meta: text("meta"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  unique("reward_tx_user_kind_ref_unique").on(table.userId, table.kind, table.refId),
  index("reward_tx_user_created_idx").on(table.userId, table.createdAt),
]);

export type RewardTransaction = typeof rewardTransactions.$inferSelect;
export type InsertRewardTransaction = typeof rewardTransactions.$inferInsert;

export const giftsSent = pgTable("gifts_sent", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  senderId: varchar("sender_id").references(() => users.id).notNull(),
  recipientId: varchar("recipient_id").references(() => users.id).notNull(),
  giftKey: text("gift_key").notNull(),
  coins: integer("coins").notNull(),
  diamonds: integer("diamonds").notNull(),
  context: text("context").notNull(), // post | ride
  postId: varchar("post_id").references(() => ridePosts.id),
  rideId: varchar("ride_id").references(() => rides.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("gifts_sent_recipient_idx").on(table.recipientId, table.createdAt),
  index("gifts_sent_post_idx").on(table.postId),
]);

export type GiftSent = typeof giftsSent.$inferSelect;
export type InsertGiftSent = typeof giftsSent.$inferInsert;

// ---------------------------------------------------------------------------
// Social Match Agent — self-learning people-to-people matching.
// match_signals logs every suggestion impression (with the feature snapshot
// that produced it) and every explicit dismissal. Positive outcomes are NOT
// stored here — they are derived at learning time by joining user_follows,
// so the ground truth is always the real social graph.
// ---------------------------------------------------------------------------

export const matchSignals = pgTable("match_signals", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  candidateId: varchar("candidate_id").references(() => users.id).notNull(),
  kind: text("kind").notNull(), // impression | dismiss
  features: jsonb("features"), // feature vector snapshot at impression time
  weightsVersion: integer("weights_version"),
  // Set once a learning cycle has consumed this impression's final outcome —
  // guarantees each outcome teaches the weights exactly once.
  processedAt: timestamp("processed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("match_signals_user_created_idx").on(table.userId, table.createdAt),
  index("match_signals_kind_created_idx").on(table.kind, table.createdAt),
  index("match_signals_pair_idx").on(table.userId, table.candidateId),
]);

export type MatchSignal = typeof matchSignals.$inferSelect;
export type InsertMatchSignal = typeof matchSignals.$inferInsert;

// Versioned weight vectors — one row per completed learning cycle that
// actually changed the weights. The newest row is the live "brain".
export const matchWeights = pgTable("match_weights", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  version: integer("version").notNull().unique(),
  weights: jsonb("weights").notNull(), // { featureKey: number }
  metrics: jsonb("metrics"), // deterministic cycle stats (samples, follow rate, per-feature deltas)
  insight: text("insight"), // Claude-written plain-language note about what changed
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type MatchWeightsRow = typeof matchWeights.$inferSelect;
export type InsertMatchWeightsRow = typeof matchWeights.$inferInsert;

// ---------------------------------------------------------------------------
// Claude Execution Agent — per-user learned profile.
// The agent reads this at session start (system prompt) and writes it via the
// remember_preference tool to persist habits across conversations.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Claude Execution Agent — session log for tool-call-based learning.
// ---------------------------------------------------------------------------

export const agentSessions = pgTable("agent_sessions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  messageText: text("message_text"),
  replyText: text("reply_text"),
  toolCallLog: jsonb("tool_call_log").default([]).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type AgentSession = typeof agentSessions.$inferSelect;
export type InsertAgentSession = typeof agentSessions.$inferInsert;

export const agentUserProfile = pgTable("agent_user_profile", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull().unique(),
  preferences: jsonb("preferences").default({}).notNull(),
  notes: text("notes"),
  sessionCount: integer("session_count").default(0).notNull(),
  lastInteractionAt: timestamp("last_interaction_at"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type AgentUserProfile = typeof agentUserProfile.$inferSelect;
export type InsertAgentUserProfile = typeof agentUserProfile.$inferInsert;

// ---------------------------------------------------------------------------
// HRS Payment Intents — tracks pending coin top-ups paid with HRS tokens
// ---------------------------------------------------------------------------

export const hrsPaymentIntents = pgTable("hrs_payment_intents", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  packId: varchar("pack_id").notNull(),
  hrsAmount: decimal("hrs_amount", { precision: 18, scale: 6 }).notNull(),
  coins: integer("coins").notNull(),
  platformAddress: varchar("platform_address").notNull(),
  userEthAddress: varchar("user_eth_address").notNull(),
  status: text("status").default("pending").notNull(),
  txHash: varchar("tx_hash"),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("hrs_intents_user_idx").on(table.userId, table.createdAt),
  index("hrs_intents_tx_idx").on(table.txHash),
]);

export type HrsPaymentIntent = typeof hrsPaymentIntents.$inferSelect;
export type InsertHrsPaymentIntent = typeof hrsPaymentIntents.$inferInsert;

// ---------------------------------------------------------------------------
// Go Live Requests — riders ask a driver to start a public stream
// ---------------------------------------------------------------------------

export const goLiveRequestStatusEnum = pgEnum("go_live_request_status", [
  "pending", "accepted", "declined", "cancelled", "expired",
]);

export const goLiveRequests = pgTable("go_live_requests", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  riderId: varchar("rider_id").references(() => users.id).notNull(),
  driverUserId: varchar("driver_user_id").references(() => users.id).notNull(),
  rideId: varchar("ride_id").references(() => rides.id),
  postId: varchar("post_id").references(() => ridePosts.id),
  status: goLiveRequestStatusEnum("status").default("pending").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  expiresAt: timestamp("expires_at").notNull(),
}, (table) => [
  index("go_live_requests_driver_idx").on(table.driverUserId, table.status),
  index("go_live_requests_rider_idx").on(table.riderId, table.createdAt),
]);

export type GoLiveRequest = typeof goLiveRequests.$inferSelect;
export type InsertGoLiveRequest = typeof goLiveRequests.$inferInsert;

// ---------------------------------------------------------------------------
// Notifications — unified in-app inbox + delivery record for external channels
// ---------------------------------------------------------------------------

export const notifications = pgTable("notifications", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  kind: text("kind").notNull(), // autopilot_position, autopilot_onboarding, autopilot_reengage, ride_update, autopilot_report, system
  title: text("title").notNull(),
  body: text("body").notNull(),
  data: jsonb("data"),
  urgency: text("urgency").default("normal").notNull(), // low | normal | high
  channels: jsonb("channels"), // delivery record per channel: sent | skipped:<reason> | failed
  dedupeKey: text("dedupe_key"),
  readAt: timestamp("read_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("notifications_user_idx").on(table.userId, table.createdAt),
  index("notifications_user_unread_idx").on(table.userId, table.readAt),
  index("notifications_dedupe_idx").on(table.userId, table.dedupeKey, table.createdAt),
]);

export type Notification = typeof notifications.$inferSelect;
export type InsertNotification = typeof notifications.$inferInsert;

export const notificationPrefs = pgTable("notification_prefs", {
  userId: varchar("user_id").references(() => users.id).primaryKey(),
  muteAll: boolean("mute_all").default(false).notNull(),
  telegramEnabled: boolean("telegram_enabled").default(true).notNull(),
  smsEnabled: boolean("sms_enabled").default(true).notNull(),
  emailEnabled: boolean("email_enabled").default(true).notNull(),
  quietHoursStart: integer("quiet_hours_start").default(22).notNull(), // local hour 0-23
  quietHoursEnd: integer("quiet_hours_end").default(8).notNull(),
  timezoneOffsetMinutes: integer("timezone_offset_minutes"), // client-reported; falls back to region default
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type NotificationPrefs = typeof notificationPrefs.$inferSelect;
export type InsertNotificationPrefs = typeof notificationPrefs.$inferInsert;

// ---------------------------------------------------------------------------
// Autopilot — autonomous operator agent: bounded actions + outcome learning
// ---------------------------------------------------------------------------

export const autopilotActions = pgTable("autopilot_actions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  play: text("play").notNull(), // idle_driver_position, driver_onboarding_nudge, quiet_rider_reengage, rider_pending_reassure, daily_report
  targetUserId: varchar("target_user_id").references(() => users.id),
  publicSummary: text("public_summary").notNull(), // sanitized for the public feed — never PII
  detail: jsonb("detail"),
  notificationId: varchar("notification_id"),
  outcome: text("outcome"), // null = pending, then hit | miss | n/a
  outcomeAt: timestamp("outcome_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("autopilot_actions_play_idx").on(table.play, table.createdAt),
  index("autopilot_actions_target_idx").on(table.targetUserId, table.play, table.createdAt),
  index("autopilot_actions_outcome_idx").on(table.outcome, table.createdAt),
]);

export type AutopilotAction = typeof autopilotActions.$inferSelect;
export type InsertAutopilotAction = typeof autopilotActions.$inferInsert;

export const autopilotPlayStats = pgTable("autopilot_play_stats", {
  play: text("play").primaryKey(),
  attempts: integer("attempts").default(0).notNull(),
  hits: integer("hits").default(0).notNull(),
  misses: integer("misses").default(0).notNull(),
  enabled: boolean("enabled").default(true).notNull(),
  lastRunAt: timestamp("last_run_at"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type AutopilotPlayStats = typeof autopilotPlayStats.$inferSelect;

// ---------------------------------------------------------------------------
// Travony TV — one always-on public channel (/tv). A deterministic director
// cycles the best live Agora stream into the featured slot; viewers earn
// small ride credits for signed-in watch time; sponsors get TV reach metrics.
// ---------------------------------------------------------------------------

// Featured-slot history: exactly one open row (endedAt IS NULL) at a time is
// the currently featured stream. Closed rows feed the weekly leaderboard.
export const tvFeatureEvents = pgTable("tv_feature_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  postId: varchar("post_id").references(() => ridePosts.id, { onDelete: "cascade" }).notNull(),
  hostUserId: varchar("host_user_id").references(() => users.id).notNull(),
  driverId: varchar("driver_id").references(() => drivers.id),
  // Deterministic director score at selection time (integer points).
  score: integer("score").default(0).notNull(),
  // Viewer count snapshot at selection; peak while featured.
  viewerCount: integer("viewer_count").default(0).notNull(),
  peakViewers: integer("peak_viewers").default(0).notNull(),
  startedAt: timestamp("started_at").defaultNow().notNull(),
  endedAt: timestamp("ended_at"),
}, (table) => [
  index("tv_feature_events_open_idx").on(table.endedAt, table.startedAt),
  index("tv_feature_events_post_idx").on(table.postId, table.startedAt),
  index("tv_feature_events_host_idx").on(table.hostUserId, table.startedAt),
]);

export type TvFeatureEvent = typeof tvFeatureEvents.$inferSelect;
export type InsertTvFeatureEvent = typeof tvFeatureEvents.$inferInsert;

// Watch-to-earn balance per user. TV credit is NON-withdrawable: it is only
// ever redeemed into ride credit (wallet top-up) at ride completion.
export const tvWatchBalances = pgTable("tv_watch_balances", {
  userId: varchar("user_id").references(() => users.id).primaryKey(),
  balance: decimal("balance", { precision: 12, scale: 2 }).default("0.00").notNull(),
  earnedTotal: decimal("earned_total", { precision: 12, scale: 2 }).default("0.00").notNull(),
  redeemedTotal: decimal("redeemed_total", { precision: 12, scale: 2 }).default("0.00").notNull(),
  // Daily cap accounting (UTC date string YYYY-MM-DD).
  earnedToday: decimal("earned_today", { precision: 12, scale: 2 }).default("0.00").notNull(),
  earnedTodayDate: text("earned_today_date"),
  lastHeartbeatAt: timestamp("last_heartbeat_at"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type TvWatchBalance = typeof tvWatchBalances.$inferSelect;

export const tvWatchLedger = pgTable("tv_watch_ledger", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  kind: text("kind").notNull(), // earn | redeem
  amount: decimal("amount", { precision: 12, scale: 2 }).notNull(),
  postId: varchar("post_id").references(() => ridePosts.id, { onDelete: "set null" }),
  rideId: varchar("ride_id").references(() => rides.id),
  note: text("note"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("tv_watch_ledger_user_idx").on(table.userId, table.createdAt),
]);

export type TvWatchLedgerEntry = typeof tvWatchLedger.$inferSelect;

// ============ City Brain demand forecast ============
// Zone x hour-of-week rollup of real ride history. Refreshed on a schedule by
// the demand forecast engine; the forecast is deterministic math over these
// counts (the LLM only ever writes the human explanation sentence).
export const zoneDemandHistory = pgTable("zone_demand_history", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  zoneId: varchar("zone_id").notNull(),
  // 0-167: dayOfWeek * 24 + hourOfDay (UTC — consistent per zone, since a zone
  // sits at a fixed longitude its UTC hour maps to a fixed local hour).
  hourOfWeek: integer("hour_of_week").notNull(),
  rideCount: integer("ride_count").notNull().default(0),
  // How many weeks the lookback window actually covered when this row was
  // built (young projects have < 8 weeks of data; used for honest confidence).
  weeksSpan: integer("weeks_span").notNull().default(1),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  unique("zone_demand_hist_zone_hour_uq").on(table.zoneId, table.hourOfWeek),
]);

export type ZoneDemandHistoryRow = typeof zoneDemandHistory.$inferSelect;

// Every forecast-backed "go here next" card served to a driver, so we can
// later check whether a ride actually materialized in that zone within the
// window (simple hit-rate metric). Deduped per driver+zone+hour window.
export const forecastRecommendations = pgTable("forecast_recommendations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  zoneId: varchar("zone_id").notNull(),
  // ISO hour bucket (e.g. 2026-08-17T09) used only for dedupe.
  windowKey: varchar("window_key").notNull(),
  kind: text("kind").notNull(), // hub | hotspot | forecast | zone
  lat: decimal("lat", { precision: 10, scale: 8 }).notNull(),
  lng: decimal("lng", { precision: 11, scale: 8 }).notNull(),
  score: decimal("score", { precision: 8, scale: 3 }).notNull(),
  confidence: decimal("confidence", { precision: 4, scale: 3 }).notNull(),
  reason: text("reason"),
  windowStart: timestamp("window_start").notNull(),
  windowEnd: timestamp("window_end").notNull(),
  // Outcome: set exactly once by the atomic checker after windowEnd.
  materialized: boolean("materialized"),
  materializedRides: integer("materialized_rides"),
  checkedAt: timestamp("checked_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  unique("forecast_rec_dedupe_uq").on(table.driverId, table.zoneId, table.windowKey),
  index("forecast_rec_unchecked_idx").on(table.checkedAt, table.windowEnd),
]);

export type ForecastRecommendationRow = typeof forecastRecommendations.$inferSelect;

// ---------------------------------------------------------------------------
// AI safety layer — every streamed ride gets a post-ride safety report.
// Events are the deterministic raw signals (harsh speed changes, stream drops
// while moving, control lockouts, participant bookmarks). No raw video, no
// exact coordinates — stream offsets + coarse labels only.
// ---------------------------------------------------------------------------
export const rideSafetyEvents = pgTable("ride_safety_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  rideId: varchar("ride_id").references(() => rides.id).notNull(),
  // The live stream this event happened during (nullable: bookmarks can land
  // on rides whose stream hasn't started yet).
  postId: varchar("post_id").references(() => ridePosts.id),
  // harsh_brake | harsh_accel | stream_drop_moving | control_lockout | bookmark
  kind: text("kind").notNull(),
  // flag (counts toward "flagged" status) | notice (bookmark) | info (context)
  severity: text("severity").notNull().default("info"),
  // Seconds into the linked stream — lets fleet owners jump to the moment.
  streamOffsetSec: integer("stream_offset_sec"),
  speedKmh: decimal("speed_kmh", { precision: 6, scale: 2 }),
  deltaKmh: decimal("delta_kmh", { precision: 6, scale: 2 }),
  // Who pinned it (bookmarks only).
  createdBy: varchar("created_by").references(() => users.id),
  note: text("note"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [index("ride_safety_events_ride_idx").on(t.rideId)]);

export type RideSafetyEvent = typeof rideSafetyEvents.$inferSelect;

export const rideSafetyReports = pgTable("ride_safety_reports", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  rideId: varchar("ride_id").references(() => rides.id).notNull().unique(),
  status: text("status").notNull(), // calm | flagged
  flagCount: integer("flag_count").notNull().default(0),
  bookmarkCount: integer("bookmark_count").notNull().default(0),
  // Deterministic facts the summary was written from (counts only).
  facts: jsonb("facts").notNull(),
  summary: text("summary").notNull(),
  summarySource: text("summary_source").notNull().default("template"), // ai | template
  generatedAt: timestamp("generated_at").defaultNow().notNull(),
});

export type RideSafetyReport = typeof rideSafetyReports.$inferSelect;

// ---------------------------------------------------------------------------
// Driver leads — outreach pool for the AI recruitment play. Each row is a
// phone number to recruit as a driver; the autopilot contacts them and tracks
// the conversion funnel.  status flow: pending → contacted → joined | opted_out
// ---------------------------------------------------------------------------

export const driverLeads = pgTable("driver_leads", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  phone: text("phone").notNull(),
  name: text("name"),
  // Where the lead came from: manual admin upload, csv bulk, or referral link.
  source: text("source").notNull().default("manual"),
  status: text("status").notNull().default("pending"), // pending | contacted | joined | opted_out
  // Populated when the lead registers and their phone matches.
  joinedUserId: varchar("joined_user_id").references(() => users.id),
  outreachCount: integer("outreach_count").notNull().default(0),
  lastOutreachAt: timestamp("last_outreach_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  unique("driver_leads_phone_unique").on(t.phone),
  index("driver_leads_status_idx").on(t.status),
]);

export type DriverLead = typeof driverLeads.$inferSelect;
export type InsertDriverLead = typeof driverLeads.$inferInsert;


// ---------------------------------------------------------------------------
// Funnel events — viewer/driver/rider live-loop telemetry (append-only).
// ---------------------------------------------------------------------------
export const funnelEvents = pgTable("funnel_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id),
  anonymousId: text("anonymous_id"),
  role: text("role").notNull(), // viewer | driver | rider
  streamId: varchar("stream_id"),
  eventName: text("event_name").notNull(),
  metadata: jsonb("metadata").default(sql`'{}'::jsonb`).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  nameTimeIdx: index("funnel_events_name_time_idx").on(t.eventName, t.createdAt),
  streamIdx: index("funnel_events_stream_idx").on(t.streamId),
}));


// ---------------------------------------------------------------------------
// Settlement engine + post-quantum ledger
// ---------------------------------------------------------------------------

// One row per settled ride. UNIQUE(ride_id) and UNIQUE(idempotency_key) are the
// atomic claim that makes a duplicate or concurrent completion a no-op. Money
// is stored as integer minor units (1/100 of the ride currency, the same
// precision the rides table stores) so the split always sums exactly.
export const rideSettlements = pgTable("ride_settlements", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  rideId: varchar("ride_id").references(() => rides.id).notNull().unique(),
  idempotencyKey: varchar("idempotency_key", { length: 160 }).notNull().unique(),
  channel: varchar("channel", { length: 16 }).notNull(), // direct | partner
  partnerKeyId: varchar("partner_key_id"),
  currency: varchar("currency", { length: 8 }).notNull(),
  paymentMethod: varchar("payment_method", { length: 16 }).notNull(),
  grossMinor: integer("gross_minor").notNull(),
  driverMinor: integer("driver_minor").notNull(),
  partnerMinor: integer("partner_minor").notNull().default(0),
  platformMinor: integer("platform_minor").notNull(),
  feeBps: integer("fee_bps").notNull(),
  partnerBps: integer("partner_bps").notNull().default(0),
  rebateMinor: integer("rebate_minor").notNull().default(0),
  foundingTopupMinor: integer("founding_topup_minor").notNull().default(0),
  ledgerEntryId: varchar("ledger_entry_id"),
  settledAt: timestamp("settled_at").defaultNow().notNull(),
}, (t) => [
  index("ride_settlements_partner_idx").on(t.partnerKeyId, t.settledAt),
]);

export type RideSettlement = typeof rideSettlements.$inferSelect;

// Marks when the settlement engine took over, so the reconciler never touches
// rides that the legacy inline settlement already handled.
export const settlementConfig = pgTable("settlement_config", {
  key: varchar("key").primaryKey(),
  value: text("value").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Versioned ML-DSA-65 public keys. Historical keys are never deleted, so a
// receipt signed years ago stays verifiable after rotation.
export const pqcKeys = pgTable("pqc_keys", {
  keyId: varchar("key_id", { length: 64 }).primaryKey(),
  algorithm: varchar("algorithm", { length: 24 }).notNull().default("ML-DSA-65"),
  publicKey: text("public_key").notNull(), // base64
  status: varchar("status", { length: 12 }).notNull().default("active"), // active | retired
  createdAt: timestamp("created_at").defaultNow().notNull(),
  retiredAt: timestamp("retired_at"),
});

export type PqcKey = typeof pqcKeys.$inferSelect;

// Append-only hash-chained ledger. hash = SHA3-256(canonical payload JSON);
// signature = ML-DSA-65 over the raw digest; edSignature = legacy Ed25519
// signature over the same canonical JSON (transition period).
export const ledgerEntries = pgTable("ledger_entries", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  seq: integer("seq").notNull().unique(),
  rideId: varchar("ride_id").references(() => rides.id).notNull().unique(),
  idempotencyKey: varchar("idempotency_key", { length: 160 }).notNull().unique(),
  payload: jsonb("payload").notNull(),
  canonical: text("canonical").notNull(),
  hash: varchar("hash", { length: 64 }).notNull().unique(),
  prevHash: varchar("prev_hash", { length: 64 }).notNull(),
  signingKeyId: varchar("signing_key_id", { length: 64 }).notNull().references(() => pqcKeys.keyId),
  signature: text("signature").notNull(), // base64 ML-DSA-65
  edSignature: text("ed_signature").notNull(), // base64 Ed25519
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type LedgerEntryRow = typeof ledgerEntries.$inferSelect;

// Public timestamps of the ledger head, written to BNB Smart Chain as transaction
// data. A row is claimed (unique per chain + head seq) BEFORE anything is sent,
// so two servers can never anchor the same head twice.
export const ledgerAnchors = pgTable("ledger_anchors", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  chain: varchar("chain", { length: 32 }).notNull(), // bsc | bsc-testnet
  toSeq: integer("to_seq").notNull(),
  headHash: varchar("head_hash", { length: 64 }).notNull(),
  txHash: varchar("tx_hash", { length: 66 }),
  blockNumber: integer("block_number"),
  status: varchar("status", { length: 16 }).notNull().default("pending"), // pending | confirmed
  createdAt: timestamp("created_at").defaultNow().notNull(),
  confirmedAt: timestamp("confirmed_at"),
}, (t) => ({ uniq: uniqueIndex("ledger_anchors_chain_seq").on(t.chain, t.toSeq) }));


// ---------------------------------------------------------------------------
// Corridors: published fixed-fare routes between two endpoints
// ---------------------------------------------------------------------------
export const corridors = pgTable("corridors", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  hubType: text("hub_type").notNull().default("other"), // airport | university | mosque | station | other
  endpointAName: text("endpoint_a_name").notNull(),
  endpointALat: decimal("endpoint_a_lat", { precision: 10, scale: 8 }).notNull(),
  endpointALng: decimal("endpoint_a_lng", { precision: 11, scale: 8 }).notNull(),
  endpointBName: text("endpoint_b_name").notNull(),
  endpointBLat: decimal("endpoint_b_lat", { precision: 10, scale: 8 }).notNull(),
  endpointBLng: decimal("endpoint_b_lng", { precision: 11, scale: 8 }).notNull(),
  fixedFare: decimal("fixed_fare", { precision: 10, scale: 2 }).notNull(),
  currency: text("currency").notNull().default("AED"),
  regionCode: text("region_code").notNull().default("AE"),
  activeFrom: timestamp("active_from"),
  activeUntil: timestamp("active_until"),
  // Optional daily window in minutes after local midnight (UTC offset below).
  dailyStartMin: integer("daily_start_min"),
  dailyEndMin: integer("daily_end_min"),
  tzOffsetMinutes: integer("tz_offset_minutes").notNull().default(0),
  foundingDriverGuarantee: boolean("founding_driver_guarantee").notNull().default(false),
  status: text("status").notNull().default("active"), // active | paused
  createdBy: varchar("created_by").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
export type Corridor = typeof corridors.$inferSelect;

// A forming/closed set of 2-3 riders booked on the same corridor + direction.
export const corridorGroups = pgTable("corridor_groups", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  corridorId: varchar("corridor_id").references(() => corridors.id).notNull(),
  direction: text("direction").notNull(), // ab | ba
  status: text("status").notNull().default("forming"), // forming | closed
  anchorPickupLat: decimal("anchor_pickup_lat", { precision: 10, scale: 8 }).notNull(),
  anchorPickupLng: decimal("anchor_pickup_lng", { precision: 11, scale: 8 }).notNull(),
  anchorDropoffLat: decimal("anchor_dropoff_lat", { precision: 10, scale: 8 }).notNull(),
  anchorDropoffLng: decimal("anchor_dropoff_lng", { precision: 11, scale: 8 }).notNull(),
  detourSeconds: integer("detour_seconds").notNull().default(0),
  windowStartedAt: timestamp("window_started_at").defaultNow().notNull(),
  closedAt: timestamp("closed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  index("corridor_groups_open_idx").on(t.corridorId, t.direction, t.status),
]);
export type CorridorGroup = typeof corridorGroups.$inferSelect;

// Visible platform budget line. Every Founding Driver Guarantee top-up is one
// row here (unique per ride) and also appears in platform_ledger as an
// operational expense, so the spend is never silent.
export const corridorBudgetEntries = pgTable("corridor_budget_entries", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  rideId: varchar("ride_id").references(() => rides.id).notNull().unique(),
  corridorId: varchar("corridor_id").notNull(),
  kind: text("kind").notNull().default("founding_topup"),
  amountMinor: integer("amount_minor").notNull(),
  currency: text("currency").notNull(),
  note: text("note"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
export type CorridorBudgetEntry = typeof corridorBudgetEntries.$inferSelect;

// Ed25519 public keys registered by T Driver devices for signing trip checkpoints.
export const driverDeviceKeys = pgTable("driver_device_keys", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  publicKeyHex: varchar("public_key_hex", { length: 64 }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  unique("driver_device_keys_driver_key_uq").on(t.driverId, t.publicKeyHex),
]);

// Device-signed GPS checkpoints, queued on the phone and uploaded when online.
export const rideCheckpoints = pgTable("ride_checkpoints", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  rideId: varchar("ride_id").references(() => rides.id).notNull(),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  seq: integer("seq").notNull(),
  kind: text("kind").notNull(), // start | point | end
  lat: decimal("lat", { precision: 10, scale: 6 }).notNull(),
  lng: decimal("lng", { precision: 11, scale: 6 }).notNull(),
  deviceTs: timestamp("device_ts").notNull(),
  signatureHex: text("signature_hex").notNull(),
  publicKeyHex: varchar("public_key_hex", { length: 64 }).notNull(),
  verified: boolean("verified").notNull().default(false),
  receivedAt: timestamp("received_at").defaultNow().notNull(),
}, (t) => [
  unique("ride_checkpoints_ride_seq_uq").on(t.rideId, t.seq),
]);
export type RideCheckpoint = typeof rideCheckpoints.$inferSelect;

// ---------------------------------------------------------------------------
// Partner portal, commission payouts, prepaid voucher pools, organisation hubs
// ---------------------------------------------------------------------------

// One row per builder who signed up at /partners. The Stripe Connect account is
// where commission payouts go; until it is enabled, commission only accrues.
export const partnerAccounts = pgTable("partner_accounts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull().unique(),
  displayName: text("display_name").notNull(),
  contactEmail: text("contact_email"),
  stripeConnectAccountId: text("stripe_connect_account_id"),
  connectStatus: varchar("connect_status", { length: 16 }).notNull().default("none"), // none | pending | enabled
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
export type PartnerAccount = typeof partnerAccounts.$inferSelect;

// Commission payouts. A row is written BEFORE the transfer so the amount is
// held out of the balance; a failed transfer flips it to "failed" (released).
export const partnerPayouts = pgTable("partner_payouts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  currency: varchar("currency", { length: 8 }).notNull(),
  amountMinor: integer("amount_minor").notNull(),
  status: varchar("status", { length: 16 }).notNull().default("requested"), // requested | paid | failed
  stripeTransferId: text("stripe_transfer_id"),
  failureReason: text("failure_reason"),
  idempotencyKey: varchar("idempotency_key", { length: 160 }).notNull().unique(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [index("partner_payouts_user_idx").on(t.userId, t.currency)]);
export type PartnerPayout = typeof partnerPayouts.$inferSelect;

// Prepaid sponsor pool. Money in = fundings; money out = discounts on rides that
// actually completed plus a 5% service fee on each. It earns nothing while it
// sits (zero-speculation rule). available = funded - reserved - spent.
export const voucherPools = pgTable("voucher_pools", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  sponsorUserId: varchar("sponsor_user_id").references(() => users.id).notNull(),
  name: text("name").notNull(),
  currency: varchar("currency", { length: 8 }).notNull(),
  corridorId: varchar("corridor_id"),
  hubId: varchar("hub_id"),
  discountMinor: integer("discount_minor").notNull(), // flat discount per completed ride
  fundedMinor: integer("funded_minor").notNull().default(0),
  reservedMinor: integer("reserved_minor").notNull().default(0),
  spentMinor: integer("spent_minor").notNull().default(0),
  status: varchar("status", { length: 12 }).notNull().default("active"), // active | paused
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [index("voucher_pools_scope_idx").on(t.corridorId, t.hubId)]);
export type VoucherPool = typeof voucherPools.$inferSelect;

export const voucherFundings = pgTable("voucher_fundings", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  poolId: varchar("pool_id").references(() => voucherPools.id).notNull(),
  amountMinor: integer("amount_minor").notNull(),
  reference: varchar("reference", { length: 160 }).notNull().unique(), // payment / bank reference — idempotency
  source: varchar("source", { length: 16 }).notNull(), // stripe | admin
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const voucherRedemptions = pgTable("voucher_redemptions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  poolId: varchar("pool_id").references(() => voucherPools.id).notNull(),
  rideId: varchar("ride_id").notNull().unique(), // one voucher per ride, ever
  discountMinor: integer("discount_minor").notNull(),
  feeMinor: integer("fee_minor").notNull(),
  status: varchar("status", { length: 12 }).notNull().default("reserved"), // reserved | settled | released
  settledDiscountMinor: integer("settled_discount_minor"),
  settledFeeMinor: integer("settled_fee_minor"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [index("voucher_redemptions_pool_idx").on(t.poolId, t.status)]);
export type VoucherRedemption = typeof voucherRedemptions.$inferSelect;

// Organisation hubs: noderoad.net/hub/<slug>. Separate from the OpenClaw hubs.
export const partnerHubs = pgTable("partner_hubs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  ownerUserId: varchar("owner_user_id").references(() => users.id).notNull(),
  slug: varchar("slug", { length: 48 }).notNull().unique(),
  name: text("name").notNull(),
  address: text("address").notNull(),
  lat: decimal("lat", { precision: 10, scale: 8 }).notNull(),
  lng: decimal("lng", { precision: 11, scale: 8 }).notNull(),
  subsidyPoolId: varchar("subsidy_pool_id"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
export type PartnerHub = typeof partnerHubs.$inferSelect;

export const partnerHubRides = pgTable("partner_hub_rides", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  hubId: varchar("hub_id").references(() => partnerHubs.id).notNull(),
  rideId: varchar("ride_id").notNull().unique(),
  guestUserId: varchar("guest_user_id").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [index("partner_hub_rides_hub_idx").on(t.hubId, t.createdAt)]);

// Dedicated-driver service contracts: a customer pays a flat, fixed fee
// (admin-logged, agreed outside the app) for a driver to complete a defined
// block of real rides for real riders. No money ever flows back to the
// customer and no return/share of fare is promised — it is a plain service
// purchase (like hiring a contracted driver), kept formally logged with a
// public, read-only status page so the customer can verify progress.
export const driverContractStatusEnum = pgEnum("driver_contract_status", ["active", "completed", "cancelled"]);

export const driverContracts = pgTable("driver_contracts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").references(() => drivers.id).notNull(),
  createdByAdminId: varchar("created_by_admin_id").references(() => users.id).notNull(),
  customerName: text("customer_name").notNull(),
  customerPhone: text("customer_phone"),
  totalRides: integer("total_rides").notNull(),
  completedRides: integer("completed_rides").notNull().default(0),
  flatFeeAmount: decimal("flat_fee_amount", { precision: 12, scale: 2 }).notNull(),
  currency: text("currency").notNull().default("AED"),
  status: driverContractStatusEnum("status").notNull().default("active"),
  publicToken: varchar("public_token", { length: 40 }).notNull().unique(),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  completedAt: timestamp("completed_at"),
  cancelledAt: timestamp("cancelled_at"),
});
export type DriverContract = typeof driverContracts.$inferSelect;

export const driverContractRides = pgTable("driver_contract_rides", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  contractId: varchar("contract_id").references(() => driverContracts.id).notNull(),
  rideId: varchar("ride_id").references(() => rides.id).notNull().unique(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [index("driver_contract_rides_contract_idx").on(t.contractId)]);
export type DriverContractRide = typeof driverContractRides.$inferSelect;

// Idempotent record of a scheduled arrival created through the agent gateway.
// attribution lets the arrivals engine credit the partner when it dispatches.
export const agentArrivalMoments = pgTable("agent_arrival_moments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  keyId: varchar("key_id").references(() => apiKeys.id).notNull(),
  ownerId: varchar("owner_id").notNull(),
  agentId: text("agent_id").notNull().default("unknown"),
  idempotencyKey: varchar("idempotency_key", { length: 128 }).notNull(),
  arrivalId: varchar("arrival_id").notNull(),
  riderUserId: varchar("rider_user_id").notNull(),
  estSpendUsd: decimal("est_spend_usd", { precision: 12, scale: 2 }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  unique("agent_arrival_moments_key_idem_uq").on(t.keyId, t.idempotencyKey),
  index("agent_arrival_moments_arrival_idx").on(t.arrivalId),
]);


// ---------------------------------------------------------------------------
// HRS in-app economy. Balances are whole micro-HRS (1 HRS = 1,000,000) so no
// floating point ever touches token amounts. Every balance move is a ledger
// row; UNIQUE(user, kind, ref) is the idempotency wall for rewards.
// ---------------------------------------------------------------------------
export const hrsAccounts = pgTable("hrs_accounts", {
  userId: varchar("user_id").primaryKey().references(() => users.id),
  balanceMicro: bigint("balance_micro", { mode: "number" }).default(0).notNull(),
  lifetimeEarnedMicro: bigint("lifetime_earned_micro", { mode: "number" }).default(0).notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const hrsLedger = pgTable("hrs_ledger", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  // live_earn | ride_reward_rider | ride_reward_driver | withdraw | withdraw_refund
  kind: text("kind").notNull(),
  amountMicro: bigint("amount_micro", { mode: "number" }).notNull(),
  refId: text("ref_id").notNull(),
  meta: text("meta"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  unique("hrs_ledger_user_kind_ref_unique").on(table.userId, table.kind, table.refId),
  index("hrs_ledger_user_created_idx").on(table.userId, table.createdAt),
  index("hrs_ledger_kind_created_idx").on(table.kind, table.createdAt),
]);

export const hrsDepositIntents = pgTable("hrs_deposit_intents", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  // Exact amount the rider must send. The random last digits make it unique
  // among open intents, so nobody can claim someone else's transfer.
  amountMicro: bigint("amount_micro", { mode: "number" }).notNull(),
  rateAedPerHrs: decimal("rate_aed_per_hrs", { precision: 18, scale: 8 }).notNull(),
  creditAed: decimal("credit_aed", { precision: 12, scale: 2 }).notNull(),
  status: text("status").default("pending").notNull(), // pending | credited | expired
  txHash: varchar("tx_hash"),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  creditedAt: timestamp("credited_at"),
}, (table) => [
  uniqueIndex("hrs_deposit_tx_unique").on(table.txHash),
  uniqueIndex("hrs_deposit_open_amount_unique").on(table.amountMicro).where(sql`status = 'pending'`),
  index("hrs_deposit_user_idx").on(table.userId, table.createdAt),
]);

export const hrsWithdrawals = pgTable("hrs_withdrawals", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  address: varchar("address").notNull(),
  amountMicro: bigint("amount_micro", { mode: "number" }).notNull(),
  status: text("status").default("pending").notNull(), // pending | sent | failed
  txHash: varchar("tx_hash"),
  error: text("error"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("hrs_withdraw_one_open").on(table.userId).where(sql`status = 'pending'`),
  index("hrs_withdraw_user_idx").on(table.userId, table.createdAt),
]);

export const hrsSettings = pgTable("hrs_settings", {
  key: varchar("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// ---------------------------------------------------------------------------
// GMP-1 mobility protocol
// ---------------------------------------------------------------------------

// Stage 1 trip kernel: append-only, hash-chained, signed trip events written
// ALONGSIDE the existing ride status (rides.status is unchanged).
export const tripEvents = pgTable("trip_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tripId: varchar("trip_id").notNull(), // = rides.id
  seq: integer("seq").notNull(), // 1-based per trip
  prevState: varchar("prev_state", { length: 40 }),
  newState: varchar("new_state", { length: 40 }).notNull(),
  prevStateHash: varchar("prev_state_hash", { length: 64 }).notNull(), // hash of the previous event ("0"*64 for the first)
  eventHash: varchar("event_hash", { length: 64 }).notNull(), // sha256 over the canonical event incl. prevStateHash
  timestampUtc: timestamp("timestamp_utc").notNull(),
  actorDid: varchar("actor_did", { length: 160 }).notNull(),
  payload: jsonb("payload").notNull().default(sql`'{}'::jsonb`),
  canonical: text("canonical").notNull(),
  signature: text("signature").notNull(), // base64 Ed25519 over the event hash
}, (t) => [
  uniqueIndex("trip_events_trip_seq").on(t.tripId, t.seq),
  index("trip_events_trip_idx").on(t.tripId),
]);
export type TripEventRow = typeof tripEvents.$inferSelect;

// Rejected transitions are logged here (never written to the chain).
export const tripRejectedTransitions = pgTable("trip_rejected_transitions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tripId: varchar("trip_id").notNull(),
  fromState: varchar("from_state", { length: 40 }),
  toState: varchar("to_state", { length: 40 }).notNull(),
  reason: text("reason").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [index("trip_rejected_trip_idx").on(t.tripId)]);

// Signed compliance results (Stage 1 requires one before MATCHED; Stage 3 fills it for enforced zones).
export const complianceAttestations = pgTable("compliance_attestations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tripId: varchar("trip_id").notNull(),
  driverId: varchar("driver_id"),
  zoneId: varchar("zone_id"),
  adapter: varchar("adapter", { length: 32 }).notNull(), // default | zone
  result: varchar("result", { length: 16 }).notNull(), // pass | fail
  inputs: jsonb("inputs").notNull(),
  reasons: jsonb("reasons").notNull(),
  canonical: text("canonical").notNull(),
  signature: text("signature").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  uniqueIndex("compliance_attest_trip_driver").on(t.tripId, t.driverId),
  index("compliance_attest_trip_idx").on(t.tripId),
]);

// Single-use, 60-second price locks for POST /v1/intent/quote -> /v1/dispatch/book.
export const tripQuotes = pgTable("trip_quotes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  keyId: varchar("key_id").notNull(),
  pickupLat: text("pickup_lat").notNull(),
  pickupLng: text("pickup_lng").notNull(),
  dropoffLat: text("dropoff_lat").notNull(),
  dropoffLng: text("dropoff_lng").notNull(),
  serviceTypeId: varchar("service_type_id", { length: 40 }).notNull(),
  fareMinor: integer("fare_minor").notNull(),
  currency: varchar("currency", { length: 8 }).notNull(),
  split: jsonb("split").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  consumedAt: timestamp("consumed_at"),
  rideId: varchar("ride_id"),
  integratorKeyId: varchar("integrator_key_id"),
  idempotencyKey: varchar("idempotency_key", { length: 128 }),
  signature: text("signature").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [index("trip_quotes_key_idx").on(t.keyId, t.createdAt), index("trip_quotes_ride_idx").on(t.rideId)]);

// Merkle batches over settled ledger entries (every 100 trips or 300 s).
export const merkleBatches = pgTable("merkle_batches", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  batchNo: integer("batch_no").notNull().unique(),
  fromSeq: integer("from_seq").notNull(),
  toSeq: integer("to_seq").notNull(),
  leafCount: integer("leaf_count").notNull(),
  root: varchar("root", { length: 64 }).notNull(),
  prevBatchHash: varchar("prev_batch_hash", { length: 64 }).notNull(),
  batchHash: varchar("batch_hash", { length: 64 }).notNull(), // sha256(prevBatchHash|batchNo|fromSeq|toSeq|root)
  anchorChain: varchar("anchor_chain", { length: 32 }),
  anchorStatus: varchar("anchor_status", { length: 16 }).notNull().default("none"), // none | sending | pending | confirmed | covered
  anchorTxHash: varchar("anchor_tx_hash", { length: 66 }),
  anchorBlock: integer("anchor_block"),
  coveredByBatch: integer("covered_by_batch"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
export const merkleLeaves = pgTable("merkle_leaves", {
  ledgerSeq: integer("ledger_seq").primaryKey(),
  batchNo: integer("batch_no").notNull(),
  leafIndex: integer("leaf_index").notNull(),
  leafHash: varchar("leaf_hash", { length: 64 }).notNull(), // the ledger entry hash
  proof: jsonb("proof").notNull(), // [{ position: "left"|"right", hash }]
}, (t) => [index("merkle_leaves_batch_idx").on(t.batchNo), index("merkle_leaves_hash_idx").on(t.leafHash)]);

// Stage 3: zone rules (H3 cells). Nothing is pre-filled; an admin enters these from the regulator's documents.
export const complianceZones = pgTable("compliance_zones", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  h3Resolution: integer("h3_resolution").notNull().default(7),
  h3Cells: text("h3_cells").array().notNull(),
  permitRequired: boolean("permit_required").notNull().default(false),
  minFarePerKm: decimal("min_fare_per_km", { precision: 10, scale: 2 }),
  maxFarePerKm: decimal("max_fare_per_km", { precision: 10, scale: 2 }),
  minTariffMinor: integer("min_tariff_minor"), // whole-trip fare limits in minor units (fils/cents)
  maxTariffMinor: integer("max_tariff_minor"),
  currency: varchar("currency", { length: 8 }),
  insuranceRequired: boolean("insurance_required").notNull().default(false),
  enforced: boolean("enforced").notNull().default(false),
  sourceNote: text("source_note"), // where the rule came from (regulator document)
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});
export const driverPermits = pgTable("driver_permits", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id").notNull(),
  zoneId: varchar("zone_id"), // null = valid in every zone
  permitHash: varchar("permit_hash", { length: 64 }).notNull(), // sha256 of the permit number; the number itself is never stored
  expiresAt: timestamp("expires_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [index("driver_permits_driver_idx").on(t.driverId)]);
export const insuranceBindings = pgTable("insurance_bindings", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tripId: varchar("trip_id").notNull().unique(),
  status: varchar("status", { length: 16 }).notNull(), // bound | refused | error
  reference: text("reference"),
  response: jsonb("response"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
export const roadClosures = pgTable("road_closures", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  h3Cells: text("h3_cells").array().notNull(),
  h3Resolution: integer("h3_resolution").notNull().default(7),
  startsAt: timestamp("starts_at").notNull(),
  endsAt: timestamp("ends_at").notNull(),
  note: text("note"),
  verifiedBy: varchar("verified_by").notNull(), // admin who entered it
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
// Fare Guardian decisions: one per trip, stores inputs and reasons.
export const fareGuardianDecisions = pgTable("fare_guardian_decisions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tripId: varchar("trip_id").notNull().unique(),
  decision: varchar("decision", { length: 24 }).notNull(), // refund_delta | release_to_driver | manual_review
  refundMinor: integer("refund_minor").notNull().default(0),
  currency: varchar("currency", { length: 8 }),
  inputs: jsonb("inputs").notNull(),
  reasons: jsonb("reasons").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});


// ---------------------------------------------------------------------------
// Seat slicing: riders board vehicles that are already moving (switch `seatSlicing`)
// ---------------------------------------------------------------------------
export const seatNodes = pgTable("seat_nodes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  lat: decimal("lat", { precision: 10, scale: 7 }).notNull(),
  lng: decimal("lng", { precision: 10, scale: 7 }).notNull(),
  h3Cell: varchar("h3_cell", { length: 20 }).notNull(), // resolution 9
  hasScooterDock: boolean("has_scooter_dock").notNull().default(false),
  shadedWaiting: boolean("shaded_waiting").notNull().default(false),
  maxDwellSec: integer("max_dwell_sec").notNull().default(90),
  isSimulated: boolean("is_simulated").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [index("seat_nodes_h3_idx").on(t.h3Cell)]);
export type SeatNode = typeof seatNodes.$inferSelect;

export const seatStreams = pgTable("seat_streams", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  driverId: varchar("driver_id"), // null for simulated vehicles
  vehicleId: varchar("vehicle_id"), // the car that earns the fares (real streams only)
  isSimulated: boolean("is_simulated").notNull().default(false),
  fleetLicenseVerified: boolean("fleet_license_verified").notNull().default(false),
  vehicleType: text("vehicle_type").notNull().default("EV_SEDAN"), // EV_SEDAN | EV_VAN | AUTONOMOUS_POD
  totalSeats: integer("total_seats").notNull().default(4),
  availableSeats: integer("available_seats").notNull().default(4), // physically free right now
  virtualFreeSeats: integer("virtual_free_seats").notNull().default(0), // SEAT_FREED_SOON, not yet empty
  currentLat: decimal("current_lat", { precision: 10, scale: 7 }).notNull(),
  currentLng: decimal("current_lng", { precision: 10, scale: 7 }).notNull(),
  headingDeg: integer("heading_deg").notNull().default(0),
  speedKmh: integer("speed_kmh").notNull().default(40),
  destLat: decimal("dest_lat", { precision: 10, scale: 7 }).notNull(),
  destLng: decimal("dest_lng", { precision: 10, scale: 7 }).notNull(),
  destName: text("dest_name"),
  routeName: text("route_name"),
  routeSource: text("route_source").notNull().default("simulated"), // simulated | osrm | straight_line
  polyline: jsonb("polyline").notNull().$type<Array<[number, number]>>(), // [lat,lng] points
  h3Corridor: jsonb("h3_corridor").notNull().$type<string[]>(), // resolution 8 cells
  genderFilter: text("gender_filter").notNull().default("ANY"), // ANY | WOMEN_ONLY
  maxDetourBudgetSec: integer("max_detour_budget_sec").notNull().default(180),
  detourUsedSec: integer("detour_used_sec").notNull().default(0),
  progressM: integer("progress_m").notNull().default(0), // metres travelled along polyline at progressAt
  progressAt: timestamp("progress_at").defaultNow().notNull(),
  status: text("status").notNull().default("STREAMING"), // STREAMING | FULL | COMPLETED
  startedAt: timestamp("started_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  index("seat_streams_status_idx").on(t.status),
  uniqueIndex("seat_streams_driver_live").on(t.driverId).where(sql`driver_id IS NOT NULL AND status <> 'COMPLETED'`),
]);
export type SeatStream = typeof seatStreams.$inferSelect;

export const seatIntents = pgTable("seat_intents", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  riderId: varchar("rider_id").references(() => users.id).notNull(),
  originLat: decimal("origin_lat", { precision: 10, scale: 7 }).notNull(),
  originLng: decimal("origin_lng", { precision: 10, scale: 7 }).notNull(),
  destLat: decimal("dest_lat", { precision: 10, scale: 7 }).notNull(),
  destLng: decimal("dest_lng", { precision: 10, scale: 7 }).notNull(),
  seatsNeeded: integer("seats_needed").notNull().default(1),
  constraints: jsonb("constraints").notNull(),
  ambientContext: jsonb("ambient_context").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const seatBookings = pgTable("seat_bookings", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  streamId: varchar("stream_id").references(() => seatStreams.id).notNull(),
  riderId: varchar("rider_id").references(() => users.id).notNull(),
  intentId: varchar("intent_id").references(() => seatIntents.id).notNull(),
  seatsCount: integer("seats_count").notNull().default(1),
  leg1: jsonb("leg_1_feeder").notNull(),
  pickupNodeId: varchar("pickup_node_id").references(() => seatNodes.id).notNull(),
  dropoffNodeId: varchar("dropoff_node_id").references(() => seatNodes.id).notNull(),
  pickupAlongM: integer("pickup_along_m").notNull(),
  dropoffAlongM: integer("dropoff_along_m").notNull(),
  estimatedPickupAt: timestamp("estimated_pickup_at").notNull(),
  estimatedDropoffAt: timestamp("estimated_dropoff_at").notNull(),
  riderArriveAt: timestamp("rider_arrive_at").notNull(),
  seatIndexes: jsonb("seat_indexes").notNull().$type<number[]>(),
  leg3: jsonb("leg_3_last_mile").notNull(),
  addedDetourSec: integer("added_detour_sec").notNull().default(0),
  fareAed: decimal("fare_aed", { precision: 10, scale: 2 }).notNull(),
  penaltyFeeAed: decimal("penalty_fee_aed", { precision: 10, scale: 2 }).notNull().default("0.00"),
  handshakeColorHex: varchar("handshake_color_hex", { length: 7 }).notNull(),
  bleBeaconUuid: varchar("ble_beacon_uuid", { length: 40 }).notNull(),
  transferInsured: boolean("transfer_insured").notNull().default(false),
  status: text("status").notNull().default("CONFIRMED"), // CONFIRMED | ONBOARD | COMPLETED | RELEASED | CANCELLED
  riderLat: decimal("rider_lat", { precision: 10, scale: 7 }),
  riderLng: decimal("rider_lng", { precision: 10, scale: 7 }),
  riderPositionAt: timestamp("rider_position_at"),
  rebookedFromId: varchar("rebooked_from_id"),
  rebookedToId: varchar("rebooked_to_id"),
  seatFreedSoonAt: timestamp("seat_freed_soon_at"),
  squadToken: varchar("squad_token", { length: 64 }),
  squadExpiresAt: timestamp("squad_expires_at"),
  squadParentId: varchar("squad_parent_id"),
  squadJoinedBookingId: varchar("squad_joined_booking_id"),
  squadCreditClaimedAt: timestamp("squad_credit_claimed_at"),
  squadCreditAed: decimal("squad_credit_aed", { precision: 10, scale: 2 }),
  onboardAt: timestamp("onboard_at"),
  completedAt: timestamp("completed_at"),
  releasedAt: timestamp("released_at"),
  // Money: "wallet" is charged and the driver paid by the settlement engine when the seat completes;
  // "cash" is paid to the driver in the vehicle (the platform fee is then deducted from the driver wallet).
  paymentMethod: text("payment_method").notNull().default("cash"),
  rideId: varchar("ride_id"), // the completed `rides` row the settlement engine settled (real vehicles only)
  settledAt: timestamp("settled_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  index("seat_bookings_stream_idx").on(t.streamId, t.status),
  index("seat_bookings_rider_idx").on(t.riderId, t.status),
  uniqueIndex("seat_bookings_squad_token").on(t.squadToken),
]);
export type SeatBooking = typeof seatBookings.$inferSelect;

export const seatEvents = pgTable("seat_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  streamId: varchar("stream_id"),
  bookingId: varchar("booking_id"),
  kind: text("kind").notNull(), // SEAT_FREED_SOON | TRANSFER_RELEASED | AUTO_REBOOKED | NO_ALTERNATIVE | HANDSHAKE | SQUAD_JOINED | SQUAD_CREDIT | ...
  detail: jsonb("detail"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [index("seat_events_stream_idx").on(t.streamId, t.createdAt), index("seat_events_booking_idx").on(t.bookingId)]);


// Rider card payments (Stripe). One row per PaymentIntent we create: a ride or seat hold
// (manual capture, taken by the settlement engine at completion), a wallet top-up, or a tip.
// Amounts are in minor units and always set by the server, never by the client.
export const cardPayments = pgTable("card_payments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id).notNull(),
  purpose: text("purpose").notNull(), // ride_hold | seat_hold | topup | tip
  rideId: varchar("ride_id"),
  seatBookingId: varchar("seat_booking_id"),
  paymentIntentId: text("payment_intent_id").notNull().unique(),
  currency: text("currency").notNull(),
  amountMinor: integer("amount_minor").notNull(),
  capturedMinor: integer("captured_minor"),
  status: text("status").notNull(), // pending | authorized | captured | succeeded | released | failed
  cardBrand: text("card_brand"),
  cardLast4: text("card_last4"),
  creditedAt: timestamp("credited_at"), // top-up / tip credited (exactly once)
  failureMessage: text("failure_message"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  index("card_payments_ride_idx").on(t.rideId),
  index("card_payments_seat_idx").on(t.seatBookingId),
  index("card_payments_user_idx").on(t.userId, t.purpose),
]);
export type CardPayment = typeof cardPayments.$inferSelect;

/* ---------- Tap to Verify: signed movement checks (server/tapVerify.ts) ---------- */
export const verifySessions = pgTable("verify_sessions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id"), // cleared when the account is deleted
  role: text("role").notNull(), // rider | driver
  rideId: varchar("ride_id"),
  publicKey: jsonb("public_key").notNull(), // ephemeral ECDSA P-256 public key (JWK)
  publicId: text("public_id").notNull(), // random name used on the public map and record
  status: text("status").notNull().default("active"), // active | completed
  lastSeq: integer("last_seq").notNull().default(0),
  lastHash: text("last_hash").notNull(),
  lastLat: doublePrecision("last_lat"),
  lastLng: doublePrecision("last_lng"),
  prevLat: doublePrecision("prev_lat"),
  prevLng: doublePrecision("prev_lng"),
  lastAccuracyM: doublePrecision("last_accuracy_m"),
  lastCapturedAt: timestamp("last_captured_at"),
  lastReceivedAt: timestamp("last_received_at"),
  lastVerified: boolean("last_verified"),
  verifiedCount: integer("verified_count").notNull().default(0),
  unverifiedCount: integer("unverified_count").notNull().default(0),
  startedAt: timestamp("started_at").notNull(),
  endedAt: timestamp("ended_at"),
  notifyEmail: text("notify_email"), // where to send results when the account has no real email
  tzOffsetMin: integer("tz_offset_min"), // phone's Date#getTimezoneOffset, only to write times in the email
}, (t) => [
  index("verify_sessions_status_idx").on(t.status, t.lastReceivedAt),
  index("verify_sessions_user_idx").on(t.userId),
]);

export const verifyPulses = pgTable("verify_pulses", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  sessionId: varchar("session_id").notNull().references(() => verifySessions.id, { onDelete: "cascade" }),
  seq: integer("seq").notNull(),
  capturedAt: timestamp("captured_at").notNull(),
  receivedAt: timestamp("received_at").notNull(),
  lat: doublePrecision("lat").notNull(),
  lng: doublePrecision("lng").notNull(),
  speedKmh: doublePrecision("speed_kmh"),
  heading: doublePrecision("heading"),
  accuracyM: doublePrecision("accuracy_m"),
  accelVariance: doublePrecision("accel_variance"),
  latencyMs: integer("latency_ms"),
  payload: text("payload").notNull(), // the exact text the phone signed
  signature: text("signature").notNull(),
  hash: text("hash").notNull(),
  verified: boolean("verified").notNull(),
  reasons: jsonb("reasons").notNull(),
  late: boolean("late").notNull().default(false), // saved offline and sent later
}, (t) => [uniqueIndex("verify_pulses_session_seq_idx").on(t.sessionId, t.seq)]);

export const verifyReceipts = pgTable("verify_receipts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  sessionId: varchar("session_id").notNull().unique(),
  publicId: text("public_id").notNull(),
  role: text("role").notNull(),
  rideCompleted: boolean("ride_completed").notNull(),
  merkleRoot: text("merkle_root").notNull(),
  leaves: jsonb("leaves").notNull(), // pulse hashes only, never locations
  pulseCount: integer("pulse_count").notNull(),
  verifiedCount: integer("verified_count").notNull(),
  startedAt: timestamp("started_at").notNull(), // rounded to 10 minutes
  endedAt: timestamp("ended_at").notNull(), // rounded to 10 minutes
  signingKeyId: text("signing_key_id").notNull(),
  signature: text("signature").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [index("verify_receipts_created_idx").on(t.createdAt)]);
