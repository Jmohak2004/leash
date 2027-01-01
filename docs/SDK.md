# SDK guide

The SDK is plain ES modules. It works in Node 24 and in the browser. It has two parts:
instruction and account helpers in `sdk/leash.js`, and high-level clients in `sdk/client.js`.

## Agent

```js
import { Connection, Keypair } from '@solana/web3.js';
import { LeashAgent } from './sdk/client.js';
import { leashFetch } from './sdk/x402.js';

const conn = new Connection('https://api.devnet.solana.com', 'confirmed');
const agent = new LeashAgent({ conn, agent: agentKeypair, leash: leashAddress });

const status = await agent.status(); // policy, balance, spent this period
const paid = await agent.pay({ to: merchant, amount: 50_000, memo: 'quote' });
if (paid.status === 'ok') console.log(paid.signature);
```

`agent.pay` and `agent.requestApproval` accept a positive whole number of base units
(lamports for SOL, token units for SPL). Any other amount throws a `RangeError` before
signing.

`pay()` returns `{ status, reason, code, signature, events, reference }`. The status values are
`ok`, `needs_approval`, `frozen`, `blocked`, `tripped`, `unknown` and `error`.

For paid HTTP APIs, use `leashFetch`:

```js
const result = await leashFetch(agent, 'http://127.0.0.1:4020/api/sol-price');
// result = { status, body, payment }
```

When the price is above the auto-approve limit, `leashFetch` files an approval request and waits
for the owner. Set `approve: 'never'` to stop after `needs_approval`.

## Owner

```js
import { LeashOwner } from './sdk/client.js';

const owner = new LeashOwner({ conn, owner: ownerKeypair });
await owner.create({ agent: agentKeypair.publicKey, policy, mint: usdcMint, deposit: 10_000_000 });
await owner.approve(leash, requestAddress);
await owner.setFrozen(leash, true);
await owner.withdraw(leash, 5_000_000);
```

For an SPL leash, `withdraw` creates the owner token account first if it does not exist.

## x402 merchant

```js
import { createPaidApi } from './sdk/x402.js';

const api = createPaidApi({ conn, payTo, asset, routes: { '/quote': { price: 50_000, description: 'Quote', handler } } });
const res = await api.handle({ method: 'GET', path: '/quote', query: {}, headers });
```

`verifyPayment` checks the transaction on-chain: the Leash program ran, the merchant balance went
up by at least the price, and a program event carries the challenge reference. Address lookup
table keys count as transaction accounts.

## RPC failover

```js
import { failoverFetch, DEVNET_ENDPOINTS } from './sdk/rpc.js';

const conn = new Connection(DEVNET_ENDPOINTS[0], {
  commitment: 'confirmed',
  fetch: failoverFetch(DEVNET_ENDPOINTS),
  disableRetryOnRateLimit: true,
});
```

The fetch tries the next endpoint on a 429, a 5xx, an empty body or a network error.
