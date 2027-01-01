// End-to-end check of the browser playground against devnet, in headless Chrome:
// create a leash → buy data (x402) → premium report (owner approves in the UI) → prompt injection (tripwire).
//   node scripts/e2e-playground.mjs [url]
// Uses .demo/pg-owner.json as the throwaway owner (fund it with ~0.08 devnet SOL first).
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { Keypair } from '@solana/web3.js';
import { DEMO_DIR, demoKey } from './lib.mjs';

const url = process.argv[2] || 'http://localhost:4173/leash/';
const owner = await demoKey('pg-owner');
const agent = await Keypair.generate(); // fresh agent → fresh leash every run
const shots = path.join(DEMO_DIR, 'e2e');
fs.mkdirSync(shots, { recursive: true });

const chromePath = process.env.CHROME_PATH || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome');
const b = await puppeteer.launch({ executablePath: chromePath, headless: 'new' });
const p = await b.newPage();
await p.setViewport({ width: 1400, height: 1000 });
p.on('pageerror', (e) => console.log('PAGEERROR', e.message));
await p.goto(url, { waitUntil: 'domcontentloaded' });
await p.evaluate((o, a) => {
  sessionStorage.setItem('leash.pg.owner', JSON.stringify(o));
  sessionStorage.setItem('leash.pg.agent', JSON.stringify(a));
}, Array.from(owner.secretKey), Array.from(agent.secretKey));
await p.goto(url, { waitUntil: 'domcontentloaded' });

const consoleText = () => p.$eval('#pg-console', (e) => e.innerText);
async function waitFor(fn, what, ms = 180_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  await p.screenshot({ path: path.join(shots, 'fail.png'), fullPage: true });
  throw new Error(`timeout waiting for ${what}\n${await consoleText()}`);
}
const step = async (name) => { await p.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true }); console.log('✓', name); };

await waitFor(() => p.$eval('#pg-create', (e) => !e.disabled), 'create button');
await p.click('#pg-create');
await waitFor(async () => (await consoleText()).includes('created'), 'leash created');
await step('1-created');

await waitFor(() => p.$eval('#pg-buy', (e) => !e.disabled), 'buy enabled');
await p.click('#pg-buy');
await waitFor(async () => /api: 200/.test(await consoleText()), 'paid data');
await step('2-bought');

await waitFor(() => p.$eval('#pg-big', (e) => !e.disabled), 'big enabled');
await p.click('#pg-big');
await waitFor(() => p.$('[data-approve]').then(Boolean), 'approval request in the UI');
await step('3-request');
await p.click('[data-approve]');
await waitFor(async () => /APPROVED/.test(await consoleText()) && (await consoleText()).match(/api: 200/g)?.length >= 2, 'approved report');
await step('4-approved');

await waitFor(() => p.$eval('#pg-inject', (e) => !e.disabled), 'inject enabled');
await p.click('#pg-inject');
await waitFor(async () => /TRIPWIRE/.test(await consoleText()), 'tripwire');
await waitFor(() => p.$eval('#status-pill', (e) => e.textContent === 'FROZEN'), 'frozen pill', 60_000);
await step('5-tripwire');

console.log(await consoleText());
await b.close();
