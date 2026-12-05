#!/usr/bin/env node
/**
 * READ-ONLY. Prints what Concordium's Agent Registry answers for a badge, so we can confirm the
 * response shapes lib/concordium-rules.ts reads, and whether a wallet would count as verified.
 *
 *   node scripts/concordium-check.mjs <badge> <wallet> [--network testnet|mainnet]
 *
 * Needs nothing else: no keys, no database. Run it on your own computer.
 */
const [badge, wallet] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const netArg = process.argv.indexOf("--network");
const network = netArg > -1 ? process.argv[netArg + 1] : "testnet";
const base = (process.env.CONCORDIUM_REGISTRY_URL || "https://agent-registry-mcp.concordium.com").replace(/\/+$/, "");
if (!badge || !wallet) {
  console.error("Usage: node scripts/concordium-check.mjs <badge> <wallet> [--network testnet|mainnet]");
  process.exit(1);
}

async function show(path) {
  const url = `${base}${path}?network=${network}`;
  try {
    const res = await fetch(url, { headers: { accept: "application/json" } });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    console.log(`\n=== GET ${url}\n    status ${res.status}\n`);
    console.log(typeof body === "string" ? body : JSON.stringify(body, null, 2));
    return body;
  } catch (err) {
    console.log(`\n=== GET ${url}\n    failed: ${err.message}`);
    return null;
  }
}

const check = await show(`/v1/check-badge/${encodeURIComponent(badge)}`);
const agent = await show(`/v1/agent-by-token-address/${encodeURIComponent(badge)}`);
const text = JSON.stringify(agent ?? {}).toLowerCase();
console.log("\n=== Quick read");
console.log("badge_valid:", check?.badge_valid);
console.log("wallet appears in the agent record:", text.includes(wallet.toLowerCase().replace(/^0x/, "")));
console.log("\nSend this whole output to the team so the parser can be confirmed against the live registry.");
