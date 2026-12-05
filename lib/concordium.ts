/**
 * Concordium Agent Registry client: is a verified human behind this outside agent's wallet?
 *
 * Switched on by CONCORDIUM_VERIFY=1 (off: every function here is a no-op, so production is
 * unaffected until migration 0016 is applied and the setting is turned on).
 * Reads the hosted registry service (CONCORDIUM_REGISTRY_URL, default the official host) on
 * CONCORDIUM_NETWORK (testnet by default; mainnet once Attnn. registers there). No keys, no
 * writes on Concordium: only reads. The verdict rules are in lib/concordium-rules.ts.
 */
import { inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { agentVerifications } from "@/lib/db/schema";
import { evaluateBadge, type BadgeVerdict } from "@/lib/concordium-rules";

export const DEFAULT_REGISTRY_URL = "https://agent-registry-mcp.concordium.com";
/** A stored verdict older than this is checked again before a new bid uses it. */
export const RECHECK_AFTER_MS = 24 * 60 * 60 * 1000;
/** A verified label older than this (no re-check since) stops showing. */
export const SHOW_FOR_MS = 7 * 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 8000;

export function concordiumVerifyEnabled(): boolean {
  return process.env.CONCORDIUM_VERIFY === "1";
}
export function concordiumNetwork(): "mainnet" | "testnet" {
  return process.env.CONCORDIUM_NETWORK === "mainnet" ? "mainnet" : "testnet";
}
function registryUrl(): string {
  return (process.env.CONCORDIUM_REGISTRY_URL || DEFAULT_REGISTRY_URL).replace(/\/+$/, "");
}

/** The registry couldn't be read (network, 5xx, not JSON): no verdict either way. */
export class RegistryUnavailable extends Error {}

async function getJson(path: string): Promise<{ status: number; body: unknown }> {
  const url = `${registryUrl()}${path}${path.includes("?") ? "&" : "?"}network=${concordiumNetwork()}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
  } catch (err) {
    throw new RegistryUnavailable(`registry unreachable: ${(err as Error).message}`);
  }
  if (res.status >= 500) throw new RegistryUnavailable(`registry answered ${res.status}`);
  const body = await res.json().catch(() => {
    throw new RegistryUnavailable("registry answered without JSON");
  });
  return { status: res.status, body };
}

/**
 * Checks `badge` against the registry for `wallet`. Throws RegistryUnavailable when the
 * registry can't be read, so a temporary outage never overwrites an earlier verdict.
 */
export async function checkAgentBadge(badge: string, wallet: string): Promise<BadgeVerdict> {
  const id = encodeURIComponent(badge);
  const [check, agent] = await Promise.all([getJson(`/v1/check-badge/${id}`), getJson(`/v1/agent-by-token-address/${id}`)]);
  // A 4xx means "no such badge" or "no such agent": a verdict (not verified), not an outage.
  return evaluateBadge(check.status < 400 ? check.body : null, agent.status < 400 ? agent.body : null, wallet);
}

export interface StoredVerification {
  walletAddress: string;
  badge: string;
  network: string;
  verified: boolean;
  ownerAccount: string | null;
  agentTokenId: string | null;
  reasons: string[];
  checkedAt: Date;
}

/** Runs the check and stores the verdict (one row per wallet; a new badge replaces the old). */
export async function verifyAndStore(wallet: string, badge: string): Promise<StoredVerification> {
  const walletAddress = wallet.toLowerCase();
  const v = await checkAgentBadge(badge, walletAddress);
  const row = {
    walletAddress,
    badge,
    network: concordiumNetwork(),
    verified: v.verified,
    ownerAccount: v.owner,
    agentTokenId: v.tokenId,
    reasons: v.reasons,
    checkedAt: new Date(),
  };
  await db
    .insert(agentVerifications)
    .values(row)
    .onConflictDoUpdate({
      target: agentVerifications.walletAddress,
      set: { ...row, checkedAt: sql`now()` },
    });
  return row;
}

/** Stored verdicts for these wallets on the current network. Empty when switched off or unreadable. */
export async function storedVerifications(wallets: string[]): Promise<Map<string, StoredVerification>> {
  const out = new Map<string, StoredVerification>();
  if (!concordiumVerifyEnabled() || wallets.length === 0) return out;
  try {
    const rows = await db.query.agentVerifications.findMany({
      where: inArray(agentVerifications.walletAddress, [...new Set(wallets.map((w) => w.toLowerCase()))]),
    });
    for (const r of rows) if (r.network === concordiumNetwork()) out.set(r.walletAddress, { ...r, reasons: r.reasons ?? [] });
  } catch (err) {
    console.error("[concordium] couldn't read stored verifications", err);
  }
  return out;
}

/** What a creator sees: verified only while the last successful check is recent enough. */
export function showsVerified(v: StoredVerification | undefined, now = Date.now()): boolean {
  return !!v && v.verified && now - v.checkedAt.getTime() < SHOW_FOR_MS;
}

/**
 * Before a new bid uses a stored verdict: re-check it if it's older than RECHECK_AFTER_MS.
 * Best-effort: a failed re-check keeps the stored verdict (which then ages out on its own).
 */
export async function refreshIfStale(wallet: string): Promise<StoredVerification | undefined> {
  const current = (await storedVerifications([wallet])).get(wallet.toLowerCase());
  if (!current || Date.now() - current.checkedAt.getTime() < RECHECK_AFTER_MS) return current;
  try {
    return await verifyAndStore(wallet, current.badge);
  } catch (err) {
    console.error("[concordium] re-check failed; keeping the stored verdict", err);
    return current;
  }
}
