# Changelog

All notable changes to Leash are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses semantic versioning
while it is pre-1.0.

## [Unreleased]

### Added

- Protocol reference in `docs/PROTOCOL.md` covering accounts, instructions, events, errors and
  the x402 header shapes.
- Security policy in `SECURITY.md` and contribution guide in `CONTRIBUTING.md`.
- Health endpoint on the demo merchant.
- Withdraw command in the owner CLI.
- Simulator, decoder, event parser, x402 verification and failover tests for edge cases.

### Changed

- Program payment, violation and nonce counters saturate instead of panicking on overflow.
- x402 header encoding uses UTF-8 safe base64 instead of deprecated `escape`/`unescape`.
- x402 verification reads address lookup table keys and tolerates malformed token balances.
- The owner client creates the destination token account before an SPL withdrawal.
- Browser scripts honour `CHROME_PATH` and the platform default Chrome path.
- CI runs with concurrency limits, job timeouts, least-privilege permissions and a Cargo cache.
- The dashboard shows a clear message for a malformed vault address and a fallback label for
  unknown violation reasons.
- Owner controls are disabled while an owner action is in flight.

### Fixed

- Event parsing no longer throws on truncated or malformed program data lines.
- Leash decoding rejects an allow-list count above the maximum.
- The in-memory challenge store works when its methods are called without a receiver.
- The owner CLI rejects invalid top-up amounts.

## [0.1.0]

First public devnet prototype.

- Pinocchio program with spending caps, allow-lists, approval requests, guardian freeze and the
  tripwire.
- SDK for agents and owners, x402-style paid API server and client, RPC failover.
- Scripted and Claude demo agents, demo merchant with SQLite quote storage.
- Dashboard with a wallet-free simulator, devnet monitor, export and playground.
- Unit tests, validator tests, browser smoke test and GitHub Pages workflow.
