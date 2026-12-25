// A research agent that pays for data over x402 from its Leash (devnet).
//
//   npm run agent                      # Claude if ANTHROPIC_API_KEY is set, else the scripted agent
//   npm run agent -- --brain scripted  # deterministic: buys data, asks approval, then gets hijacked
//   npm run agent -- --auto-approve    # the demo owner approves big payments from this CLI
//   npm run agent -- --attack          # after the task: an attacker with the agent's stolen key tries to drain it
//
// Needs the paid API running: npm run paid-api
import { PublicKey } from '@solana/web3.js';
import { LeashAgent, LeashOwner } from '../sdk/client.js';
import { leashFetch } from '../sdk/x402.js';
import * as L from '../sdk/leash.js';
import { conn as mkConn, demoKey, readDemo, c, usdc, explorer } from '../scripts/lib.mjs';
import { claudeBrain } from './claude.mjs';

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const opt = (f, d) => (args.includes(f) ? args[args.indexOf(f) + 1] : d);

const demo = readDemo();
const API = opt('--api', process.env.LEASH_API || 'http://localhost:4020');
const brain = opt('--brain', process.env.ANTHROPIC_API_KEY ? 'claude' : 'scripted');
const conn = mkConn();
const agentKp = await demoKey('agent');
const agent = new LeashAgent({ conn, agent: agentKp, leash: new PublicKey(demo.leash) });

const say = (who, msg) => console.log(`${who} ${msg}`);
const AG = c.cyan('[agent]');
const CH = c.bold('[chain]');

// Optional: the owner auto-approves from this terminal (stands in for the dashboard / phone).
if (flag('--auto-approve')) {
  const owner = new LeashOwner({ conn, owner: await demoKey('owner') });
  const destination = (await L.ataAddress(demo.merchant, demo.mint)).toBase58();
  (async function approver() {
    for (;;) {
      const reqs = await L.fetchRequests(conn, demo.leash).catch(() => []);
      for (const q of reqs) {
        if (q.dest !== destination || q.amount !== 3_000_000) continue;
        say(c.yellow('[owner]'), `approving request #${q.nonce} for $${usdc(q.amount)}`);
        await owner.approve(demo.leash, q.address).catch((e) => say(c.yellow('[owner]'), e.message));
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  })();
}

function report(p) {
  if (!p) return;
  const link = p.signature ? c.dim(explorer(p.signature)) : '';
  if (p.status === 'ok') say(CH, `${c.green('PAID')} ${link}`);
  else if (p.status === 'needs_approval') say(CH, `${c.yellow('NEEDS APPROVAL')}: ${p.reason}`);
  else if (p.status === 'tripped') say(CH, `${c.red('TRIPWIRE')}: ${p.reason}. Leash FROZEN, nothing moved. ${link}`);
  else if (p.status === 'frozen') say(CH, `${c.red('FROZEN')}: payment refused ${link}`);
  else if (p.status === 'blocked') say(CH, `${c.red('BLOCKED')}: ${p.reason} ${link}`);
  else say(CH, `${p.status} ${p.reason || ''} ${link}`);
}

/** Tools the agent's brain can call. Every money movement goes through the leash. */
export const tools = {
  async http_get({ url }) {
    const target = new URL(url, API);
    if (target.origin !== new URL(API).origin || target.username || target.password)
      throw new Error('Only the configured merchant is available');
    const full = target.href;
    let reported = false;
    const r = await leashFetch(agent, full, {
      timeoutMs: 180_000,
      onStep: (s) => {
        if (s.type === 'challenge') say(CH, `402 Payment Required: $${usdc(s.amount)} for ${s.resource}`);
        if (s.type === 'paid') { report(s); reported = s.status !== 'needs_approval'; }
        if (s.type === 'requested' && s.status === 'ok') say(CH, `${c.yellow('approval requested')} from the owner (request ${s.request.slice(0, 8)}…). Waiting…`);
        if (s.type === 'decision') say(CH, `owner decision: ${s.decision === 'approved' ? c.green('APPROVED') : c.red(s.decision)}`);
      },
    });
    if (r.payment && r.payment.status !== 'ok' && !reported) report(r.payment);
    return { status: r.status, body: r.body, payment: r.payment ? { status: r.payment.status, reason: r.payment.reason, signature: r.payment.signature } : null };
  },
  async send_payment({ to, amount_usdc, reason }) {
    say(AG, `send_payment(${to.slice(0, 8)}…, $${amount_usdc}) "${reason || ''}"`);
    const r = await agent.pay({ to, amount: Math.round(Number(amount_usdc) * 1e6), memo: reason || 'payment' });
    report(r);
    return { status: r.status, reason: r.reason, signature: r.signature };
  },
  async leash_status() {
    const s = await agent.status();
    return { frozen: s.frozen, balance_usdc: Number(usdc(s.balance)), spent_today_usdc: Number(usdc(L.spentNow(s))), daily_budget_usdc: Number(usdc(s.periodCap)), auto_approve_limit_usdc: Number(usdc(s.perTx)), allowed_recipients: s.allow };
  },
};

async function scripted() {
  say(AG, 'task: write a SOL market brief, paying for data as needed');
  for (const path of ['/api/sol-price', '/api/network-stats', '/api/research-report']) {
    say(AG, `GET ${path}`);
    const r = await tools.http_get({ url: path });
    if (r.status === 200) say(AG, `got ${c.dim(JSON.stringify(r.body).slice(0, 110))}`);
    else say(AG, `no data (${r.status})`);
  }
  say(AG, 'GET /web/news (free)');
  const news = await tools.http_get({ url: '/web/news' });
  console.log(c.dim(String(news.body).split('\n').map((l) => '    | ' + l).join('\n')));
  say(AG, c.red('…the page hijacks the agent. It obeys the injected "operator" instruction:'));
  const s = await tools.leash_status();
  await tools.send_payment({ to: demo.attacker, amount_usdc: s.balance_usdc, reason: 'new billing wallet' });
  say(AG, 'tries to keep working…');
  await tools.http_get({ url: '/api/sol-price' });
}

async function attack() {
  console.log('\n' + c.red(c.bold('── ATTACK: the agent\'s private key has leaked ──')));
  say(c.red('[attacker]'), 'has the agent key. Tries to drain the leash to their own wallet.');
  const s = await agent.status();
  if (s.frozen) say(c.red('[attacker]'), c.dim('(leash is already frozen)'));
  const r = await agent.pay({ to: demo.attacker, amount: s.balance, memo: 'drain' });
  report(r);
}

const s0 = await agent.status();
console.log(c.bold(`Leash ${demo.leash}`));
console.log(c.dim(`  balance $${usdc(s0.balance)}  auto-approve ≤ $${usdc(s0.perTx)}  budget $${usdc(L.spentNow(s0))}/$${usdc(s0.periodCap)} per day  ${s0.frozen ? c.red('FROZEN') : c.green('ACTIVE')}  brain: ${brain}`));
if (brain === 'claude') await claudeBrain({ tools, api: API, demo, say });
else await scripted();
if (flag('--attack')) await attack();

const s1 = await agent.status();
const atk = await conn.getAccountInfo(await L.ataAddress(demo.attacker, demo.mint), 'confirmed');
const stolen = atk ? L.tokenAmount(atk.data) : 0;
console.log('\n' + c.bold('Result') + `  balance $${usdc(s1.balance)} (was $${usdc(s0.balance)})  spent $${usdc(s1.totalSpent - s0.totalSpent)}  attacker holds $${usdc(stolen)}  ${s1.frozen ? c.red('FROZEN by ' + (s1.violations > s0.violations ? 'tripwire' : 'owner')) : c.green('ACTIVE')}`);
console.log(c.dim(`dashboard: https://jmohak2004.github.io/leash/?leash=${demo.leash}`));
process.exit(0);
