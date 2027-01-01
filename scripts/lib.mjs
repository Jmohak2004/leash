// Shared helpers for the Node scripts (devnet demo, agent, paid API).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Connection, Keypair } from '@solana/web3.js';
import { failoverFetch, DEVNET_ENDPOINTS } from '../sdk/rpc.js';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const DEMO_DIR = path.join(ROOT, '.demo');
export const RPC = process.env.LEASH_RPC || 'https://api.devnet.solana.com';
// web3.js prints every public-RPC 429 retry; keep demo output readable.
const quiet = (fn) => (...a) => { if (/^(Server responded with 429|ws error)/.test(String(a[0]))) return; fn(...a); };
console.error = quiet(console.error.bind(console));
console.log = quiet(console.log.bind(console));
export const conn = () => (process.env.LEASH_RPC
  ? new Connection(RPC, 'confirmed')
  : new Connection(RPC, { commitment: 'confirmed', fetch: failoverFetch(DEVNET_ENDPOINTS), disableRetryOnRateLimit: true }));

export async function loadKeypair(file) {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, 'utf8'))));
}

/** Load .demo/<name>.json, creating it if missing. */
export async function demoKey(name) {
  fs.mkdirSync(DEMO_DIR, { recursive: true });
  const file = path.join(DEMO_DIR, `${name}.json`);
  if (!fs.existsSync(file)) {
    const kp = await Keypair.generate();
    fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  }
  return loadKeypair(file);
}

export const payerKeypair = () => loadKeypair(process.env.SOLANA_KEYPAIR || path.join(os.homedir(), '.config/solana/id.json'));

export function readDemo() {
  const f = path.join(ROOT, 'public/demo.json');
  if (!fs.existsSync(f)) throw new Error('no demo yet: run npm run demo:setup');
  const demo = JSON.parse(fs.readFileSync(f, 'utf8'));
  for (const key of ['program', 'leash', 'merchant', 'attacker', 'mint']) {
    if (typeof demo[key] !== 'string' || !demo[key]) throw new Error(`demo.json has no valid "${key}": run npm run demo:setup`);
  }
  if (!Number.isSafeInteger(demo.decimals) || demo.decimals < 0) throw new Error('demo.json has an invalid "decimals": run npm run demo:setup');
  return demo;
}

export const usdc = (base) => (Number(base) / 1e6).toFixed(2);
export const c = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`, red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`, yellow: (s) => `\x1b[33m${s}\x1b[0m`, cyan: (s) => `\x1b[36m${s}\x1b[0m`,
};
export const explorer = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
