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

const WALLET = "0xabc0000000000000000000000000000000000a11";
const OTHER = "0x9990000000000000000000000000000000000999";
const BADGE = "JyP9YJY7vGJzz77VkQFFw";

// The registry at the network edge. `registry` decides what it answers.
const registry = {
  status: 200,
  badgeValid: true,
  agentStatus: "Active",
  boundTo: WALLET,
  calls: [] as string[],
};
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (!url.startsWith("https://registry.test/")) return realFetch(input, init);
  registry.calls.push(url);
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (registry.status !== 200) return json(registry.status, { error: "down" });
  if (url.includes("/v1/check-badge/")) return json(200, { badge_valid: registry.badgeValid, issues: [], checks: { hash_matches_on_chain: true } });
  if (url.includes("/v1/agent-by-token-address/")) {
    return json(200, {
      token_id: "1514",
      owner: "43JZTBYtNQmzy9JfG8x7TyTo5hdLhvYd4HR1x4HLyCBpfgTZkt",
      status: registry.agentStatus,
      external_reference: { kind: "Cis8", key: { namespace: "eip155:5042002", address: registry.boundTo } },
    });
  }
  return json(404, { error: "not found" });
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
  Object.assign(registry, { status: 200, badgeValid: true, agentStatus: "Active", boundTo: WALLET, calls: [] });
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
    assert.ok(registry.calls.every((u) => u.includes("network=testnet")));
    const [row] = await db.select().from(agentVerifications);
    assert.equal(row!.verified, true);
    assert.equal(row!.badge, BADGE);
    assert.equal(row!.ownerAccount, "43JZTBYtNQmzy9JfG8x7TyTo5hdLhvYd4HR1x4HLyCBpfgTZkt");
  });

  test("someone else's badge (bound to another wallet) never verifies this one", async () => {
    registry.boundTo = OTHER;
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

  test("a registry outage answers 503 and keeps the earlier verdict", async () => {
    assert.equal((await (await post({ wallet: WALLET, badge: BADGE })).json()).verified, true);
    registry.status = 502;
    const res = await post({ wallet: WALLET, badge: BADGE });
    assert.equal(res.status, 503);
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
