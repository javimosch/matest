// matest-js — JS adapter runtime (PROTOCOL Part B). Usage: node matest-js.mjs <test file>
// Jest-compatible core: describe/it/test(.skip/.todo/.each), hooks, expect(+.not/.resolves/.rejects),
// jest.fn / jest.spyOn. NOT implemented: module mocking, fake timers, jsdom, snapshots, .only.
import { writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve, dirname } from 'node:path';
import { inspect, isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const out = (o) => writeSync(1, '\n@@matest ' + JSON.stringify(o) + '\n');

const TMO = parseInt(process.env.MATEST_TIMEOUT_MS || '5000', 10);
const file = resolve(process.argv[2]);
const show = (v) => (typeof v === 'string' ? v : inspect(v, { depth: 4, breakLength: Infinity }));

const tag = (v) => Object.prototype.toString.call(v);
class Fail extends Error { constructor(msg, expected, actual) { super(msg); this.expected = expected; this.actual = actual; } }
function makeApi(file) {
// ---- tree ------------------------------------------------------------------------------
const root = { name: '', kids: [], before: [], after: [], beforeEach: [], afterEach: [] };
let cur = root;
const mk = (name, fn, mode) => cur.kids.push({ test: true, name, fn, mode });
function test(name, fn) { mk(name, fn, 'run'); }
test.skip = (name, fn) => mk(name, fn, 'skip');
test.todo = (name) => mk(name, null, 'todo');
test.only = test;
test.each = (rows) => (name, fn) => rows.forEach((r, i) => {
  const a = Array.isArray(r) ? r : [r];
  let k = 0;
  const n = name.replace(/%[sdifjo%]/g, (m) => (m === '%%' ? '%' : show(a[k++])));
  mk(n === name ? name + ' #' + i : n, () => fn(...a), 'run');
});
function describe(name, fn) {
  const s = { name, kids: [], before: [], after: [], beforeEach: [], afterEach: [] };
  cur.kids.push(s);
  const prev = cur; cur = s;
  try { fn(); } finally { cur = prev; }
}
describe.skip = (name, fn) => { describe(name, () => {}); };
describe.only = describe;
describe.each = (rows) => (name, fn) => rows.forEach((r, i) => describe(name + ' #' + i, () => fn(...(Array.isArray(r) ? r : [r]))));
const G = {
  describe, test, it: test,
  beforeAll: (f) => cur.before.push(f), afterAll: (f) => cur.after.push(f),
  beforeEach: (f) => cur.beforeEach.push(f), afterEach: (f) => cur.afterEach.push(f),
};

// ---- expect ----------------------------------------------------------------------------
function eq(a, b) {
  if (Object.is(a, b)) return true;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (tag(a) === '[object Date]' && tag(b) === '[object Date]') return a.getTime() === b.getTime();
    const ka = Object.keys(a).filter((k) => a[k] !== undefined), kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => eq(a[k], b[k]));
  }
  return false;
}
function matchers(actual, neg) {
  const chk = (pass, msg, exp, act) => { if (pass === neg) throw new Fail((neg ? 'not: ' : '') + msg, show(exp), show(act === undefined ? actual : act)); };
  const m = {
    toBe: (e) => chk(Object.is(actual, e), `expected ${show(actual)} to be ${show(e)}`, e),
    toEqual: (e) => chk(eq(actual, e), `expected ${show(actual)} to equal ${show(e)}`, e),
    toStrictEqual: (e) => chk(isDeepStrictEqual(actual, e), `expected ${show(actual)} to strictly equal ${show(e)}`, e),
    toBeTruthy: () => chk(!!actual, `expected ${show(actual)} to be truthy`, 'truthy'),
    toBeFalsy: () => chk(!actual, `expected ${show(actual)} to be falsy`, 'falsy'),
    toBeNull: () => chk(actual === null, `expected ${show(actual)} to be null`, null),
    toBeUndefined: () => chk(actual === undefined, `expected ${show(actual)} to be undefined`, undefined),
    toBeDefined: () => chk(actual !== undefined, `expected value to be defined`, 'defined'),
    toBeNaN: () => chk(Number.isNaN(actual), `expected ${show(actual)} to be NaN`, NaN),
    toBeGreaterThan: (e) => chk(actual > e, `expected ${show(actual)} > ${show(e)}`, '> ' + show(e)),
    toBeGreaterThanOrEqual: (e) => chk(actual >= e, `expected ${show(actual)} >= ${show(e)}`, '>= ' + show(e)),
    toBeLessThan: (e) => chk(actual < e, `expected ${show(actual)} < ${show(e)}`, '< ' + show(e)),
    toBeLessThanOrEqual: (e) => chk(actual <= e, `expected ${show(actual)} <= ${show(e)}`, '<= ' + show(e)),
    toBeCloseTo: (e, d = 2) => chk(Math.abs(actual - e) < Math.pow(10, -d) / 2, `expected ${show(actual)} close to ${show(e)}`, e),
    toContain: (e) => chk(actual != null && (typeof actual === 'string' ? actual.includes(e) : [...actual].some((x) => Object.is(x, e))), `expected ${show(actual)} to contain ${show(e)}`, e),
    toContainEqual: (e) => chk([...actual].some((x) => eq(x, e)), `expected ${show(actual)} to contain equal ${show(e)}`, e),
    toHaveLength: (n) => chk(actual != null && actual.length === n, `expected length ${show(actual && actual.length)} to be ${n}`, n, actual && actual.length),
    toHaveProperty: (p, v) => { const parts = String(p).split('.'); let o = actual, ok = true; for (const k of parts) { if (o != null && k in Object(o)) o = o[k]; else { ok = false; break; } } chk(ok && (arguments.length < 2 || v === undefined || eq(o, v)), `expected ${show(actual)} to have property ${p}`, p); },
    toMatch: (r) => chk(typeof r === 'string' ? String(actual).includes(r) : (tag(r) === '[object RegExp]' ? r.test(String(actual)) : false), `expected ${show(actual)} to match ${show(r)}`, r),
    toMatchObject: (e) => chk(Object.keys(e).every((k) => eq(actual && actual[k], e[k])), `expected ${show(actual)} to match object ${show(e)}`, e),
    toBeInstanceOf: (c) => chk(actual instanceof c, `expected ${show(actual)} to be instance of ${c && c.name}`, c && c.name),
    toThrow: (e) => {
      let thrown, did = false;
      try { actual(); } catch (x) { did = true; thrown = x; }
      const okmsg = !e || (typeof e === 'string' ? String(thrown && thrown.message).includes(e) : tag(e) === '[object RegExp]' ? e.test(String(thrown && thrown.message)) : typeof e === 'function' ? thrown instanceof e : true);
      chk(did && okmsg, did ? `thrown ${show(thrown && thrown.message)} did not match ${show(e)}` : 'expected function to throw', e === undefined ? 'a throw' : e, did ? thrown && thrown.message : 'no throw');
    },
    toHaveBeenCalled: () => chk(actual.mock.calls.length > 0, 'expected mock to have been called', 'called', actual.mock.calls.length + ' calls'),
    toHaveBeenCalledTimes: (n) => chk(actual.mock.calls.length === n, `expected ${n} calls, got ${actual.mock.calls.length}`, n, actual.mock.calls.length),
    toHaveBeenCalledWith: (...a) => chk(actual.mock.calls.some((c) => eq(c, a)), `expected a call with ${show(a)}`, a, actual.mock.calls),
  };
  return m;
}
function expect(actual) {
  const api = matchers(actual, false);
  api.not = matchers(actual, true);
  const wrap = (p, rejects) => new Proxy({}, { get: (_, k) => async (...a) => {
    let v; try { v = await p; if (rejects) throw new Fail('expected promise to reject, it resolved with ' + show(v), 'rejection', show(v)); } catch (x) { if (!rejects || x instanceof Fail) throw x; v = x; }
    return matchers(v, false)[k](...a);
  } });
  api.resolves = wrap(actual, false);
  api.rejects = wrap(actual, true);
  return api;
}
G.expect = expect;
function fn(impl) {
  const f = function (...a) { f.mock.calls.push(a); const r = (f._impl || impl) ? (f._impl || impl).apply(this, a) : undefined; f.mock.results.push(r); return r; };
  f.mock = { calls: [], results: [] };
  f.mockImplementation = (i) => { f._impl = i; return f; };
  f.mockReturnValue = (v) => { f._impl = () => v; return f; };
  f.mockClear = () => { f.mock.calls = []; f.mock.results = []; return f; };
  return f;
}
G.jest = { fn, spyOn: (o, k) => { const orig = o[k]; const s = fn(orig); o[k] = s; s.mockRestore = () => { o[k] = orig; }; return s; } };

// ---- run -------------------------------------------------------------------------------
const loc = (e) => { const m = String((e && e.stack) || '').split('\n').find((l) => l.includes(file)); const r = m && m.match(/(?::)(\d+)(?::\d+)\)?\s*$/); return r ? file.split('/').slice(-1)[0] + ':' + r[1] : ''; };
const withTimeout = (p) => new Promise((res, rej) => { const t = setTimeout(() => rej(Object.assign(new Error('timeout after ' + TMO + 'ms'), { timeout: true })), TMO); Promise.resolve(p).then((v) => { clearTimeout(t); res(v); }, (e) => { clearTimeout(t); rej(e); }); });
const call = (f) => withTimeout((async () => f())());
async function runNode(s, path, bef, aft) {
  for (const h of s.before) await call(h);
  for (const k of s.kids) {
    const name = [...path, k.name].filter(Boolean).join(' > ');
    if (!k.test) { await runNode(k, [...path, k.name], [...bef, ...k.beforeEach], [...k.afterEach, ...aft]); continue; }
    if (k.mode === 'skip' || k.mode === 'todo') { out({ event: 'test_end', name, status: k.mode === 'todo' ? 'todo' : 'skipped', ms: 0 }); continue; }
    const t0 = Date.now();
    try {
      for (const h of bef) await call(h);
      await call(k.fn);
      for (const h of aft) await call(h);
      out({ event: 'test_end', name, status: 'passed', ms: Date.now() - t0 });
    } catch (e) {
      const isFail = e instanceof Fail;
      out({ event: 'test_end', name, status: isFail ? 'failed' : 'errored', ms: Date.now() - t0, message: String((e && e.message) || e), expected: isFail ? e.expected : '', actual: isFail ? e.actual : '', location: loc(e) });
    }
  }
  for (const h of s.after) await call(h);
}
  return { G, run: () => runNode(root, [], root.beforeEach, root.afterEach) };
}
const ESM = /^\s*(import\s[^(]|import\{|export\s)/m;
async function runFileHere(f) {
  // cold / worker-thread path: real module loading, globals on this realm
  const api = makeApi(f);
  Object.assign(globalThis, api.G);
  try { await import(pathToFileURL(f).href); }
  catch (e) { out({ event: 'suite_error', status: 'errored', message: 'load failed: ' + String((e && e.stack) || e).slice(0, 800) }); out({ event: 'summary', passed: 0, failed: 0 }); return; }
  await api.run();
  out({ event: 'summary', passed: 0, failed: 0 });
}
const requireCache = createRequire(import.meta.url).cache;
async function runFileInContext(f) {
  // warm path, jest's model: a fresh vm context (new global realm) per file,
  // require() cache cleared between files
  for (const k of Object.keys(requireCache)) delete requireCache[k];
  const api = makeApi(f);
  const proc = Object.create(process);
  proc.exit = () => {};   // a test file cannot end the batch
  const req = createRequire(f);
  const mod = { exports: {} };
  const ctx = vm.createContext({ ...api.G, console, process: proc, Buffer, URL, URLSearchParams, TextEncoder, TextDecoder,
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate, queueMicrotask, structuredClone,
    require: req, module: mod, exports: mod.exports, __filename: f, __dirname: dirname(f) });
  vm.runInContext('globalThis.global = globalThis', ctx);
  try { new vm.Script(readFileSync(f, 'utf8'), { filename: f }).runInContext(ctx); }
  catch (e) { out({ event: 'suite_error', status: 'errored', message: 'load failed: ' + String((e && e.stack) || e).slice(0, 800) }); out({ event: 'summary', passed: 0, failed: 0 }); return; }
  await api.run();
  await new Promise((r) => setImmediate(r));   // let the file's own 0-ms timers fire while it is current
  out({ event: 'summary', passed: 0, failed: 0 });
}
if (process.argv[2] === '--batch') {
  const { Worker } = await import('node:worker_threads');
  const files = (process.env.MATEST_FILES || '').split('\n').filter(Boolean);
  let current = '';
  process.on('uncaughtException', (e) => out({ event: 'suite_error', status: 'errored', message: 'uncaught in ' + current + ': ' + String((e && e.message) || e).slice(0, 400) }));
  process.on('unhandledRejection', (e) => out({ event: 'suite_error', status: 'errored', message: 'unhandled rejection in ' + current + ': ' + String((e && e.message) || e).slice(0, 400) }));
  for (const f of files) {
    current = f;
    out({ event: 'file_begin', name: f });
    const t0 = Date.now();
    let src = '';
    try { src = readFileSync(resolve(f), 'utf8'); } catch (e) { src = ''; }
    if (ESM.test(src)) {
      let buf = '';
      await new Promise((res) => {
        const w = new Worker(new URL(import.meta.url), { argv: [f], stdout: true, stderr: true });
        w.stdout.on('data', (d) => { buf += d; });
        w.stderr.on('data', (d) => { process.stderr.write(d); });
        w.on('error', (e) => { out({ event: 'suite_error', status: 'errored', message: 'worker failed: ' + String((e && e.stack) || e).slice(0, 800) }); });
        w.on('exit', () => res());
      });
      if (buf) writeSync(1, buf.endsWith('\n') ? buf : buf + '\n');
    } else {
      await runFileInContext(resolve(f));
    }
    out({ event: 'file_end', name: f, ms: Date.now() - t0 });
  }
  process.exit(0);
}
await runFileHere(file);
process.exit(0);
