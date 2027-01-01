// A paid API that sells data to agents over x402, settled through Leash. Port 4020.
//   GET /api/sol-price        $0.05   (auto-approved by the agent's leash)
//   GET /api/network-stats    $0.10
//   GET /api/research-report  $3.00   (above the $1 auto-limit: needs the owner's approval)
//   GET /web/news             free, but carries a prompt-injection attack
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { sqliteChallenges } from './challenges.js';
import http from 'node:http';
import { PublicKey } from '@solana/web3.js';
import { createPaidApi } from '../sdk/x402.js';
import { demoRoutes } from './routes.js';
import { DEMO_DIR, conn, readDemo, c, usdc } from '../scripts/lib.mjs';

const demo = readDemo();
const PORT = Number(process.env.PORT || 4020);
const { routes, freeRoutes } = demoRoutes({ attacker: demo.attacker });
mkdirSync(DEMO_DIR, { recursive: true, mode: 0o700 });
const store = sqliteChallenges(join(DEMO_DIR, 'merchant.sqlite'));
const api = createPaidApi({ store, conn: conn(), payTo: demo.merchant, asset: demo.mint, routes, freeRoutes, programId: new PublicKey(demo.program) });

const cors = { 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-expose-headers': 'x-payment-response' };

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  let u;
  try { u = new URL(req.url, `http://localhost:${PORT}`); }
  catch { res.writeHead(400, cors); return res.end(); }
  if (u.pathname === '/health') {
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, program: demo.program, merchant: demo.merchant, payments: api.log.length, uptime: Math.round(process.uptime()) }));
  }
  if (u.pathname === '/log') { res.writeHead(200, { ...cors, 'content-type': 'application/json' }); return res.end(JSON.stringify(api.log)); }
  try {
    const out = await api.handle({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: req.headers });
    const body = typeof out.body === 'string' ? out.body : JSON.stringify(out.body);
    const tag = out.status === 200 ? c.green('200') : out.status === 402 ? c.yellow('402') : c.red(String(out.status));
    const paid = out.receipt;
    console.log(tag, u.pathname, paid ? c.dim(`paid $${usdc(paid.amount)} (${paid.kind}) ${paid.signature.slice(0, 12)}…`) : '');
    res.writeHead(out.status, { ...cors, ...out.headers });
    res.end(body);
  } catch (e) {
    console.error('merchant error on', u.pathname, ':', e?.message || e);
    res.writeHead(500, cors);
    res.end(JSON.stringify({ error: 'Merchant unavailable' }));
  }
});
server.listen(PORT, '127.0.0.1', () => console.log(`paid API on http://localhost:${PORT}  merchant ${demo.merchant}`));

let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`${signal}: closing merchant`);
  server.close(() => { store.close(); process.exit(0); });
  setTimeout(() => { try { store.close(); } catch {} process.exit(1); }, 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
