# Security policy

Leash is a devnet prototype. It is not audited and it must not hold real funds. Use disposable
keys and test assets only.

## Reporting a problem

Do not open a public issue for a vulnerability. Report it privately through the repository's
security advisory page on GitHub:

https://github.com/Jmohak2004/leash/security/advisories/new

Include the affected revision, a short description, steps to reproduce and the impact you see.
Please allow time for a fix before you publish details.

## Trust boundaries

These are the boundaries the current source assumes.

- **The leash vault is the protected boundary.** Funds held by the agent key elsewhere, such as
  SOL for fees, are not protected. Fund the agent key with the minimum it needs.
- **The owner key is trusted.** It can update the policy, freeze, unfreeze and withdraw, even
  while frozen. Protect it with a wallet or a multisig before mainnet.
- **The guardian key can only freeze.** A leaked guardian key can stop payments but cannot move
  funds. Remove the guardian by updating the policy with an all-zero guardian key.
- **The tripwire freezes on the first violation.** Allow-listed payments within budget still go
  through until the freeze lands, so the allow-list is the first line of defence.
- **Automatic spending uses fixed windows** that start at creation and align to period
  boundaries. Owner approvals spend outside the automatic budget.
- **Preflight is skipped on purpose** so blocked attempts land on-chain as failed transactions.
  Clients must check the result and must not retry a payment blindly.
- **x402 settlement is Leash-specific.** The challenge and header follow x402 shapes, but a
  standard facilitator cannot verify a Leash payment. Merchants verify the program event, the
  merchant balance change and the one-time reference themselves.
- **Private keys in the browser** live in session storage and last for one tab. Any script on
  the same origin can read them. Wallet signing is not implemented yet.
- **The demo merchant** stores open quotes in a local SQLite file and keeps claimed signatures
  until the quote expires. Keep `.demo/` private. The merchant has no rate limit and no durable
  delivery record beyond the quote lifetime.
- **RPC endpoints are untrusted transport.** Public endpoints can throttle or drop requests.
  Always reconcile a transaction signature on-chain before starting a new payment.

## Before mainnet

- Independent review of the program and the settlement flow.
- Move the upgrade authority to a multisig.
- Wallet-based signing for owners and removal of key entry.
- Rate limits, durable delivery records and monitoring for the merchant.
- A multisig or timelock for owner actions and a reviewed token extension policy.
