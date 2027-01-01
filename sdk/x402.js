// x402-style HTTP payments, settled through a Leash.
//
// Server: answers 402 Payment Required with an `accepts` challenge (x402 v1 shape) that carries
// a one-time `extra.reference`. Client: pays through its leash with that reference as the
// on-chain reference, then retries with an `X-PAYMENT` header. Server verifies the transaction
// on-chain: the Leash program ran, the merchant's balance went up by at least the price, and
// the program's own pay event carries the reference. Each reference can be redeemed once.
//
// Payments above the leash's auto-approve limit go through a human: the client files an
// approval request (with the reference), waits for the owner, and presents both signatures.
import { PublicKey } from '@solana/web3.js';
import { memoryChallenges } from './challenges.js';
import * as L from './leash.js';

export const NETWORK = 'solana-devnet';
export const X402_VERSION = 1;

const toB64 = (s) => (typeof btoa === 'function' ? btoa(s) : Buffer.from(s, 'binary').toString('base64'));
const fromB64 = (s) => (typeof atob === 'function' ? atob(s) : Buffer.from(s, 'base64').toString('binary'));
const toBinary = (s) => { let out = ''; for (const b of new TextEncoder().encode(s)) out += String.fromCharCode(b); return out; };
const fromBinary = (s) => new TextDecoder().decode(Uint8Array.from(s, (ch) => ch.charCodeAt(0)));
export const encodeHeader = (obj) => toB64(toBinary(JSON.stringify(obj)));
export const decodeHeader = (h) => JSON.parse(fromBinary(fromB64(h)));

function randomHex(n = 32) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return L.hex(b);
}
const fromHex = (h) => Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)));

// ------------------------------------------------------------------ verification

// Static keys plus address lookup table keys loaded by this transaction.
function accountKeys(msg, meta) {
  const list = (a) => (a || []).map((k) => (k?.toBase58 ? k.toBase58() : String(k)));
  const loaded = meta?.loadedAddresses;
  return [...list(msg.staticAccountKeys || msg.accountKeys), ...list(loaded?.writable), ...list(loaded?.readonly)];
}

// The SDK submits one top-level Leash instruction per settlement transaction.
function settlementAccounts(tx, programId) {
  const msg = tx.transaction.message;
  const keys = accountKeys(msg, tx.meta);
  const calls = (msg.compiledInstructions || msg.instructions).filter(ix => keys[ix.programIdIndex] === programId.toBase58());
  if (calls.length !== 1) return null;
  return Array.from(calls[0].accountKeyIndexes || calls[0].accounts, index => keys[index]);
}

function programRan(tx, programId) {
  return accountKeys(tx.transaction.message, tx.meta).includes(programId.toBase58());
}

function received(tx, payTo, asset) {
  const meta = tx.meta;
  if (asset === 'SOL') {
    const keys = accountKeys(tx.transaction.message, tx.meta);
    const i = keys.indexOf(payTo);
    if (i < 0) return 0;
    const before = meta.preBalances[i], after = meta.postBalances[i];
    if (![before, after].every(v => typeof v === 'bigint' || Number.isSafeInteger(v))) return 0n;
    return BigInt(after) - BigInt(before);
  }
  const amt = (list) => (list || []).filter((b) => b?.owner === payTo && b?.mint === asset).reduce((n, b) => {
    try { return n + BigInt(b.uiTokenAmount?.amount ?? 0); } catch { return n; }
  }, 0n);
  return amt(meta.postTokenBalances) - amt(meta.preTokenBalances);
}

async function getTx(conn, signature) {
  for (let i = 0; i < 8; i++) {
    const tx = await conn.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    if (tx) return tx;
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

/**
 * Verify a payment on-chain. `payload` = { signature, reference, requestSignature? }.
 * Returns { ok, reason, amount, kind }.
 */
export async function verifyPayment(conn, { payload, payTo, amount, asset, reference, programId = L.PROGRAM_ID }) {
  if (!payload?.signature) return { ok: false, reason: 'missing signature' };
  if (payload.reference !== reference) return { ok: false, reason: 'reference does not match the challenge' };
  const tx = await getTx(conn, payload.signature);
  if (!tx?.meta) return { ok: false, reason: 'transaction not found' };
  if (tx.meta.err) return { ok: false, reason: 'transaction failed: ' + L.explainError(tx.meta.err) };
  if (!programRan(tx, programId)) return { ok: false, reason: 'not a Leash payment' };
  const got = received(tx, payTo, asset);
  if (got < amount) return { ok: false, reason: `merchant received ${got}, price is ${amount}` };
  const events = L.parseEvents(tx.meta.logMessages, programId);
  const pay = events.find((e) => e.type === 'pay' && e.to === payTo && e.reference === reference && e.amount === amount);
  if (pay) return { ok: true, amount, kind: 'auto' };
  // Human-approved: the approve tx pays; the agent's request tx carries the reference.
  const approved = events.find((e) => e.type === 'approved');
  if (approved && payload.requestSignature) {
    const rq = await getTx(conn, payload.requestSignature);
    const ev = rq?.meta && !rq.meta.err ? L.parseEvents(rq.meta.logMessages, programId).find((e) => e.type === 'request') : null;
    const request = ev && settlementAccounts(rq, programId);
    const approval = settlementAccounts(tx, programId);
    if (request?.[2] && request[1] === approval?.[1] && request[2] === approval?.[2]
      && request[3] === approved.to && approval[3] === approved.to && ev.amount === amount && approved.amount === amount && ev.nonce === approved.nonce && ev.reference === reference && ev.to === payTo) return { ok: true, amount, kind: 'approved' };
    return { ok: false, reason: 'approval does not match the request for this reference' };
  }
  return { ok: false, reason: 'no Leash payment event for this reference' };
}

const queryKey = query => JSON.stringify(Object.entries(query).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));

// ------------------------------------------------------------------ server

/**
 * A framework-free paid API. routes: { '/path': { price, description, handler(query) } }.
 * Returns `handle({ method, path, query, headers })` → { status, headers, body }.
 */
export function createPaidApi({ conn, payTo, asset, routes, programId = L.PROGRAM_ID, ttlMs = 10 * 60_000, freeRoutes = {}, maxOpen = 4096, maxLog = 500, store = memoryChallenges() }) {
  for (const n of [maxOpen, maxLog, ttlMs, ...Object.values(routes).map(r => r.price)])
    if (!Number.isSafeInteger(n) || n <= 0) throw new RangeError('Expected a positive safe integer');
  const log = [];

  async function handle({ method = 'GET', path, query = {}, headers = {} }) {
    const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    if (method !== 'GET') return { status: 405, headers: { allow: 'GET' }, body: { error: 'GET required' } };
    if (Object.hasOwn(freeRoutes, path)) return { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: await freeRoutes[path](query) };
    const route = routes[path];
    if (!Object.hasOwn(routes, path)) return { status: 404, headers: {}, body: { error: 'not found' } };
    const now = Date.now();
    store.prune(now);
    const terms = JSON.stringify([NETWORK, programId.toBase58(), asset, payTo, route.price, path, queryKey(query)]);

    if (!h['x-payment']) {
      const reference = randomHex();
      if (!store.issue(reference, terms, now + ttlMs, maxOpen))
        return { status: 429, headers: {}, body: { error: 'challenge capacity reached' } };
      return {
        status: 402,
        headers: { 'content-type': 'application/json' },
        body: {
          x402Version: X402_VERSION,
          error: 'X-PAYMENT header is required',
          accepts: [{
            scheme: 'exact', network: NETWORK, maxAmountRequired: String(route.price), resource: path,
            description: route.description, mimeType: 'application/json', payTo, maxTimeoutSeconds: Math.floor(ttlMs / 1000),
            asset, extra: { reference, settlement: 'leash', program: programId.toBase58() },
          }],
        },
      };
    }

    let pay;
    try { pay = decodeHeader(h['x-payment']); } catch { return { status: 400, headers: {}, body: { error: 'bad X-PAYMENT header' } }; }
    const payload = pay?.payload || {};
    if (typeof payload.reference !== 'string' || !store.matches(payload.reference, terms, now))
      return { status: 402, headers: {}, body: { error: 'unknown or expired payment reference' } };
    if (typeof payload.signature !== 'string' || !payload.signature ||
        (payload.requestSignature != null && typeof payload.requestSignature !== 'string'))
      return { status: 400, headers: {}, body: { error: 'invalid signature' } };
    const v = await verifyPayment(conn, { payload, payTo, amount: route.price, asset, reference: payload.reference, programId });
    if (!v.ok) return { status: 402, headers: {}, body: { error: v.reason } };
    if (!store.claim(payload.reference, terms, payload.signature, Date.now(), ttlMs))
      return { status: 402, headers: {}, body: { error: 'payment already used or expired' } };
    const receipt = { path, signature: payload.signature, amount: v.amount, kind: v.kind, at: Date.now() };
    log.push(receipt);
    if (log.length > maxLog) log.shift();
    const body = await route.handler(query);
    return {
      status: 200, receipt,
      headers: { 'content-type': 'application/json', 'x-payment-response': encodeHeader({ success: true, transaction: payload.signature, network: NETWORK }) },
      body,
    };
  }

  return { handle, log };
}

// ------------------------------------------------------------------ client

/**
 * fetch() that pays x402 challenges through a Leash.
 * Returns { status, body, payment } where payment = { status, signature, ... } when one was made.
 * `approve`: 'wait' (default) files an approval request and waits for the owner when the price
 * is above the auto-approve limit; 'never' returns needs_approval instead.
 */
export async function leashFetch(agent, url, { fetchImpl = fetch, headers = {}, approve = 'wait', timeoutMs = 180_000, onStep = () => {} } = {}) {
  const first = await fetchImpl(url, { redirect: 'error', headers });
  if (first.status !== 402) return { status: first.status, body: await readBody(first), payment: null };
  const challenge = await first.json();
  const offers = challenge?.x402Version === X402_VERSION && Array.isArray(challenge.accepts) ? challenge.accepts : [];
  const accept = offers.find(a => a?.network === NETWORK && a.scheme === 'exact'
    && a.extra?.settlement === 'leash' && a.extra.program === (agent.programId || L.PROGRAM_ID).toBase58()
    && typeof a.extra.reference === 'string' && /^[a-f0-9]{64}$/.test(a.extra.reference)
    && typeof a.maxAmountRequired === 'string' && /^[1-9]\d*$/.test(a.maxAmountRequired)
    && Number.isSafeInteger(Number(a.maxAmountRequired)) && typeof a.payTo === 'string'
    && a.resource === new URL(url, 'http://local').pathname);
  if (!accept) return { status: 402, body: challenge, payment: { status: 'unsupported' } };
  const amount = Number(accept.maxAmountRequired);
  const ref = fromHex(accept.extra.reference);
  const s = await agent.status();
  const assetOk = accept.asset === (s.mint || 'SOL');
  if (!assetOk) return { status: 402, body: challenge, payment: { status: 'wrong_asset' } };
  onStep({ type: 'challenge', amount, payTo: accept.payTo, resource: accept.resource, description: accept.description });

  let payment = await agent.pay({ to: accept.payTo, amount, ref });
  let payload = { signature: payment.signature, reference: accept.extra.reference };
  onStep({ type: 'paid', ...payment });

  if (payment.status === 'needs_approval' && approve === 'wait') {
    const q = await agent.requestApproval({ to: accept.payTo, amount, ref });
    onStep({ type: 'requested', ...q });
    if (q.status !== 'ok') return { status: 402, body: challenge, payment: q };
    const decision = await agent.waitForDecision(q.request, { timeoutMs });
    onStep({ type: 'decision', decision, request: q.request });
    if (decision !== 'approved') return { status: 402, body: challenge, payment: { status: decision, request: q.request } };
    const approveSig = await findApproveSig(agent.conn, q.request, agent.programId);
    if (!approveSig) return { status: 402, body: challenge, payment: { status: 'unknown', request: q.request } };
    payment = { status: 'ok', signature: approveSig, approved: true, request: q.request };
    payload = { signature: approveSig, reference: accept.extra.reference, requestSignature: q.signature };
  }
  if (payment.status !== 'ok') return { status: 402, body: challenge, payment };

  const header = encodeHeader({ x402Version: X402_VERSION, scheme: 'exact', network: NETWORK, payload });
  // A transport failure after settlement must never trigger another agent.pay().
  // Keep the bearer receipt inside the closure, out of JSON logs and model output.
  const retryDelivery = async () => {
    try {
      const second = await fetchImpl(url, { redirect: 'error', headers: { ...headers, 'X-PAYMENT': header } });
      return { status: second.status, body: await readBody(second), payment };
    } catch (cause) {
      const error = new Error('Payment sent. Delivery status unknown. Retry delivery without paying again.', { cause });
      error.payment = payment;
      error.retryDelivery = retryDelivery;
      throw error;
    }
  };
  return retryDelivery();
}

async function findApproveSig(conn, request, programId) {
  const acts = await L.fetchActivity(conn, new PublicKey(request), { limit: 3, programId });
  return acts.find((a) => !a.error && a.events.some((e) => e.type === 'approved'))?.signature;
}

async function readBody(res) {
  const t = await res.text();
  try { return JSON.parse(t); } catch { return t; }
}

/** A fetch() that serves a createPaidApi() in-process (browser playground, tests). */
export function localFetch(api) {
  return async (url, init = {}) => {
    const u = new URL(url, 'http://local');
    const res = await api.handle({ method: init.method || 'GET', path: u.pathname, query: Object.fromEntries(u.searchParams), headers: init.headers || {} });
    const body = typeof res.body === 'string' ? res.body : JSON.stringify(res.body);
    return new Response(body, { status: res.status, headers: res.headers });
  };
}
