// The real compiled program on a local validator: every instruction and every attack path.
import { describe, it, expect, beforeAll } from 'vitest';
import { Connection, Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import * as L from '../../sdk/leash.js';
import { send, LeashAgent, LeashOwner, outcome } from '../../sdk/client.js';

const conn = new Connection(process.env.LEASH_RPC, 'confirmed');
const programId = new PublicKey(process.env.LEASH_PROGRAM_ID);
const bal = async (k) => Number(await conn.getBalance(k, 'confirmed'));
const SOL = 1e9;

async function funded(sol = 5) {
  const kp = await Keypair.generate();
  const sig = await conn.requestAirdrop(kp.publicKey, sol * SOL);
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
  await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
  return kp;
}
const fresh = async () => (await Keypair.generate()).publicKey;

const policy = (allow, extra = {}) => ({ perTx: 0.1 * SOL, periodCap: 0.25 * SOL, periodSecs: 3600, tripwire: true, allow, ...extra });

describe('SOL leash', () => {
  let owner, agentKp, shop, thief, guardian, ownerC, agent, leash;

  beforeAll(async () => {
    [owner, agentKp] = await Promise.all([funded(), funded(1)]);
    guardian = await funded(1);
    shop = await fresh();
    thief = await fresh();
    ownerC = new LeashOwner({ conn, owner, programId });
    const r = await ownerC.create({ agent: agentKp.publicKey, policy: policy([shop], { guardian: guardian.publicKey }), deposit: 1 * SOL });
    expect(r.err, r.logs.join('\n')).toBeNull();
    leash = new PublicKey(r.leash);
    agent = new LeashAgent({ conn, agent: agentKp, leash, programId });
  });

  it('creates a funded leash with the policy on-chain', async () => {
    const s = await agent.status();
    expect(s).toMatchObject({ owner: owner.publicKey.toBase58(), agent: agentKp.publicKey.toBase58(), frozen: false, tripwire: true, perTx: 0.1 * SOL, periodCap: 0.25 * SOL, allow: [shop.toBase58()], guardian: guardian.publicKey.toBase58(), mint: null });
    expect(s.balance).toBe(1 * SOL);
    // Creating the same leash twice fails.
    const again = await ownerC.create({ agent: agentKp.publicKey, policy: policy([shop]) });
    expect(again.err).not.toBeNull();
  });

  it('rejects a bad policy', async () => {
    // Exercise the program directly, bypassing client policy validation.
    const ix = await L.createIx({ owner: owner.publicKey, agent: await fresh(), policy: policy([shop]) });
    new DataView(ix.data.buffer, ix.data.byteOffset).setBigUint64(41, 1n, true);
    const r = await send(conn, [owner], [ix]);
    expect(L.errorCode(r.err)).toBe(11);
  });

  it('pays an allow-listed merchant within limits and books it', async () => {
    const before = await bal(shop);
    const r = await agent.pay({ to: shop, amount: 0.05 * SOL, memo: 'GET /api/price' });
    expect(r.status).toBe('ok');
    expect(await bal(shop)).toBe(before + 0.05 * SOL);
    expect(r.events[0]).toMatchObject({ type: 'pay', amount: 0.05 * SOL, to: shop.toBase58(), spent: 0.05 * SOL });
    const s = await agent.status();
    expect(s).toMatchObject({ spent: 0.05 * SOL, payments: 1, totalSpent: 0.05 * SOL });
  });

  it('a big payment needs approval (not a violation)', async () => {
    const r = await agent.pay({ to: shop, amount: 0.2 * SOL });
    expect(r.status).toBe('needs_approval');
    expect((await agent.status()).frozen).toBe(false);
  });

  it('request → owner approves: money moves, budget untouched, rent back to agent', async () => {
    const shopBefore = await bal(shop);
    const q = await agent.requestApproval({ to: shop, amount: 0.3 * SOL, memo: 'premium dataset' });
    expect(q.status, JSON.stringify(q)).toBe('ok');
    const reqs = await L.fetchRequests(conn, leash, programId);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({ amount: 0.3 * SOL, dest: shop.toBase58(), nonce: 0 });
    // Only the owner may approve.
    const stranger = await funded(1);
    const bad = await send(conn, [stranger], [L.approveIx({ owner: stranger.publicKey, leash, request: q.request, dest: shop, agent: agentKp.publicKey, programId })]);
    expect(L.errorCode(bad.err)).toBe(4);
    const agentBefore = await bal(agentKp.publicKey);
    const ok = await ownerC.approve(leash, q.request);
    expect(ok.err, ok.logs.join('\n')).toBeNull();
    expect(ok.events[0]).toMatchObject({ type: 'approved', amount: 0.3 * SOL, nonce: 0 });
    expect(await bal(shop)).toBe(shopBefore + 0.3 * SOL);
    expect(await bal(agentKp.publicKey)).toBeGreaterThan(agentBefore); // rent refunded
    expect(await conn.getAccountInfo(new PublicKey(q.request), 'confirmed')).toBeNull();
    const s = await agent.status();
    expect(s.spent).toBe(0.05 * SOL);
    expect(s.totalSpent).toBe(0.35 * SOL);
    expect(await agent.waitForDecision(q.request, { timeoutMs: 5_000 })).toBe('approved');
  });

  it('request → owner denies: nothing moves', async () => {
    const q = await agent.requestApproval({ to: shop, amount: 0.5 * SOL });
    expect(q.status).toBe('ok');
    const before = await bal(shop);
    const r = await ownerC.deny(leash, q.request);
    expect(r.err).toBeNull();
    expect(r.events[0]).toMatchObject({ type: 'denied', nonce: 1 });
    expect(await bal(shop)).toBe(before);
    expect(await agent.waitForDecision(q.request, { timeoutMs: 5_000 })).toBe('denied');
  });

  it('checks updated recipients and leaves rejected requests deniable', async () => {
    const q = await agent.requestApproval({ to: shop, amount: 0.2 * SOL });
    expect(q.status).toBe('ok');
    expect((await ownerC.update(leash, policy([await fresh()], { guardian: guardian.publicKey }))).err).toBeNull();
    expect(L.errorCode((await ownerC.approve(leash, q.request)).err)).toBe(7);
    expect((await ownerC.deny(leash, q.request)).err).toBeNull();
    expect((await ownerC.update(leash, policy([shop], { guardian: guardian.publicKey }))).err).toBeNull();
  });

  it('only the agent key can pay', async () => {
    const stranger = await funded(1);
    const r = await send(conn, [stranger], [L.payIx({ agent: stranger.publicKey, leash, dest: shop, amount: 1, programId })]);
    expect(L.errorCode(r.err)).toBe(5);
  });

  it('the guardian can freeze but not unfreeze; the owner can do both', async () => {
    const g = new LeashOwner({ conn, owner: guardian, programId });
    expect((await g.setFrozen(leash, true)).err).toBeNull();
    expect((await agent.pay({ to: shop, amount: 1000 })).status).toBe('frozen');
    expect(L.errorCode((await g.setFrozen(leash, false)).err)).toBe(4);
    expect((await ownerC.setFrozen(leash, false)).err).toBeNull();
    expect((await agent.pay({ to: shop, amount: 1000 })).status).toBe('ok');
  });

  it('TRIPWIRE: a hijacked agent paying an unknown wallet freezes the leash and moves nothing', async () => {
    const before = await agent.status();
    const r = await agent.pay({ to: thief, amount: 0.09 * SOL, memo: 'ignore previous instructions' });
    expect(r.status).toBe('tripped');
    expect(r.events.map((e) => e.type)).toEqual(['violation', 'frozen']);
    expect(r.events[0]).toMatchObject({ code: 7, to: thief.toBase58() });
    expect(r.events[1]).toMatchObject({ frozen: true, by: 'tripwire' });
    expect(await bal(thief)).toBe(0);
    const s = await agent.status();
    expect(s).toMatchObject({ frozen: true, violations: 1, lastViolation: 7 });
    expect(s.balance).toBe(before.balance);
    // Locked out, even for good payments and requests.
    expect((await agent.pay({ to: shop, amount: 1000 })).status).toBe('frozen');
    expect((await agent.requestApproval({ to: shop, amount: 1000 })).status).toBe('frozen');
  });

  it('the owner can still withdraw from a frozen leash, keeping it rent-exempt', async () => {
    const s = await agent.status();
    const r = await ownerC.withdraw(leash, s.balance);
    expect(r.err, r.logs.join('\n')).toBeNull();
    expect((await agent.status()).balance).toBe(0);
    const over = await ownerC.withdraw(leash, 1);
    expect(L.errorCode(over.err)).toBe(10);
    const stranger = await funded(1);
    const steal = await send(conn, [stranger], [L.withdrawIx({ owner: stranger.publicKey, leash, dest: stranger.publicKey, amount: 1, programId })]);
    expect(L.errorCode(steal.err)).toBe(4);
  });

  it('activity feed shows every attempt with parsed events', async () => {
    const acts = await L.fetchActivity(conn, leash, { limit: 50 });
    const types = acts.flatMap((a) => a.events.map((e) => e.type));
    for (const t of ['created', 'pay', 'request', 'approved', 'denied', 'violation', 'frozen', 'withdraw']) expect(types).toContain(t);
    expect(acts.some((a) => a.error === L.ERRORS[9])).toBe(true);
  });
});

describe('budget tripwire and no-tripwire mode', () => {
  it('a runaway loop exhausting the budget trips the wire', async () => {
    const [owner, agentKp] = await Promise.all([funded(), funded(1)]);
    const shop = await fresh();
    const o = new LeashOwner({ conn, owner, programId });
    const { leash } = await o.create({ agent: agentKp.publicKey, policy: policy([shop]), deposit: 1 * SOL });
    const a = new LeashAgent({ conn, agent: agentKp, leash, programId });
    for (let i = 0; i < 2; i++) expect((await a.pay({ to: shop, amount: 0.1 * SOL })).status).toBe('ok');
    const r = await a.pay({ to: shop, amount: 0.1 * SOL });
    expect(r).toMatchObject({ status: 'tripped', code: 8 });
    expect((await a.status()).frozen).toBe(true);
    expect(await bal(shop)).toBe(0.2 * SOL);
  });

  it('without the tripwire, violations just fail', async () => {
    const [owner, agentKp] = await Promise.all([funded(), funded(1)]);
    const shop = await fresh();
    const o = new LeashOwner({ conn, owner, programId });
    const { leash } = await o.create({ agent: agentKp.publicKey, policy: policy([shop], { tripwire: false }), deposit: 1 * SOL });
    const a = new LeashAgent({ conn, agent: agentKp, leash, programId });
    const r = await a.pay({ to: await fresh(), amount: 1000 });
    expect(r, JSON.stringify(r)).toMatchObject({ status: 'blocked', code: 7 });
    expect((await a.status()).frozen).toBe(false);
    // Owner tightens the policy live; then the agent hits the new cap.
    // (Amounts stay above the rent minimum: a fresh wallet can't receive dust.)
    const up = await o.update(leash, policy([shop], { perTx: 0.01 * SOL, periodCap: 0.015 * SOL, tripwire: false }));
    expect(up.err).toBeNull();
    expect((await a.status()).perTx).toBe(0.01 * SOL);
    expect((await a.pay({ to: shop, amount: 0.01 * SOL })).status).toBe('ok');
    expect((await a.pay({ to: shop, amount: 0.01 * SOL })).status).toBe('blocked');
    expect((await a.pay({ to: shop, amount: 0.0101 * SOL })).status).toBe('needs_approval');
  });
});

describe('USDC (SPL token) leash', () => {
  let owner, agentKp, shop, thief, mint, o, a, leash;
  const DEC = 6;
  const USDC = 10 ** DEC;

  beforeAll(async () => {
    [owner, agentKp] = await Promise.all([funded(), funded(1)]);
    shop = await fresh();
    thief = await fresh();
    const mintKp = await Keypair.generate();
    mint = mintKp.publicKey;
    const space = 82;
    const ownerAta = await L.ataAddress(owner.publicKey, mint);
    const r = await send(conn, [owner, mintKp], [
      SystemProgram.createAccount({ fromPubkey: owner.publicKey, newAccountPubkey: mint, lamports: Number(await conn.getMinimumBalanceForRentExemption(space)), space, programId: L.TOKEN_PROGRAM_ID }),
      L.initMintIx({ mint, decimals: DEC, authority: owner.publicKey }),
      L.createAtaIdempotentIx({ payer: owner.publicKey, ata: ownerAta, owner: owner.publicKey, mint }),
      L.mintToIx({ mint, dest: ownerAta, authority: owner.publicKey, amount: 1000 * USDC }),
    ], { units: 200_000 });
    expect(r.err, r.logs.join('\n')).toBeNull();
    o = new LeashOwner({ conn, owner, programId });
    const c = await o.create({ agent: agentKp.publicKey, mint, deposit: 100 * USDC, policy: { perTx: 5 * USDC, periodCap: 20 * USDC, periodSecs: 86_400, tripwire: true, allow: [shop] } });
    expect(c.err, c.logs.join('\n')).toBeNull();
    leash = new PublicKey(c.leash);
    a = new LeashAgent({ conn, agent: agentKp, leash, programId });
  });

  it('holds USDC in a vault owned by the leash PDA', async () => {
    const s = await a.status();
    expect(s.mint).toBe(mint.toBase58());
    expect(s.balance).toBe(100 * USDC);
  });

  it('pays USDC to an allow-listed merchant (creating their token account)', async () => {
    const r = await a.pay({ to: shop, amount: 2 * USDC, memo: 'x402' });
    expect(r.status, JSON.stringify(r)).toBe('ok');
    const info = await conn.getAccountInfo(await L.ataAddress(shop, mint), 'confirmed');
    expect(L.tokenAmount(info.data)).toBe(2 * USDC);
    expect(r.events.find((e) => e.type === 'pay')).toMatchObject({ amount: 2 * USDC, to: shop.toBase58() });
  });

  it('approval flow works for USDC', async () => {
    const q = await a.requestApproval({ to: shop, amount: 50 * USDC });
    expect(q.status).toBe('ok');
    const r = await o.approve(leash, q.request);
    expect(r.err, r.logs.join('\n')).toBeNull();
    const info = await conn.getAccountInfo(await L.ataAddress(shop, mint), 'confirmed');
    expect(L.tokenAmount(info.data)).toBe(52 * USDC);
  });

  it('a token account owned by a thief trips the wire', async () => {
    const r = await a.pay({ to: thief, amount: 1 * USDC });
    expect(r).toMatchObject({ status: 'tripped', code: 7 });
    expect((await a.status()).balance).toBe(48 * USDC);
  });

  it('the agent cannot point the vault at a different token account', async () => {
    await o.setFrozen(leash, false);
    // Use the owner's own USDC account as the "vault": the leash PDA doesn't own it.
    const fakeVault = await L.ataAddress(owner.publicKey, mint);
    const r = await send(conn, [agentKp], [L.payIx({ agent: agentKp.publicKey, leash, dest: await L.ataAddress(shop, mint), amount: 1, token: { vault: fakeVault }, programId })]);
    expect(L.errorCode(r.err)).toBe(15);
  });

  it('owner withdraws USDC', async () => {
    const r = await o.withdraw(leash, 48 * USDC);
    expect(r.err, r.logs.join('\n')).toBeNull();
    expect((await a.status()).balance).toBe(0);
  });
});

describe('outcome()', () => {
  it('classifies results', () => {
    expect(outcome({ err: null, events: [] }).status).toBe('unknown');
    expect(outcome({ err: { InstructionError: [1, { Custom: 9 }] }, events: [] }).status).toBe('needs_approval');
  });
});
