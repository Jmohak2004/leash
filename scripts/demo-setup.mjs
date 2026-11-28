// One-time devnet demo: a test USDC mint, a demo owner, agent and merchant, and a funded leash.
// Writes public/demo.json (public keys only) for the dashboard. Keys stay in .demo/ (gitignored).
import fs from 'node:fs';
import path from 'node:path';
import { SystemProgram } from '@solana/web3.js';
import * as L from '../sdk/leash.js';
import { send, LeashOwner } from '../sdk/client.js';
import { ROOT, conn as mkConn, demoKey, payerKeypair, c, explorer } from './lib.mjs';

const conn = mkConn();
const USDC = 1e6;
const payer = await payerKeypair();
const [owner, agent, merchant, mintKp] = await Promise.all(['owner', 'agent', 'merchant', 'mint'].map(demoKey));
const attacker = await demoKey('attacker');

const sol = async (k) => Number(await conn.getBalance(k.publicKey, 'confirmed')) / 1e9;
console.log('payer', payer.publicKey.toBase58(), await sol(payer), 'SOL');

// Fund the demo owner (fees + rent) and the agent (fees only).
const top = [];
if ((await sol(owner)) < 0.05) top.push(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: owner.publicKey, lamports: 0.08e9 }));
if ((await sol(agent)) < 0.01) top.push(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: agent.publicKey, lamports: 0.02e9 }));
if (top.length) console.log('fund demo wallets', explorer((await send(conn, [payer], top)).signature));

const mint = mintKp.publicKey;
if (!(await conn.getAccountInfo(mint, 'confirmed'))) {
  const ownerAta = await L.ataAddress(owner.publicKey, mint);
  const merchAta = await L.ataAddress(merchant.publicKey, mint);
  const r = await send(conn, [owner, mintKp], [
    SystemProgram.createAccount({ fromPubkey: owner.publicKey, newAccountPubkey: mint, lamports: Number(await conn.getMinimumBalanceForRentExemption(82)), space: 82, programId: L.TOKEN_PROGRAM_ID }),
    L.initMintIx({ mint, decimals: 6, authority: owner.publicKey }),
    L.createAtaIdempotentIx({ payer: owner.publicKey, ata: ownerAta, owner: owner.publicKey, mint }),
    L.createAtaIdempotentIx({ payer: owner.publicKey, ata: merchAta, owner: merchant.publicKey, mint }),
    L.mintToIx({ mint, dest: ownerAta, authority: owner.publicKey, amount: 10_000 * USDC }),
  ], { units: 250_000 });
  if (r.err) throw new Error('mint setup failed ' + JSON.stringify(r.logs));
  console.log('test USDC mint', mint.toBase58(), explorer(r.signature));
}

const policy = { perTx: 1 * USDC, periodCap: 5 * USDC, periodSecs: 86_400, tripwire: true, allow: [merchant.publicKey] };
const leash = await L.leashPda(owner.publicKey, agent.publicKey);
if (!(await conn.getAccountInfo(leash, 'confirmed'))) {
  const r = await new LeashOwner({ conn, owner }).create({ agent: agent.publicKey, mint, policy, deposit: 25 * USDC });
  if (r.err) throw new Error('leash create failed ' + JSON.stringify(r.logs));
  console.log(c.green('leash created'), leash.toBase58(), explorer(r.signature));
}

const demo = {
  cluster: 'devnet',
  program: L.PROGRAM_ID.toBase58(),
  leash: leash.toBase58(),
  owner: owner.publicKey.toBase58(),
  agent: agent.publicKey.toBase58(),
  merchant: merchant.publicKey.toBase58(),
  attacker: attacker.publicKey.toBase58(),
  mint: mint.toBase58(),
  decimals: 6,
  symbol: 'USDC (devnet test)',
};
fs.writeFileSync(path.join(ROOT, 'public/demo.json'), JSON.stringify(demo, null, 2) + '\n');
console.log(demo);
