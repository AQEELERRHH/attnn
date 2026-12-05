#!/usr/bin/env node
/**
 * READ-ONLY. Asks Concordium's Agent Registry (its MCP endpoint, the same three tools the app
 * calls) about a badge, prints the raw answers, and says which of the checks would pass for a
 * wallet. Use it to confirm the response shapes lib/concordium-rules.ts reads.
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

async function tool(name, args) {
  console.log(`\n=== ${name} ${JSON.stringify(args)}`);
  try {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    let text = await res.text();
    console.log(`    HTTP ${res.status}`);
    if (!text.trimStart().startsWith("{")) text = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).at(-1) ?? text;
    const msg = JSON.parse(text);
    if (msg.error) return console.log("    JSON-RPC error:", msg.error), undefined;
    const out = (msg.result?.content ?? []).map((c) => c.text ?? "").join("");
    if (msg.result?.isError) return console.log("    tool error:", out), undefined;
    const value = out && out !== "null" ? JSON.parse(out) : null;
    console.log(JSON.stringify(value, null, 2));
    return value;
  } catch (err) {
    console.log(`    failed: ${err.message}`);
    return undefined;
  }
}

const agent = await tool("agent_by_token_address", { token_address: badge, network });
const check = await tool("check_badge", { id: badge, network });
const key = agent?.external_reference?.key;
const binding = key ? await tool("owner_of_key", { external_key: key, network }) : null;

let verdict = null;
try {
  // Same rules the app uses (needs a TypeScript-aware node, e.g. node --experimental-strip-types).
  const { evaluateBadge } = await import("../lib/concordium-rules.ts");
  verdict = evaluateBadge(badge, network, { agent, check, binding }, wallet);
} catch {
  /* plain node: show the raw answers only */
}
console.log("\n=== Quick read");
console.log("status:", agent?.status, "| badge_valid:", check?.badge_valid, "| key:", key ? `${key.namespace} ${key.key_type}` : "none", "| binding owner:", binding?.owner_account ?? binding?.owner ?? null, "| agent owner:", agent?.owner_account ?? null);
if (verdict) console.log("Attnn. verdict:", verdict.verified ? "VERIFIED" : "not verified", verdict.reasons);
console.log("\nSend this whole output to the team so the parser can be confirmed against the live registry.");
