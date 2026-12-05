/**
 * "Verified by Concordium" for outside agents, end to end against a real Postgres, with
 * Concordium's Agent Registry faked at the network edge: the verdict is stored per wallet,
 * someone else's badge never verifies a wallet, a registry outage never overwrites an earlier
 * verdict, an old verdict stops showing, and the whole feature is off unless switched on.
 */
import "../helpers/env.mts";
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { installFakes } from "../helpers/fakes.mts";
import { closeDb, resetDatabase, truncateAll } from "../helpers/db.mts";

await installFakes();

process.env.CONCORDIUM_VERIFY = "1";
process.env.CONCORDIUM_NETWORK = "testnet";
process.env.CONCORDIUM_REGISTRY_URL = "https://registry.test";

const { privateKeyToAccount } = await import("viem/accounts");
const { encodeBadge } = await import("../../lib/concordium-rules.ts");

const ACCOUNT = privateKeyToAccount(`0x${"01".repeat(32)}`);
const OTHER_ACCOUNT = privateKeyToAccount(`0x${"02".repeat(32)}`);
const WALLET = ACCOUNT.address.toLowerCase();
const OWNER = "4mX6mBtX2FUgoW8hMio2hcjZsh57hcPG2gN9vTi71bYrb5FoTj";
const BADGE = encodeBadge(BigInt(12802), BigInt(0), BigInt(1514));

// The registry's MCP endpoint at the network edge. `registry` decides what it answers.
const registry = {
  status: 200,
  toolError: false,
  badgeValid: true,
  agentStatus: "Active",
  keyOf: ACCOUNT.publicKey as string,
  bindingOwner: OWNER as string | null,
  calls: [] as { tool: string; args: Record<string, unknown> }[],
};
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (!url.startsWith("https://registry.test/")) return realFetch(input, init);
  if (url !== "https://registry.test/mcp" || init?.method !== "POST") return new Response("not found", { status: 404 });
  const rpc = JSON.parse(String(init.body));
  const tool = rpc.params.name as string;
  registry.calls.push({ tool, args: rpc.params.arguments });
  if (registry.status !== 200) return new Response("down", { status: registry.status });
  const reply = (value: unknown) =>
    new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(value) }], isError: registry.toolError } })}\n\n`, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  if (tool === "agent_by_token_address") {
    return reply({
      network: "testnet",
      token_address: BADGE,
      token_id: "1514",
      owner_account: OWNER,
      agent_uri: "https://agent.example/card.json",
      metadata_hash_hex: "ab".repeat(32),
      status: registry.agentStatus,
      external_reference: { key: { namespace: "eip155:5042002", key_type: "secp256k1-uncompressed", public_key_hex: registry.keyOf.slice(2) } },
    });
  }
  if (tool === "check_badge") return reply({ badge_valid: registry.badgeValid, issues: [], checks: { hash_matches_on_chain: registry.badgeValid } });
  if (tool === "owner_of_key") return reply(registry.bindingOwner ? { owner_account: registry.bindingOwner, status: "Active" } : null);
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "unknown tool" } }), { status: 200 });
}) as typeof fetch;

const { NextRequest } = await import("next/server");
const { db } = await import("../../lib/db/client.ts");
const { agentVerifications } = await import("../../lib/db/schema.ts");
const { sql } = await import("drizzle-orm");
const route = await import("../../app/api/v1/agents/verify/route.ts");
const { showsVerified, storedVerifications } = await import("../../lib/concordium.ts");

let ip = 1;
const post = (body: unknown) =>
  route.POST(
    new NextRequest("http://localhost:3000/api/v1/agents/verify", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": `10.0.0.${ip++}` },
      body: JSON.stringify(body),
    }),
  );
const get = (wallet: string) => route.GET(new NextRequest(`http://localhost:3000/api/v1/agents/verify?wallet=${wallet}`, { headers: { "x-forwarded-for": "10.1.0.1" } }));

before(async () => {
  await resetDatabase();
});
beforeEach(async () => {
  await truncateAll();
  await db.delete(agentVerifications); // not one of the shared tables truncateAll clears
  Object.assign(registry, { status: 200, toolError: false, badgeValid: true, agentStatus: "Active", keyOf: ACCOUNT.publicKey, bindingOwner: OWNER, calls: [] });
  process.env.CONCORDIUM_VERIFY = "1";
});
after(async () => {
  globalThis.fetch = realFetch;
  await closeDb();
});

describe("POST /api/v1/agents/verify", () => {
  test("a badge bound to this wallet verifies it, on the configured network, and is stored", async () => {
    const res = await post({ wallet: WALLET.toUpperCase().replace("0X", "0x"), badge: BADGE });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.verified, true);
    assert.equal(body.wallet, WALLET);
    assert.equal(body.network, "testnet");
    assert.deepEqual(registry.calls.map((c) => c.tool).sort(), ["agent_by_token_address", "check_badge", "owner_of_key"]);
    assert.ok(registry.calls.every((c) => c.args.network === "testnet"));
    const [row] = await db.select().from(agentVerifications);
    assert.equal(row!.verified, true);
    assert.equal(row!.badge, BADGE);
    assert.equal(row!.ownerAccount, OWNER);
    assert.equal(row!.agentTokenId, "1514");
  });

  test("someone else's badge (bound to another wallet) never verifies this one", async () => {
    registry.keyOf = OTHER_ACCOUNT.publicKey;
    const body = await (await post({ wallet: WALLET, badge: BADGE })).json();
    assert.equal(body.verified, false);
    assert.match(body.reasons.join(" "), /different wallet/);
  });

  test("a revoked agent or a failed badge check is stored as not verified", async () => {
    registry.agentStatus = "Revoked";
    assert.equal((await (await post({ wallet: WALLET, badge: BADGE })).json()).verified, false);
    registry.agentStatus = "Active";
    registry.badgeValid = false;
    assert.equal((await (await post({ wallet: WALLET, badge: BADGE })).json()).verified, false);
    const [row] = await db.select().from(agentVerifications);
    assert.equal(row!.verified, false);
  });

  test("a failing badge from someone else can't hide a wallet's verified label", async () => {
    assert.equal((await (await post({ wallet: WALLET, badge: BADGE })).json()).verified, true);
    for (const other of [encodeBadge(BigInt(5), BigInt(0), BigInt(1514)), encodeBadge(BigInt(12802), BigInt(0), BigInt(9999))]) {
      const body = await (await post({ wallet: WALLET, badge: other })).json();
      assert.equal(body.verified, true, "the earlier verified verdict stands");
      assert.equal(body.badge, BADGE);
      assert.equal(body.submitted.badge, other);
      assert.equal(body.submitted.verified, false);
      const [row] = await db.select().from(agentVerifications);
      assert.equal(row!.verified, true);
      assert.equal(row!.badge, BADGE);
    }
  });

  test("re-checking the same badge still removes the label when the agent is revoked", async () => {
    assert.equal((await (await post({ wallet: WALLET, badge: BADGE })).json()).verified, true);
    registry.agentStatus = "Revoked";
    const body = await (await post({ wallet: WALLET, badge: BADGE })).json();
    assert.equal(body.verified, false);
    assert.equal(body.submitted, undefined);
    const [row] = await db.select().from(agentVerifications);
    assert.equal(row!.verified, false);
  });

  test("an unverified wallet's row can be replaced by any later check", async () => {
    registry.agentStatus = "Revoked";
    assert.equal((await (await post({ wallet: WALLET, badge: BADGE })).json()).verified, false);
    const other = encodeBadge(BigInt(5), BigInt(0), BigInt(1));
    const body = await (await post({ wallet: WALLET, badge: other })).json();
    assert.equal(body.badge, other);
    assert.equal(body.submitted, undefined);
  });

  test("a key bound to someone else's account, or not bound at all, is not verified", async () => {
    registry.bindingOwner = "2yR1ck8SshaDaK1QbjkRbafjoRtzSVJ1LSSyn23AdkWazZ4Rqh";
    assert.equal((await (await post({ wallet: WALLET, badge: BADGE })).json()).verified, false);
    registry.bindingOwner = null;
    const body = await (await post({ wallet: WALLET, badge: BADGE })).json();
    assert.equal(body.verified, false);
    assert.match(body.reasons.join(" "), /no binding/);
  });

  test("a badge from another registry contract is refused without asking the registry", async () => {
    const body = await (await post({ wallet: WALLET, badge: encodeBadge(BigInt(5), BigInt(0), BigInt(1514)) })).json();
    assert.equal(body.verified, false);
    assert.match(body.reasons.join(" "), /official/);
    assert.equal(registry.calls.length, 0);
  });

  test("a registry outage or tool error answers 503 and keeps the earlier verdict", async () => {
    assert.equal((await (await post({ wallet: WALLET, badge: BADGE })).json()).verified, true);
    registry.status = 502;
    assert.equal((await post({ wallet: WALLET, badge: BADGE })).status, 503);
    registry.status = 200;
    registry.toolError = true;
    assert.equal((await post({ wallet: WALLET, badge: BADGE })).status, 503);
    const [row] = await db.select().from(agentVerifications);
    assert.equal(row!.verified, true, "an outage must not erase a verified wallet");
  });

  test("bad input is refused before the registry is asked", async () => {
    assert.equal((await post({ wallet: "not-a-wallet", badge: BADGE })).status, 400);
    assert.equal((await post({ wallet: WALLET, badge: "../../admin" })).status, 400);
    assert.equal(registry.calls.length, 0);
  });

  test("switched off: 404 and no registry call", async () => {
    process.env.CONCORDIUM_VERIFY = "0";
    assert.equal((await post({ wallet: WALLET, badge: BADGE })).status, 404);
    assert.equal((await get(WALLET)).status, 404);
    assert.equal(registry.calls.length, 0);
  });
});

describe("stored verdicts", () => {
  test("GET returns the stored verdict, or not verified when there is none", async () => {
    assert.equal((await (await get(WALLET)).json()).verified, false);
    await post({ wallet: WALLET, badge: BADGE });
    const body = await (await get(WALLET)).json();
    assert.equal(body.verified, true);
    assert.equal(body.badge, BADGE);
  });

  test("a verified label stops showing once the last check is over 7 days old", async () => {
    await post({ wallet: WALLET, badge: BADGE });
    await db.execute(sql`update agent_verifications set checked_at = now() - interval '8 days'`);
    const v = (await storedVerifications([WALLET])).get(WALLET);
    assert.equal(showsVerified(v), false);
    assert.equal((await (await get(WALLET)).json()).verified, false);
  });

  test("a verdict from another network is ignored", async () => {
    await post({ wallet: WALLET, badge: BADGE });
    process.env.CONCORDIUM_NETWORK = "mainnet";
    try {
      assert.equal((await storedVerifications([WALLET])).size, 0);
    } finally {
      process.env.CONCORDIUM_NETWORK = "testnet";
    }
  });
});
