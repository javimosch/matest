import { spawn } from 'node:child_process'; import http from 'node:http'; import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright-core');
const P = `<!doctype html><body><iframe name="vitest-iframe" src="/inner.html" style="width:300px;height:100px"></iframe></body>`;
const srv = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(q.url.startsWith('/inner') ? '<body><b id="x">inner-ok</b><script>document.title="t"</script>' : P); });
await new Promise((r) => srv.listen(8767, '127.0.0.1', r));
const proc = spawn('/root/spike/bin/obscura/obscura', ['serve', '--port', '9778', '--allow-private-network'], { stdio: 'ignore' });
for (let i = 0; i < 100; i++) { try { if ((await fetch('http://127.0.0.1:9778/json/version')).ok) break; } catch {} await new Promise((r) => setTimeout(r, 50)); }
const b = await chromium.connectOverCDP('http://127.0.0.1:9778'); const page = await (b.contexts()[0] || await b.newContext()).newPage();
await page.goto('http://127.0.0.1:8767/', { waitUntil: 'load' });
console.log('frames:', page.frames().map((f) => f.name() + '|' + f.url()));
console.log('iframe element in DOM:', await page.evaluate(() => !!document.querySelector('iframe')));
console.log('contentDocument:', await page.evaluate(() => { const f = document.querySelector('iframe'); try { return f.contentDocument ? f.contentDocument.body.innerHTML : 'null contentDocument'; } catch (e) { return 'ERR ' + e.message; } }));
console.log('contentWindow:', await page.evaluate(() => { const f = document.querySelector('iframe'); return typeof f.contentWindow; }));
console.log('iframe rect:', await page.evaluate(() => { const r = document.querySelector('iframe').getBoundingClientRect(); return [r.width, r.height]; }));
await b.close(); proc.kill('SIGKILL'); srv.close();
