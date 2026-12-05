/**
 * "Verified by Concordium" for outside agents: the verdict rules. Pure, no database or network.
 * A wallet is verified only when the registry's badge check passes, the agent is Active and its
 * CIS-8 key binding is this exact wallet. Everything else fails closed.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:9/none"; // imported, never queried

const { evaluateBadge, extractEvmAddresses, BADGE_RE } = await import("../../lib/concordium-rules.ts");

const WALLET = "0xAbC0000000000000000000000000000000000a11";
const OTHER = "0x9990000000000000000000000000000000000999";
const goodCheck = { badge_valid: true, issues: [], checks: { hash_matches_on_chain: true, extension_conformant: true } };
const agent = (over: Record<string, unknown> = {}) => ({
  token_id: "1575",
  owner: "3MCdY7giMDgcEgYwoVrcvHk1EuMpKgAreMsKiy7cLJFRfhcn44",
  status: "Active",
  external_reference: { kind: "Cis8", key: { namespace: "eip155:8453", key_type: "secp256k1", address: WALLET } },
  ...over,
});

describe("evaluateBadge", () => {
  test("a passing badge, an Active agent and a key binding to this wallet: verified", () => {
    const v = evaluateBadge(goodCheck, agent(), WALLET.toLowerCase());
    assert.equal(v.verified, true);
    assert.deepEqual(v.reasons, []);
    assert.equal(v.owner, "3MCdY7giMDgcEgYwoVrcvHk1EuMpKgAreMsKiy7cLJFRfhcn44");
    assert.equal(v.tokenId, "1575");
  });

  test("the wallet comparison ignores letter case", () => {
    assert.equal(evaluateBadge(goodCheck, agent(), WALLET.toUpperCase().replace("0X", "0x")).verified, true);
  });

  test("someone else's badge: the linked key is a different wallet, not verified", () => {
    const v = evaluateBadge(goodCheck, agent(), OTHER);
    assert.equal(v.verified, false);
    assert.match(v.reasons.join(" "), /different wallet/);
  });

  test("badge_valid false, or any issue, or a card hash mismatch: not verified", () => {
    assert.equal(evaluateBadge({ badge_valid: false }, agent(), WALLET).verified, false);
    assert.equal(evaluateBadge({ badge_valid: true, issues: ["card unreachable"] }, agent(), WALLET).verified, false);
    assert.equal(evaluateBadge({ badge_valid: true, issues: [], checks: { hash_matches_on_chain: false } }, agent(), WALLET).verified, false);
  });

  test("a revoked or unknown agent: not verified", () => {
    assert.equal(evaluateBadge(goodCheck, agent({ status: "Revoked" }), WALLET).verified, false);
    assert.equal(evaluateBadge(goodCheck, agent({ status: undefined }), WALLET).verified, false);
    assert.equal(evaluateBadge(goodCheck, null, WALLET).verified, false);
  });

  test("no external key, or a non-CIS-8 reference (a platform handle): not verified", () => {
    assert.equal(evaluateBadge(goodCheck, agent({ external_reference: undefined }), WALLET).verified, false);
    const handle = agent({ external_reference: { kind: "Cis10", key: { platform: "x", handle: WALLET } } });
    assert.equal(evaluateBadge(goodCheck, handle, WALLET).verified, false);
  });

  test("an empty or malformed registry answer never verifies", () => {
    for (const c of [null, undefined, "ok", [], {}, { badge_valid: "true" }]) {
      assert.equal(evaluateBadge(c, agent(), WALLET).verified, false);
    }
  });

  test("a wrapped agent record ({ agent: … }) and enum-shaped status/kind are read the same", () => {
    const wrapped = { agent: agent({ status: { Active: {} }, external_reference: { kind: { Cis8: { address: WALLET } } } }) };
    assert.equal(evaluateBadge(goodCheck, wrapped, WALLET).verified, true);
  });
});

describe("extractEvmAddresses", () => {
  test("finds 20-byte addresses as hex, with or without 0x, anywhere inside", () => {
    const got = extractEvmAddresses({ a: { b: ["x", "abc0000000000000000000000000000000000a11"] } });
    assert.ok(got.has(WALLET.toLowerCase()));
  });

  test("turns an uncompressed public key into its address", () => {
    // Private key 1: a well-known secp256k1 test vector.
    const pub = "0479be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8";
    assert.ok(extractEvmAddresses({ public_key: pub }).has("0x7e5f4552091a69125d5dfcb7b8c2659029395bdf"));
  });

  test("reads a byte-array address", () => {
    const bytes = Array.from({ length: 20 }, (_, i) => (i === 19 ? 0x11 : 0));
    assert.ok(extractEvmAddresses({ key: bytes }).has("0x0000000000000000000000000000000000000011"));
  });
});

describe("BADGE_RE", () => {
  test("accepts Base58 badges and rejects anything else", () => {
    assert.ok(BADGE_RE.test("JyP9YJY7vGJzz77VkQFFw"));
    assert.ok(BADGE_RE.test("3MCdY7giMDgcEgYwoVrcvHk1EuMpKgAreMsKiy7cLJFRfhcn44"));
    for (const bad of ["", "short", "has space here x", "0OIl0OIl0OIl", "../../admin", "JyP9YJY7vGJzz77VkQFFw?x=1"]) {
      assert.equal(BADGE_RE.test(bad), false, bad);
    }
  });
});
