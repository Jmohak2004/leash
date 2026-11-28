// Vitest globalSetup: boots solana-test-validator with the compiled Leash program preloaded.
// Build first: npm run program:build
import { spawn } from 'node:child_process';
import { Keypair } from '@solana/web3.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const RPC_PORT = 18999;

export default async function setup() {
  const so = path.join(ROOT, 'program/target/deploy/leash.so');
  if (!fs.existsSync(so)) throw new Error('program/target/deploy/leash.so missing. Run: npm run program:build');
  // A throwaway program id, so tests never depend on the devnet deploy key.
  const programId = (await Keypair.generate()).publicKey.toBase58();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'leash-'));
  const proc = spawn('solana-test-validator', [
    '--reset', '--quiet', '--ledger', path.join(work, 'ledger'),
    '--rpc-port', String(RPC_PORT), '--faucet-port', String(RPC_PORT + 1000),
    '--bpf-program', programId, so,
  ], { stdio: 'ignore', cwd: work });

  const url = `http://127.0.0.1:${RPC_PORT}`;
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"getSlot"}' });
      const j = await r.json();
      if (j.result > 2) break;
    } catch {}
    if (Date.now() > deadline) { proc.kill(); throw new Error('validator did not start'); }
    await new Promise((r) => setTimeout(r, 500));
  }
  process.env.LEASH_RPC = url;
  process.env.LEASH_PROGRAM_ID = programId;
  return () => { proc.kill('SIGINT'); setTimeout(() => fs.rmSync(work, { recursive: true, force: true }), 500); };
}
