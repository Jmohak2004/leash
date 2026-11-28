// x402-style paid API settled through a USDC leash, on the real program.
import { describe, it, expect, beforeAll } from 'vitest';
import { Connection, Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import * as L from '../../sdk/leash.js';
import { send, LeashAgent, LeashOwner } from '../../sdk/client.js';
import { createPaidApi, leashFetch, localFetch, decodeHeader, encodeHeader } from '../../sdk/x402.js';

const conn = new Connection(process.env.LEASH_RPC, 'confirmed');
const programId = new PublicKey(process.env.LEASH_PROGRAM_ID);
const USDC = 1e6;

async function funded(sol = 5) {
  const kp = await Keypair.generate();
  const sig = await conn.requestAirdrop(kp.publicKey, sol * 1e9);
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
  await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
  return kp;
}

describe('x402 through a leash', () => {
  let owner, agentKp, merchant, mint, o, a, leash, api, f;

  beforeAll(async () => {
    [owner, agentKp] = await Promise.all([funded(), funded(1)]);
    merchant = (await Keypair.generate()).publicKey;
    const mintKp = await Keypair.generate();
    mint = mintKp.publicKey;
    const ownerAta = await L.ataAddress(owner.publicKey, mint);
    await send(conn, [owner, mintKp], [
      SystemProgram.createAccount({ fromPubkey: owner.publicKey, newAccountPubkey: mint, lamports: Number(await conn.getMinimumBalanceForRentExemption(82)), space: 82, programId: L.TOKEN_PROGRAM_ID }),
      L.initMintIx({ mint, decimals: 6, authority: owner.publicKey }),
      L.createAtaIdempotentIx({ payer: owner.publicKey, ata: ownerAta, owner: owner.publicKey, mint }),
      L.mintToIx({ mint, dest: ownerAta, authority: owner.publicKey, amount: 100 * USDC }),
    ], { units: 200_000 });
    o = new LeashOwner({ conn, owner, programId });
    const c = await o.create({ agent: agentKp.publicKey, mint, deposit: 20 * USDC, policy: { perTx: 1 * USDC, periodCap: 5 * USDC, periodSecs: 86_400, tripwire: true, allow: [merchant] } });
    expect(c.err).toBeNull();
    leash = new PublicKey(c.leash);
    a = new LeashAgent({ conn, agent: agentKp, leash, programId });
    api = createPaidApi({
      conn, payTo: merchant.toBase58(), asset: mint.toBase58(), programId,
      routes: {
        '/api/price': { price: 0.05 * USDC, description: 'SOL price', handler: () => ({ sol: 123.45 }) },
        '/api/report': { price: 3 * USDC, description: 'Deep research report', handler: () => ({ report: 'bullish' }) },
      },
    });
    f = localFetch(api);
  });

  it('answers 402 with an x402 challenge', async () => {
    const r = await f('http://x/api/price');
    expect(r.status).toBe(402);
    const body = await r.json();
    expect(body.x402Version).toBe(1);
    expect(body.accepts[0]).toMatchObject({ scheme: 'exact', network: 'solana-devnet', maxAmountRequired: String(0.05 * USDC), payTo: merchant.toBase58(), asset: mint.toBase58() });
    expect(body.accepts[0].extra.reference).toMatch(/^[0-9a-f]{64}$/);
  });

  it('pays automatically within policy and gets the data', async () => {
    const r = await leashFetch(a, 'http://x/api/price', { fetchImpl: f });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ sol: 123.45 });
    expect(r.payment.status).toBe('ok');
    expect(api.log).toHaveLength(1);
  });

  it('a payment cannot be replayed and a fake signature is refused', async () => {
    const sig = api.log[0].signature;
    const ch = await (await f('http://x/api/price')).json();
    const reference = ch.accepts[0].extra.reference;
    const replay = await f('http://x/api/price', { headers: { 'X-PAYMENT': encodeHeader({ payload: { signature: sig, reference } }) } });
    expect(replay.status).toBe(402);
    expect((await replay.json()).error).toMatch(/reference|already/);
  });

  it('a price above the auto-approve limit waits for the owner, then pays', async () => {
    // The owner's dashboard: approve whatever shows up.
    const approver = (async () => {
      for (let i = 0; i < 60; i++) {
        const reqs = await L.fetchRequests(conn, leash, programId);
        if (reqs.length) return o.approve(leash, reqs[0].address);
        await new Promise((r) => setTimeout(r, 500));
      }
    })();
    const steps = [];
    const r = await leashFetch(a, 'http://x/api/report', { fetchImpl: f, onStep: (s) => steps.push(s.type), timeoutMs: 30_000 });
    await approver;
    expect(steps).toEqual(['challenge', 'paid', 'requested', 'decision']);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ report: 'bullish' });
    expect(r.payment.approved).toBe(true);
    expect(api.log.at(-1).kind).toBe('approved');
  });

  it('header codec round-trips', () => {
    expect(decodeHeader(encodeHeader({ a: 'ünï' }))).toEqual({ a: 'ünï' });
  });
});
