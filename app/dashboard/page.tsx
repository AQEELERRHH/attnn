import { auth } from "@/lib/auth";
import { outsideAgentName } from "@/lib/bid-display";
import { concordiumVerifyEnabled, showsVerified, storedVerifications } from "@/lib/concordium";
import { onrampEnabled, onrampEnvironment } from "@/lib/onramp";
import { agentWallet, feesSponsored, gasStationEnabled, mainWallet } from "@/lib/wallets";
import { redirect } from "next/navigation";
import { db } from "@/lib/db/client";
import { profiles, bidderConfigs, bids, agentLogs, users } from "@/lib/db/schema";
import { and, desc, eq, gte, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { addressUrl, arc, escrowAddress, txUrl } from "@/lib/chain";
import { ESCROW_MAX_BID, ESCROW_MIN_BID, REFUND_PERIOD_MS, formatUsd } from "@/lib/bid-rules";
import { computeChecklist } from "@/lib/onboarding";
import { escrowVersion } from "@/lib/escrow";
import { getUsdcBalance } from "@/lib/activation";
import { activeSponsorConfig } from "@/lib/go-live";
import { sponsorshipUsed } from "@/lib/sponsorship";
import { PROFILE_READ_PRICE, agentReadsEnabled } from "@/lib/gateway";
import { spentToday } from "@/lib/agent";
import { registrationState } from "@/lib/registration";
import { enabledProviders, listVerifications, verificationRequired } from "@/lib/social-verify";
import { computeCreatorStats, loadMarketBids } from "@/lib/market";
import { bookRanks, computeBidderTotals, computeCreatorTotals } from "@/lib/portfolio";
import { RUN_ACTIONS, groupRuns } from "@/lib/decision-history";
import { DashboardClient } from "./dashboard-client";
import type { BidData, PortfolioSummary } from "./types";

export const dynamic = "force-dynamic";
export const metadata = { title: "Portfolio · Attnn." };

const DAY = 24 * 60 * 60 * 1000;

export default async function DashboardPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  const one = (v: string | string[] | undefined) => (typeof v === "string" ? v : null);
  const session = await auth();
  if (!session?.user?.id) redirect("/register");

  const userId = session.user.id;
  const now = Date.now();

  const [wallet, agentWalletRow, profile, bidderCfg, userRow, everBid, everReplied] = await Promise.all([
    mainWallet(userId),
    agentWallet(userId),
    db.query.profiles.findFirst({ where: eq(profiles.userId, userId) }),
    db.query.bidderConfigs.findFirst({ where: eq(bidderConfigs.userId, userId) }),
    db.query.users.findFirst({
      where: eq(users.id, userId),
      columns: { role: true, onboardingSeenAt: true, checklistDismissedAt: true },
    }),
    // Lifetime "firsts" for the checklist (the bid list below only covers 30 days).
    db.query.bids.findFirst({ where: and(eq(bids.bidderUserId, userId), ne(bids.status, "failed")), columns: { id: true } }),
    db.query.bids.findFirst({ where: and(eq(bids.creatorUserId, userId), eq(bids.status, "accepted")), columns: { id: true } }),
  ]);

  const verifyProviders = enabledProviders();
  const verifications = profile ? await listVerifications(userId) : [];

  // Everything still open, plus the last 30 days of history, on either side of the market.
  const myBids = await db.query.bids.findMany({
    where: and(
      or(eq(bids.bidderUserId, userId), eq(bids.creatorUserId, userId)),
      or(inArray(bids.status, ["placing", "pending", "counter_offered"]), gte(bids.createdAt, new Date(now - 30 * DAY))),
    ),
    orderBy: desc(bids.createdAt),
    limit: 300,
  });

  const creatorIds = [...new Set(myBids.map((b) => b.creatorUserId))];
  // An outside agent's bid (external bid API) has no Attnn. bidder.
  const bidderIds = [...new Set(myBids.map((b) => b.bidderUserId).filter((id): id is string => !!id))];
  const myOpenCreatorIds = [
    ...new Set(
      myBids
        .filter((b) => b.bidderUserId === userId && (b.status === "pending" || b.status === "counter_offered"))
        .map((b) => b.creatorUserId),
    ),
  ];

  const [walletUsdc, agentWalletUsdc, spent, earnedRow, creatorMarket, creatorProfiles, agentConfigs, openBook, logs, historyRows] = await Promise.all([
    wallet ? getUsdcBalance(wallet.address).then((v) => v.toString()).catch(() => null) : Promise.resolve(null),
    agentWalletRow ? getUsdcBalance(agentWalletRow.address).then((v) => v.toString()).catch(() => null) : Promise.resolve(null),
    spentToday(userId),
    db
      .select({ total: sql<string>`COALESCE(SUM(CAST(${bids.amountUsdc} AS BIGINT)), 0)` })
      .from(bids)
      .where(and(eq(bids.creatorUserId, userId), eq(bids.status, "accepted"), isNotNull(bids.settlementOnChainTxHash))),
    profile ? loadMarketBids(userId, now) : Promise.resolve([]),
    creatorIds.length
      ? db.query.profiles.findMany({
          where: inArray(profiles.userId, creatorIds),
          columns: { userId: true, handle: true, avatarUrl: true },
        })
      : Promise.resolve([]),
    // Only the bidders that appear in these bids (this used to load every config).
    bidderIds.length
      ? db.query.bidderConfigs.findMany({
          where: inArray(bidderConfigs.userId, bidderIds),
          columns: { userId: true, agentName: true },
        })
      : Promise.resolve([]),
    myOpenCreatorIds.length
      ? db.query.bids.findMany({
          where: and(inArray(bids.creatorUserId, myOpenCreatorIds), inArray(bids.status, ["pending", "counter_offered"])),
          columns: { creatorUserId: true, amountUsdc: true },
        })
      : Promise.resolve([]),
    db.query.agentLogs.findMany({
      where: eq(agentLogs.userId, userId),
      orderBy: desc(agentLogs.createdAt),
      limit: 50,
    }),
    // Decision History: the bidder agent's runs over the last 14 days (grouped below).
    db.query.agentLogs.findMany({
      where: and(
        eq(agentLogs.userId, userId),
        inArray(agentLogs.action, [...RUN_ACTIONS]),
        gte(agentLogs.createdAt, new Date(Date.now() - 14 * 24 * 60 * 60 * 1000)),
      ),
      orderBy: desc(agentLogs.createdAt),
      columns: { id: true, action: true, data: true, createdAt: true },
      limit: 1500,
    }),
  ]);

  const handleByUser = new Map(creatorProfiles.map((p) => [p.userId, p]));
  const agentNameByUser = new Map(agentConfigs.filter((c) => c.agentName).map((c) => [c.userId, c.agentName!]));
  const ranks = bookRanks(
    myBids.filter((b) => b.bidderUserId === userId && (b.status === "pending" || b.status === "counter_offered")),
    openBook,
  );

  // Outside agents' bids: is a verified human behind the wallet? (Concordium Agent Registry; label only.)
  const verifyOn = concordiumVerifyEnabled();
  const agentVerified = verifyOn
    ? await storedVerifications(myBids.filter((b) => !b.bidderUserId).map((b) => b.bidderAddress))
    : new Map();

  const bidRows: BidData[] = myBids.map((b) => ({
    id: b.id,
    bidderUserId: b.bidderUserId,
    bidderVerified: verifyOn && !b.bidderUserId ? showsVerified(agentVerified.get(b.bidderAddress.toLowerCase())) : null,
    creatorUserId: b.creatorUserId,
    bidderAddress: b.bidderAddress,
    creatorAddress: b.creatorAddress,
    amountUsdc: b.amountUsdc,
    message: b.message,
    status: b.status,
    score: b.score,
    // A bidder sees the reply only once it's paid on-chain; the creator sees their own.
    reply: b.creatorUserId === userId || b.status === "accepted" ? b.reply : null,
    // The AI draft is for the creator's eyes only, and only while they can still send it.
    suggestedReply: b.creatorUserId === userId && b.status === "pending" ? (b.suggestedReply ?? null) : null,
    replySource: b.replySource ?? null,
    replyRating: b.replyRating ?? null,
    settlementTxHash: b.settlementTxHash,
    settlementAction: b.settlementAction ?? null,
    failReason: b.failReason ?? null,
    createdAt: b.createdAt.toISOString(),
    settledAt: b.settledAt?.toISOString() ?? null,
    counterOfferAmount: b.counterOfferAmount ?? null,
    replacesBidId: b.replacesBidId ?? null,
    bidTxHref: b.onChainTxHash ? txUrl(b.onChainTxHash) : null,
    settlementOnChainTxHash: b.settlementOnChainTxHash ?? null,
    settlementTxHref: b.settlementOnChainTxHash ? txUrl(b.settlementOnChainTxHash) : null,
    agentName: b.bidderUserId ? (agentNameByUser.get(b.bidderUserId) ?? null) : outsideAgentName(b.bidderAddress),
    creatorHandle: handleByUser.get(b.creatorUserId)?.handle ?? null,
    creatorAvatarUrl: handleByUser.get(b.creatorUserId)?.avatarUrl ?? null,
    bookRank: ranks.get(b.id) ?? null,
  }));

  const bidderTotals = computeBidderTotals(myBids, userId, now);
  const creatorTotals = computeCreatorTotals(myBids, userId, now);
  const market = profile ? computeCreatorStats(creatorMarket, profile.minBid, now) : null;

  const summary: PortfolioSummary = {
    walletUsdc,
    bidder: { ...bidderTotals, spentTodayUsdc: spent.toString() },
    creator: {
      waiting: creatorTotals.waiting,
      earnedAllTimeUsdc: BigInt(earnedRow[0]?.total ?? "0").toString(),
      earned7d: creatorTotals.earned7d,
      replyRate: market?.replyRate ?? null,
      medianReplyMs: market?.medianReplyMs ?? null,
    },
  };

  const role = userRow?.role ?? session.user.role;
  const isTestnet = arc.network === "testnet";
  const currentEscrow = escrowAddress();
  const escrowV2 = currentEscrow ? await escrowVersion(currentEscrow).then((v) => v === 2).catch(() => false) : false;
  // Attnn. covers this creator's network fee for going live, so the dashboard doesn't ask
  // them to add USDC first: Circle Gas Station pays for their smart wallet (or for the
  // one they'll get, if they have none yet), or else the one-time top-up
  // (lib/sponsorship.ts) is set up and they haven't had it. A read error hides it.
  const gasSponsored = profile?.isActive
    ? false
    : wallet
      ? (verificationRequired() && feesSponsored(wallet)) ||
        (activeSponsorConfig() !== null && !(await sponsorshipUsed(userId).catch(() => true)))
      : (verificationRequired() && gasStationEnabled()) || (activeSponsorConfig() !== null && !(await sponsorshipUsed(userId).catch(() => true)));
  const checklist = computeChecklist({
    role,
    hasWallet: !!wallet,
    walletUsdc,
    agentWalletUsdc,
    minBid: ESCROW_MIN_BID,
    minBidLabel: formatUsd(ESCROW_MIN_BID),
    placedStatuses: everBid ? ["pending"] : [],
    received: [
      ...(everReplied ? [{ status: "accepted" }] : []),
      ...myBids.filter((b) => b.creatorUserId === userId).map((b) => ({ status: b.status })),
    ],
    profile: profile
      ? {
          registration: registrationState(profile),
          avatarUrl: profile.avatarUrl ?? null,
          // null = verification isn't set up on this deployment, so no step.
          verified: verifyProviders.length > 0 ? verifications.length > 0 : null,
        }
      : null,
    hasAgent: !!bidderCfg,
    isTestnet,
    gasSponsored,
  });

  return (
    <DashboardClient
      onboarding={{
        showWelcome: !userRow?.onboardingSeenAt,
        checklistDismissed: !!userRow?.checklistDismissedAt,
        checklist,
        isTestnet,
        onrampWidgetUrl: onrampEnabled() ? onrampEnvironment().widgetBaseUrl : null,
        gasSponsored,
      }}
      now={now}
      verifyResult={{ verified: one(query.verified), error: one(query.verify_error), live: one(query.live) }}
      networkLabel={arc.chain.name}
      policy={{
        escrowAddress: escrowAddress(),
        escrowHref: escrowAddress() ? addressUrl(escrowAddress()!) : null,
        walletHref: wallet ? addressUrl(wallet.address) : null,
        minBid: ESCROW_MIN_BID.toString(),
        maxBid: ESCROW_MAX_BID.toString(),
        refundDays: Math.round(REFUND_PERIOD_MS / DAY),
        escrowV2,
        agentWallet: agentWalletRow
          ? { address: agentWalletRow.address, href: addressUrl(agentWalletRow.address), usdc: agentWalletUsdc }
          : null,
        mainWalletUsdc: walletUsdc,
        readPrice: agentReadsEnabled() ? PROFILE_READ_PRICE.toString() : null,
      }}
      wallet={wallet ? { id: wallet.id, address: wallet.address, circleWalletId: wallet.circleWalletId, blockchain: wallet.blockchain, state: wallet.state } : null}
      profile={
        profile
          ? {
              id: profile.id,
              handle: profile.handle,
              minBid: profile.minBid,
              tags: profile.tags,
              bio: profile.bio,
              autoAcceptThreshold: profile.autoAcceptThreshold,
              autoReplyTemplate: profile.autoReplyTemplate ?? null,
              isActive: profile.isActive,
              registration: registrationState(profile),
              registrationError: profile.registrationError ?? null,
              availabilityStatus: profile.availabilityStatus ?? "available",
              openTo: profile.openTo ?? [],
              avatarUrl: profile.avatarUrl ?? null,
              verifications,
              verifyProviders,
            }
          : null
      }
      bidderConfig={
        bidderCfg
          ? {
              id: bidderCfg.id,
              goal: bidderCfg.goal,
              dailyBudget: bidderCfg.dailyBudget,
              maxBidPerCreator: bidderCfg.maxBidPerCreator,
              minFitScore: bidderCfg.minFitScore,
              searchTags: bidderCfg.searchTags,
              defaultMessage: bidderCfg.defaultMessage,
              isActive: bidderCfg.isActive,
              agentName: bidderCfg.agentName ?? null,
            }
          : null
      }
      bids={bidRows}
      summary={summary}
      logs={logs.map((l) => ({
        id: l.id,
        action: l.action,
        data: l.data,
        txHash: l.txHash,
        txHref: l.txHash?.startsWith("0x") ? txUrl(l.txHash) : null,
        createdAt: l.createdAt.toISOString(),
      }))}
      history={groupRuns(historyRows.map((r) => ({ id: r.id, action: r.action, data: r.data, createdAt: r.createdAt.toISOString() })))}
      userId={userId}
      userRole={role}
    />
  );
}
