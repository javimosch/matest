// what @vitest/browser-playwright needs from an engine, through Playwright over CDP:
// the test page lives in an iframe (page.frame / frameLocator), driven with locators, keyboard, mouse and a CDP session.
// usage: node iframe-probe.mjs chromium|obscura
import { spawn } from 'node:child_process';
import http from 'node:http';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const ROOT = '/root/spike';
const which = process.argv[2] || 'chromium';

const PARENT = `<!doctype html><html><body style="margin:0"><h1 id="top">vitest ui</h1>
<iframe name="vitest-iframe" data-vitest="true" src="/inner.html" style="position:absolute;left:40px;top:60px;width:500px;height:400px;border:0"></iframe>
<script>window.addEventListener('message', (e) => { window.__got = e.data; });</script></body></html>`;
const INNER = `<!doctype html><html><body>
<button id="btn" onclick="document.getElementById('out').textContent='clicked '+(++window.n)">go</button>
<input id="txt" placeholder="type here"><select id="sel"><option value="a">A</option><option value="b">B</option></select>
<label><input type="checkbox" id="chk"> agree</label>
<div id="hov" style="width:80px;height:30px;background:#ccc" onmouseenter="this.dataset.h='1'">hover me</div>
<div id="dbl" ondblclick="this.dataset.d='1'" style="width:60px;height:30px;background:#9c9">dbl</div>
<div id="out" role="status">idle</div><ul><li>one</li><li>two</li></ul>
<script>window.n=0; window.addEventListener('keydown', (e) => { window.__keys = (window.__keys||'') + e.key; });
document.getElementById('btn').addEventListener('click', () => parent.postMessage('from-inner', '*'));</script></body></html>`;
const srv = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(q.url.startsWith('/inner') ? INNER : PARENT); });
await new Promise((res) => srv.listen(8766, '127.0.0.1', res));
const URL = 'http://127.0.0.1:8766/';

let proc = null, browser;
if (which === 'chromium') browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
else {
  const bin = which === 'obscura' ? ROOT + '/bin/obscura/obscura' : ROOT + '/bin/obscura-norender/obscura';
  proc = spawn(bin, ['serve', '--port', '9777', '--allow-private-network'], { stdio: 'ignore' });
  for (let i = 0; i < 100; i++) { try { if ((await fetch('http://127.0.0.1:9777/json/version')).ok) break; } catch {} await new Promise((r) => setTimeout(r, 50)); }
  browser = await chromium.connectOverCDP('http://127.0.0.1:9777', { timeout: 10000 });
}
const ctx = browser.contexts()[0] || (await browser.newContext({ viewport: { width: 800, height: 600 } }));
const page = await ctx.newPage();
try { await page.setViewportSize({ width: 800, height: 600 }); } catch {}
await page.goto(URL, { waitUntil: 'load', timeout: 10000 });

const T = 4000, res = [];
const t = async (name, fn) => { const s = performance.now(); try { const v = await Promise.race([fn(), new Promise((_, rj) => setTimeout(() => rj(new Error('timeout')), T))]); res.push([name, v === true || v === undefined ? 'ok' : 'ok ' + JSON.stringify(v), Math.round(performance.now() - s)]); } catch (e) { res.push([name, 'FAIL ' + String(e.message || e).split('\n')[0].slice(0, 80), Math.round(performance.now() - s)]); } };
const fl = () => page.frameLocator('[data-vitest="true"]');
const frame = () => page.frame('vitest-iframe');
const eq = (a, b) => { if (a !== b) throw new Error(`got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };

await t('page.frame(name) finds the iframe', async () => { if (!frame()) throw new Error('no frame'); });
await t('frame.evaluate', async () => eq(await frame().evaluate(() => document.title + document.querySelectorAll('li').length), '2'));
await t('frameLocator click', async () => { await fl().locator('#btn').click(); eq(await fl().locator('#out').textContent(), 'clicked 1'); });
await t('locator.fill + inputValue', async () => { await fl().locator('#txt').fill('hello'); eq(await fl().locator('#txt').inputValue(), 'hello'); });
await t('keyboard.type into focused input', async () => { await fl().locator('#txt').fill(''); await fl().locator('#txt').focus(); await page.keyboard.type('abc'); eq(await fl().locator('#txt').inputValue(), 'abc'); });
await t('keyboard.press reaches iframe keydown', async () => { await page.keyboard.press('Enter'); eq((await frame().evaluate(() => window.__keys)).slice(-5), 'Enter'); });
await t('selectOption', async () => { await fl().locator('#sel').selectOption('b'); eq(await fl().locator('#sel').inputValue(), 'b'); });
await t('check', async () => { await fl().locator('#chk').check(); eq(await fl().locator('#chk').isChecked(), true); });
await t('hover', async () => { await fl().locator('#hov').hover(); eq(await frame().evaluate(() => document.getElementById('hov').dataset.h), '1'); });
await t('dblclick', async () => { await fl().locator('#dbl').dblclick(); eq(await frame().evaluate(() => document.getElementById('dbl').dataset.d), '1'); });
await t('boundingBox in iframe is page-relative', async () => { const b = await fl().locator('#btn').boundingBox(); if (!b || b.x < 40 || b.y < 60) throw new Error('box ' + JSON.stringify(b)); });
await t('mouse.click at page coords hits iframe element', async () => { const b = await fl().locator('#btn').boundingBox(); await page.mouse.click(b.x + 3, b.y + 3); eq(await fl().locator('#out').textContent(), 'clicked 3'); });
await t('getByRole', async () => eq(await fl().getByRole('status').textContent(), 'clicked 3'));
await t('getByText', async () => eq(await fl().getByText('two').count(), 1));
await t('getByPlaceholder', async () => eq(await fl().getByPlaceholder('type here').count(), 1));
await t('locator.waitFor + count/all', async () => { await fl().locator('li').first().waitFor(); eq((await fl().locator('li').all()).length, 2); });
await t('postMessage inner -> parent', async () => eq(await page.evaluate(() => window.__got), 'from-inner'));
await t('page.evaluate parent', async () => eq(await page.evaluate(() => document.getElementById('top').textContent), 'vitest ui'));
await t('context.newCDPSession + Runtime.evaluate', async () => { const s = await ctx.newCDPSession(page); const r = await s.send('Runtime.evaluate', { expression: '1+2' }); eq(r.result.value, 3); });
await t('page.screenshot', async () => { const b = await page.screenshot(); if (!b || b.length < 200) throw new Error('tiny'); });
await t('page.reload then frame again', async () => { await page.reload({ waitUntil: 'load' }); eq(await fl().locator('#out').textContent(), 'idle'); });
await t('second page in same context', async () => { const p2 = await ctx.newPage(); await p2.goto(URL, { waitUntil: 'load' }); await p2.close(); });

const ok = res.filter((r) => r[1].startsWith('ok')).length;
console.log(JSON.stringify({ engine: which, passed: `${ok}/${res.length}`, results: res }, null, 0));
try { await browser.close(); } catch {}
if (proc) proc.kill('SIGKILL');
srv.close();
