# Demo and release checklist

## Validate the exact revision

Use Node 24, Chrome, Rust and a Solana installation providing `cargo build-sbf` and `solana-test-validator`. Set `CHROME_PATH` when Chrome is outside the default macOS or Linux location. Run from the repository root.

```sh
npm ci
npm test
npm run build
npm run test:browser
npm run program:test
npm run program:build
npm run test:program
```

The browser test blocks external traffic. It checks simulation decisions, anchors and responsive widths. The validator tests execute the compiled program with throwaway accounts. Run them before release because the hosted CI job only runs Rust host tests, JavaScript tests and the browser smoke test.

## Publish a devnet dashboard

1. Review `public/demo.json`. It ships in the browser bundle. Keep private key files in the ignored `.demo/` directory or outside this repository.
2. Confirm the deployed program revision separately. The Pages workflow only publishes static files. For a new program address, align `LEASH_PROGRAM_ID` for setup, `VITE_LEASH_PROGRAM_ID` for the frontend build and the program field in the demo configuration.
3. Preview with `npm run preview`. Check the simulator first. Verify that the monitor points to the intended program and mint. Use disposable devnet funds to rehearse an approval and a freeze. For a funded automated rehearsal, see `scripts/e2e-playground.mjs`.
4. The included GitHub Pages workflow targets `/leash/` on main. For another static host, set `VITE_BASE=/` or the desired path before building and publish `dist/`. Any `VITE_RPC` value, including the Pages variable `LEASH_RPC_URL`, is public. Use an origin-restricted endpoint that permits browser requests.
5. Record the commit, deployed program ID and test results. Keep the previous static build for rollback. Reverting the dashboard cannot undo payments or upgrade the program.

## Boundaries before real funds

- Get an independent program and settlement review and move upgrade authority to a controlled multisig. Review token extensions and account ownership changes. The SDK targets classic SPL tokens.
- Replace key entry with wallet signing. Session storage is readable by scripts on the same origin. Earlier versions used persistent local storage. Retire old demo keys and clear old site data after recovering anything needed.
- The Node merchant stores pending and claimed challenges in `.demo/merchant.sqlite`. Keep this directory private. Quote terms include query values. Use a local filesystem with SQLite locking and retain the database through restarts. The browser playground keeps challenges in memory. Before taking real payments, add rate limits and durable delivery records. A server crash after claiming a receipt can still leave the buyer without the response.
- When status is unknown, check the signature and request account before retrying. A client timeout does not cancel an on-chain approval request. Deny expired requests explicitly.
- Market fallback values and the research report are examples. Test USDC has no cash value. The scripted injection demonstrates a predetermined decision, and model behavior can vary.
