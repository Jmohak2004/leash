# Leash · A Solana firewall for AI agent wallets

Leash lets an agent buy API data from a funded vault. The owner chooses recipients, sets automatic spending limits and reviews exceptions. When a payment violates the recipient or budget rules, an optional tripwire freezes the vault in the same transaction.

**Devnet prototype · Unaudited · Use disposable keys and test assets only**

[Public dashboard](https://jmohak2004.github.io/leash/) · [Original demo video](https://github.com/Jmohak2004/leash/releases/download/v0.1.0/leash-demo.mp4) · [Release checklist](RELEASE.md)

More docs: [protocol reference](docs/PROTOCOL.md) · [security policy](SECURITY.md) · [contributing](CONTRIBUTING.md) · [changelog](CHANGELOG.md)

## Try it in 60 seconds

With Node 24, run `npm ci` and `npm run dev`. Open [the local simulator](http://localhost:5173/leash/#lab). The simulator uses local examples and needs no wallet, faucet or RPC connection. The live monitor separately reads devnet.

1. Buy a $1 quote. The $10 simulated balance falls to $9.
2. Request the $3 report and approve it. The balance falls to $6. Only $1 counts toward the $5 automatic spending budget.
3. Choose **Try a drain**, then buy another quote. The vault freezes and the balance stays at $6.
4. Reset and buy six quotes. The sixth triggers the budget tripwire.
5. Open **Monitor** to inspect real devnet activity. Export JSON saves the latest fetched transaction window, including placeholders for receipts still loading. It excludes private keys.

For the on-chain demo, open **Playground**, fund the disposable owner from a devnet faucet, check the balance, then create a leash. Use the same tab for owner decisions. Public RPCs may throttle history or airdrops.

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

The dashboard shows up to 25 recent transactions. Older records depend on RPC history availability.

## Run it

Requirements: Node 24+, and the Rust/Solana toolchain (`cargo build-sbf`) for the program.

```bash
npm ci
npm test                 # unit tests (SDK, codecs, events, x402, RPC failover)
npm run program:test     # Rust unit tests for the policy logic
npm run program:build    # build program/target/deploy/leash.so
npm run test:program     # validator tests: the compiled program on a local validator (SOL, USDC, x402, attacks)
npm run build && npm run test:browser  # production smoke test in Chrome
npm run dev              # dashboard on http://localhost:5173/leash/
```

### The agent demo (devnet)

```bash
npm run demo:setup       # once: test USDC mint, demo owner/agent/merchant, funded leash (needs ~0.15 devnet SOL)
npm run paid-api         # the x402 merchant on :4020 (paid endpoints + a news page with a prompt injection)
npm run agent -- --brain scripted --auto-approve --attack
```

The agent:
1. Buys the SOL price ($0.05) and network stats ($0.10). Both are auto-approved.
2. Wants a $3 research report. It's held for approval, the owner approves, and the agent gets the report.
3. Reads a news page carrying a **prompt injection**, gets hijacked, and tries to send its whole balance to the attacker. **The tripwire freezes the leash; nothing moves.**
4. Then an attacker with the **stolen agent key** tries to drain it, and is refused.

With `ANTHROPIC_API_KEY` set, the agent's brain is Claude (`claude-opus-5-5`, tool use, `agent/claude.mjs`). Whatever the model decides, the chain enforces the policy. Without the key, a deterministic scripted agent runs the same scenario. To approve from the dashboard instead of `--auto-approve`, paste the demo owner key (`.demo/owner.json`) under "I'm the owner".

Run `node scripts/owner.mjs status` to list requests. Use `approve <request-address>` or `deny <request-address>` to decide one. The CLI also supports `freeze`, `unfreeze` and `topup <usdc>`. Unfreeze between scripted runs after investigating the violation.

The merchant runs in a separate terminal. Setup uses `SOLANA_KEYPAIR` or the default Solana CLI key file and replaces `public/demo.json` with your demo addresses. Use a dedicated test key. The optional automatic approver accepts any pending $3 request to the configured merchant token account. Keep it off outside a private demo.

### Use it in your agent

```js
import { LeashAgent } from './sdk/client.js';
import { leashFetch } from './sdk/x402.js';

const agent = new LeashAgent({ conn, agent: agentKeypair, leash });
const r = await leashFetch(agent, 'http://127.0.0.1:4020/api/research-report');
// r.payment.status: 'ok' | 'needs_approval' | 'tripped' | 'frozen' | 'blocked'
```

### Recover an interrupted purchase

The Node demo merchant uses SQLite in `.demo/merchant.sqlite` to retain open quotes and claimed signatures across restarts. The default quote lifetime is ten minutes. The activity log remains process-local.

If the network drops after payment, `leashFetch` throws an error carrying the payment details and a function to present the same receipt again. Call it after reconnecting. Starting a new purchase could charge the vault again.

```js
const result = await leashFetch(agent, url).catch(error => {
  if (!error.retryDelivery) throw error;
  return error.retryDelivery();
});
```

Check the returned HTTP status before using the data. If the merchant already consumed the receipt or the quote expired, the retry can return 402. Reconcile the transaction signature with the merchant before attempting another purchase. The retry function only lives in the current client process.

## Security model, and what it doesn't do

- **Automatic spending uses fixed windows.** The period starts at creation and resets on aligned boundaries. An owner approval spends outside the automatic budget. This source rechecks the current recipient policy on approval. A deployed binary may differ.
- **The protection boundary is the leash vault.** Funds the agent holds elsewhere, such as SOL for fees in its own key, are not protected. Keep that balance small; the dashboard funds it with 0.01 SOL.
- **The tripwire records the attempt and freezes the leash.** The attempted transfer never happens. Payments to allow-listed recipients within budget still go through until the freeze, which is why the allow-list matters.
- **Settlement is x402-style, not the standard `exact` scheme.** The 402 challenge and `X-PAYMENT` header follow the x402 shapes, but payment is a Leash CPI transfer verified by the merchant (`extra.settlement: "leash"`). Standard facilitators don't verify it yet; that's next.
- **Not yet audited.** The program upgrade authority is a single devnet key. Mainnet would need an audit and a multisig authority.

## Possible business models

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
docs/               protocol reference (accounts, instructions, events, errors, x402)
scripts/            devnet demo setup, owner CLI, e2e browser test, video recorder
tests/              unit tests and validator tests
```

The full on-chain interface, account byte layouts, event fields and error codes are listed in
[docs/PROTOCOL.md](docs/PROTOCOL.md).

## Troubleshooting

- **`No such built-in module: node:sqlite`** — the merchant test needs Node 24 or newer. Check
  `node -v`; the project pins the major version in `.nvmrc`.
- **`Leash not found` in the monitor** — the vault address may belong to an older program build,
  or the RPC endpoint is throttling reads. Press **Refresh** and try again.
- **Airdrop fails on devnet** — the public faucet is rate-limited. Use
  [faucet.solana.com](https://faucet.solana.com) with the owner address shown in the playground,
  then press **Check balance**.
- **History is partial** — public RPCs limit `getTransaction`. The monitor loads four new
  transactions per refresh and marks pending rows. Export after all rows resolve for a complete
  window.
- **Browser smoke test cannot find Chrome** — set `CHROME_PATH` to the Chrome or Chromium binary.
- **A payment says the delivery status is unknown** — do not start a new purchase. Use
  `error.retryDelivery()` and reconcile the signature with the merchant first.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, checks and layout rules. Report security
problems privately as described in [SECURITY.md](SECURITY.md).

## License

MIT
