// High-level clients: what an agent (or its owner) actually calls.
import { Transaction, ComputeBudgetProgram, PublicKey, SystemProgram } from '@solana/web3.js';
import * as L from './leash.js';

const pk = (k) => (k instanceof PublicKey ? k : new PublicKey(k));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checkAmount = (amount) => {
  const ok = typeof amount === 'bigint' ? amount > 0n : Number.isSafeInteger(amount) && amount > 0;
  if (!ok) throw new RangeError('Amount must be a positive whole number of base units');
  return amount;
};

/**
 * Send instructions and wait for confirmation. Preflight is skipped on purpose: a payment the
 * firewall blocks still lands on-chain as a failed transaction, so every attempt is auditable.
 * `signers[0]` pays the fee. Signers are web3.js Keypairs or { publicKey, signTransaction }.
 */
export async function send(conn, signers, ixs, { units = 120_000, programId = L.PROGRAM_ID } = {}) {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
  let tx = new Transaction({ feePayer: signers[0].publicKey, blockhash, lastValidBlockHeight });
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units }), ...ixs);
  const keypairs = signers.filter((s) => s.secretKey);
  if (keypairs.length) await tx.sign(...keypairs);
  for (const s of signers) if (!s.secretKey && s.signTransaction) tx = await s.signTransaction(tx);
  const raw = await tx.serialize();
  const signature = await conn.sendRawTransaction(raw, { skipPreflight: true });
  await confirm(conn, signature, raw, lastValidBlockHeight);
  let res = null;
  for (let i = 0; i < 10 && !res; i++) {
    res = await conn.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    if (!res) await sleep(400);
  }
  if (!res?.meta) throw new Error(`Missing receipt for ${signature}. Check its status before retrying.`);
  const logs = res.meta.logMessages || [];
  return { signature, err: res?.meta?.err ?? null, logs, events: L.parseEvents(logs, programId), fee: Number(res?.meta?.fee ?? 0) };
}

/**
 * Confirm over plain HTTP (no websocket: public RPCs drop those). A failed transaction counts
 * as landed; that's the point of skipPreflight. Re-sends the raw tx while waiting.
 */
async function confirm(conn, signature, raw, lastValidBlockHeight) {
  const deadline = Date.now() + 120_000;
  for (let i = 0; ; i++) {
    if (Date.now() >= deadline) throw new Error(`Confirmation timed out for ${signature}. Check its status before retrying.`);
    await sleep(i < 4 ? 600 : 1200);
    let st = null;
    try { st = (await conn.getSignatureStatuses([signature])).value[0]; } catch {}
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized' || st.err)) return;
    if (i % 5 === 4) {
      try { await conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }); } catch {}
      try {
        if (Number(await conn.getBlockHeight('confirmed')) > Number(lastValidBlockHeight)) throw new Error(`transaction ${signature} expired before it landed`);
      } catch (e) { if (/expired/.test(e.message)) throw e; }
    }
  }
}

/** Classify a Pay / Request outcome. */
export function outcome(r) {
  const code = L.errorCode(r.err);
  const tripped = r.events.find((e) => e.type === 'violation');
  if (!r.err && tripped) return { status: 'tripped', reason: tripped.reason, code: tripped.code };
  if (!r.err && !r.events.some(e => ['pay', 'request'].includes(e.type)))
    return { status: 'unknown', reason: 'Missing settlement event. Check the transaction before retrying.' };
  if (!r.err) return { status: 'ok' };
  if (code === 9) return { status: 'needs_approval', reason: L.ERRORS[9], code };
  if (code === 6) return { status: 'frozen', reason: L.ERRORS[6], code };
  if (L.VIOLATIONS.has(code)) return { status: 'blocked', reason: L.ERRORS[code], code };
  return { status: 'error', reason: L.explainError(r.err), code };
}

/** The agent side: an agent keypair that can only spend through its leash. */
export class LeashAgent {
  constructor({ conn, agent, leash, programId = L.PROGRAM_ID }) {
    this.conn = conn;
    this.agent = agent;
    this.leash = pk(leash);
    this.programId = programId;
    this._state = null;
  }

  static async forOwner({ conn, agent, owner, programId = L.PROGRAM_ID }) {
    return new LeashAgent({ conn, agent, leash: await L.leashPda(owner, agent.publicKey, programId), programId });
  }

  async status() {
    this._state = await L.fetchLeash(this.conn, this.leash, this.programId);
    if (!this._state) throw new Error(`no leash at ${this.leash.toBase58()}`);
    if (this._state.mint) {
      const vault = await L.ataAddress(this.leash, this._state.mint);
      const info = await this.conn.getAccountInfo(vault, 'confirmed');
      this._state.balance = info ? L.tokenAmount(info.data) : 0;
      this._state.vault = vault.toBase58();
    } else {
      const rent = Number(await this.conn.getMinimumBalanceForRentExemption(L.LEASH_LEN));
      this._state.balance = Math.max(0, this._state.lamports - rent);
    }
    return this._state;
  }

  async _dest(to, extra) {
    const s = this._state || (await this.status());
    if (!s.mint) return { dest: pk(to), token: null, pre: [] };
    const dest = await L.ataAddress(to, s.mint);
    const pre = [];
    if (!(await this.conn.getAccountInfo(dest, 'confirmed'))) {
      pre.push(L.createAtaIdempotentIx({ payer: this.agent.publicKey, ata: dest, owner: pk(to), mint: pk(s.mint) }));
    }
    return { dest, token: { vault: await L.ataAddress(this.leash, s.mint), program: L.TOKEN_PROGRAM_ID }, pre, extra };
  }

  /**
   * Pay `to` (a wallet) `amount` base units. `memo` is hashed into the on-chain reference;
   * pass `ref` (32 bytes) to bind the payment to an x402 challenge instead.
   */
  async pay({ to, amount, memo = '', ref = null }) {
    checkAmount(amount);
    const { dest, token, pre } = await this._dest(to);
    const reference = ref || (await L.reference(memo || `${Date.now()}`));
    const r = await send(this.conn, [this.agent], [...pre, L.payIx({ agent: this.agent.publicKey, leash: this.leash, dest, amount, ref: reference, token, programId: this.programId })], { programId: this.programId });
    this._state = null;
    return { ...outcome(r), signature: r.signature, events: r.events, reference: L.hex(reference) };
  }

  /** Ask the owner to approve a payment above the auto-approve limit. */
  async requestApproval({ to, amount, memo = '', ref = null }) {
    checkAmount(amount);
    const s = await this.status();
    const { dest, pre } = await this._dest(to);
    ref = ref || (await L.reference(memo || `${Date.now()}`));
    const { ix, request } = await L.requestIx({
      agent: this.agent.publicKey, leash: this.leash, nonce: s.nonce, dest, amount, ref,
      tokenProgram: s.mint ? L.TOKEN_PROGRAM_ID : null, programId: this.programId,
    });
    const r = await send(this.conn, [this.agent], [...pre, ix], { programId: this.programId });
    this._state = null;
    return { ...outcome(r), signature: r.signature, events: r.events, request: request.toBase58(), nonce: s.nonce };
  }

  /** Wait until the owner approves or denies a request. Resolves 'approved' | 'denied' | 'timeout'. */
  async waitForDecision(request, { timeoutMs = 120_000, pollMs = 2_000 } = {}) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const info = await this.conn.getAccountInfo(pk(request), 'confirmed');
      if (!info || Number(info.lamports) === 0) {
        const acts = await L.fetchActivity(this.conn, pk(request), { limit: 3, programId: this.programId });
        for (const a of acts) {
          if (a.error) continue;
          if (a.events.some((e) => e.type === 'approved')) return 'approved';
          if (a.events.some((e) => e.type === 'denied')) return 'denied';
        }
        // RPC history can lag account closure. Keep polling for evidence.
      }
      await sleep(pollMs);
    }
    return 'timeout';
  }
}

/** The owner side: create, fund, tune, freeze, approve. */
export class LeashOwner {
  constructor({ conn, owner, programId = L.PROGRAM_ID }) {
    this.conn = conn;
    this.owner = owner; // Keypair or wallet adapter { publicKey, signTransaction }
    this.programId = programId;
  }

  async create({ agent, policy, mint = null, deposit = 0, agentGas = 0 }) {
    const leash = await L.leashPda(this.owner.publicKey, agent, this.programId);
    const ixs = [await L.createIx({ owner: this.owner.publicKey, agent, mint: mint || L.SOL, policy, programId: this.programId })];
    if (!mint && deposit > 0) ixs.push(SystemProgram.transfer({ fromPubkey: this.owner.publicKey, toPubkey: leash, lamports: deposit }));
    if (agentGas > 0) ixs.push(SystemProgram.transfer({ fromPubkey: this.owner.publicKey, toPubkey: pk(agent), lamports: agentGas }));
    if (mint) {
      const vault = await L.ataAddress(leash, mint);
      ixs.push(L.createAtaIdempotentIx({ payer: this.owner.publicKey, ata: vault, owner: leash, mint: pk(mint) }));
      if (deposit > 0) {
        const src = await L.ataAddress(this.owner.publicKey, mint);
        ixs.push(L.tokenTransferIx({ source: src, dest: vault, owner: this.owner.publicKey, amount: deposit }));
      }
    }
    const r = await send(this.conn, [this.owner], ixs, { units: 200_000, programId: this.programId });
    return { ...r, leash: leash.toBase58() };
  }

  async _token(leash) {
    const s = await L.fetchLeash(this.conn, leash, this.programId);
    if (!s.mint) return { s, token: null };
    return { s, token: { vault: await L.ataAddress(leash, s.mint), program: L.TOKEN_PROGRAM_ID } };
  }

  async setFrozen(leash, frozen) {
    return send(this.conn, [this.owner], [L.setFrozenIx({ authority: this.owner.publicKey, leash, frozen, programId: this.programId })], { programId: this.programId });
  }

  async update(leash, policy) {
    return send(this.conn, [this.owner], [L.updateIx({ owner: this.owner.publicKey, leash, policy, programId: this.programId })], { programId: this.programId });
  }

  async approve(leash, request) {
    const { s, token } = await this._token(leash);
    const info = await this.conn.getAccountInfo(pk(request), 'confirmed');
    if (!info) throw new Error('request is gone (already decided?)');
    if (!info.owner.equals(this.programId)) throw new Error('Unexpected request program owner');
    const q = L.decodeRequest(info.data);
    if (q.leash !== pk(leash).toBase58()) throw new Error('Request belongs to another leash');
    return send(this.conn, [this.owner], [L.approveIx({ owner: this.owner.publicKey, leash, request, dest: q.dest, agent: s.agent, token, programId: this.programId })], { programId: this.programId });
  }

  async deny(leash, request) {
    const s = await L.fetchLeash(this.conn, leash, this.programId);
    return send(this.conn, [this.owner], [L.denyIx({ owner: this.owner.publicKey, leash, request, agent: s.agent, programId: this.programId })], { programId: this.programId });
  }

  async withdraw(leash, amount) {
    const { s, token } = await this._token(leash);
    const dest = s.mint ? await L.ataAddress(this.owner.publicKey, s.mint) : this.owner.publicKey;
    const pre = [];
    if (s.mint && !(await this.conn.getAccountInfo(dest, 'confirmed'))) {
      pre.push(L.createAtaIdempotentIx({ payer: this.owner.publicKey, ata: dest, owner: this.owner.publicKey, mint: pk(s.mint) }));
    }
    return send(this.conn, [this.owner], [...pre, L.withdrawIx({ owner: this.owner.publicKey, leash, dest, amount, token, programId: this.programId })], { programId: this.programId });
  }
}
