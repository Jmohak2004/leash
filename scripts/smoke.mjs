// Production bundle check. No network access beyond the preview server.
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { preview } from 'vite';

const server = await preview({ preview: { host: '127.0.0.1', port: 0 } });
const url = server.resolvedUrls.local[0];
let browser;
try {
  browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || (process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'),
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setRequestInterception(true);
  page.on('request', req => req.url().startsWith(url) || req.url().startsWith('data:') ? req.continue() : req.abort());
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  const click = async action => {
    const selector = '[data-sim="' + action + '"]';
    // A sticky header may cover a button Chrome considers in the viewport.
    await page.$eval(selector, el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await page.waitForFunction(sel => {
      const el = document.querySelector(sel);
      const rect = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    }, {}, selector);
    await page.click(selector);
  };
  const read = id => page.$eval('#' + id, el => el.textContent);
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewport({ width, height: 900 });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#sim-message')?.textContent);
    assert.equal(await page.evaluate(() => document.body.scrollWidth), width);
    assert.deepEqual(await page.evaluate(() => Array.from(document.querySelectorAll('a[href^="#"]'))
      .filter(a => !document.getElementById(a.hash.slice(1))).map(a => a.hash)), []);
    await click('quote');
    await click('report');
    await click('approve');
    assert.equal(await read('sim-balance'), '$6.00');
    await click('attack');
    await click('quote');
    assert.equal(await read('sim-state'), 'Vault frozen');
    assert.equal(await read('sim-balance'), '$6.00');
    await click('reset');
    assert.equal(await read('sim-balance'), '$10.00');
    assert.equal(await page.evaluate(() => localStorage.length), 0);
    console.log('Simulator, anchors and layout passed at', width);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await server.close();
}
