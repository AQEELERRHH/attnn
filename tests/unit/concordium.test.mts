/**
 * "Verified by Concordium" for outside agents: the verdict rules. Pure, no database or network.
 * A wallet is verified only when Concordium's five verifier checks pass (trusted registry, active,
 * same URL, same bytes, same owner) and the agent's CIS-8 key is this exact wallet. Everything
 * else fails closed. The badges below are real testnet badges (AfriRadar's and the Workshop 6
 * example), so badge decoding is checked against the live format.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";

process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:9/none"; // imported, never queried

const {
  evaluateBadge,
  decodeBadge,
  encodeBadge,
  badgeRegistryProblem,
  sameAccount,
  accountAlias,
  evmAddressOfKey,
  BADGE_RE,
} = await import("../../lib/concordium-rules.ts");

const ACCOUNT = privateKeyToAccount(`0x${"01".repeat(32)}`);
const OTHER_ACCOUNT = privateKeyToAccount(`0x${"02".repeat(32)}`);
const WALLET = ACCOUNT.address; // checksummed
const OWNER = "4mX6mBtX2FUgoW8hMio2hcjZsh57hcPG2gN9vTi71bYrb5FoTj";
const STRANGER = "2yR1ck8SshaDaK1QbjkRbafjoRtzSVJ1LSSyn23AdkWazZ4Rqh";
const BADGE = encodeBadge(BigInt(12802), BigInt(0), BigInt(1514));
const HASH = "ab".repeat(32);

const key = (publicKey: string = ACCOUNT.publicKey, over: Record<string, unknown> = {}) => ({
  namespace: "eip155:5042002",
  key_type: "secp256k1-uncompressed",
  public_key_hex: publicKey.replace(/^0x/, ""),
  ...over,
});
const agent = (over: Record<string, unknown> = {}) => ({
  network: "testnet",
  token_address: BADGE,
  token_id: "1514",
  owner_account: OWNER,
  agent_uri: "https://agent.example/.well-known/agent-card.json",
  metadata_hash_hex: HASH,
  status: "Active",
  external_reference: { key: key() },
  ...over,
});
const check = (over: Record<string, unknown> = {}) => ({
  badge_valid: true,
  issues: [],
  checks: { hash_matches_on_chain: true, extension_conformant: true, verification_present: true },
  ...over,
});
const binding = (over: Record<string, unknown> = {}) => ({ owner_account: OWNER, status: "Active", ...over });
const answers = (over: Partial<{ agent: unknown; check: unknown; binding: unknown }> = {}) => ({
  agent: agent(),
  check: check(),
  binding: binding(),
  ...over,
});

describe("badge decoding (check 1, done here, trusting no service)", () => {
  test("real testnet badges decode to the official CIS-8004 contract and their token ids", () => {
    const cases: [string, string][] = [
      ["JyP9X8gWYrGYjfB3DkZch", "1708"],
      ["JyP9X9mzUsmUZnQoYUytX", "1709"],
      ["JyP9XE9vCymBtHMwCFfsH", "1713"],
      ["JyP9XGLt52m3YXqZNN9G9", "1715"],
      ["JyP9UhTu6PeHXpm6LAhSy", "43"],
    ];
    for (const [badge, id] of cases) {
      assert.deepEqual(decodeBadge(badge), { index: BigInt(12802), subindex: BigInt(0), tokenId: id }, badge);
      assert.equal(encodeBadge(BigInt(12802), BigInt(0), BigInt(id)), badge);
      assert.equal(badgeRegistryProblem(badge, "testnet"), null);
    }
  });

  test("a badge from another contract, the other network or with a bad checksum is refused", () => {
    assert.match(badgeRegistryProblem(encodeBadge(BigInt(99), BigInt(0), BigInt(1)), "testnet")!, /official/);
    assert.match(badgeRegistryProblem("JyP9X8gWYrGYjfB3DkZch", "mainnet")!, /official.*mainnet/);
    assert.equal(badgeRegistryProblem(encodeBadge(BigInt(10082), BigInt(0), BigInt(7)), "mainnet"), null);
    assert.equal(decodeBadge("JyP9X8gWYrGYjfB3DkZcj"), null, "one character changed");
    assert.match(badgeRegistryProblem("JyP9X8gWYrGYjfB3DkZcj", "testnet")!, /valid/);
  });

  test("BADGE_RE accepts Base58 only", () => {
    assert.ok(BADGE_RE.test("JyP9X8gWYrGYjfB3DkZch"));
    assert.ok(!BADGE_RE.test("../../admin"));
    assert.ok(!BADGE_RE.test("0OIl0OIl0OIl"));
  });
});

describe("accounts and keys", () => {
  test("accounts compare alias-safe: an alias is the same account, another account isn't", () => {
    const alias = accountAlias(OWNER, 0xabcdef)!;
    assert.notEqual(alias, OWNER);
    assert.ok(sameAccount(OWNER, alias));
    assert.ok(sameAccount(`ccd:4221332d34e1694168c2a0c0b3fd0f27:${OWNER}`, OWNER), "CAIP-10 form");
    assert.ok(!sameAccount(OWNER, STRANGER));
    assert.ok(!sameAccount(OWNER, "not an account"));
    assert.ok(!sameAccount(OWNER, null));
  });

  test("an uncompressed secp256k1 key on an EVM namespace gives its address; anything else none", () => {
    const want = WALLET.toLowerCase();
    assert.equal(evmAddressOfKey(key()), want);
    assert.equal(evmAddressOfKey(key(ACCOUNT.publicKey.slice(4))), want, "without the 04 prefix");
    assert.equal(evmAddressOfKey(key(undefined, { namespace: "eip155" })), want);
    assert.equal(evmAddressOfKey(key(undefined, { namespace: "solana:mainnet" })), null);
    assert.equal(evmAddressOfKey(key(undefined, { key_type: "secp256k1-compressed" })), null);
    assert.equal(evmAddressOfKey(key(undefined, { key_type: "ed25519" })), null);
    assert.equal(evmAddressOfKey(key("04" + "zz".repeat(64))), null);
    assert.equal(evmAddressOfKey(null), null);
  });
});

describe("evaluateBadge", () => {
  test("all five checks pass and the key is this wallet: verified", () => {
    const v = evaluateBadge(BADGE, "testnet", answers(), WALLET.toLowerCase());
    assert.deepEqual(v.reasons, []);
    assert.equal(v.verified, true);
    assert.equal(v.owner, OWNER);
    assert.equal(v.tokenId, "1514");
  });

  test("the wallet comparison ignores letter case", () => {
    assert.equal(evaluateBadge(BADGE, "testnet", answers(), WALLET.toUpperCase().replace("0X", "0x")).verified, true);
  });

  test("someone else's badge (its key is another wallet) never verifies this one", () => {
    const v = evaluateBadge(BADGE, "testnet", answers({ agent: agent({ external_reference: { key: key(OTHER_ACCOUNT.publicKey) } }) }), WALLET);
    assert.equal(v.verified, false);
    assert.match(v.reasons.join(" "), /different wallet/);
  });

  test("check 1: a record for another token than the badge is refused", () => {
    assert.equal(evaluateBadge(BADGE, "testnet", answers({ agent: agent({ token_id: "9" }) }), WALLET).verified, false);
    assert.equal(evaluateBadge(BADGE, "testnet", answers({ agent: agent({ token_address: "JyP9X8gWYrGYjfB3DkZch" }) }), WALLET).verified, false);
    const foreign = evaluateBadge(encodeBadge(BigInt(5), BigInt(0), BigInt(1514)), "testnet", answers(), WALLET);
    assert.equal(foreign.verified, false);
    assert.match(foreign.reasons.join(" "), /official/);
  });

  test("check 2: a revoked or unknown status is refused", () => {
    for (const status of ["Revoked", "active", undefined]) {
      const v = evaluateBadge(BADGE, "testnet", answers({ agent: agent({ status }) }), WALLET);
      assert.equal(v.verified, false, String(status));
      assert.match(v.reasons.join(" "), /isn't active/);
    }
  });

  test("checks 3 and 4: no anchored card, a failed badge check or a changed card is refused", () => {
    assert.equal(evaluateBadge(BADGE, "testnet", answers({ agent: agent({ agent_uri: null }) }), WALLET).verified, false);
    assert.equal(evaluateBadge(BADGE, "testnet", answers({ agent: agent({ metadata_hash_hex: null }) }), WALLET).verified, false);
    assert.equal(evaluateBadge(BADGE, "testnet", answers({ check: check({ badge_valid: false }) }), WALLET).verified, false);
    const changed = evaluateBadge(BADGE, "testnet", answers({ check: check({ checks: { hash_matches_on_chain: false } }) }), WALLET);
    assert.equal(changed.verified, false);
    assert.match(changed.reasons.join(" "), /hash_matches_on_chain/);
    assert.equal(evaluateBadge(BADGE, "testnet", answers({ check: check({ issues: [{ severity: "error", message: "x" }] }) }), WALLET).verified, false);
    assert.equal(evaluateBadge(BADGE, "testnet", answers({ check: check({ issues: [{ message: "no severity" }] }) }), WALLET).verified, false);
    assert.equal(evaluateBadge(BADGE, "testnet", answers({ check: null }), WALLET).verified, false);
  });

  test("a warning from Concordium's check doesn't block a badge that passed", () => {
    assert.equal(evaluateBadge(BADGE, "testnet", answers({ check: check({ issues: [{ severity: "warning", message: "x" }] }) }), WALLET).verified, true);
  });

  test("check 5: the key must be bound in CIS-8, active, to the agent's own owner (alias-safe)", () => {
    const unbound = evaluateBadge(BADGE, "testnet", answers({ binding: null }), WALLET);
    assert.equal(unbound.verified, false);
    assert.match(unbound.reasons.join(" "), /no binding/);
    assert.equal(evaluateBadge(BADGE, "testnet", answers({ binding: binding({ owner_account: STRANGER }) }), WALLET).verified, false);
    assert.equal(evaluateBadge(BADGE, "testnet", answers({ binding: binding({ status: "Revoked" }) }), WALLET).verified, false);
    assert.equal(evaluateBadge(BADGE, "testnet", answers({ binding: binding({ owner_account: accountAlias(OWNER, 7) }) }), WALLET).verified, true);
  });

  test("no agent, no key, or a key we can't read: not verified, with a reason", () => {
    for (const a of [null, {}, "nope"]) assert.equal(evaluateBadge(BADGE, "testnet", answers({ agent: a }), WALLET).verified, false);
    const noKey = evaluateBadge(BADGE, "testnet", answers({ agent: agent({ external_reference: null }) }), WALLET);
    assert.match(noKey.reasons.join(" "), /no external key/);
    const compressed = evaluateBadge(BADGE, "testnet", answers({ agent: agent({ external_reference: { key: key(undefined, { key_type: "secp256k1-compressed" }) } }) }), WALLET);
    assert.equal(compressed.verified, false);
    assert.match(compressed.reasons.join(" "), /uncompressed/);
  });
});

describe("live registry answers (AfriRadar's demo buyer, testnet, 5 Dec 2026)", () => {
  // Recorded with scripts/concordium-check.mjs against agent-registry-mcp.concordium.com.
  const liveBadge = "JyP9X9mzUsmUZnQoYUytX";
  const liveOwner = "4mX6mBtX2FUgoW8hMio2hcjZsh57hcPG2gN9vTi71bYrb5FoTj";
  const hash = "aab761c9c4236a83fc9094cc947abee0e5a73357cc17d146cc9bd0c774a88342";
  const solanaKey = { namespace: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", key_type: "ed25519", public_key_hex: "161c2f082ef81395bd0b194e34090b5b7cfd1564c639716ece38e29dbcfe66d6" };
  const liveAgent = (k: unknown = solanaKey) => ({
    network: "testnet", token_address: liveBadge, token_id: "1709", token_id_u64: 1709, owner_account: liveOwner,
    agent_uri: "https://api.afriradar.com/agents/buyer.json", metadata_hash_hex: hash,
    external_reference: { contract_address: { index: 12801, subindex: 0 }, kind: "Cis8", key: k },
    agent_wallet: liveOwner, status: "Active", registered_at: "2026-12-03T17:20:04.605+00:00",
  });
  const liveCheck = {
    token_id: 1709, token_address: liveBadge, agent_uri: "https://api.afriradar.com/agents/buyer.json", http_status: 200, card_sha256: hash,
    on_chain: { owner_account: liveOwner, status: "Active", agent_uri: "https://api.afriradar.com/agents/buyer.json", metadata_hash_hex: hash },
    checks: {
      on_chain_agent_found: true, status_active: true, has_agent_uri: true, card_fetched: true, hash_matches_on_chain: true, badge_present: true,
      badge_embedding: "extension", badge_well_formed: true, token_address_matches: true, owner_matches: true, contracts_match: true,
      verify_present: true, extension_conformant: true, verification_present: true, verify_url_matches: true,
    },
    badge_valid: true, issues: [], network: "testnet",
    expected: { chain: "ccd:4221332d34e1694168c2a0c0b3fd0f27", contracts: { cis8004: "12802,0", cis8: "12801,0" } },
  };
  const liveBinding = (k: unknown = solanaKey) => ({
    network: "testnet", owner: liveOwner, external_key: k, proof_scheme: "solana-ed25519",
    metadata: [{ key: "agent", value: "AfriRadar demo buyer" }], status: "Active", last_updated: "2026-12-03T17:19:26.605+00:00",
  });

  test("a Solana-bound agent passes all five checks but can't vouch for an EVM wallet", () => {
    const v = evaluateBadge(liveBadge, "testnet", { agent: liveAgent(), check: liveCheck, binding: liveBinding() }, WALLET);
    assert.equal(v.verified, false);
    assert.equal(v.reasons.length, 1, v.reasons.join(" | "));
    assert.match(v.reasons[0]!, /isn't an EVM key/);
    assert.equal(v.owner, liveOwner);
    assert.equal(v.tokenId, "1709");
  });

  test("the same live shapes with an EVM key bound to the bidding wallet: verified", () => {
    const k = key();
    const v = evaluateBadge(liveBadge, "testnet", { agent: liveAgent(k), check: liveCheck, binding: liveBinding(k) }, WALLET);
    assert.deepEqual(v.reasons, []);
    assert.equal(v.verified, true);
  });
});

describe("live registry answers (Attnn. demo bidder #1773, testnet, 5 Dec 2026)", () => {
  // Recorded with scripts/concordium-check.mjs: an EVM-bound agent, card pinned, binding active.
  const badge = "JyP9YMpp6XgsfmcsMRBL8";
  const owner = "4nh4opMNaeFi93yuUkeigCXw3L8rnjAf9X5th1Y6T6zY3URbzf";
  const wallet = "0x2456453f8994cb980504612bc3f3c5f0ff3da418";
  const uri = "https://raw.githubusercontent.com/AQEELERRHH/attnn/d082e556656fdcd08556467b920a2da0b02ba3de/docs/agents/attnn-demo-bidder.json";
  const hash = "a46a07fcde20043872afc998ff761d6e5465c406b7ce44340506d9210df9ae9b";
  const agentRecord = {
    network: "testnet", token_address: badge, token_id: "1773", token_id_u64: 1773, owner_account: owner, agent_uri: uri, metadata_hash_hex: hash,
    external_reference: {
      contract_address: { index: 12801, subindex: 0 }, kind: "Cis8",
      key: { namespace: "eip155:1", key_type: "secp256k1-uncompressed", public_key_hex: "04c1a9fe094f4f0beedd4c6fd8452f021ee294b5cf0acc3d16346f600ad0a06ca9730a7dd2667b946a8df4ec9d00883a7f8fba4dd7e2de369c4a2c7a53c9504b8f" },
    },
    agent_wallet: owner, status: "Active", registered_at: "2026-12-05T12:50:16.604+00:00",
  };
  const badgeCheck = {
    token_id: 1773, token_address: badge, agent_uri: uri, http_status: 200, card_sha256: hash,
    on_chain: { owner_account: owner, status: "Active", agent_uri: uri, metadata_hash_hex: hash },
    checks: {
      on_chain_agent_found: true, status_active: true, has_agent_uri: true, card_fetched: true, hash_matches_on_chain: true, badge_present: true,
      badge_embedding: "extension", badge_well_formed: true, token_address_matches: true, owner_matches: true, contracts_match: true,
      verify_present: true, extension_conformant: true, verification_present: true, verify_url_matches: true,
    },
    badge_valid: true, issues: [], network: "testnet",
  };
  const keyBinding = {
    network: "testnet", owner,
    external_key: { namespace: "eip155:1", key_type: "secp256k1-compressed", public_key_hex: "03c1a9fe094f4f0beedd4c6fd8452f021ee294b5cf0acc3d16346f600ad0a06ca9" },
    proof_scheme: "ethereum-personal-sign", metadata: [{ key: "external_address", value: wallet }], status: "Active",
  };

  test("the demo bidder's wallet is verified", () => {
    const v = evaluateBadge(badge, "testnet", { agent: agentRecord, check: badgeCheck, binding: keyBinding }, wallet);
    assert.deepEqual(v.reasons, []);
    assert.equal(v.verified, true);
    assert.equal(v.tokenId, "1773");
    assert.equal(v.owner, owner);
  });

  test("any other wallet presenting the same badge is not", () => {
    assert.equal(evaluateBadge(badge, "testnet", { agent: agentRecord, check: badgeCheck, binding: keyBinding }, WALLET).verified, false);
  });
});
