/**
 * Concordium "Verified by Concordium" check for outside agents: the pure part, no network.
 *
 * An outside agent bids on Attnn. from its own EVM wallet (external bid API). It can show that
 * a verified person stands behind that wallet by giving us its badge (the agent's CIS-2 token
 * address in Concordium's CIS-8004 Agent Registry). We count the wallet as verified only when the
 * five checks Concordium set out for verifiers (Trusted Agents hackathon, Workshop 6) all pass,
 * and the agent's CIS-8 key is this exact wallet:
 *   1. Trusted registry: the badge decodes, here, to the official CIS-8004 contract for the
 *      network and to the agent's own token id.
 *   2. Active: the agent's on-chain status is Active (not revoked).
 *   3. Same URL and 4. same bytes: the agent has a card URL and hash anchored on chain, and
 *      Concordium's badge check (which fetches the card from that URL, hashes it and compares)
 *      passes with no failed check.
 *   5. Same owner: the CIS-8 registry holds the agent's external key, bound to the agent's own
 *      owner account (compared alias-safe: one account has 2^24 address aliases).
 *   And: that external key is a secp256k1 key whose EVM address is the bidding wallet.
 * Anything missing or unexpected means "not verified" (fail closed). The result is a label in the
 * creator's inbox only: it never moves money and never blocks a bid.
 */
import { sha256 } from "viem";
import { publicKeyToAddress } from "viem/accounts";

/** A badge is the agent's CIS-2 token address: Base58, no 0/O/I/l. */
export const BADGE_RE = /^[1-9A-HJ-NP-Za-km-z]{10,64}$/;

export type ConcordiumNetwork = "testnet" | "mainnet";

/** The official CIS-8004 Agent Registry contract on each network (Concordium docs). */
export const TRUSTED_REGISTRY: Record<ConcordiumNetwork, { index: bigint; subindex: bigint }> = {
  testnet: { index: BigInt(12802), subindex: BigInt(0) },
  mainnet: { index: BigInt(10082), subindex: BigInt(0) },
};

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
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

// ── Base58Check ─────────────────────────────────────────────────────────────────────────────
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58Decode(s: string): Uint8Array | null {
  let n = BigInt(0);
  for (const c of s) {
    const i = ALPHABET.indexOf(c);
    if (i < 0) return null;
    n = n * BigInt(58) + BigInt(i);
  }
  const out: number[] = [];
  while (n > BigInt(0)) {
    out.unshift(Number(n & BigInt(255)));
    n >>= BigInt(8);
  }
  for (const c of s) {
    if (c !== "1") break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}

function base58Encode(bytes: Uint8Array): string {
  let n = BigInt(0);
  for (const b of bytes) n = (n << BigInt(8)) | BigInt(b);
  let out = "";
  while (n > BigInt(0)) {
    out = ALPHABET[Number(n % BigInt(58))] + out;
    n /= BigInt(58);
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

const checksum = (body: Uint8Array) => sha256(sha256(body, "bytes"), "bytes").slice(0, 4);

/** Base58Check payload (version byte first), or null when the checksum is wrong. */
function base58CheckDecode(s: string): Uint8Array | null {
  const b = base58Decode(s);
  if (!b || b.length < 5) return null;
  const body = b.slice(0, -4);
  const sum = checksum(body);
  for (let i = 0; i < 4; i++) if (sum[i] !== b[b.length - 4 + i]) return null;
  return body;
}

function base58CheckEncode(body: Uint8Array): string {
  const out = new Uint8Array(body.length + 4);
  out.set(body);
  out.set(checksum(body), body.length);
  return base58Encode(out);
}

function readLeb128(b: Uint8Array, start: number): [bigint, number] | null {
  let v = BigInt(0);
  let shift = BigInt(0);
  for (let i = start; i < b.length && shift < BigInt(70); i++) {
    const byte = b[i]!;
    v |= BigInt(byte & 0x7f) << shift;
    shift += BigInt(7);
    if ((byte & 0x80) === 0) return [v, i + 1];
  }
  return null;
}

function leb128(n: bigint): number[] {
  const out: number[] = [];
  do {
    let byte = Number(n & BigInt(0x7f));
    n >>= BigInt(7);
    if (n > BigInt(0)) byte |= 0x80;
    out.push(byte);
  } while (n > BigInt(0));
  return out;
}

export interface DecodedBadge {
  index: bigint;
  subindex: bigint;
  /** The CIS-8004 token id (an unsigned 64-bit little-endian integer), as decimal text. */
  tokenId: string;
}

/**
 * A badge decoded locally, trusting no service: Base58Check of
 * 0x02 ‖ ULEB128(contract index) ‖ ULEB128(subindex) ‖ token id (8 bytes, little-endian).
 */
export function decodeBadge(badge: string): DecodedBadge | null {
  if (!BADGE_RE.test(badge)) return null;
  const body = base58CheckDecode(badge);
  if (!body || body[0] !== 2) return null;
  const a = readLeb128(body, 1);
  if (!a) return null;
  const b = readLeb128(body, a[1]);
  if (!b) return null;
  const id = body.slice(b[1]);
  if (id.length !== 8) return null;
  let v = BigInt(0);
  for (let k = 7; k >= 0; k--) v = (v << BigInt(8)) | BigInt(id[k]!);
  return { index: a[0], subindex: b[0], tokenId: v.toString() };
}

/** The badge for a CIS-8004 token (tests and scripts). */
export function encodeBadge(index: bigint, subindex: bigint, tokenId: bigint): string {
  const id: number[] = [];
  for (let k = 0; k < 8; k++) id.push(Number((tokenId >> BigInt(8 * k)) & BigInt(0xff)));
  return base58CheckEncode(Uint8Array.from([2, ...leb128(index), ...leb128(subindex), ...id]));
}

/** Why this badge can't be from the trusted registry on `network`, or null when it is. */
export function badgeRegistryProblem(badge: string, network: ConcordiumNetwork): string | null {
  const d = decodeBadge(badge);
  if (!d) return "This isn't a valid Concordium badge (CIS-2 token address).";
  const want = TRUSTED_REGISTRY[network];
  if (d.index !== want.index || d.subindex !== want.subindex) {
    return `This badge isn't from the official Concordium Agent Registry on ${network}.`;
  }
  return null;
}

// ── Concordium accounts ─────────────────────────────────────────────────────────────────────
/**
 * Whether two Concordium account addresses are the same account. An account address is
 * Base58Check of 0x01 ‖ 32 bytes, and every account has 2^24 aliases that share the first
 * 29 bytes, so only those are compared.
 */
export function sameAccount(a: unknown, b: unknown): boolean {
  const plain = (v: unknown) => (typeof v === "string" ? v.replace(/^ccd:[0-9a-f]{32}:/i, "") : "");
  const x = base58CheckDecode(plain(a));
  const y = base58CheckDecode(plain(b));
  if (!x || !y || x.length !== 33 || y.length !== 33 || x[0] !== 1 || y[0] !== 1) return false;
  for (let i = 1; i < 30; i++) if (x[i] !== y[i]) return false;
  return true;
}

/** An alias of an account address (tests): same first 29 bytes, last 3 replaced. */
export function accountAlias(account: string, n: number): string | null {
  const body = base58CheckDecode(account);
  if (!body || body.length !== 33 || body[0] !== 1) return null;
  const out = Uint8Array.from(body);
  out[30] = (n >> 16) & 0xff;
  out[31] = (n >> 8) & 0xff;
  out[32] = n & 0xff;
  return base58CheckEncode(out);
}

// ── External keys ───────────────────────────────────────────────────────────────────────────
/**
 * The EVM address of a CIS-8 external key ({ namespace, key_type, public_key_hex }), when it is
 * an uncompressed secp256k1 key on an EVM namespace (eip155…). Anything else is null: compressed
 * keys aren't decoded, so such a binding reads as "not verified".
 */
export function evmAddressOfKey(key: unknown): string | null {
  if (!isObj(key)) return null;
  const namespace = str(key.namespace) ?? "";
  const type = (str(key.key_type) ?? "").toLowerCase();
  const hex = (str(key.public_key_hex) ?? "").replace(/^0x/, "").toLowerCase();
  if (!namespace.startsWith("eip155")) return null;
  if (!type.includes("secp256k1") || !type.includes("uncompressed")) return null;
  const full = hex.length === 128 ? `04${hex}` : hex;
  if (!/^04[0-9a-f]{128}$/.test(full)) return null;
  try {
    return publicKeyToAddress(`0x${full}`).toLowerCase();
  } catch {
    return null;
  }
}

/** The external key an agent record names (its Cis8 external_reference), or null. */
export function agentExternalKey(agent: unknown): Obj | null {
  if (!isObj(agent)) return null;
  const ref = agent.external_reference ?? agent.externalReference;
  if (!isObj(ref)) return null;
  return isObj(ref.key) ? ref.key : null;
}

// ── The verdict ─────────────────────────────────────────────────────────────────────────────
export interface RegistryAnswers {
  /** `check_badge` (Concordium's own badge verdict). */
  check: unknown;
  /** `agent_by_token_address` (the on-chain CIS-8004 record), or null when there is none. */
  agent: unknown;
  /** `owner_of_key` for the agent's external key (the CIS-8 binding), or null when unbound. */
  binding: unknown;
}

const SAFE_NAME = /^[A-Za-z0-9_.-]{1,48}$/;

/** Decide from the registry's answers whether `wallet` is a verified agent's wallet. */
export function evaluateBadge(
  badge: string,
  network: ConcordiumNetwork,
  answers: RegistryAnswers,
  wallet: string,
): BadgeVerdict {
  const reasons: string[] = [];
  const want = wallet.toLowerCase();

  // 1. Trusted registry: decoded here, not taken from any service.
  const registryProblem = badgeRegistryProblem(badge, network);
  if (registryProblem) return { verified: false, reasons: [registryProblem], owner: null, tokenId: null };
  const decoded = decodeBadge(badge)!;

  const agent = isObj(answers.agent) && Object.keys(answers.agent).length > 0 ? answers.agent : null;
  if (!agent) {
    return { verified: false, reasons: ["The registry has no agent for this badge."], owner: null, tokenId: decoded.tokenId };
  }
  const tokenId = agent.token_id;
  if (tokenId === undefined || String(tokenId) !== decoded.tokenId) reasons.push("The registry's record is for a different agent than this badge.");
  if (agent.token_address !== undefined && agent.token_address !== badge) reasons.push("The registry's record is for a different agent than this badge.");
  const owner = str(agent.owner_account) ?? str(agent.owner);

  // 2. Active.
  if (agent.status !== "Active") reasons.push("The agent isn't active in the registry (revoked or unknown).");

  // 3. Same URL and 4. same bytes: anchored on chain, and Concordium's check of the card passes.
  if (!str(agent.agent_uri) || !/^[0-9a-fA-F]{64}$/.test(str(agent.metadata_hash_hex) ?? "")) {
    reasons.push("The agent has no Agent Card anchored on-chain.");
  }
  const check = isObj(answers.check) ? answers.check : null;
  if (!check || check.badge_valid !== true) reasons.push("Concordium's badge check didn't pass.");
  else {
    const failed = isObj(check.checks) ? Object.entries(check.checks).filter(([, v]) => v === false).map(([k]) => k) : [];
    if (failed.length > 0) {
      const names = failed.filter((k) => SAFE_NAME.test(k)).slice(0, 4);
      reasons.push(`Concordium's badge check failed${names.length ? ` (${names.join(", ")})` : ""}: the Agent Card isn't the one anchored on-chain.`);
    }
    const errors = Array.isArray(check.issues)
      ? check.issues.filter((i) => !(isObj(i) && typeof i.severity === "string" && /^(info|warn|warning|note)$/i.test(i.severity)))
      : [];
    if (errors.length > 0) reasons.push("Concordium's badge check reported problems with this badge.");
  }

  // The agent's external key must be this wallet.
  const key = agentExternalKey(agent);
  const keyAddress = evmAddressOfKey(key);
  if (!key) reasons.push("The agent has no external key linked, so it can't vouch for an EVM wallet.");
  else if (!keyAddress) reasons.push("The agent's linked key isn't an EVM key we can read (needs an uncompressed secp256k1 key).");
  else if (keyAddress !== want) reasons.push("The agent's linked key is a different wallet.");

  // 5. Same owner: the CIS-8 registry holds that key, bound to the agent's own owner.
  const binding = isObj(answers.binding) && Object.keys(answers.binding).length > 0 ? answers.binding : null;
  if (key) {
    if (!binding) reasons.push("The CIS-8 key registry holds no binding for the agent's key.");
    else {
      if (binding.status !== undefined && binding.status !== "Active") reasons.push("The agent's key binding isn't active.");
      const holder = binding.owner_account ?? binding.owner ?? binding.account;
      if (!owner || !sameAccount(holder, owner)) reasons.push("The agent and its key binding name different owners.");
    }
  }

  return { verified: reasons.length === 0, reasons: [...new Set(reasons)], owner, tokenId: decoded.tokenId };
}
