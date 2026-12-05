/**
 * Concordium Agent Registry client: is a verified human behind this outside agent's wallet?
 *
 * Switched on by CONCORDIUM_VERIFY=1 (off: every function here is a no-op, so production is
 * unaffected until migration 0016 is applied and the setting is turned on).
 * Reads the hosted registry service's MCP endpoint (CONCORDIUM_REGISTRY_URL + /mcp, default the
 * official host) on CONCORDIUM_NETWORK (testnet by default): agent_by_token_address, check_badge
 * and owner_of_key, the tools Concordium's own docs and other teams use (the REST twins exist only
 * for check_badge). No keys, no writes on Concordium: only reads. The verdict rules are in
 * lib/concordium-rules.ts.
 */
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { agentVerifications } from "@/lib/db/schema";
import {
  agentExternalKey,
  badgeRegistryProblem,
  evaluateBadge,
  type BadgeVerdict,
  type ConcordiumNetwork,
} from "@/lib/concordium-rules";

export const DEFAULT_REGISTRY_URL = "https://agent-registry-mcp.concordium.com";
/** A stored verdict older than this is checked again before a new bid uses it. */
export const RECHECK_AFTER_MS = 24 * 60 * 60 * 1000;
/** A verified label older than this (no re-check since) stops showing. */
export const SHOW_FOR_MS = 7 * 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 8000;

export function concordiumVerifyEnabled(): boolean {
  return process.env.CONCORDIUM_VERIFY === "1";
}
export function concordiumNetwork(): ConcordiumNetwork {
  return process.env.CONCORDIUM_NETWORK === "mainnet" ? "mainnet" : "testnet";
}
function registryUrl(): string {
  return (process.env.CONCORDIUM_REGISTRY_URL || DEFAULT_REGISTRY_URL).replace(/\/+$/, "");
}

/** The registry couldn't be read (network, HTTP error, tool error, not JSON): no verdict either way. */
export class RegistryUnavailable extends Error {}

/**
 * One tool call on the registry's MCP endpoint (JSON-RPC 2.0, stateless Streamable HTTP: the
 * answer is JSON or one server-sent event). Returns the tool's text result parsed as JSON (null
 * for "null"). Anything else throws RegistryUnavailable: a failed read is never a verdict.
 */
async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${registryUrl()}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (err) {
    throw new RegistryUnavailable(`registry unreachable (${name}): ${(err as Error).message}`);
  }
  if (!res.ok) throw new RegistryUnavailable(`registry answered ${res.status} (${name})`);
  let text = await res.text();
  if (/^\s*(event|data|id):/m.test(text) && !text.trimStart().startsWith("{")) {
    const events = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean);
    text = events.at(-1) ?? "";
  }
  let message: { error?: { message?: string }; result?: { isError?: boolean; content?: { type?: string; text?: string }[] } };
  try {
    message = JSON.parse(text);
  } catch {
    throw new RegistryUnavailable(`registry answered without JSON (${name})`);
  }
  if (message.error) throw new RegistryUnavailable(`registry error (${name}): ${String(message.error.message ?? "").slice(0, 120)}`);
  const out = (message.result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
  if (message.result?.isError) throw new RegistryUnavailable(`registry tool error (${name}): ${out.slice(0, 120)}`);
  if (!out || out.trim() === "null") return null;
  try {
    return JSON.parse(out);
  } catch {
    throw new RegistryUnavailable(`registry answered without JSON (${name})`);
  }
}

/**
 * Checks `badge` against the registry for `wallet` (the five checks in lib/concordium-rules.ts).
 * Throws RegistryUnavailable when the registry can't be read, so a temporary outage never
 * overwrites an earlier verdict.
 */
export async function checkAgentBadge(badge: string, wallet: string): Promise<BadgeVerdict> {
  const network = concordiumNetwork();
  // Check 1 first, locally: a badge from any other contract never reaches the registry.
  const problem = badgeRegistryProblem(badge, network);
  if (problem) return { verified: false, reasons: [problem], owner: null, tokenId: null };
  const [agent, check] = await Promise.all([
    callTool("agent_by_token_address", { token_address: badge, network }),
    callTool("check_badge", { id: badge, network }),
  ]);
  const key = agentExternalKey(agent);
  const binding = key ? await callTool("owner_of_key", { external_key: key, network }) : null;
  return evaluateBadge(badge, network, { agent, check, binding }, wallet);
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
export type VerifyResult = StoredVerification & {
  /** Set when the submitted badge failed and an earlier verified verdict (another badge) was kept. */
  rejected?: { badge: string; reasons: string[] };
};

/**
 * Checks `badge` for `wallet` and stores the verdict. Anyone may submit any wallet (no proof of
 * control), so a failing check for a *different* badge never replaces a verified verdict: otherwise
 * anyone could hide a real agent's label with a bad badge. Re-checking the same badge always
 * updates (a revoked agent loses its label), and a passing check always wins, since only the
 * wallet's own key can bind it to an agent.
 */
export async function verifyAndStore(wallet: string, badge: string): Promise<VerifyResult> {
  const walletAddress = wallet.toLowerCase();
  const network = concordiumNetwork();
  const v = await checkAgentBadge(badge, walletAddress);
  const row = {
    walletAddress,
    badge,
    network,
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
      ...(v.verified
        ? {}
        : {
            setWhere: sql`not (${agentVerifications.verified} and ${agentVerifications.network} = ${network} and ${agentVerifications.badge} <> ${badge})`,
          }),
    });
  const stored = await db.query.agentVerifications.findFirst({ where: eq(agentVerifications.walletAddress, walletAddress) });
  if (!stored) return row;
  const out: VerifyResult = { ...stored, reasons: stored.reasons ?? [] };
  if (stored.badge !== badge) out.rejected = { badge, reasons: v.reasons };
  return out;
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
