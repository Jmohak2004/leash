# Contributing to Leash

Thanks for helping. Leash is a small codebase with a strict on-chain surface, so small, tested
changes are the easiest to review.

## Requirements

- Node 24 or newer (`.nvmrc` pins the major version). Some tests use `node:sqlite`.
- Rust with the Solana toolchain for program changes (`cargo build-sbf`, `solana-test-validator`).
- Chrome for `npm run test:browser`. Set `CHROME_PATH` if Chrome is not in the default location.

## Setup

```sh
npm ci
npm test                 # unit tests: SDK, codecs, events, x402, simulator, merchant
npm run build            # production bundle
```

For program changes:

```sh
npm run program:test     # Rust host tests for policy logic
npm run program:build
npm run test:program     # validator tests (needs solana-test-validator)
```

## Where things live

| Area | Files |
|---|---|
| On-chain program | `program/src/lib.rs` (accounts, CPI), `program/src/logic.rs` (pure logic, host tests) |
| SDK | `sdk/leash.js`, `sdk/client.js`, `sdk/x402.js`, `sdk/challenges.js`, `sdk/rpc.js` |
| Demo merchant | `server/`, `agent/` |
| Dashboard | `index.html`, `src/` |
| Scripts | `scripts/` |
| Tests | `tests/unit/`, `tests/program/` |

## Rules for changes

- **Keep `program/src/logic.rs` free of syscalls.** That is why it is unit-tested on the host.
  Put account movement and CPI in `lib.rs`.
- **Mirror layout changes on both sides.** If a field changes in `logic.rs`, update the decoder
  in `sdk/leash.js`, the reference in `docs/PROTOCOL.md` and the tests in `tests/unit/`.
- **Add a test for each behaviour change.** A fix without a test can regress quietly.
- **Never log secret keys or signed transactions.** Errors may carry the payment receipt; keep
  it out of logs and model output.
- **Keep the default path free of third-party services.** The simulator must work without a
  wallet, faucet or RPC connection.
- **Do not commit real keys.** `.demo/` and `.env` are ignored. Use disposable devnet keys only.

## Commit and pull request style

Write commit subjects in the imperative, for example `fix(sdk): reject expired references`.
Explain why in the body. A pull request should say what changed, what you ran, and what you
could not run.

## Checks before a pull request

Run the smallest set that covers the change:

- SDK, merchant, simulator or UI logic: `npm test` and `npm run build`.
- Program logic: `npm run program:test` and `npm test`.
- Layout or instruction changes: all of the above plus `npm run test:program`.
- Browser markup or styles: `npm run build && npm run test:browser`.
