// Fast tests (no validator): encoders, decoders, event parsing, x402 codec, RPC failover.
import { describe, it, expect, vi } from 'vitest';
import { Keypair, PublicKey } from '@solana/web3.js';
import * as L from '../../sdk/leash.js';
import { outcome } from '../../sdk/client.js';
import { encodeHeader, decodeHeader, createPaidApi } from '../../sdk/x402.js';
import { failoverFetch } from '../../sdk/rpc.js';

const b64 = (u8) => Buffer.from(u8).toString('base64');
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const key = async () => (await Keypair.generate()).publicKey;

describe('policy encoding', () => {
  it('lays out policy bytes like program/src/logic.rs', async () => {
    const shop = await key();
    const g = await key();
    const d = L.encodePolicy({ perTx: 100, periodCap: 250, periodSecs: 3600, tripwire: true, guardian: g, allow: [shop] });
    expect(d.length).toBe(58 + 32);
    const v = Buffer.from(d);
    expect(v.readBigUInt64LE(0)).toBe(100n);
    expect(v.readBigUInt64LE(8)).toBe(250n);
    expect(v.readBigInt64LE(16)).toBe(3600n);
    expect(d[24]).toBe(L.FLAG_TRIPWIRE);
    expect(new PublicKey(d.slice(25, 57)).equals(g)).toBe(true);
    expect(d[57]).toBe(1);
    expect(new PublicKey(d.slice(58, 90)).equals(shop)).toBe(true);
  });

  it('caps the allow-list at 8', async () => {
    const many = await Promise.all(Array.from({ length: 9 }, key));
    expect(() => L.encodePolicy({ perTx: 1, periodCap: 1, allow: many })).toThrow(/at most 8/);
  });
});

describe('account decoding', () => {
  it('decodes a leash account', async () => {
    const owner = await key();
    const agent = await key();
    const shop = await key();
    const d = new Uint8Array(L.LEASH_LEN);
    d.set(new TextEncoder().encode('LEASHv01'));
    d[8] = 253; d[9] = 1; d[10] = 1; d[11] = 1;
    d.set(owner.toBytes(), 16); d.set(agent.toBytes(), 48);
    const dv = new DataView(d.buffer);
    dv.setBigUint64(144, 5n, true); dv.setBigUint64(152, 20n, true); dv.setBigInt64(160, 86400n, true);
    dv.setBigInt64(168, 1000n, true); dv.setBigUint64(176, 7n, true); dv.setBigUint64(200, 2n, true); dv.setBigUint64(216, 7n, true);
    d.set(shop.toBytes(), 240);
    const l = L.decodeLeash(d);
    expect(l).toMatchObject({ bump: 253, tripwire: true, allowAny: false, frozen: true, owner: owner.toBase58(), agent: agent.toBase58(), guardian: null, mint: null, perTx: 5, periodCap: 20, periodSecs: 86400, spent: 7, violations: 2, lastViolation: 7, allow: [shop.toBase58()] });
    expect(L.spentNow(l, 1000 + 100)).toBe(7);
    expect(L.spentNow(l, 1000 + 86400)).toBe(0); // window over: the chain resets on the next payment
    expect(() => L.decodeLeash(new Uint8Array(10))).toThrow();
  });
});

describe('events', () => {
  it('parses Program data events', async () => {
    const shop = await key();
    const ref = new Uint8Array(32).fill(7);
    const logs = [
      'Program other invoke [1]',
      'Program data: garbage',
      'Program other success',
      `Program ${L.PROGRAM_ID} invoke [1]`,
      `Program data: ${b64(Buffer.from('leash'))} ${b64([1])} ${b64(u64(50000))} ${b64(shop.toBytes())} ${b64(ref)} ${b64(u64(150000))}`,
      `Program data: ${b64(Buffer.from('leash'))} ${b64([2])} ${b64(Buffer.from([7, 0, 0, 0]))} ${b64(u64(9))} ${b64(shop.toBytes())}`,
      `Program data: ${b64(Buffer.from('leash'))} ${b64([3])} ${b64(L.PROGRAM_ID.toBytes())} ${b64([1])}`,
      `Program data: ${b64(Buffer.from('other'))} ${b64([1])}`,
    ];
    const ev = L.parseEvents(logs);
    expect(ev).toEqual([
      { type: 'pay', amount: 50000, to: shop.toBase58(), reference: '07'.repeat(32), spent: 150000 },
      { type: 'violation', code: 7, reason: L.ERRORS[7], amount: 9, to: shop.toBase58() },
      { type: 'frozen', frozen: true, by: 'tripwire' },
    ]);
  });

  it('explains errors, including BigInt-shaped ones', () => {
    expect(L.errorCode({ InstructionError: [1n, { Custom: 9n }] })).toBe(9);
    expect(L.explainError({ InstructionError: [1, { Custom: 6 }] })).toBe(L.ERRORS[6]);
    expect(L.explainError({ InstructionError: [1n, 'InvalidAccountData'] })).toContain('InvalidAccountData');
  });
});

describe('outcome()', () => {
  it('classifies pay results', () => {
    const err = (c) => ({ InstructionError: [1, { Custom: c }] });
    expect(outcome({ err: null, events: [{ type: 'pay' }] }).status).toBe('ok');
    expect(outcome({ err: null, events: [{ type: 'violation', reason: 'x', code: 7 }] })).toMatchObject({ status: 'tripped', code: 7 });
    expect(outcome({ err: err(9), events: [] }).status).toBe('needs_approval');
    expect(outcome({ err: err(6), events: [] }).status).toBe('frozen');
    expect(outcome({ err: err(8), events: [] }).status).toBe('blocked');
    expect(outcome({ err: err(10), events: [] }).status).toBe('error');
  });
});

describe('x402', () => {
  it('header codec round-trips', () => {
    expect(decodeHeader(encodeHeader({ payload: { signature: 'abc', reference: 'ff' } }))).toEqual({ payload: { signature: 'abc', reference: 'ff' } });
  });

  it('issues one-time challenges and rejects unknown references', async () => {
    const api = createPaidApi({ conn: {}, payTo: 'M', asset: 'SOL', routes: { '/p': { price: 5, description: 'd', handler: () => ({}) } }, freeRoutes: { '/free': () => 'hi' } });
    const a = await api.handle({ path: '/p' });
    const b = await api.handle({ path: '/p' });
    expect(a.status).toBe(402);
    expect(a.body.accepts[0].extra.reference).not.toBe(b.body.accepts[0].extra.reference);
    const bad = await api.handle({ path: '/p', headers: { 'X-Payment': encodeHeader({ payload: { signature: 's', reference: 'nope' } }) } });
    expect(bad.status).toBe(402);
    expect((await api.handle({ path: '/free' })).body).toBe('hi');
    expect((await api.handle({ path: '/missing' })).status).toBe(404);
  });
});

describe('failoverFetch', () => {
  it('moves to the next endpoint on 429 and sticks to it', async () => {
    const calls = [];
    const baseFetch = vi.fn(async (url) => {
      calls.push(url);
      return url === 'a' ? new Response('Too Many Requests', { status: 429 }) : new Response('{"result":1}', { status: 200 });
    });
    const f = failoverFetch(['a', 'b'], { baseFetch });
    expect(await (await f('x', {})).json()).toEqual({ result: 1 });
    await f('x', {});
    expect(calls).toEqual(['a', 'b', 'b']);
  });

  it('treats an empty 200 as a failure', async () => {
    const baseFetch = async (url) => new Response(url === 'a' ? '' : '{"ok":1}', { status: 200 });
    expect(await (await failoverFetch(['a', 'b'], { baseFetch })('x', {})).json()).toEqual({ ok: 1 });
  });
});

it.each([-1, 0.01, NaN, 2 ** 53, 2n ** 64n])('rejects invalid base units %s', (amount) => {
  expect(() => L.withdrawIx({ owner: L.SOL, leash: L.SOL, amount })).toThrow(RangeError);
});

it('mirrors program policy bounds before signing', () => {
  const p = { perTx: 1, periodCap: 1, allowAny: true };
  for (const invalid of [{ perTx: 0 }, { periodCap: 0 }, { periodSecs: 59 }, { periodSecs: 2592001 }, { allowAny: false }])
    expect(() => L.encodePolicy({ ...p, ...invalid })).toThrow();
});

it('does not claim success without payment evidence', () => {
  expect(outcome({ err: null, events: [] }).status).toBe('unknown');
});

it('skips malformed program data lines and keeps valid events', async () => {
  const shop = await key();
  const logs = [
    `Program ${L.PROGRAM_ID} invoke [1]`,
    `Program data: ${b64(Buffer.from('leash'))} ${b64([1])} ${b64(u64(50000))}`,
    'Program data: !!!not-base64!!!',
    `Program data: ${b64(Buffer.from('leash'))} ${b64([2])} ${b64(Buffer.from([99, 0, 0, 0]))} ${b64(u64(9))} ${b64(shop.toBytes())}`,
    `Program data: ${b64(Buffer.from('leash'))} ${b64([1])} ${b64(u64(50000))} ${b64(shop.toBytes())} ${b64(new Uint8Array(32))} ${b64(u64(1))}`,
  ];
  const ev = L.parseEvents(logs);
  expect(ev.map((e) => e.type)).toEqual(['violation', 'pay']);
  expect(ev[0]).toMatchObject({ code: 99, reason: 'Program error 99' });
});

it('rejects a leash account with too many allow-list entries', () => {
  const d = new Uint8Array(L.LEASH_LEN);
  d.set(new TextEncoder().encode('LEASHv01'));
  d[11] = L.MAX_ALLOW + 1;
  expect(() => L.decodeLeash(d)).toThrow(/maximum/i);
});

it('preserves cancellation across failover', async () => {
  const baseFetch = vi.fn(async (_, init) => init.signal.throwIfAborted());
  await expect(failoverFetch(['a','b'], { baseFetch })('', { signal: AbortSignal.abort() })).rejects.toThrow();
  expect(baseFetch).toHaveBeenCalledTimes(1);
});
