import { NextRequest, NextResponse } from "next/server";
import { isAddress } from "viem";
import { serverError } from "@/lib/http-guard";
import { LIMITS, limitOrNull } from "@/lib/rate-limit";
import { clientIp } from "@/lib/api-request";
import { BADGE_RE } from "@/lib/concordium-rules";
import {
  RegistryUnavailable,
  concordiumNetwork,
  concordiumVerifyEnabled,
  showsVerified,
  storedVerifications,
  verifyAndStore,
  type StoredVerification,
} from "@/lib/concordium";

/**
 * Outside agents: show creators that a verified human stands behind your wallet
 * (docs/AGENT-API.md, "Verified by Concordium").
 *
 * POST { wallet, badge }: checks the badge in Concordium's Agent Registry and stores the verdict.
 * GET ?wallet=0x…: the stored verdict.
 * No session (agents, not the app). Anyone may ask, so a failing check for another badge never
 * replaces a wallet's verified verdict (lib/concordium.ts verifyAndStore); the answer then says so.
 */
const off = () => NextResponse.json({ error: "Agent verification isn't switched on." }, { status: 404 });

function view(v: (StoredVerification & { rejected?: { badge: string; reasons: string[] } }) | undefined, wallet: string) {
  if (!v) return { wallet: wallet.toLowerCase(), network: concordiumNetwork(), verified: false, badge: null, reasons: ["No badge submitted for this wallet yet."], checkedAt: null };
  return {
    wallet: v.walletAddress,
    network: v.network,
    badge: v.badge,
    verified: showsVerified(v),
    owner: v.ownerAccount,
    agentTokenId: v.agentTokenId,
    reasons: v.verified && !showsVerified(v) ? ["The last successful check is more than 7 days old. Submit the badge again."] : v.reasons,
    checkedAt: v.checkedAt.toISOString(),
    ...(v.rejected
      ? { submitted: { badge: v.rejected.badge, verified: false, reasons: v.rejected.reasons, note: "This badge didn't verify this wallet; its earlier verified badge was kept." } }
      : {}),
  };
}

export async function POST(req: NextRequest) {
  if (!concordiumVerifyEnabled()) return off();
  try {
    const body = (await req.json().catch(() => null)) as { wallet?: unknown; badge?: unknown } | null;
    const wallet = typeof body?.wallet === "string" ? body.wallet.trim() : "";
    const badge = typeof body?.badge === "string" ? body.badge.trim() : "";
    if (!isAddress(wallet, { strict: false })) return NextResponse.json({ error: "wallet must be your 0x wallet address." }, { status: 400 });
    if (!BADGE_RE.test(badge)) return NextResponse.json({ error: "badge must be your agent's Concordium badge (its token address)." }, { status: 400 });

    const blocked =
      (await limitOrNull(LIMITS.agentVerify, clientIp(req))) ?? (await limitOrNull(LIMITS.agentVerify, `wallet:${wallet.toLowerCase()}`));
    if (blocked) return blocked;

    const stored = await verifyAndStore(wallet, badge);
    return NextResponse.json(view(stored, wallet));
  } catch (err) {
    if (err instanceof RegistryUnavailable) {
      console.error("[v1/agents/verify]", err.message);
      return NextResponse.json({ error: "Couldn't reach Concordium's Agent Registry. Please try again in a minute." }, { status: 503 });
    }
    return serverError("v1/agents/verify", err, "Couldn't check the badge. Please try again.");
  }
}

export async function GET(req: NextRequest) {
  if (!concordiumVerifyEnabled()) return off();
  try {
    const wallet = (req.nextUrl.searchParams.get("wallet") ?? "").trim();
    if (!isAddress(wallet, { strict: false })) return NextResponse.json({ error: "Add ?wallet=0x… to the URL." }, { status: 400 });
    const blocked = await limitOrNull(LIMITS.externalBidRead, clientIp(req));
    if (blocked) return blocked;
    const stored = (await storedVerifications([wallet])).get(wallet.toLowerCase());
    return NextResponse.json(view(stored, wallet));
  } catch (err) {
    return serverError("v1/agents/verify", err, "Couldn't read the verification. Please try again.");
  }
}
