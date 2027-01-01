# Leash protocol reference

This file describes the on-chain interface of the Leash program, the account layouts and the
x402 header shapes. It matches `program/src/logic.rs`, `program/src/lib.rs` and `sdk/leash.js`.
The program is a devnet prototype and is not audited.

## Program IDs and seeds

| Item | Value |
|---|---|
| Default program ID | `KUPjqDwzntzxRdgbqcysQEgNrrW5JHqqjyQdRCiMUWn` |
| Leash PDA | `["leash", owner, agent]` |
| Request PDA | `["request", leash, nonce_u64_le]` |
| Token vault | Associated token account of `leash` for the leash mint |

`mint` equal to 32 zero bytes means SOL. Otherwise the leash stores an SPL token and the vault is
the associated token account owned by the leash PDA.

## Instructions

The first byte of instruction data selects the instruction.

| # | Name | Accounts | Data |
|---|---|---|---|
| 0 | `Create` | owner (signer), leash (writable), agent, system program | mint[32], policy |
| 1 | `Pay` | agent (signer), leash (writable), dest (writable), [vault, token program] | amount u64, reference[32] |
| 2 | `Update` | owner (signer), leash (writable) | policy |
| 3 | `SetFrozen` | authority (signer), leash (writable) | frozen u8 (0 or 1) |
| 4 | `Withdraw` | owner (signer), leash (writable), dest (writable), [vault, token program] | amount u64 |
| 5 | `Request` | agent (signer), leash (writable), request (writable), dest, system program, [token program] | amount u64, reference[32] |
| 6 | `Approve` | owner (signer), leash (writable), request (writable), dest (writable), agent (writable), [vault (writable), token program] | none |
| 7 | `Deny` | owner (signer), leash (writable), request (writable), agent (writable) | none |

### Policy encoding

| Offset | Size | Field |
|---|---|---|
| 0 | 8 | `perTx` u64, base units |
| 8 | 8 | `periodCap` u64, base units |
| 16 | 8 | `periodSecs` i64, 60 to 2,592,000 |
| 24 | 1 | flags: bit 0 tripwire, bit 1 allow-any |
| 25 | 32 | guardian pubkey, all zero for none |
| 57 | 1 | `allowN`, 0 to 8 |
| 58 | 32 * allowN | allow-listed wallets |

### Rules

- `Pay` and `Request` reject a frozen leash, a zero amount and a recipient outside the allow-list
  (unless allow-any is set). An unknown recipient or an exhausted period budget is a violation.
- A violation with the tripwire set freezes the leash, records the violation and succeeds so the
  freeze sticks. Without the tripwire the transaction fails with that error code.
- A payment above `perTx` fails with error 9 (`NeedsApproval`). The agent then files a `Request`.
- Owner-approved payments do not count toward `periodCap`. They do count toward `totalSpent`.
- The period window aligns to the grid that starts at creation time and resets on the first
  payment in a new window.
- A guardian can freeze but cannot unfreeze. Only the owner can unfreeze, update or withdraw.
- `Approve` rechecks the current allow-list and refuses if the leash is frozen.

## Leash account layout (496 bytes)

| Offset | Size | Field |
|---|---|---|
| 0 | 8 | discriminator `LEASHv01` |
| 8 | 1 | bump |
| 9 | 1 | flags |
| 10 | 1 | frozen |
| 11 | 1 | `allowN` |
| 16 | 32 | owner |
| 48 | 32 | agent |
| 80 | 32 | guardian |
| 112 | 32 | mint |
| 144 | 8 | `perTx` |
| 152 | 8 | `periodCap` |
| 160 | 8 | `periodSecs` |
| 168 | 8 | `periodStart` |
| 176 | 8 | `spent` (current window) |
| 184 | 8 | `totalSpent` |
| 192 | 8 | `payments` |
| 200 | 8 | `violations` |
| 208 | 8 | `nonce` |
| 216 | 8 | `lastViolation` (error code) |
| 224 | 8 | `createdAt` |
| 232 | 8 | `lastPayAt` |
| 240 | 32 * 8 | allow-list |

## Request account layout (136 bytes)

| Offset | Size | Field |
|---|---|---|
| 0 | 8 | discriminator `LEASHREQ` |
| 8 | 1 | bump |
| 16 | 32 | leash |
| 48 | 32 | dest |
| 80 | 8 | amount |
| 88 | 32 | reference |
| 120 | 8 | nonce |
| 128 | 8 | createdAt |

## Events

Every state change logs `sol_log_data(["leash", tag, ...fields])`. Log lines start with
`Program data:`. Field arrays are base64 encoded and space separated. Tags map to:

| Tag | Event | Fields |
|---|---|---|
| 1 | pay | amount, recipient wallet, reference, spent |
| 2 | violation | code (u32), amount, recipient wallet |
| 3 | frozen | authority (`program ID` means tripwire), frozen flag |
| 4 | request | nonce, amount, recipient wallet, reference |
| 5 | approved | nonce, amount, destination account |
| 6 | denied | nonce, amount |
| 7 | withdraw | amount, destination account |
| 8 | policy | perTx, periodCap |
| 9 | created | owner, agent, mint |

## Error codes

| Code | Name | Meaning |
|---|---|---|
| 1 | `BadData` | Malformed instruction data |
| 2 | `BadLeashAddress` | Wrong leash PDA |
| 3 | `NotLeash` | Account is not a leash |
| 4 | `NotOwner` | Only the owner can do that |
| 5 | `NotAgent` | Only the leash agent can do that |
| 6 | `Frozen` | The leash is frozen |
| 7 | `NotAllowlisted` | Recipient is not on the allow-list |
| 8 | `OverPeriodCap` | Period budget is used up |
| 9 | `NeedsApproval` | Above the auto-approve limit |
| 10 | `InsufficientFunds` | Not enough funds in the leash |
| 11 | `BadPolicy` | Invalid policy |
| 12 | `BadRequestAddress` | Wrong request PDA |
| 13 | `RequestMismatch` | Request does not match this leash |
| 14 | `NotGuardian` | Only the owner or guardian can freeze |
| 15 | `BadTokenAccount` | Bad token account |
| 16 | `WrongMint` | Token account holds a different mint |
| 17 | `ZeroAmount` | Amount must be above zero |
| 18 | `WrongAsset` | Wrong asset |

Codes 7 and 8 are violations. They freeze the leash when the tripwire is armed.

## x402 settlement

The 402 challenge follows the x402 v1 shape. Leash adds `extra.settlement: "leash"` and
`extra.program`, plus a one-time `extra.reference`.

```json
{
  "x402Version": 1,
  "error": "X-PAYMENT header is required",
  "accepts": [{
    "scheme": "exact",
    "network": "solana-devnet",
    "maxAmountRequired": "50000",
    "resource": "/api/sol-price",
    "payTo": "<merchant wallet>",
    "asset": "SOL",
    "extra": { "reference": "<64 hex>", "settlement": "leash", "program": "<program ID>" }
  }]
}
```

The client pays with the reference and retries with an `X-PAYMENT` header. The header is
base64url-safe JSON with UTF-8 text:

```json
{
  "x402Version": 1,
  "scheme": "exact",
  "network": "solana-devnet",
  "payload": { "signature": "<tx>", "reference": "<64 hex>" }
}
```

For an owner-approved payment, `payload.signature` is the approval transaction and
`payload.requestSignature` is the agent's request transaction. The merchant verifies both.

The reference is bound to the network, program, asset, pay-to wallet, price, path and sorted
query string. Each reference can be redeemed once. A redeemed reference serves one response.
