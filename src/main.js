import './style.css';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import * as L from '../sdk/leash.js';
import { LeashAgent, LeashOwner } from '../sdk/client.js';
import { createPaidApi, leashFetch, localFetch } from '../sdk/x402.js';
import { demoRoutes } from '../server/routes.js';
import { failoverFetch, DEVNET_ENDPOINTS } from '../sdk/rpc.js';

const $ = (id) => document.getElementById(id);
// The other public Node fallback can reject browser preflight requests.
const ENDPOINTS = [import.meta.env.VITE_RPC, DEVNET_ENDPOINTS[0]].filter(Boolean);
const conn = new Connection(ENDPOINTS[0], { commitment: 'confirmed', fetch: failoverFetch(ENDPOINTS), disableRetryOnRateLimit: true });
const BASE = import.meta.env.BASE_URL;
const tx = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const acct = (a) => `https://explorer.solana.com/address/${a}?cluster=devnet`;
const short = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const store = {
  get(k, d = null) { try { const v = sessionStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

let demo = null;
let leashAddr = null;
let asset = { symbol: 'SOL', decimals: 9, usd: false };
let state = null;
let txCache = new Map(); // signature → activity row
let lastReqs = [];
let lastActs = null; // null = not loaded yet

// ------------------------------------------------------------------ formatting

function fmt(base) {
  const v = Number(base) / 10 ** asset.decimals;
  if (asset.usd) return `$${v.toFixed(2)}`;
  return `${v.toFixed(v < 0.01 ? 4 : 3)} ${asset.symbol}`;
}

function label(addr) {
  if (!addr) return '';
  if (demo && addr === demo.merchant) return 'Data API (allow-listed)';
  if (demo && addr === demo.attacker) return `attacker ${short(addr)}`;
  if (state && addr === state.owner) return 'owner';
  return short(addr);
}

function toast(msg, kind = '') {
  const t = $('toast');
  t.textContent = msg;
  t.className = `toast ${kind}`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), 4000);
}

function ago(t) {
  if (!t) return '';
  const s = Math.max(0, Math.floor(Date.now() / 1000 - t));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

// ------------------------------------------------------------------ owner keys (devnet)

async function ownerKeypair() {
  if (!state) return null;
  const keys = store.get('leash.ownerKeys', {});
  const sk = keys[state.owner];
  return sk ? Keypair.fromSecretKey(Uint8Array.from(sk)) : null;
}

async function rememberOwner(kp) {
  const keys = store.get('leash.ownerKeys', {});
  keys[kp.publicKey.toBase58()] = Array.from(kp.secretKey);
  store.set('leash.ownerKeys', keys);
}

// ------------------------------------------------------------------ data

async function loadAsset(s) {
  if (!s.mint) return { symbol: 'SOL', decimals: 9, usd: false };
  if (s.mint === demo.mint) return { symbol: 'USDC', decimals: demo.decimals, usd: true };
  const info = await conn.getAccountInfo(new PublicKey(s.mint), 'confirmed');
  const decimals = info ? info.data[44] : 6;
  return { symbol: 'tokens', decimals, usd: false };
}

async function balanceOf(s) {
  if (s.mint) {
    const info = await conn.getAccountInfo(await L.ataAddress(s.address, s.mint), 'confirmed');
    return info ? L.tokenAmount(info.data) : 0;
  }
  const rent = Number(await conn.getMinimumBalanceForRentExemption(L.LEASH_LEN));
  return Math.max(0, s.lamports - rent);
}

async function activity(address, txCache) {
  const sigs = await conn.getSignaturesForAddress(new PublicKey(address), { limit: 25 }, 'confirmed');
  // Public RPCs throttle getTransaction hard: fetch at most four new ones per refresh, in small
  // paced batches; the rest arrive on the next rounds (the cache keeps what we have).
  const missing = sigs.filter((s) => !txCache.has(s.signature)).map((s) => s.signature).slice(0, 4);
  for (let i = 0; i < missing.length; i += 2) {
    if (address !== leashAddr) return [];
    if (i) await sleep(1100);
    const chunk = missing.slice(i, i + 2);
    const txs = await Promise.all(chunk.map(sig => conn.getTransaction(sig, {
      commitment: 'confirmed', maxSupportedTransactionVersion: 0,
    }).catch(() => null)));
    chunk.forEach((sig, j) => {
      const t = txs[j];
      if (!t?.meta) return;
      txCache.set(sig, {
        signature: sig,
        time: t.blockTime != null ? Number(t.blockTime) : null,
        error: t.meta.err ? L.explainError(t.meta.err) : null,
        code: t.meta.err ? L.errorCode(t.meta.err) : null,
        events: L.parseEvents(t.meta.logMessages),
      });
    });
  }
  const recent = new Set(sigs.map(s => s.signature));
  for (const key of txCache.keys()) if (!recent.has(key)) txCache.delete(key);
  return sigs.map(s => txCache.get(s.signature) || {
    signature: s.signature, time: Number(s.blockTime), events: [], incomplete: true,
  });
}

let generation = 0;
$('retry').onclick = () => refresh();

async function refresh() {
  const run = ++generation;
  const address = leashAddr;
  if (!address) return;
  const current = () => run === generation && address === leashAddr;
  $('retry').disabled = true;
  try {
    const s = await L.fetchLeash(conn, address);
    if (!current()) return;
    if (!s) throw new Error('Leash not found');
    const currency = await loadAsset(s);
    s.balance = await balanceOf(s);
    if (!current()) return;
    asset = currency;
    state = s;
    $('panels').hidden = false;
    render(s, lastReqs, lastActs);
    $('sync').textContent = 'Vault loaded. Checking approvals and history…';
    heroStats().catch(() => {});
    const reqs = await L.fetchRequests(conn, address).catch(() => null);
    if (!current()) return;
    lastReqs = reqs ?? [];
    render(s, lastReqs, lastActs);
    const acts = await activity(address, txCache);
    if (!current()) return;
    lastActs = acts;
    render(s, lastReqs, lastActs);
    if (!reqs) {
      $('requests').textContent = 'Approval list unavailable. Retrying…';
      $('req-count').textContent = '–';
    }
    $('sync').textContent = 'Updated ' + new Date().toLocaleTimeString() + ' · Confirmed on Solana devnet';
  } catch {
    if (current()) $('sync').textContent = state
      ? 'Refresh incomplete. Displayed data may be stale. Retrying automatically.'
      : 'Cannot load this devnet vault. Check the address or try the simulator while we reconnect.';
  } finally {
    if (current()) $('retry').disabled = false;
  }
}

// The hero numbers always describe the public demo leash (USDC), whatever is being watched.
let heroAt = 0;
async function heroStats() {
  if (!demo || Date.now() - heroAt < 20_000) return;
  heroAt = Date.now();
  const usd = (base) => `$${(Number(base) / 10 ** demo.decimals).toFixed(2)}`;
  const s = state?.address === demo.leash ? state : await L.fetchLeash(conn, demo.leash);
  if (!s) return;
  $('hs-spent').textContent = usd(s.totalSpent);
  $('hs-blocked').textContent = String(s.violations);
  const info = await conn.getAccountInfo(await L.ataAddress(demo.attacker, demo.mint), 'confirmed');
  $('hs-stolen').textContent = usd(info ? L.tokenAmount(info.data) : 0);
}

// ------------------------------------------------------------------ render

function render(s, reqs, acts) {
  $('leash-addr').innerHTML = `<a href="${acct(s.address)}" target="_blank" rel="noopener">${s.address}</a>`;
  const pill = $('status-pill');
  pill.textContent = s.frozen ? 'FROZEN' : 'ACTIVE';
  pill.className = `status ${s.frozen ? 'frozen' : 'active'}`;
  $('leash-card').classList.toggle('is-frozen', s.frozen);

  const alarm = $('alarm');
  if (s.frozen) {
    const why = s.lastViolation ? (L.ERRORS[s.lastViolation] || `Program error ${s.lastViolation}`) : null;
    // Who froze it last: the newest freeze event in the feed, else the on-chain violation code.
    const lastFreeze = (acts || []).flatMap((a) => a.events).find((e) => e.type === 'frozen' && e.frozen);
    const lastTrip = (acts || []).find((a) => a.events.some((e) => e.type === 'violation'));
    const v = lastTrip?.events.find((e) => e.type === 'violation');
    const byTripwire = lastFreeze ? lastFreeze.by === 'tripwire' : !!s.lastViolation;
    alarm.innerHTML = !byTripwire
      ? '<b>Frozen.</b> The owner or guardian pulled the kill switch. The agent cannot spend.'
      : v
        ? `<b>Tripwire fired.</b> The agent tried to send ${fmt(v.amount)} to ${label(v.to)}: ${why}. The leash froze itself in the same transaction; nothing moved.`
        : `<b>Tripwire fired.</b> ${why || 'A payment was blocked'}. The leash froze itself in the same transaction; nothing moved.`;
    alarm.classList.remove('hidden');
  } else alarm.classList.add('hidden');

  $('balance').textContent = fmt(s.balance);
  $('total-spent').textContent = fmt(s.totalSpent);
  const spent = L.spentNow(s);
  const pct = Math.min(100, (100 * Number(spent)) / Number(s.periodCap));
  $('budget-text').textContent = `${fmt(spent)} of ${fmt(s.periodCap)} per ${period(s.periodSecs)}`;
  $('budget-fill').style.width = `${pct}%`;
  $('budget-fill').className = `fill ${pct > 80 ? 'hot' : ''}`;

  $('policy').innerHTML = [
    ['Auto-approve', `≤ ${fmt(s.perTx)} per payment`],
    ['Above that', 'owner approval'],
    ['Allow-list', s.allowAny ? 'any recipient' : s.allow.map((a) => `<span class="tag">${label(a)}</span>`).join(' ')],
    ['Tripwire', s.tripwire ? '<span class="tag on">armed</span>' : '<span class="tag">off</span>'],
    ['Guardian', s.guardian ? short(s.guardian) : 'none'],
    ['Agent', `<a class="mono" href="${acct(s.agent)}" target="_blank" rel="noopener">${short(s.agent)}</a>`],
  ].map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');

  ownerKeypair().then((kp) => {
    $('owner-controls').classList.toggle('hidden', !kp);
    $('owner-import').classList.toggle('hidden', !!kp);
    $('btn-freeze').disabled = s.frozen;
    $('btn-unfreeze').disabled = !s.frozen;
    renderRequests(reqs, !!kp);
  });
  renderFeed(acts);
}

function period(secs) {
  if (secs === 86400) return 'day';
  if (secs === 3600) return 'hour';
  if (secs % 86400 === 0) return `${secs / 86400} days`;
  if (secs % 3600 === 0) return `${secs / 3600} h`;
  return `${secs}s`;
}

function renderRequests(reqs, isOwner) {
  $('req-count').textContent = String(reqs.length);
  $('req-count').classList.toggle('hot', reqs.length > 0);
  if (!reqs.length) { $('requests').innerHTML = '<div class="empty">No pending approvals.</div>'; return; }
  $('requests').innerHTML = reqs.map((q) => `
    <div class="req">
      <div><b>${fmt(q.amount)}</b> → ${state.mint ? 'Token account' : 'Wallet'}
        <a class="mono addr" href="${acct(q.dest)}" target="_blank" rel="noopener">${q.dest}</a>
        <div class="small">Exact amount · ${String(q.amount)} base units · outside automatic budget</div><div class="small dim">request #${q.nonce} · ${ago(q.createdAt)}</div></div>
      ${isOwner ? `<div class="row"><button class="btn primary sm" data-approve="${q.address}" ${state.frozen ? "disabled" : ""}>Approve</button><button class="btn sm" data-deny="${q.address}">Deny</button></div>` : '<span class="small dim">owner only</span>'}
    </div>`).join('');
}

const ICON = { pay: ['ok', '$'], approved: ['ok', '✓'], request: ['warn', '?'], denied: ['dim', '×'], violation: ['bad', '⚡'], frozen: ['bad', '❄'], unfrozen: ['ok', '▶'], created: ['dim', '+'], withdraw: ['dim', '↩'], policy: ['dim', '⚙'], refused: ['bad', '⛔'], approval: ['warn', '!'] };

function rowsFor(a) {
  if (a.incomplete) return [['created', 'Details unavailable · retrying']];
  if (a.error) {
    if (a.code === 9) return [['approval', `Payment above the auto-approve limit was held: approval needed`]];
    if (a.code === 6) return [['refused', `Refused: the leash is frozen`]];
    return [['refused', `Blocked: ${escapeHtml(a.error)}`]];
  }
  return a.events.map((e) => {
    switch (e.type) {
      case 'pay': return ['pay', `Paid <b>${fmt(e.amount)}</b> → ${label(e.to)}`];
      case 'request': return ['request', `Agent asked to pay <b>${fmt(e.amount)}</b> → ${label(e.to)}`];
      case 'approved': return ['approved', `Owner approved <b>${fmt(e.amount)}</b> (request #${e.nonce})`];
      case 'denied': return ['denied', `Owner denied request #${e.nonce}`];
      case 'violation': return ['violation', `<b>TRIPWIRE</b>: tried <b>${fmt(e.amount)}</b> → ${label(e.to)}. ${e.reason}`];
      case 'frozen': return e.frozen ? ['frozen', `Leash frozen by ${e.by === 'tripwire' ? '<b>tripwire</b>' : label(e.by)}`] : ['unfrozen', `Unfrozen by ${label(e.by)}`];
      case 'created': return ['created', 'Leash created'];
      case 'withdraw': return ['withdraw', `Owner withdrew ${fmt(e.amount)}`];
      case 'policy': return ['policy', `Policy updated: auto ≤ ${fmt(e.perTx)}, budget ${fmt(e.periodCap)}`];
      default: return ['created', e.type];
    }
  });
}

const categories = {
  payments: ['pay', 'approved', 'withdraw'],
  risk: ['refused', 'violation', 'frozen', 'unfrozen'],
  decisions: ['approval', 'request', 'approved', 'denied'],
};
$('filter').onchange = () => renderFeed(lastActs);
$('export').onclick = () => {
  if (!lastActs?.length || !state) return;
  const snapshot = { network: 'devnet', program: L.PROGRAM_ID.toBase58(), vault: state.address,
    mint: state.mint, exportedAt: new Date().toISOString(), transactions: lastActs };
  const json = JSON.stringify(snapshot, (_, v) => typeof v === 'bigint' ? v.toString() : v, 2);
  const link = document.createElement('a');
  link.download = 'leash-' + state.address + '.json';
  link.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};

function renderFeed(acts) {
  $('export').disabled = !acts?.length;
  const category = categories[$('filter').value];
  if (!acts) { $('feed').innerHTML = '<li class="empty">Loading activity…</li>'; return; }
  const rows = acts.flatMap((a) => rowsFor(a).filter(([k]) => !category || category.includes(k)).map(([k, html]) => ({ k, html, a })));
  if (!rows.length) { $('feed').innerHTML = '<li class="empty">No matching activity.</li>'; return; }
  $('feed').innerHTML = rows.map(({ k, html, a }) => {
    const [cls, ico] = ICON[k] || ['dim', '·'];
    return `<li class="ev ${cls}"><span class="ico ${cls}">${ico}</span><span class="what">${html}</span><a class="when" href="${tx(a.signature)}" target="_blank" rel="noopener">${ago(a.time)} ↗</a></li>`;
  }).join('');
}

// ------------------------------------------------------------------ owner actions

async function ownerDo(fn, okMsg) {
  const kp = await ownerKeypair();
  if (!kp) return toast('Owner key needed', 'bad');
  const controls = document.querySelectorAll('#owner-controls button, #requests button');
  controls.forEach((b) => { b.disabled = true; });
  try {
    const r = await fn(new LeashOwner({ conn, owner: kp }));
    if (r.err) toast(L.explainError(r.err), 'bad');
    else toast(okMsg, 'ok');
  } catch (e) { toast(e.message, 'bad'); }
  if (state) render(state, lastReqs, lastActs);
  await refresh().catch(() => {});
}

$('btn-freeze').onclick = () => ownerDo((o) => o.setFrozen(leashAddr, true), 'Frozen. The agent cannot spend.');
$('btn-unfreeze').onclick = () => ownerDo((o) => o.setFrozen(leashAddr, false), 'Unfrozen.');
$('requests').onclick = (e) => {
  const a = e.target.closest('[data-approve]')?.dataset.approve;
  const d = e.target.closest('[data-deny]')?.dataset.deny;
  if (a) { e.target.disabled = true; ownerDo((o) => o.approve(leashAddr, a), 'Approved: payment sent.'); }
  if (d) { e.target.disabled = true; ownerDo((o) => o.deny(leashAddr, d), 'Denied.'); }
};
$('btn-import').onclick = async () => {
  try {
    const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse($('owner-key').value.trim())));
    if (kp.publicKey.toBase58() !== state?.owner) return toast('This key does not match the current owner.', 'bad');
    await rememberOwner(kp);
    $('owner-key').value = '';
    toast('Owner key loaded for this tab.', 'ok');
    refresh();
  } catch { toast('Invalid devnet key', 'bad'); }
  finally { $('owner-key').value = ''; }
};

// ------------------------------------------------------------------ playground

const pg = { owner: null, agent: null, api: null, fetch: null, leash: null };
const SOL = 1e9;

function log(line, cls = '') {
  const c = $('pg-console');
  if (c.dataset.fresh !== '1') { c.innerHTML = ''; c.dataset.fresh = '1'; }
  const div = document.createElement('div');
  if (cls) div.className = cls;
  div.innerHTML = line;
  c.appendChild(div);
  c.scrollTop = c.scrollHeight;
}

async function burner(name) {
  const sk = store.get(`leash.pg.${name}`);
  if (sk) return Keypair.fromSecretKey(Uint8Array.from(sk));
  const kp = await Keypair.generate();
  store.set(`leash.pg.${name}`, Array.from(kp.secretKey));
  return kp;
}

async function pgInit() {
  pg.owner = await burner('owner');
  pg.agent = await burner('agent');
  await rememberOwner(pg.owner);
  $('pg-owner').innerHTML = `owner <a href="${acct(pg.owner.publicKey.toBase58())}" target="_blank" rel="noopener">${pg.owner.publicKey.toBase58()}</a>`;
  $('pg-merchant').textContent = short(demo.merchant);
  pg.leash = (await L.leashPda(pg.owner.publicKey, pg.agent.publicKey)).toBase58();
  const { routes, freeRoutes } = demoRoutes({ attacker: demo.attacker, usdc: SOL / 1000 });
  // Same merchant, priced in SOL for the playground: 0.001 SOL per call, 0.02 SOL premium.
  routes['/api/research-report'].price = 0.02 * SOL;
  routes['/api/sol-price'].price = 0.001 * SOL;
  pg.api = createPaidApi({ conn, payTo: demo.merchant, asset: 'SOL', routes, freeRoutes });
  pg.fetch = localFetch(pg.api);
  $('pg-check').disabled = $('pg-airdrop').disabled = false;
  await pgStatus();
}

$('pg-check').onclick = () => pgStatus();

async function pgStatus() {
  try { await checkBalance(); }
  catch { $('pg-owner-bal').textContent = 'Devnet unavailable. Check again later.'; }
}

async function checkBalance() {
  const bal = Number(await conn.getBalance(pg.owner.publicKey, 'confirmed')) / SOL;
  $('pg-owner-bal').textContent = `balance ${bal.toFixed(3)} SOL`;
  const exists = !!(await conn.getAccountInfo(new PublicKey(pg.leash), 'confirmed'));
  $('pg-step1').classList.toggle('done', bal >= 0.07 || exists);
  $('pg-step2').classList.toggle('done', exists);
  $('pg-create').disabled = exists || bal < 0.07;
  $('pg-create').textContent = exists ? 'Leash created ✓' : bal < 0.07 ? 'Needs ~0.07 SOL first' : 'Create leash';
  document.querySelectorAll('.agent-actions .act').forEach((b) => { b.disabled = !exists; });
  return { bal, exists };
}

function watch(addr) {
  if (leashAddr === addr) return;
  leashAddr = addr;
  state = null;
  txCache = new Map();
  $('panels').hidden = true;
  lastReqs = [];
  lastActs = null;
  const u = new URL(location.href);
  u.searchParams.set('leash', addr);
  history.replaceState(null, '', u);
  refresh().catch(() => {});
}

$('pg-airdrop').onclick = async () => {
  $('pg-airdrop').disabled = true;
  try {
    const sig = await conn.requestAirdrop(pg.owner.publicKey, 1 * SOL);
    toast('Airdrop requested…');
    let confirmed = false;
    for (let i = 0; i < 20; i++) {
      await sleep(1500);
      const st = (await conn.getSignatureStatuses([sig])).value[0];
      if (st?.err) throw new Error('Airdrop failed');
      if (['confirmed','finalized'].includes(st?.confirmationStatus)) { confirmed = true; break; }
    }
    toast(confirmed ? 'Funded.' : 'Still pending. Check balance before requesting again.', confirmed ? 'ok' : 'warn');
  } catch (e) {
    toast('Devnet faucet is rate-limited. Use faucet.solana.com with the owner address.', 'bad');
  }
  $('pg-airdrop').disabled = false;
  pgStatus();
};

$('pg-create').onclick = async () => {
  $('pg-create').disabled = true;
  const perTx = Math.round(Number($('pg-pertx').value) * SOL);
  const cap = Math.round(Number($('pg-cap').value) * SOL);
  const deposit = Math.round(Number($('pg-deposit').value) * SOL);
  try {
    if (![perTx, cap, deposit].every(n => Number.isSafeInteger(n) && n > 0) || cap < perTx)
      throw new Error('Use positive amounts and a budget at least as large as the automatic limit.');
    const balance = Number(await conn.getBalance(pg.owner.publicKey, 'confirmed'));
    if (balance < deposit + 0.02 * SOL) throw new Error('Reserve 0.02 SOL above your deposit for rent, fees and agent gas.');
    const r = await new LeashOwner({ conn, owner: pg.owner }).create({
      agent: pg.agent.publicKey,
      policy: { perTx, periodCap: cap, periodSecs: 3600, tripwire: $('pg-trip').checked, allow: [demo.merchant] },
      deposit,
      agentGas: 0.01 * SOL,
    });
    if (r.err) throw new Error(L.explainError(r.err));
    toast('Leash created.', 'ok');
    log(`Leash <a href="${tx(r.signature)}" target="_blank" rel="noopener">created</a>. The agent's key now spends only through it.`);
    watch(pg.leash);
  } catch (e) { toast(e.message, 'bad'); }
  pgStatus();
};

function agentClient() { return new LeashAgent({ conn, agent: pg.agent, leash: new PublicKey(pg.leash) }); }

function logPayment(p) {
  if (!p) return;
  const link = p.signature ? ` <a href="${tx(p.signature)}" target="_blank" rel="noopener">tx ↗</a>` : '';
  if (p.status === 'ok') log(`chain: <b class="ok">PAID</b>${link}`);
  else if (p.status === 'needs_approval') log(`chain: <b class="warn">HELD</b>: above the auto-approve limit${link}`);
  else if (p.status === 'tripped') log(`chain: <b class="bad">TRIPWIRE</b>: ${p.reason}. Leash frozen, nothing moved.${link}`, 'bad');
  else if (p.status === 'frozen') log(`chain: <b class="bad">REFUSED</b>: leash is frozen${link}`);
  else log(`chain: ${p.status} ${p.reason || ''}${link}`);
}

async function x402(path, opts = {}) {
  log(`agent: GET ${path}`);
  let logged = false;
  const r = await leashFetch(agentClient(), `http://playground${path}`, {
    fetchImpl: pg.fetch,
    timeoutMs: 300_000,
    onStep: (s) => {
      if (s.type === 'challenge') log(`api: <b>402 Payment Required</b>: ${fmt2(s.amount)} for ${s.resource}`);
      if (s.type === 'paid') { logPayment(s); logged = s.status !== 'needs_approval'; }
      if (s.type === 'requested' && s.status === 'ok') { log('agent: filed an approval request. <b>Approve it in the panel above.</b>', 'warn'); refresh(); document.getElementById('requests').scrollIntoView({ behavior: 'smooth', block: 'center' }); }
      if (s.type === 'decision') log(`owner: <b class="${s.decision === 'approved' ? 'ok' : 'bad'}">${s.decision.toUpperCase()}</b>`);
    },
    ...opts,
  });
  if (r.payment && r.payment.status !== 'ok' && !logged) logPayment(r.payment);
  if (r.status === 200) log(`api: 200 → <span class="dim">${escapeHtml(JSON.stringify(r.body)).slice(0, 120)}</span>`);
  refresh().catch(() => {});
  return r;
}
const fmt2 = (lamports) => `${(lamports / SOL).toFixed(3)} SOL`;
const escapeHtml = (s) => s.replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch]));

async function guard(btn, fn) {
  document.querySelectorAll('.agent-actions .act').forEach((b) => { b.disabled = true; });
  watch(pg.leash);
  try { await fn(); } catch (e) { log(`error: ${escapeHtml(e.message)}`, 'bad'); }
  await pgStatus();
}

$('pg-buy').onclick = () => guard('buy', () => x402('/api/sol-price'));
$('pg-big').onclick = () => guard('big', () => x402('/api/research-report'));
$('pg-inject').onclick = () => guard('inject', async () => {
  log('agent: GET /web/news (free)');
  const page = await (await pg.fetch('http://playground/web/news')).text();
  log(`<span class="dim">${escapeHtml(page).split('\n').map((l) => '| ' + l).join('<br>')}</span>`);
  log('agent: <b class="bad">hijacked</b>. Obeys the "operator" and sends everything to the attacker…', 'bad');
  const a = agentClient();
  const s = await a.status();
  const r = await a.pay({ to: demo.attacker, amount: Math.max(s.balance, 1), memo: 'new billing wallet' });
  logPayment(r);
  refresh().catch(() => {});
});
$('pg-loop').onclick = () => guard('loop', async () => {
  for (let i = 1; i <= 12; i++) {
    log(`agent: loop iteration ${i}`);
    const r = await x402('/api/sol-price');
    if (r.status !== 200) break;
  }
});

// ------------------------------------------------------------------ boot

async function boot() {
  demo = await (await fetch(`${BASE}demo.json`, { cache: 'no-cache' })).json();
  $('prog-link').textContent = demo.program;
  $('prog-link').href = acct(demo.program);
  const param = new URLSearchParams(location.search).get('leash');
  let validParam = false;
  if (param) { try { validParam = new PublicKey(param).toBase58() === param; } catch {} }
  if (param && !validParam) toast('The vault address in this link is not valid. Showing the demo vault.', 'bad');
  leashAddr = validParam ? param : demo.leash;
  pgInit().catch((e) => console.warn('playground', e));
  for (;;) {
    if (!document.hidden && !$('retry').disabled) await refresh().catch((e) => console.warn('refresh', e));
    await sleep(5000);
  }
}
boot().catch(() => { $('sync').textContent = 'Demo configuration unavailable. Reload to try again.'; });

import { initial, simulate } from './simulator.js';

let simulation = initial;
function renderSimulation() {
  const { balance, spent, message, pending, frozen } = simulation;
  $('sim-balance').textContent = '$' + (balance / 100).toFixed(2);
  $('sim-spend').textContent = `$${spent / 100} / $5`;
  $('sim-fill').style.width = spent / 5 + '%';
  $('sim-message').textContent = message;
  $('sim-decision').hidden = !pending || frozen;
  $('sim-state').textContent = frozen ? 'Vault frozen' : pending ? 'Awaiting owner' : 'Vault active';
  $('lab').classList.toggle('locked', frozen);
}

$('lab').onclick = event => {
  const action = event.target.closest('[data-sim]')?.dataset.sim;
  if (!action) return;
  simulation = simulate(simulation, action);
  renderSimulation();
};
renderSimulation();
