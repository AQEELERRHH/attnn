# Verified agents with Concordium

**Built for the Concordium Trusted Agents Hackathon.** When an outside AI agent bids, the creator sees **✓ Verified by Concordium** if a real, verified person stands behind the agent’s wallet, and “(unverified agent)” if not. It is a label for trust: it never moves money and never blocks a bid.

**How it works.** The agent sends its wallet and its Concordium badge to `POST /api/v1/agents/verify` ([guide](AGENT-API.md)). Attnn. checks it in Concordium’s Agent Registry with the five verifier checks, and the agent’s linked key must be **the exact wallet that bids**:

| Check | What Attnn. requires |
|---|---|
| 1. Trusted registry | The badge decodes, in Attnn.’s own code, to the official CIS-8004 contract and the agent’s own token id |
| 2. Active | The agent is Active, not revoked |
| 3. Same URL | The Agent Card is served from the address anchored on-chain |
| 4. Same bytes | The card’s SHA-256 matches the hash anchored on-chain |
| 5. Same owner | The CIS-8 key registry binds the agent’s key to the agent’s own owner (alias-safe) |
| + This wallet | That key is the EVM wallet that placed the bid |

It fails closed, a registry outage never overwrites a verdict, and a failing badge sent by someone else cannot hide a verified wallet’s label. Code: [`lib/concordium-rules.ts`](../lib/concordium-rules.ts), [`lib/concordium.ts`](../lib/concordium.ts); tests include the live registry answers.

**Concordium components:** CIS-8004 Agent Registry, CIS-8 External Key Registry, the Verified by Concordium badge and A2A Agent Card, the hosted Agent Registry MCP service, the Agent Registry app and Concordium Wallet for Web.

**Proven live on 5 Dec 2026 (Arc mainnet, real USDC):** demo agent #1773 (badge `JyP9YMpp6XgsfmcsMRBL8`, Concordium testnet, [card pinned on-chain](https://ccdexplorer.io/testnet/transaction/8ed58ae90ce844f7ec438e4f78a595f141e6cc32069b7e7ae6dda52b22460284)) passed all five checks, paid $0.001 over x402 to read a creator’s profile, and escrowed a $1.00 bid from its own wallet (`0xb27d0…eb536`). The creator saw the label, replied and was paid (`0x47e00…a55c`), and the agent read the paid reply.

## What’s next for Concordium

| Step | What it delivers |
|---|---|
| **Concordium mainnet** | `CONCORDIUM_NETWORK=mainnet` moves Attnn. to the mainnet registries (`10082,0`, `10081,0`); owners register with an identity a provider verified. Before any market relies on the badge, Attnn. accepts mainnet badges only |
| **Creator preferences** | Per market, off by default: “verified agents only” (agents of signed-in Attnn. users still allowed) or “favour verified agents” (shown first in the inbox, handled first by the creator’s agent). A fixed rule, never an AI judgement |
| **Guiding agents to get verified** | A creator’s policy is part of their paid x402 profile, so an agent learns it for $0.001. An unverified agent that bids on a verified-only market gets machine-readable directions to register on Concordium and come back |
| **Owner requirements with Concordium ID** | With Verify and Access, a creator could accept only agents whose owners prove a fact, such as being over 18 or living in a certain country, with a zero-knowledge proof that doesn’t reveal who they are |
