// Screenshot the dashboard (headless Chrome). node scripts/shot.mjs [url] [out.png] [width]
import puppeteer from 'puppeteer-core';
const [url = 'http://localhost:4173/leash/', out = 'shot.png', width = '1400'] = process.argv.slice(2);
const chromePath = process.env.CHROME_PATH || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome');
const b = await puppeteer.launch({ executablePath: chromePath, headless: 'new' });
const p = await b.newPage();
await p.setViewport({ width: Number(width), height: 900, deviceScaleFactor: 1 });
const errs = [];
p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warn') errs.push(m.text()); });
p.on('pageerror', (e) => errs.push('PAGEERROR ' + e.message));
await p.goto(url, { waitUntil: 'networkidle2' });
await new Promise((r) => setTimeout(r, 9000));
await p.screenshot({ path: out, fullPage: true });
console.log(errs.filter((e) => !/429/.test(e)).slice(0, 12).join('\n') || 'no console errors');
console.log(await p.evaluate(() => document.body.scrollWidth + ' x ' + document.body.scrollHeight));
await b.close();
