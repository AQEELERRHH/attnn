/**
 * Concordium "Verified by Concordium" check for outside agents: the pure part, no network.
 *
 * An outside agent bids on Attnn. from its own EVM wallet (external bid API). It can show that
 * a verified human stands behind that wallet by pointing us at its badge in Concordium's Agent
 * Registry (CIS-8004). We count the wallet as verified only when all of these hold:
 *   1. the registry's own badge check passes (badge_valid, no issues, card hash matches on-chain);
 *   2. the agent behind the badge is Active (not revoked);
 *   3. the agent's CIS-8 external reference (a key binding the registry proved cryptographically)
 *      is this exact wallet.
 * Anything missing or unexpected means "not verified" (fail closed). The result is a label in the
 * creator's inbox only: it never moves money and never blocks a bid.
 */
import { publicKeyToAddress } from "viem/accounts";

/** A badge is the agent's CIS-2 token address: Base58, no 0/O/I/l. */
export const BADGE_RE = /^[1-9A-HJ-NP-Za-km-z]{10,64}$/;

export interface BadgeVerdict {
  verified: boolean;
  /** Plain reasons when not verified (empty when verified). */
  reasons: string[];
  /** The Concordium account that owns the agent, when the registry reported one. */
  owner: string | null;
  tokenId: string | null;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const pick = (o: Obj, ...keys: string[]): unknown => {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
};

const HEX_ADDR = /^(0x)?[0-9a-fA-F]{40}$/;
const HEX_PUB_UNCOMPRESSED = /^(0x)?(04)?[0-9a-fA-F]{128}$/;

function bytesToHex(arr: unknown[]): string | null {
  if (!arr.every((n) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 255)) return null;
  return (arr as number[]).map((n) => n.toString(16).padStart(2, "0")).join("");
}

function fromHex(s: string, into: Set<string>) {
  if (HEX_ADDR.test(s)) {
    into.add(("0x" + s.replace(/^0x/, "")).toLowerCase());
    return;
  }
  if (HEX_PUB_UNCOMPRESSED.test(s)) {
    const body = s.replace(/^0x/, "");
    const full = body.length === 128 ? "04" + body : body;
    try {
      into.add(publicKeyToAddress(`0x${full}`).toLowerCase());
    } catch {
      /* not a valid key: ignore */
    }
  }
  // Compressed keys (33 bytes) are not decoded: such a binding reads as "not verified".
}

/**
 * Every EVM address an external-key value names: a 20-byte address, or an uncompressed
 * secp256k1 public key (turned into its address), as hex strings or byte arrays, anywhere inside.
 */
export function extractEvmAddresses(value: unknown, into = new Set<string>(), depth = 0): Set<string> {
  if (depth > 8 || value === null || value === undefined) return into;
  if (typeof value === "string") fromHex(value.trim(), into);
  else if (Array.isArray(value)) {
    const hex = value.length === 20 || value.length === 64 || value.length === 65 ? bytesToHex(value) : null;
    if (hex) fromHex(hex, into);
    else for (const v of value) extractEvmAddresses(v, into, depth + 1);
  } else if (isObj(value)) for (const v of Object.values(value)) extractEvmAddresses(v, into, depth + 1);
  return into;
}

/** The registry answers some lookups wrapped ({ agent: {...} } or { result: {...} }): unwrap one level. */
function unwrapAgent(agent: unknown): Obj | null {
  if (!isObj(agent)) return null;
  for (const k of ["agent", "result", "data"]) if (isObj(agent[k])) return agent[k] as Obj;
  return agent;
}

/**
 * Decide from the registry's badge check and the agent record whether `wallet` is verified.
 * `check` is the body of /v1/check-badge/<badge>; `agent` the agent record for that badge.
 */
export function evaluateBadge(check: unknown, agent: unknown, wallet: string): BadgeVerdict {
  const reasons: string[] = [];
  const want = wallet.toLowerCase();

  if (!isObj(check) || check.badge_valid !== true) reasons.push("The registry's badge check didn't pass.");
  else {
    if (Array.isArray(check.issues) && check.issues.length > 0) reasons.push("The registry reported issues with this badge.");
    const checks = isObj(check.checks) ? check.checks : null;
    if (checks && checks.hash_matches_on_chain === false) reasons.push("The agent card doesn't match the hash recorded on-chain.");
  }

  const rec = unwrapAgent(agent);
  let owner: string | null = null;
  let tokenId: string | null = null;
  if (!rec) reasons.push("The registry has no agent for this badge.");
  else {
    const status = pick(rec, "status", "agent_status");
    const statusText = typeof status === "string" ? status : isObj(status) ? Object.keys(status)[0] : "";
    if (!statusText || statusText.toLowerCase() !== "active") reasons.push("The agent isn't active in the registry (revoked or unknown).");
    const o = pick(rec, "owner", "owner_account", "ownerAccount");
    owner = typeof o === "string" ? o : null;
    const t = pick(rec, "token_id", "tokenId", "agent_id", "agentId");
    tokenId = typeof t === "string" || typeof t === "number" ? String(t) : null;

    const ref = pick(rec, "external_reference", "externalReference");
    if (!ref) reasons.push("The agent has no external key linked, so it can't vouch for an EVM wallet.");
    else {
      const kind = isObj(ref) ? pick(ref, "kind", "type") : undefined;
      const kindText = typeof kind === "string" ? kind : isObj(kind) ? Object.keys(kind)[0] : "";
      if (kindText && kindText.toLowerCase() !== "cis8") reasons.push("The agent's external reference isn't a CIS-8 key binding.");
      else if (!extractEvmAddresses(ref).has(want)) reasons.push("The agent's linked key is a different wallet.");
    }
  }

  return { verified: reasons.length === 0, reasons, owner, tokenId };
}
