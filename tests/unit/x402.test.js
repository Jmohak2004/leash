// x402 verification paths that do not need a validator.
import { describe, it, expect, vi } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { verifyPayment, encodeHeader, decodeHeader } from '../../sdk/x402.js';
import * as L from '../../sdk/leash.js';

const b64 = (b) => Buffer.from(b).toString('base64');
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };

const payToKey = (await Keypair.generate()).publicKey;
const payTo = payToKey.toBase58();
const reference = 'ab'.repeat(32);

function payTx({ amount = 100, post = 100, err = null, keys = [payTo, L.PROGRAM_ID.toBase58()], logs = null } = {}) {
  const event = logs ?? [
    `Program ${L.PROGRAM_ID} invoke [1]`,
    `Program data: ${[Buffer.from('leash'), [1], u64(amount), payToKey.toBytes(), Buffer.from(reference, 'hex'), u64(amount)].map(b64).join(' ')}`,
  ];
  return {
    transaction: { message: { accountKeys: keys, instructions: [] } },
    meta: { err, preBalances: [0, 0], postBalances: [post, 0], logMessages: event },
  };
}

const connFor = (tx) => ({ getTransaction: vi.fn(async () => tx) });

describe('verifyPayment', () => {
  it('rejects a missing signature and a mismatched reference without RPC calls', async () => {
    const conn = connFor(payTx());
    expect(await verifyPayment(conn, { payload: {}, payTo, amount: 100, asset: 'SOL', reference })).toMatchObject({ ok: false, reason: 'missing signature' });
    expect(await verifyPayment(conn, { payload: { signature: 'sig', reference: 'cd'.repeat(32) }, payTo, amount: 100, asset: 'SOL', reference })).toMatchObject({ ok: false, reason: 'reference does not match the challenge' });
    expect(conn.getTransaction).not.toHaveBeenCalled();
  });

  it('accepts a matching pay event and amount', async () => {
    const v = await verifyPayment(connFor(payTx()), { payload: { signature: 'sig', reference }, payTo, amount: 100, asset: 'SOL', reference });
    expect(v).toEqual({ ok: true, amount: 100, kind: 'auto' });
  });

  it('rejects a failed transaction', async () => {
    const v = await verifyPayment(connFor(payTx({ err: { InstructionError: [0, 'Custom'] } })), { payload: { signature: 'sig', reference }, payTo, amount: 100, asset: 'SOL', reference });
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/^transaction failed/);
  });

  it('rejects a transaction that did not run the Leash program', async () => {
    const v = await verifyPayment(connFor(payTx({ keys: [payTo] })), { payload: { signature: 'sig', reference }, payTo, amount: 100, asset: 'SOL', reference });
    expect(v).toMatchObject({ ok: false, reason: 'not a Leash payment' });
  });

  it('rejects a short payment', async () => {
    const v = await verifyPayment(connFor(payTx({ post: 40 })), { payload: { signature: 'sig', reference }, payTo, amount: 100, asset: 'SOL', reference });
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/merchant received 40/);
  });

  it('rejects a payment without a matching program event', async () => {
    const v = await verifyPayment(connFor(payTx({ logs: [] })), { payload: { signature: 'sig', reference }, payTo, amount: 100, asset: 'SOL', reference });
    expect(v).toMatchObject({ ok: false, reason: 'no Leash payment event for this reference' });
  });

  it('rejects an approval proof that has no matching request signature', async () => {
    const logs = [
      `Program ${L.PROGRAM_ID} invoke [1]`,
      `Program data: ${[Buffer.from('leash'), [5], u64(0), u64(100), payToKey.toBytes()].map(b64).join(' ')}`,
    ];
    const v = await verifyPayment(connFor(payTx({ logs })), { payload: { signature: 'sig', reference }, payTo, amount: 100, asset: 'SOL', reference });
    expect(v.ok).toBe(false);
  });
});

describe('x402 header codec', () => {
  it('keeps non-ASCII text intact', () => {
    const value = { note: 'café ☕ 日本語', payload: { signature: 'sig' } };
    expect(decodeHeader(encodeHeader(value))).toEqual(value);
  });
});
