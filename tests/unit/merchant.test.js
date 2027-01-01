import { it, expect, vi } from 'vitest';
import { createPaidApi, leashFetch, localFetch, encodeHeader } from '../../sdk/x402.js';
import { PROGRAM_ID, SOL } from '../../sdk/leash.js';

const path = '/data';
const merchant = (opts = {}) => createPaidApi({
  conn: {}, payTo: SOL.toBase58(), asset: 'SOL',
  routes: { [path]: { price: 1, handler: () => ({}) } }, ...opts,
});

it('limits unsigned challenges and supports only GET', async () => {
  const api = merchant({ maxOpen: 1 });
  expect((await api.handle({ path, method: 'POST' })).status).toBe(405);
  expect((await api.handle({ path })).status).toBe(402);
  expect((await api.handle({ path })).status).toBe(429);
});

it.each([{ maxAmountRequired: '1.2' }, { resource: '/other' }, { extra: {} }, { scheme: 'other' }])(
  'skips unsupported payment terms %j', async change => {
    const body = await (await localFetch(merchant())(path)).json();
    Object.assign(body.accepts[0], change);
    const r = await leashFetch({}, path, { fetchImpl: async () => Response.json(body, { status: 402 }) });
    expect(r.payment.status).toBe('unsupported');
  });

it('rejects a malformed X-PAYMENT header', async () => {
  const r = await merchant().handle({ path, headers: { 'x-payment': 'not-json!' } });
  expect(r.status).toBe(400);
  expect(r.body.error).toBe('bad X-PAYMENT header');
});

it('rejects a non-string request signature', async () => {
  const api = merchant();
  const reference = (await api.handle({ path })).body.accepts[0].extra.reference;
  const r = await api.handle({ path, headers: { 'X-Payment': encodeHeader({ payload: { reference, signature: 'sig', requestSignature: 42 } }) } });
  expect(r.status).toBe(400);
  expect(r.body.error).toBe('invalid signature');
});

it('passes through a non-402 response without paying', async () => {
  const agent = { pay: vi.fn() };
  const r = await leashFetch(agent, path, { fetchImpl: async () => new Response('ok', { status: 200 }) });
  expect(r).toMatchObject({ status: 200, body: 'ok', payment: null });
  expect(agent.pay).not.toHaveBeenCalled();
});

it('delivers one response for concurrent submissions of a verified receipt', async () => {
  const conn = { getTransaction: vi.fn() };
  const api = merchant({ conn });
  const reference = (await api.handle({ path })).body.accepts[0].extra.reference;
  const b64 = b => Buffer.from(b).toString('base64');
  const value = [1,0,0,0,0,0,0,0];
  const fields = ['leash', [1], value, SOL.toBytes(), Buffer.from(reference, 'hex'), value];
  conn.getTransaction.mockResolvedValue({
    transaction: { message: { accountKeys: [SOL, PROGRAM_ID] } },
    meta: { preBalances: [0], postBalances: [1], logMessages: [
      'Program ' + PROGRAM_ID + ' invoke [1]', 'Program data: ' + fields.map(b64).join(' '),
    ] },
  });
  const headers = { 'X-Payment': encodeHeader({ payload: { reference, signature: 'test' } }) };
  expect((await api.handle({ path, headers, query: { other: '1' } })).status).toBe(402);
  expect(conn.getTransaction).not.toHaveBeenCalled();
  const results = await Promise.all([api.handle({ path, headers }), api.handle({ path, headers })]);
  expect(results.map(r => r.status).sort()).toEqual([200, 402]);
  expect(api.log).toHaveLength(1);
});

it('can retry interrupted fulfillment using the same receipt without a second payment', async () => {
  const challenge = (await merchant().handle({ path })).body;
  const agent = {
    status: async () => ({ mint: null }),
    pay: vi.fn(async () => ({ status: 'ok', signature: 'paid-once' })),
  };
  const fetchImpl = vi.fn()
    .mockResolvedValueOnce(Response.json(challenge, { status: 402 }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ delivered: true }));
  const error = await leashFetch(agent, path, { fetchImpl }).catch(e => e);
  expect(error.payment.signature).toBe('paid-once');
  expect(await error.retryDelivery()).toMatchObject({ status: 200, body: { delivered: true } });
  expect(fetchImpl.mock.calls[2][1].headers['X-PAYMENT']).toBe(fetchImpl.mock.calls[1][1].headers['X-PAYMENT']);
  expect(agent.pay).toHaveBeenCalledOnce();
});
