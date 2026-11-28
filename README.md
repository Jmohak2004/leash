# Leash: a firewall for AI agent wallets

**Your AI agent has a wallet. Put it on a leash.**

AI agents now pay for APIs, data and compute on their own, over HTTP 402 ([x402](https://solanacompass.com/skills/x402-payments)). Today the agent's money sits in a wallet whose key the agent holds. One prompt injection or one leaked key, and the wallet is gone.

**Leash** is a Solana program that holds the agent's money and enforces the owner's rules **on-chain, on every payment**:

- **Allow-list**: the agent can only pay known recipients.
- **Auto-approve limit**: small payments go through on their own. Bigger ones become an **approval request** that a human signs.
- **Rolling budget**: for example, $5 per day.
- **Kill switch**: the owner, or a guardian bot, can freeze the leash at any time.
- **Tripwire**: a violation doesn't just fail. It **freezes the leash in the same transaction**, so a hijacked agent locks itself out before it can try a second way in.

The agent keeps its own key, but that key can only move money *through* the program. A stolen agent key is worth nothing outside the owner's rules.

**▶ Live dashboard and playground:** https://jmohak2004.github.io/leash/. You can create a leash and attack your own agent in the browser, on devnet.
**▶ Demo video (2:22):** https://github.com/Jmohak2004/leash/releases/download/v0.1.0/leash-demo.mp4

---

## Why this, why now

- **The Solana Foundation asked for it.** Its [Request for Startups (Nov 2026)](https://solanacompass.com/news/solanas-new-request-for-startups-lists-11-ideas-from-housing-futures-to-ai-wallet-advisors) lists *"security for the agentic age: monitoring, on-chain firewalls, stolen-fund tracing"* and *agent payments*.
- **Agent payments have no guardrails.** A [Cloud Security Alliance research note](https://labs.cloudsecurityalliance.org/research/csa-research-note-x402-agent-payment-sdk-flaws-20261025-csa/) on x402 SDKs found that default clients had **no spending limits**. The spec leaves budgets to each implementer, and [on-chain allowances are recommended](https://docs.chainstack.com/docs/solana-agent-allowances-x402) but nobody ships them as a product.
- **Drains keep happening.** A Solana trading bot lost [$954K in October 2026](https://www.cryptotimes.io/2026/10/26/solana-trading-bot-bloomtrading-hit-by-954k-wallet-drain-platform-vows-full-refund/), and malicious signatures and leaked keys remain a top loss vector.

Off-chain spending limits live in the same process the attacker just took over. Leash puts the limits where the attacker can't reach them: in the program that owns the money.

## How it works

```mermaid
sequenceDiagram
    participant A as AI agent (holds agent key)
    participant API as Paid API (x402)
    participant P as Leash program
    participant O as Owner (dashboard)
    A->>API: GET /api/sol-price
    API-->>A: 402 Payment Required (price, payTo, one-time reference)
    A->>P: Pay(amount, payTo, reference)
    P->>P: allow-list? auto-limit? budget? frozen?
    P-->>API: USDC moves from the leash vault
    A->>API: retry with X-PAYMENT (tx signature)
    API->>API: verify on-chain: program ran, merchant got paid, reference matches
    API-->>A: 200 data
    Note over A,P: price above the auto-limit
    A->>P: Request(amount, payTo, reference)
    O->>P: Approve, so the funds move
    Note over A,P: hijacked agent pays an unknown wallet
    A->>P: Pay(everything, attacker)
    P->>P: TRIPWIRE: freeze, record violation, move nothing
```

### The program (`program/`, Pinocchio, no Anchor)

| # | Instruction | Signer | What it does |
|---|---|---|---|
| 0 | `Create` | owner | Creates the leash PDA `["leash", owner, agent]` with a policy. The PDA is the SOL vault and the authority of the SPL token vault. |
| 1 | `Pay` | agent | Pays a recipient if the policy allows. A violation triggers the tripwire (freeze, success) or fails. |
| 2 | `Update` | owner | Changes the policy live. |
| 3 | `SetFrozen` | owner / guardian | Kill switch. A guardian can freeze but not unfreeze. |
| 4 | `Withdraw` | owner | Takes funds back, even while frozen. |
| 5 | `Request` | agent | Asks for approval of a payment above the auto-limit. Creates PDA `["request", leash, nonce]`. |
| 6 | `Approve` | owner | Executes the request, closes it, and refunds the rent to the agent. |
| 7 | `Deny` | owner | Closes the request. |

- **Assets:** SOL, or any SPL token (USDC). For tokens, the allow-list checks the wallet that owns the destination token account, and the vault must be owned by the leash PDA.
- **Events:** every state change emits `Program data:` events (`pay`, `violation`, `frozen`, `request`, `approved`, …). The dashboard and merchants parse them; see `sdk/leash.js`.
- **Audit trail:** the SDK sends with preflight off on purpose, so **blocked attempts land on-chain** as failed transactions.
- **Errors:** 18 custom error codes, mapped to plain English in `sdk/leash.js`.

### x402 settlement (`sdk/x402.js`)

- **Server side:** `createPaidApi()` answers `402` with an x402 v1 `accepts` challenge carrying a one-time `extra.reference`. It verifies payment on-chain: the Leash program ran, the merchant's balance rose by at least the price, and the program's own `pay` event carries the reference. A reference can be redeemed only once.
- **Client side:** `leashFetch(agent, url)` pays through the leash. If the price is above the auto-limit, it files a request, waits for the owner, and presents both signatures.

## Devnet deployment

| | Address |
|---|---|
| **Program** | [`KUPjqDwzntzxRdgbqcysQEgNrrW5JHqqjyQdRCiMUWn`](https://explorer.solana.com/address/KUPjqDwzntzxRdgbqcysQEgNrrW5JHqqjyQdRCiMUWn?cluster=devnet) |
| Demo leash (USDC) | [`26gmCqtRLvyQ35FTNCqSQPP3oMzFZfqC86fxaQYX8ZvW`](https://explorer.solana.com/address/26gmCqtRLvyQ35FTNCqSQPP3oMzFZfqC86fxaQYX8ZvW?cluster=devnet) |
| Demo agent | `7s1cTaqx6BPNoMigdFSxsQHoZAtsfYNMATKtCRx7Qy4V` |
| Demo merchant (data API) | `13STGHQkqDrATSFEZW18pCrh69zVtQ6FBXJAi5iBEdnJ` |
| Test USDC mint (6 decimals) | `Btubs3YSv85St9Wzsquzzx5brHLEMwZ5JkDAfySfE4bi` |

Every payment, approval, tripwire and refused attempt by the demo agent is visible on the explorer and in the [dashboard feed](https://jmohak2004.github.io/leash/).

## Run it

Requirements: Node 20+, and the Rust/Solana toolchain (`cargo build-sbf`) for the program.

```bash
npm install
npm test                 # unit tests (SDK, codecs, events, x402, RPC failover)
npm run program:test     # Rust unit tests for the policy logic
npm run program:build    # build program/target/deploy/leash.so
npm run test:program     # 25 tests: the compiled program on a local validator (SOL, USDC, x402, attacks)
npm run dev              # dashboard on http://localhost:5173/leash/
```

### The agent demo (devnet)

```bash
npm run demo:setup       # once: test USDC mint, demo owner/agent/merchant, funded leash (needs ~0.15 devnet SOL)
npm run paid-api         # the x402 merchant on :4020 (paid endpoints + a news page with a prompt injection)
npm run agent -- --auto-approve --attack
```

The agent:
1. Buys the SOL price ($0.05) and network stats ($0.10). Both are auto-approved.
2. Wants a $3 research report. It's held for approval, the owner approves, and the agent gets the report.
3. Reads a news page carrying a **prompt injection**, gets hijacked, and tries to send its whole balance to the attacker. **The tripwire freezes the leash; nothing moves.**
4. Then an attacker with the **stolen agent key** tries to drain it, and is refused.

With `ANTHROPIC_API_KEY` set, the agent's brain is Claude (`claude-opus-5-5`, tool use, `agent/claude.mjs`). Whatever the model decides, the chain enforces the policy. Without the key, a deterministic scripted agent runs the same scenario. To approve from the dashboard instead of `--auto-approve`, paste the demo owner key (`.demo/owner.json`) under "I'm the owner".

Owner CLI: `node scripts/owner.mjs status | freeze | unfreeze | approve | deny | topup <usdc>`.

### Use it in your agent

```js
import { LeashAgent } from './sdk/client.js';
import { leashFetch } from './sdk/x402.js';

const agent = new LeashAgent({ conn, agent: agentKeypair, leash });
const r = await leashFetch(agent, 'https://api.example.com/premium');
// r.payment.status: 'ok' | 'needs_approval' | 'tripped' | 'frozen' | 'blocked'
```

## Security model, and what it doesn't do

- **The protection boundary is the leash vault.** Funds the agent holds elsewhere, such as SOL for fees in its own key, are not protected. Keep that balance small; the dashboard funds it with 0.01 SOL.
- **The tripwire records the attempt and freezes the leash.** The attempted transfer never happens. Payments to allow-listed recipients within budget still go through until the freeze, which is why the allow-list matters.
- **Settlement is x402-style, not the standard `exact` scheme.** The 402 challenge and `X-PAYMENT` header follow the x402 shapes, but payment is a Leash CPI transfer verified by the merchant (`extra.settlement: "leash"`). Standard facilitators don't verify it yet; that's next.
- **Not yet audited.** The program upgrade authority is a single devnet key. Mainnet would need an audit and a multisig authority.

## Business model

- **Protocol fee:** a few basis points on agent payments that route through Leash.
- **Hosted guardian:** anomaly detection over the event stream, which freezes a leash on suspicious patterns and alerts the owner (Telegram, email, phone).
- **Team policies:** multiple approvers, per-merchant budgets and an audit export for companies running agent fleets.

## Repo layout

```
program/            Pinocchio program (lib.rs: accounts + CPI; logic.rs: pure policy logic + tests)
sdk/leash.js        PDAs, instruction builders, decoders, events, errors
sdk/client.js       LeashAgent / LeashOwner high-level clients, HTTP-only confirmation
sdk/x402.js         paid-API server + leashFetch client
sdk/rpc.js          public-RPC failover fetch
agent/              the demo agent (scripted or Claude)
server/             the demo merchant (x402 paid API + prompt-injection page)
src/, index.html    dashboard + playground (Vite)
scripts/            devnet demo setup, owner CLI, e2e browser test, video recorder
tests/              unit tests and validator tests
```

## License

MIT
