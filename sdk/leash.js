// Leash SDK: instruction builders, account decoders and event parsing for the Leash program
// (program/src). Works in Node and the browser. Layouts mirror program/src/logic.rs.
import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';

const env = (typeof import.meta !== 'undefined' && import.meta.env) || {};
const nodeEnv = (typeof process !== 'undefined' && process.env) || {};
export const PROGRAM_ID = new PublicKey(env.VITE_LEASH_PROGRAM_ID || nodeEnv.LEASH_PROGRAM_ID || 'KUPjqDwzntzxRdgbqcysQEgNrrW5JHqqjyQdRCiMUWn');
export const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const ATA_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
export const SOL = new PublicKey(new Uint8Array(32)); // all-zero mint = native SOL

export const LEASH_LEN = 496;
export const REQUEST_LEN = 136;
export const FLAG_TRIPWIRE = 1;
export const FLAG_ALLOW_ANY = 2;
export const MAX_ALLOW = 8;

export const IX = { create: 0, pay: 1, update: 2, setFrozen: 3, withdraw: 4, request: 5, approve: 6, deny: 7 };

/** Custom program errors → plain English. */
export const ERRORS = {
  1: 'Malformed instruction data',
  2: 'Wrong leash address',
  3: 'Not a Leash account',
  4: 'Only the owner can do that',
  5: 'Only this leash\'s agent can do that',
  6: 'The leash is frozen',
  7: 'Recipient is not on the allow-list',
  8: 'Spending budget for this period is used up',
  9: 'Above the auto-approve limit: file an approval request',
  10: 'Not enough funds in the leash',
  11: 'Invalid policy (caps, period or allow-list)',
  12: 'Wrong request address',
  13: 'Request does not match this leash',
  14: 'Only the owner or guardian can freeze',
  15: 'Bad token account',
  16: 'Token account holds a different mint',
  17: 'Amount must be above zero',
  18: 'Wrong asset',
};
export const VIOLATIONS = new Set([7, 8]);

const enc = new TextEncoder();

// ------------------------------------------------------------------ bytes

function unsigned(v) {
  if (typeof v !== 'bigint' && !Number.isSafeInteger(v)) throw new RangeError('Use a safe integer or bigint');
  const n = BigInt(v);
  if (n < 0n || n > 0xffffffffffffffffn) throw new RangeError('Outside u64 range');
  return n;
}

const u64 = (v) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, unsigned(v), true); return b; };
const i64 = (v) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, BigInt(v), true); return b; };
const cat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
const rdU64 = (d, o) => new DataView(d.buffer, d.byteOffset).getBigUint64(o, true);
const rdI64 = (d, o) => new DataView(d.buffer, d.byteOffset).getBigInt64(o, true);
const key = (d, o) => new PublicKey(d.slice(o, o + 32));
const pk = (k) => (k instanceof PublicKey ? k : new PublicKey(k));
const num = (b) => (b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : b);

export function b64decode(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 32-byte reference for a payment (e.g. sha256 of the x402 resource URL + nonce). */
export async function reference(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(String(text))));
}
export const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

// ------------------------------------------------------------------ PDAs

export async function leashPda(owner, agent, programId = PROGRAM_ID) {
  const [pda] = await PublicKey.findProgramAddress([enc.encode('leash'), pk(owner).toBytes(), pk(agent).toBytes()], programId);
  return pda;
}

export async function requestPda(leash, nonce, programId = PROGRAM_ID) {
  const [pda] = await PublicKey.findProgramAddress([enc.encode('request'), pk(leash).toBytes(), u64(nonce)], programId);
  return pda;
}

export async function ataAddress(wallet, mint, tokenProgram = TOKEN_PROGRAM_ID) {
  const [a] = await PublicKey.findProgramAddress([pk(wallet).toBytes(), pk(tokenProgram).toBytes(), pk(mint).toBytes()], ATA_PROGRAM_ID);
  return a;
}

// ------------------------------------------------------------------ policy

/**
 * policy = { perTx, periodCap, periodSecs, tripwire, allowAny, guardian, allow: [wallets] }
 * Amounts are base units (lamports, or token units for SPL leashes).
 */
export function encodePolicy(p) {
  const allow = (p.allow || []).map(pk);
  if (allow.length > MAX_ALLOW) throw new Error(`allow-list holds at most ${MAX_ALLOW} wallets`);
  if (!allow.length && !p.allowAny) throw new Error('Choose recipients or explicitly enable allowAny');
  if (!unsigned(p.perTx) || unsigned(p.periodCap) < unsigned(p.perTx)) throw new RangeError('Require 0 < perTx <= periodCap');
  const seconds = unsigned(p.periodSecs ?? 86_400);
  if (seconds < 60n || seconds > 2592000n) throw new RangeError('Period must be 60 seconds to 30 days');
  const flags = (p.tripwire ? FLAG_TRIPWIRE : 0) | (p.allowAny ? FLAG_ALLOW_ANY : 0);
  return cat(
    u64(p.perTx), u64(p.periodCap), i64(p.periodSecs ?? 86_400),
    Uint8Array.of(flags), (p.guardian ? pk(p.guardian) : SOL).toBytes(),
    Uint8Array.of(allow.length), ...allow.map((k) => k.toBytes()),
  );
}

// ------------------------------------------------------------------ instructions

const ix = (keys, data, programId = PROGRAM_ID) => new TransactionInstruction({ programId, keys, data });
const w = (pubkey, isSigner = false) => ({ pubkey: pk(pubkey), isSigner, isWritable: true });
const r = (pubkey, isSigner = false) => ({ pubkey: pk(pubkey), isSigner, isWritable: false });
const tokenKeys = (token) => (token ? [w(token.vault), r(token.program || TOKEN_PROGRAM_ID)] : []);

export async function createIx({ owner, agent, mint = SOL, policy, programId = PROGRAM_ID }) {
  const leash = await leashPda(owner, agent, programId);
  return ix([w(owner, true), w(leash), r(agent), r(SystemProgram.programId)], cat(Uint8Array.of(IX.create), pk(mint).toBytes(), encodePolicy(policy)), programId);
}

/** Agent pays `dest` (a wallet for SOL leashes, a token account for SPL leashes). */
export function payIx({ agent, leash, dest, amount, ref = new Uint8Array(32), token = null, programId = PROGRAM_ID }) {
  return ix([r(agent, true), w(leash), w(dest), ...tokenKeys(token)], cat(Uint8Array.of(IX.pay), u64(amount), ref), programId);
}

export function updateIx({ owner, leash, policy, programId = PROGRAM_ID }) {
  return ix([r(owner, true), w(leash)], cat(Uint8Array.of(IX.update), encodePolicy(policy)), programId);
}

export function setFrozenIx({ authority, leash, frozen, programId = PROGRAM_ID }) {
  return ix([r(authority, true), w(leash)], Uint8Array.of(IX.setFrozen, frozen ? 1 : 0), programId);
}

export function withdrawIx({ owner, leash, dest, amount, token = null, programId = PROGRAM_ID }) {
  return ix([r(owner, true), w(leash), w(dest || owner), ...tokenKeys(token)], cat(Uint8Array.of(IX.withdraw), u64(amount)), programId);
}

/** Agent asks the owner to approve a payment above the auto-approve limit. */
export async function requestIx({ agent, leash, nonce, dest, amount, ref = new Uint8Array(32), tokenProgram = null, programId = PROGRAM_ID }) {
  const req = await requestPda(leash, nonce, programId);
  const keys = [w(agent, true), w(leash), w(req), r(dest), r(SystemProgram.programId)];
  if (tokenProgram) keys.push(r(tokenProgram));
  return { ix: ix(keys, cat(Uint8Array.of(IX.request), u64(amount), ref), programId), request: req };
}

export function approveIx({ owner, leash, request, dest, agent, token = null, programId = PROGRAM_ID }) {
  return ix([r(owner, true), w(leash), w(request), w(dest), w(agent), ...tokenKeys(token)], Uint8Array.of(IX.approve), programId);
}

export function denyIx({ owner, leash, request, agent, programId = PROGRAM_ID }) {
  return ix([r(owner, true), w(leash), w(request), w(agent)], Uint8Array.of(IX.deny), programId);
}

// ------------------------------------------------------------------ accounts

export function decodeLeash(data) {
  const d = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (d.length !== LEASH_LEN || new TextDecoder().decode(d.slice(0, 8)) !== 'LEASHv01') throw new Error('not a Leash account');
  const flags = d[9];
  const n = d[11];
  if (n > MAX_ALLOW) throw new Error('Allow-list count is above the maximum');
  const mint = key(d, 112);
  return {
    bump: d[8],
    tripwire: !!(flags & FLAG_TRIPWIRE),
    allowAny: !!(flags & FLAG_ALLOW_ANY),
    frozen: d[10] !== 0,
    owner: key(d, 16).toBase58(),
    agent: key(d, 48).toBase58(),
    guardian: d.slice(80, 112).every((x) => x === 0) ? null : key(d, 80).toBase58(),
    mint: mint.equals(SOL) ? null : mint.toBase58(),
    perTx: num(rdU64(d, 144)),
    periodCap: num(rdU64(d, 152)),
    periodSecs: Number(rdI64(d, 160)),
    periodStart: Number(rdI64(d, 168)),
    spent: num(rdU64(d, 176)),
    totalSpent: num(rdU64(d, 184)),
    payments: Number(rdU64(d, 192)),
    violations: Number(rdU64(d, 200)),
    nonce: Number(rdU64(d, 208)),
    lastViolation: Number(rdU64(d, 216)),
    createdAt: Number(rdI64(d, 224)),
    lastPayAt: Number(rdI64(d, 232)),
    allow: Array.from({ length: n }, (_, i) => key(d, 240 + 32 * i).toBase58()),
  };
}

/** Spent in the *current* window (the chain only resets it on the next payment). */
export function spentNow(l, nowSec = Date.now() / 1000) {
  return nowSec >= l.periodStart + l.periodSecs ? 0 : l.spent;
}

export function decodeRequest(data) {
  const d = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (d.length !== REQUEST_LEN || new TextDecoder().decode(d.slice(0, 8)) !== 'LEASHREQ') throw new Error('not a Leash request');
  return {
    leash: key(d, 16).toBase58(),
    dest: key(d, 48).toBase58(),
    amount: num(rdU64(d, 80)),
    reference: hex(d.slice(88, 120)),
    nonce: Number(rdU64(d, 120)),
    createdAt: Number(rdI64(d, 128)),
  };
}

export async function fetchLeash(conn, leash, programId = PROGRAM_ID) {
  const info = await conn.getAccountInfo(pk(leash), 'confirmed');
  if (!info) return null;
  if (!info.owner.equals(programId)) throw new Error('Unexpected leash program owner');
  return { ...decodeLeash(info.data), address: pk(leash).toBase58(), lamports: Number(info.lamports) };
}

export async function fetchRequests(conn, leash, programId = PROGRAM_ID) {
  const res = await conn.getProgramAccounts(programId, {
    commitment: 'confirmed',
    filters: [{ dataSize: REQUEST_LEN }, { memcmp: { offset: 16, bytes: pk(leash).toBase58() } }],
  });
  return res.map(({ pubkey, account }) => ({ address: pubkey.toBase58(), ...decodeRequest(account.data) })).sort((a, b) => a.nonce - b.nonce);
}

// ------------------------------------------------------------------ events

const TAGS = { 1: 'pay', 2: 'violation', 3: 'frozen', 4: 'request', 5: 'approved', 6: 'denied', 7: 'withdraw', 8: 'policy', 9: 'created' };

/** Parse the program's `Program data:` events out of a transaction's log messages. */
export function parseEvents(logs = [], programId = PROGRAM_ID) {
  const out = [];
  const stack = [];
  for (const line of logs || []) {
    const invoke = /^Program (\w+) invoke \[(\d+)\]$/.exec(line);
    if (invoke) {
      stack.length = Number(invoke[2]) - 1;
      stack.push(invoke[1]);
      continue;
    }
    if (/^Program \w+ (success|failed:)/.test(line)) { stack.pop(); continue; }
    if (stack.at(-1) !== programId.toBase58()) continue;
    if (!line.startsWith('Program data: ')) continue;
    let parts;
    try {
      parts = line.slice(14).trim().split(' ').map(b64decode);
      if (parts.length < 2 || new TextDecoder().decode(parts[0]) !== 'leash') continue;
      const type = TAGS[parts[1][0]];
      const f = parts.slice(2);
      const amt = (b) => num(rdU64(b, 0));
      switch (type) {
        case 'pay': out.push({ type, amount: amt(f[0]), to: key(f[1], 0).toBase58(), reference: hex(f[2]), spent: amt(f[3]) }); break;
        case 'violation': { const code = new DataView(f[0].buffer, f[0].byteOffset).getUint32(0, true); out.push({ type, code, reason: ERRORS[code] || `Program error ${code}`, amount: amt(f[1]), to: key(f[2], 0).toBase58() }); break; }
        case 'frozen': { const by = key(f[0], 0); out.push({ type, frozen: f[1][0] === 1, by: by.equals(programId) ? 'tripwire' : by.toBase58() }); break; }
        case 'request': out.push({ type, nonce: Number(rdU64(f[0], 0)), amount: amt(f[1]), to: key(f[2], 0).toBase58(), reference: hex(f[3]) }); break;
        case 'approved': out.push({ type, nonce: Number(rdU64(f[0], 0)), amount: amt(f[1]), to: key(f[2], 0).toBase58() }); break;
        case 'denied': out.push({ type, nonce: Number(rdU64(f[0], 0)), amount: amt(f[1]) }); break;
        case 'withdraw': out.push({ type, amount: amt(f[0]), to: key(f[1], 0).toBase58() }); break;
        case 'policy': out.push({ type, perTx: amt(f[0]), periodCap: amt(f[1]) }); break;
        case 'created': out.push({ type, owner: key(f[0], 0).toBase58(), agent: key(f[1], 0).toBase58() }); break;
        default: break;
      }
    } catch {
      // Truncated or malformed event data: skip this line and keep parsing the rest.
      continue;
    }
  }
  return out;
}

/** Custom error code from a transaction error, or null. */
export function errorCode(err) {
  const c = err?.InstructionError?.[1]?.Custom;
  return c == null ? null : Number(c);
}

export function explainError(err) {
  const c = errorCode(err);
  if (c != null) return ERRORS[c] || `Program error ${c}`;
  return err ? JSON.stringify(err, (_, v) => (typeof v === "bigint" ? Number(v) : v)) : null;
}

/**
 * Recent activity of a leash: each transaction with its parsed events, newest first.
 * Failed attempts (e.g. a blocked payment without the tripwire) come back with `error`.
 */
export async function fetchActivity(conn, leash, { limit = 25, programId = PROGRAM_ID } = {}) {
  const sigs = await conn.getSignaturesForAddress(pk(leash), { limit }, 'confirmed');
  if (!sigs.length) return [];
  const txs = await conn.getTransactions(sigs.map((s) => s.signature), { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
  return sigs.map((s, i) => {
    const tx = txs[i];
    const logs = tx?.meta?.logMessages || [];
    return {
      signature: s.signature,
      time: s.blockTime != null ? Number(s.blockTime) : null,
      error: s.err ? explainError(s.err) : null,
      errorCode: s.err ? errorCode(s.err) : null,
      events: parseEvents(logs, programId),
    };
  });
}

// ------------------------------------------------------------------ SPL helpers (demo USDC)

export function createAtaIdempotentIx({ payer, ata, owner, mint, tokenProgram = TOKEN_PROGRAM_ID }) {
  return ix([w(payer, true), w(ata), r(owner), r(mint), r(SystemProgram.programId), r(tokenProgram)], Uint8Array.of(1), ATA_PROGRAM_ID);
}

export function initMintIx({ mint, decimals, authority }) {
  return ix([w(mint)], cat(Uint8Array.of(20, decimals), pk(authority).toBytes(), Uint8Array.of(0)), TOKEN_PROGRAM_ID);
}

export function mintToIx({ mint, dest, authority, amount }) {
  return ix([w(mint), w(dest), r(authority, true)], cat(Uint8Array.of(7), u64(amount)), TOKEN_PROGRAM_ID);
}

export function tokenTransferIx({ source, dest, owner, amount }) {
  return ix([w(source), w(dest), r(owner, true)], cat(Uint8Array.of(3), u64(amount)), TOKEN_PROGRAM_ID);
}

export function tokenAmount(data) {
  const d = data instanceof Uint8Array ? data : new Uint8Array(data);
  return num(rdU64(d, 64));
}
