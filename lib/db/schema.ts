import {
  pgTable,
  text,
  timestamp,
  uuid,
  integer,
  boolean,
  jsonb,
  pgEnum,
  uniqueIndex,
  index,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";

// ─── Enums ───────────────────────────────────────────────────────────────────

export const roleEnum = pgEnum("role", ["creator", "bidder", "both"]);
export const walletStateEnum = pgEnum("wallet_state", [
  "pending",
  "active",
  "failed",
]);
// Bid lifecycle:
//   placing ─┬─► pending (escrowed on-chain, onChainBidId known) ─┬─► accepted
//            │                                                     ├─► rejected
//            └─► failed (no USDC moved)                            ├─► refunded
//                                                                  └─► counter_offered (DB-only; still escrowed)
// accepted / rejected / refunded are written only after the settlement transaction
// is COMPLETE on-chain. While one is in flight the bid stays pending with
// settlementTxHash + settlementAction set ("confirming").
export const bidStatusEnum = pgEnum("bid_status", [
  "pending",
  "accepted",
  "rejected",
  "refunded",
  "counter_offered",
  "placing",
  "failed",
]);

export type BidStatus = (typeof bidStatusEnum.enumValues)[number];
export const agentLogActionEnum = pgEnum("agent_log_action", [
  "bid_placed",
  "bid_accepted",
  "bid_rejected",
  "creator_discovered",
  "creator_scored",
  "agent_started",
  "agent_stopped",
  "webhook_received",
  "auto_accept",
  "refund_claimed",
  "error",
]);

// ─── Users ───────────────────────────────────────────────────────────────────

export const users = pgTable("users", {
  id: uuid("id").defaultRandom().primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name"),
  emailVerified: timestamp("email_verified", { withTimezone: true }),
  image: text("image"),
  role: roleEnum("role").default("bidder").notNull(),
  /** First-run welcome closed (finished or skipped). Null = show it. Migration 0007. */
  onboardingSeenAt: timestamp("onboarding_seen_at", { withTimezone: true }),
  /** "Get started" checklist hidden by the user. Help → reopen clears it. */
  checklistDismissedAt: timestamp("checklist_dismissed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull()
    .$onUpdate(() => new Date()),
});

export const usersRelations = relations(users, ({ many }) => ({
  wallets: many(wallets),
  profiles: many(profiles),
  bidderConfigs: many(bidderConfigs),
  bidsAsBidder: many(bids, { relationName: "bids_bidder" }),
  bidsAsCreator: many(bids, { relationName: "bids_creator" }),
  agentLogs: many(agentLogs),
}));

// ─── Wallets ─────────────────────────────────────────────────────────────────

export const wallets = pgTable("wallets", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  circleWalletId: text("circle_wallet_id").notNull().unique(),
  address: text("address").notNull(),
  blockchain: text("blockchain").default("ARC-TESTNET").notNull(),
  state: walletStateEnum("state").default("pending").notNull(),
  // "main": the user's own wallet (manual bids, creator payouts, Send).
  // "agent": the bidder agent's separate wallet; the agent can only spend what the
  // user moves into it. At most one of each per user. See lib/wallets.ts.
  // "legacy": an unused duplicate set aside by hand (never picked as main/agent,
  // still found by walletByAddress for anything already tied to it).
  purpose: text("purpose").$type<"main" | "agent" | "legacy">().default("main").notNull(),
  // "EOA": an ordinary wallet that pays its own network fees (every wallet before 0015).
  // "SCA": a smart contract wallet (ERC-4337), whose fees Circle Gas Station can pay.
  // Fixed when the wallet is created; see lib/wallets.ts.
  accountType: text("account_type").$type<"EOA" | "SCA">().default("EOA").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
}, (t) => [uniqueIndex("wallets_user_purpose_uq").on(t.userId, t.purpose)]);

export const walletsRelations = relations(wallets, ({ one }) => ({
  user: one(users, {
    fields: [wallets.userId],
    references: [users.id],
  }),
}));

// ─── Profiles (Creator-specific) ─────────────────────────────────────────────

export const profiles = pgTable("profiles", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" })
    .unique(),
  handle: text("handle").notNull().unique(),
  // Atomic USDC (6 decimals). Never below the escrow's MIN_BID (ESCROW_MIN_BID).
  minBid: text("min_bid").default("5000000").notNull(),
  // Public market photo. Null → show the handle's initial.
  avatarUrl: text("avatar_url"),
  tags: text("tags").array().default([]).notNull(),
  bio: text("bio"),
  profileURI: text("profile_uri"),
  autoAcceptThreshold: integer("auto_accept_threshold").default(0),
  autoReplyTemplate: text("auto_reply_template").default("Thanks for reaching out! I've reviewed your bid and I'm happy to connect. Looking forward to hearing more — reach out on WhatsApp: +2319023XXXXXXX"),
  // Circle id of the registerCreator transaction (or a "reserved:<ms>" sentinel while
  // it's being sent). isActive flips only once the registry confirms it: lib/registration.ts.
  onChainTx: text("on_chain_tx"),
  // Why the last registration attempt failed; null otherwise. Cleared on retry.
  registrationError: text("registration_error"),
  availabilityStatus: text("availability_status").default("available").notNull(),
  openTo: text("open_to").array().default([]).notNull(),
  isActive: boolean("is_active").default(false).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull()
    .$onUpdate(() => new Date()),
});

export const profilesRelations = relations(profiles, ({ one }) => ({
  user: one(users, {
    fields: [profiles.userId],
    references: [users.id],
  }),
}));

// ─── Bidder Configs ──────────────────────────────────────────────────────────

export const bidderConfigs = pgTable("bidder_configs", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" })
    .unique(),
  goal: text("goal"),
  dailyBudget: text("daily_budget").default("50000000").notNull(),
  maxBidPerCreator: text("max_bid_per_creator").default("5000000").notNull(),
  agentName: text("agent_name"),
  minFitScore: integer("min_fit_score").default(5).notNull(),
  searchTags: text("search_tags").array().default([]).notNull(),
  defaultMessage: text("default_message"),
  isActive: boolean("is_active").default(false).notNull(),
  /**
   * Lock for the bidder agent: a run (or a counter re-bid) holds it until this time,
   * so two at once can't both spend the daily budget. Migration 0008.
   */
  runLeaseUntil: timestamp("run_lease_until", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull()
    .$onUpdate(() => new Date()),
});

export const bidderConfigsRelations = relations(bidderConfigs, ({ one }) => ({
  user: one(users, {
    fields: [bidderConfigs.userId],
    references: [users.id],
  }),
}));

// ─── Bids ────────────────────────────────────────────────────────────────────

export const bids = pgTable("bids", {
  id: uuid("id").defaultRandom().primaryKey(),
  onChainBidId: text("on_chain_bid_id"),
  // Null for a bid an outside agent placed from its own wallet (external bid API,
  // lib/external-bids.ts): it has no Attnn. account. bidderAddress is then its wallet.
  bidderUserId: uuid("bidder_user_id").references(() => users.id, { onDelete: "cascade" }),
  creatorUserId: uuid("creator_user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  bidderAddress: text("bidder_address").notNull(),
  creatorAddress: text("creator_address").notNull(),
  amountUsdc: text("amount_usdc").notNull(),
  message: text("message"),
  // Random 32-byte hex salt for the message's on-chain fingerprint (v2 escrow, lib/escrow.ts).
  // Set with the message; null when there is no message or on rows from before migration 0010.
  messageSalt: text("message_salt"),
  // Legacy: v1 escrows stored public messages unless this was set. Not used on v2.
  isPrivate: boolean("is_private").default(false).notNull(),
  status: bidStatusEnum("status").default("pending").notNull(),
  score: integer("score"),
  reply: text("reply"),
  // Salt for the reply's on-chain fingerprint (v2). Saved and cleared together with reply.
  replySalt: text("reply_salt"),
  // Every reply + salt an accept was reserved with, kept until the bid settles, so the
  // reply the escrow shows was accepted with can always be matched back to its text,
  // even if that attempt was released or failed in the database (lib/bids.ts pickReply).
  // Bids placed by hand: the browser's request id (as an op key), so a retried request
  // returns the same bid instead of placing a second one. Null for agent bids.
  requestKey: text("request_key").unique(),
  // A reply the creator agent's AI drafted (decision D2): never sent on its own. It
  // waits in the creator's inbox; sending it unchanged records replySource "ai".
  suggestedReply: text("suggested_reply"),
  replyCandidates: jsonb("reply_candidates").$type<{ reply: string; salt: string; source: string | null }[]>(),
  // Who wrote the reply: "creator" (typed it), "template" (their saved template,
  // sent by them or their agent) or "ai" (drafted by the creator agent). Null on
  // rows from before this column. See lib/reply-rules.ts.
  replySource: text("reply_source").$type<"creator" | "template" | "ai">(),
  // The bidder's verdict on a paid reply: 1 = worth it, -1 = not. Null = not rated.
  replyRating: integer("reply_rating"),
  replyRatedAt: timestamp("reply_rated_at", { withTimezone: true }),
  bidTxHash: text("bid_tx_hash"),
  settlementTxHash: text("settlement_tx_hash"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  settledAt: timestamp("settled_at", { withTimezone: true }),
  /** When the current settlement was reserved/sent (null when none is in flight). Migration 0008. */
  settlementSubmittedAt: timestamp("settlement_submitted_at", { withTimezone: true }),
  counterOfferAmount: text("counter_offer_amount"),
  onChainTxHash: text("on_chain_tx_hash"),
  settlementOnChainTxHash: text("settlement_on_chain_tx_hash"),
  // Escrow contract this bid lives in (lower-case). Bid ids restart at 1 in every
  // escrow deployment, so (escrowAddress, onChainBidId) is the real identity.
  // Null on rows created before this column existed.
  escrowAddress: text("escrow_address"),
  // Which settlement is in flight while settlementTxHash is set on a pending bid.
  settlementAction: text("settlement_action").$type<"accept" | "reject" | "refund">(),
  // Bumped each time a settlement transaction fails, so the retry gets a fresh
  // Circle idempotency key ("settle:<id>:<action>:<attempt>").
  settlementAttempt: integer("settlement_attempt").default(0).notNull(),
  // Why placement or the last settlement attempt failed (shown to the user).
  failReason: text("fail_reason"),
  // Set on a bid the bidder's agent placed at a creator's counter price: the
  // countered bid it replaces. Once this bid is escrowed, the original is
  // declined automatically so the bidder's USDC isn't locked twice.
  replacesBidId: uuid("replaces_bid_id").references((): AnyPgColumn => bids.id, { onDelete: "set null" }),
}, (t) => [
  uniqueIndex("bids_escrow_onchain_id_uq")
    .on(t.escrowAddress, t.onChainBidId)
    .where(sql`${t.escrowAddress} IS NOT NULL AND ${t.onChainBidId} IS NOT NULL`),
  index("bids_status_idx").on(t.status),
  index("bids_bidder_created_idx").on(t.bidderUserId, t.createdAt),
  // At most one re-bid per countered bid (also makes the counter handler idempotent).
  uniqueIndex("bids_replaces_bid_id_uq").on(t.replacesBidId).where(sql`${t.replacesBidId} IS NOT NULL`),
]);

export const bidsRelations = relations(bids, ({ one }) => ({
  bidder: one(users, {
    fields: [bids.bidderUserId],
    references: [users.id],
    relationName: "bids_bidder",
  }),
  creator: one(users, {
    fields: [bids.creatorUserId],
    references: [users.id],
    relationName: "bids_creator",
  }),
}));

// ─── Agent Logs ──────────────────────────────────────────────────────────────

export const agentLogs = pgTable("agent_logs", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  action: agentLogActionEnum("action").notNull(),
  data: jsonb("data").default({}).notNull(),
  txHash: text("tx_hash"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const agentLogsRelations = relations(agentLogs, ({ one }) => ({
  user: one(users, {
    fields: [agentLogs.userId],
    references: [users.id],
  }),
}));

// ─── External bid intents ────────────────────────────────────────────────────

/**
 * A bid an outside agent asked to place from its OWN wallet (external bid API,
 * lib/external-bids.ts). Attnn. never holds that wallet: the agent sends approve +
 * placeBid itself. This row keeps the private message, its salt and the fingerprint the
 * agent was told to send, so the escrowed bid can be matched back to its text. A `bids`
 * row (bidder_user_id null) is created only once the bid is verified escrowed on Arc.
 * Migration 0013, with Row Level Security like every other table.
 */
export const externalBidIntents = pgTable("external_bid_intents", {
  id: uuid("id").defaultRandom().primaryKey(),
  /** The agent's wallet (lower-case). It proved it controls it by paying for the profile over x402. */
  bidderAddress: text("bidder_address").notNull(),
  creatorUserId: uuid("creator_user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  creatorAddress: text("creator_address").notNull(),
  amountUsdc: text("amount_usdc").notNull(),
  message: text("message"),
  messageSalt: text("message_salt").notNull(),
  /** keccak256(salt ‖ message): what placeBid must carry as messageHash. */
  messageHash: text("message_hash").notNull(),
  escrowAddress: text("escrow_address").notNull(),
  /** "<bidder>:<Idempotency-Key>", so a retried request returns the same intent. */
  requestKey: text("request_key").unique(),
  /** Set once the bid is verified escrowed on Arc. */
  bidId: uuid("bid_id")
    .unique()
    .references(() => bids.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index("external_bid_intents_bidder_idx").on(t.bidderAddress, t.createdAt),
  index("external_bid_intents_hash_idx").on(t.messageHash),
]);

// ─── Concordium-verified outside agents ──────────────────────────────────────
// One row per outside agent wallet that asked to be checked against Concordium's Agent
// Registry (lib/concordium.ts). A label for creators only: it never moves money or blocks a bid.

export const agentVerifications = pgTable("agent_verifications", {
  /** The outside agent's EVM wallet, lower-case. */
  walletAddress: text("wallet_address").primaryKey(),
  /** Its Concordium badge (CIS-2 token address of its CIS-8004 agent). */
  badge: text("badge").notNull(),
  /** "testnet" or "mainnet": the registry network the check ran on. */
  network: text("network").notNull(),
  verified: boolean("verified").notNull(),
  /** The Concordium account that owns the agent, when the registry reported one. */
  ownerAccount: text("owner_account"),
  agentTokenId: text("agent_token_id"),
  /** Why it isn't verified (plain sentences); empty when verified. */
  reasons: jsonb("reasons").$type<string[]>().default([]).notNull(),
  checkedAt: timestamp("checked_at", { withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// ─── Webhook Events ─────────────────────────────────────────────────────

export const webhookEvents = pgTable("webhook_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  source: text("source").notNull(),
  eventId: text("event_id").notNull(),
  payload: jsonb("payload").default({}).notNull(),
  processedAt: timestamp("processed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

// ─── x402 payments ───────────────────────────────────────────────────────────
// One row per paid x402 request (e.g. an agent unlocking a creator profile via
// Circle Gateway). signatureHash makes retries idempotent: the same signed payment
// returns the same resource instead of being settled twice. Also the audit trail.

export const x402Payments = pgTable("x402_payments", {
  id: uuid("id").defaultRandom().primaryKey(),
  // sha256 of the Payment-Signature header
  signatureHash: text("signature_hash").notNull().unique(),
  resource: text("resource").notNull(),
  payer: text("payer").notNull(),
  amountUsdc: text("amount_usdc").notNull(),
  network: text("network").notNull(),
  // Gateway settlement reference returned by the facilitator
  transaction: text("transaction").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [index("x402_payments_resource_idx").on(t.resource, t.createdAt)]);

// ─── Sessions (NextAuth) ─────────────────────────────────────────────────────

export const sessions = pgTable("sessions", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expires: timestamp("expires", { withTimezone: true }).notNull(),
  sessionToken: text("session_token").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, {
    fields: [sessions.userId],
    references: [users.id],
  }),
}));

// ─── Accounts (NextAuth) ─────────────────────────────────────────────────────

export const accounts = pgTable("accounts", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  provider: text("provider").notNull(),
  providerAccountId: text("provider_account_id").notNull(),
  refreshToken: text("refresh_token"),
  accessToken: text("access_token"),
  expiresAt: integer("expires_at"),
  tokenType: text("token_type"),
  scope: text("scope"),
  idToken: text("id_token"),
  sessionState: text("session_state"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const accountsRelations = relations(accounts, ({ one }) => ({
  user: one(users, {
    fields: [accounts.userId],
    references: [users.id],
  }),
}));

// ─── Verification Tokens ─────────────────────────────────────────────────────

export const verificationTokens = pgTable("verification_tokens", {
  id: uuid("id").defaultRandom().primaryKey(),
  identifier: text("identifier").notNull(),
  token: text("token").notNull().unique(),
  expires: timestamp("expires", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

// ─── Rate limits ─────────────────────────────────────────────────────────────
// Fixed-window counters (lib/rate-limit.ts). Serverless functions share no memory,
// so the count lives here. Migration 0008.

export const rateLimits = pgTable("rate_limits", {
  key: text("key").primaryKey(),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
  count: integer("count").notNull(),
});

// ─── App settings ────────────────────────────────────────────────────────────
// Switches the team can flip in Supabase without a redeploy, e.g. pausing new bids
// (lib/app-settings.ts). Migration 0008.

export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// ─── Withdrawals (decision D4, migration 0011) ──────────────────────────────
// Every USDC send out of a main wallet, so the 24-hour limit can be enforced and a
// retried request finds its own row (lib/withdrawals.ts). Sends between a user's own
// main and agent wallets are not withdrawals.

export const withdrawals = pgTable(
  "withdrawals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** send = to another address; agent_fund = main → agent wallet. Hand-placed bids are read from bids. */
    kind: text("kind").$type<"send" | "agent_fund">().notNull().default("send"),
    /** The transfer's op key (send:/move:<stable uuid of user + browser request id>). */
    requestKey: text("request_key").notNull().unique(),
    toAddress: text("to_address").notNull(),
    amountUsdc: text("amount_usdc").notNull(),
    /** sending = reserved against the limit, not yet accepted by Circle; submitted; failed (refused, doesn't count). */
    status: text("status").$type<"sending" | "submitted" | "failed">().notNull().default("sending"),
    circleTxId: text("circle_tx_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("withdrawals_user_created_idx").on(t.userId, t.createdAt)],
);

/** Addresses a user confirmed with an emailed code. Lower-case. */
export const withdrawalAddresses = pgTable(
  "withdrawal_addresses",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    address: text("address").notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("withdrawal_addresses_user_address_uq").on(t.userId, t.address)],
);

/** The one live security code per user + subject (sha256 of the action it confirms; HMAC of the code, never the code). */
export const withdrawalCodes = pgTable(
  "withdrawal_codes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    subject: text("subject").notNull(),
    codeHash: text("code_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("withdrawal_codes_user_subject_uq").on(t.userId, t.subject)],
);

// ─── Creator social verification (migration 0012) ───────────────────────────
// A creator proves they control a social account (lib/social-verify.ts) before their
// market goes live. Only the public account id, handle and name are kept; never a token.
// One row per user + provider; one provider account verifies only one user.

export const socialVerifications = pgTable(
  "social_verifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").$type<"x" | "linkedin">().notNull(),
    /** The provider's stable account id (X user id, LinkedIn OpenID subject). */
    providerAccountId: text("provider_account_id").notNull(),
    /** X handle without the @; null for LinkedIn, which shares no profile URL. */
    handle: text("handle"),
    displayName: text("display_name"),
    verifiedAt: timestamp("verified_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("social_verifications_user_provider_uq").on(t.userId, t.provider),
    uniqueIndex("social_verifications_provider_account_uq").on(t.provider, t.providerAccountId),
  ],
);

/**
 * Gas sponsorship for going live (lib/sponsorship.ts): Attnn.'s sponsor wallet sends a
 * new, verified creator a small USDC top-up so registering on Arc (and their first
 * replies) needs no deposit. One row per user, ever: `user_id` is unique, so nobody is
 * sponsored twice. A failed top-up (no USDC moved) may be retried with a new attempt.
 */
export const gasSponsorships = pgTable(
  "gas_sponsorships",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The creator's main wallet the top-up went to. */
    walletAddress: text("wallet_address").notNull(),
    /** The Circle wallet that paid (kept, so an in-flight top-up resolves even if settings change). */
    sponsorWalletId: text("sponsor_wallet_id").notNull(),
    /** Atomic USDC (6 decimals). */
    amountUsdc: text("amount_usdc").notNull(),
    /** 1, 2, …: a failed top-up's retry gets a new Circle idempotency key. */
    attempt: integer("attempt").notNull().default(1),
    status: text("status").$type<"reserved" | "sent" | "complete" | "failed">().notNull(),
    circleTxId: text("circle_tx_id"),
    error: text("error"),
    /** When this attempt was reserved: the daily cap counts from here. */
    reservedAt: timestamp("reserved_at", { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("gas_sponsorships_user_uq").on(t.userId), index("gas_sponsorships_reserved_idx").on(t.reservedAt)],
);
