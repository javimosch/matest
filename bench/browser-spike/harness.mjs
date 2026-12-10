// browser-engine spike: speed + layout fidelity vs headless Chromium, all driven through Playwright (CDP)
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');

const ROOT = '/root/spike';
const moliDir = readdirSync(ROOT + '/bin/moli')[0];
const ENGINES = [
  { name: 'chromium', launch: true },
  { name: 'obscura', cmd: [ROOT + '/bin/obscura/obscura', 'serve', '--port', '{port}', '--allow-private-network'] },
  { name: 'obscura-norender', cmd: [ROOT + '/bin/obscura-norender/obscura', 'serve', '--port', '{port}', '--allow-private-network'] },
  { name: 'moli', cmd: [`${ROOT}/bin/moli/${moliDir}/moli`, 'serve', '--port', '{port}'] },
  { name: 'lightpanda', cmd: [ROOT + '/bin/lightpanda', 'serve', '--port', '{port}'] },
];
const only = process.argv[2] ? process.argv[2].split(',') : null;

const FIXTURE = readFileSync(ROOT + '/fixture.html', 'utf8');
const server = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(FIXTURE); });
await new Promise((res) => server.listen(8765, '127.0.0.1', res));
const URL = 'http://127.0.0.1:8765/';

const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function rssOf(rootPid) {
  // sum VmRSS (MB) of the process tree
  const kids = new Map(); const rss = new Map();
  for (const p of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
    try {
      const st = readFileSync(`/proc/${p}/stat`, 'utf8'); const ppid = +st.slice(st.lastIndexOf(')') + 2).split(' ')[1];
      (kids.get(ppid) || kids.set(ppid, []).get(ppid)).push(+p);
      const m = readFileSync(`/proc/${p}/status`, 'utf8').match(/VmRSS:\s+(\d+)/); rss.set(+p, m ? +m[1] : 0);
    } catch {}
  }
  let sum = 0; const walk = (p) => { sum += rss.get(p) || 0; for (const c of kids.get(p) || []) walk(c); }; walk(rootPid);
  return Math.round(sum / 1024);
}
function rssAll(re) {
  let sum = 0;
  for (const p of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
    try { const c = readFileSync(`/proc/${p}/cmdline`, 'utf8'); if (!re.test(c.split('\0')[0])) continue; const m = readFileSync(`/proc/${p}/status`, 'utf8').match(/VmRSS:\s+(\d+)/); sum += m ? +m[1] : 0; } catch {}
  }
  return Math.round(sum / 1024);
}
async function waitPort(port, ms) {
  const t0 = performance.now();
  while (performance.now() - t0 < ms) {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) return performance.now() - t0; } catch {}
    await sleep(20);
  }
  return null;
}
const PROBE = () => {
  const out = {}; const $ = (s) => document.querySelector(s); const r = (s) => { const b = $(s).getBoundingClientRect(); return [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)]; };
  const t = (k, f) => { try { out[k] = f(); } catch (e) { out[k] = 'ERR ' + String(e.message || e).slice(0, 40); } };
  t('innerWidth', () => innerWidth); t('innerHeight', () => innerHeight);
  t('flex-item-1-rect', () => r('#f1')); t('flex-item-2-rect', () => r('#f2')); t('flex-item-3-rect', () => r('#f3'));
  t('grid-cell-4-rect', () => r('#g4')); t('abs-rect', () => r('#abs'));
  t('offsetWidth', () => $('#f2').offsetWidth); t('clientHeight', () => $('#box').clientHeight);
  t('computed-color', () => getComputedStyle($('#f1')).color); t('computed-var', () => getComputedStyle($('#f2')).backgroundColor);
  t('computed-display', () => getComputedStyle($('#g4')).display); t('computed-font-size-rem', () => getComputedStyle($('#rem')).fontSize);
  t('media-query-narrow', () => matchMedia('(max-width: 500px)').matches); t('media-query-wide', () => matchMedia('(min-width: 700px)').matches);
  t('focus', () => { $('#inp').focus(); return document.activeElement === $('#inp'); });
  t('scrollIntoView', () => { $('#far').scrollIntoView(); return scrollY > 500; });
  t('scrollHeight', () => document.documentElement.scrollHeight);
  t('textwrap-height', () => $('#wrap').getBoundingClientRect().height > 40);
  t('visibility-hidden-rect', () => r('#hid')); t('display-none-rect', () => r('#none'));
  t('elementFromPoint', () => { const b = $('#f2').getBoundingClientRect(); const e = document.elementFromPoint(b.x + 2, b.y + 2); return e && e.id; });
  t('IntersectionObserver', () => typeof IntersectionObserver); t('ResizeObserver', () => typeof ResizeObserver);
  t('customElements', () => { customElements.define('x-t', class extends HTMLElement { connectedCallback() { this.textContent = 'ok'; } }); const e = document.createElement('x-t'); document.body.append(e); return e.textContent; });
  t('shadowDOM', () => { const h = document.createElement('div'); const s = h.attachShadow({ mode: 'open' }); s.innerHTML = '<b>x</b>'; return s.querySelector('b').tagName; });
  t('canvas2d', () => { const c = document.createElement('canvas'); const x = c.getContext('2d'); return !!x; });
  t('structuredClone', () => typeof structuredClone); t('Intl', () => new Intl.NumberFormat('en-US').format(1234.5));
  t('pseudo-content', () => getComputedStyle($('#pseudo'), '::before').content); t('sticky-or-transform', () => r('#tr'));
  return out;
};
const WORKLOAD = () => {
  const t0 = performance.now(); let n = 0;
  for (let i = 0; i < 3000; i++) { const d = document.createElement('div'); d.className = 'cmp'; d.innerHTML = `<button id="b${i}">go</button><span>${i}</span><ul>${'<li>x</li>'.repeat(10)}</ul>`; document.body.append(d); d.querySelector('button').addEventListener('click', () => n++); d.querySelector('button').click(); if (d.querySelector('span').textContent !== String(i)) throw new Error('bad'); d.remove(); }
  return [Math.round(performance.now() - t0), n];
};

const results = {};
for (const E of ENGINES) {
  if (only && !only.includes(E.name)) continue;
  const R = { name: E.name }; results[E.name] = R;
  let proc = null, browser = null;
  try {
    const port = 9300 + Math.floor(Math.random() * 500);
    const t0 = performance.now();
    if (E.launch) {
      browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
      R.start_ms = Math.round(performance.now() - t0);
      await sleep(300); R.rss_mb = rssAll(/headless_shell|chrome/);
    } else {
      proc = spawn(E.cmd[0], E.cmd.slice(1).map((x) => x.replace('{port}', port)), { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = ''; proc.stderr.on('data', (d) => (err += d)); proc.on('error', (e) => (err += e));
      const w = await waitPort(port, 8000); R.start_ms = w === null ? null : Math.round(w);
      if (w === null) { R.error = 'no CDP port: ' + err.slice(0, 160); continue; }
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 10000 });
      R.connect_ms = Math.round(performance.now() - t0 - w);
    }
    const ctxs = browser.contexts(); const ctx = ctxs[0] || (await browser.newContext({ viewport: { width: 800, height: 600 } }));
    const loads = [];
    let page;
    for (let i = 0; i < 5; i++) {
      const s = performance.now();
      page = await ctx.newPage();
      try { await page.setViewportSize({ width: 800, height: 600 }); } catch (e) { R.viewport_err = String(e.message).slice(0, 60); }
      await page.goto(URL, { waitUntil: 'load', timeout: 10000 });
      loads.push(performance.now() - s);
      if (i < 4) await page.close();
    }
    R.page_load_ms = Math.round(med(loads));
    R.probe = await page.evaluate(PROBE);
    const wl = []; let okn = null;
    for (let i = 0; i < 5; i++) { const [ms, n] = await page.evaluate(WORKLOAD); wl.push(ms); okn = n; }
    R.workload_ms = Math.round(med(wl)); R.workload_clicks = okn;
    if (proc) R.rss_mb = rssOf(proc.pid);
  } catch (e) { R.error = String(e.message || e).slice(0, 200); }
  try { if (browser) await browser.close(); } catch {}
  if (proc) { proc.kill('SIGKILL'); await sleep(200); }
}
server.close();
const base = results.chromium && results.chromium.probe;
for (const R of Object.values(results)) {
  if (R.probe && base) { const ks = Object.keys(base); R.fidelity = `${ks.filter((k) => JSON.stringify(R.probe[k]) === JSON.stringify(base[k])).length}/${ks.length}`; R.diffs = ks.filter((k) => JSON.stringify(R.probe[k]) !== JSON.stringify(base[k])).map((k) => `${k}: ${JSON.stringify(R.probe[k])} (chromium ${JSON.stringify(base[k])})`); }
}
console.log(JSON.stringify(Object.values(results).map((R) => ({ ...R, probe: undefined })), null, 1));
