// matest-js — JS adapter runtime (PROTOCOL Part B).
//   node matest-js.mjs <test file>        one file
//   node matest-js.mjs --batch            every file in $MATEST_FILES, one process (warm)
//   node matest-js.mjs --jest-config      print the project's jest config + test files as JSON
// Jest-compatible: describe/test/it (+skip/only/todo/each/concurrent/failing), hooks, done
// callbacks, expect (full matcher set, asymmetric matchers, extend, assertions), jest.fn/spyOn,
// jest.mock/doMock/unmock/requireActual/resetModules/isolateModules with factories, __mocks__
// and automocks, modern fake timers, jest config (roots, testMatch, setupFiles,
// moduleNameMapper, clear/reset/restoreMocks, ...). Each CommonJS test file runs in a fresh vm
// context with its own module registry (jest's model); compiled scripts are cached per process.
import { writeSync, readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve, dirname, join, basename, extname, relative, sep } from 'node:path';
import { inspect, isDeepStrictEqual } from 'node:util';
import vm from 'node:vm';
import Module, { createRequire } from 'node:module';
import { Console } from 'node:console';
import { createHash } from 'node:crypto';

const out = (o) => writeSync(1, '\n@@matest ' + JSON.stringify(o) + '\n');
const realRequire = createRequire(import.meta.url);
const REAL = { setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate, queueMicrotask, Date };
const show = (v) => (typeof v === 'string' ? JSON.stringify(v) : isAsym(v) ? v.toString() : inspect(v, { depth: 4, breakLength: Infinity }));
const tag = (v) => Object.prototype.toString.call(v);
const ASYM = Symbol.for('jest.asymmetricMatcher');
const isAsym = (v) => !!v && (typeof v === 'object' || typeof v === 'function') && v.$$typeof === ASYM && typeof v.asymmetricMatch === 'function';
class Fail extends Error { constructor(msg, expected, actual) { super(msg); this.expected = expected; this.actual = actual; } }

// ================================ jest config ================================================
const DEFAULT_MATCH = ['**/__tests__/**/*.[jt]s?(x)', '**/?(*.)+(spec|test).[jt]s?(x)'];
async function loadJestConfig(root) {
  let raw = null, from = '';
  const named = process.env.MATEST_JEST_CONFIG && process.env.MATEST_JEST_CONFIG !== 'package.json' ? [process.env.MATEST_JEST_CONFIG] : [];
  for (const n of [...named, 'jest.config.js', 'jest.config.cjs', 'jest.config.mjs', 'jest.config.json']) {
    const p = resolve(root, n);
    if (!existsSync(p)) { if (named.includes(n)) throw new Error('jest config not found: ' + n); continue; }
    from = p;
    if (p.endsWith('.json')) raw = JSON.parse(readFileSync(p, 'utf8'));
    else { const m = await import(pathToFileURL(p).href); raw = m.default !== undefined ? m.default : m; }
    break;
  }
  if (!raw && existsSync(join(root, 'package.json'))) {
    const pk = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    if (pk.jest) { raw = pk.jest; from = join(root, 'package.json'); }
  }
  if (!raw) return null;
  if (typeof raw === 'function') raw = await raw();
  const rootDir = raw.rootDir ? resolve(root, raw.rootDir) : root;
  const rd = (s) => String(s).replace(/<rootDir>/g, rootDir);
  const abs = (s) => resolve(rootDir, rd(s));
  const c = {
    from, rootDir,
    roots: (raw.roots || ['<rootDir>']).map(abs),
    testMatch: raw.testRegex ? [] : (raw.testMatch || DEFAULT_MATCH).map(rd),
    testRegex: [].concat(raw.testRegex || []),
    testPathIgnorePatterns: (raw.testPathIgnorePatterns || ['/node_modules/']).map(rd),
    setupFiles: (raw.setupFiles || []).map(abs),
    setupFilesAfterEnv: (raw.setupFilesAfterEnv || []).map(abs),
    moduleNameMapper: Object.entries(raw.moduleNameMapper || {}).map(([k, v]) => [k, [].concat(v).map(rd)]),
    moduleDirectories: raw.moduleDirectories || ['node_modules'],
    modulePaths: (raw.modulePaths || []).map(abs),
    clearMocks: !!raw.clearMocks, resetMocks: !!raw.resetMocks, restoreMocks: !!raw.restoreMocks,
    resetModules: !!raw.resetModules, automock: !!raw.automock,
    testTimeout: raw.testTimeout || 5000,
    maxWorkers: raw.maxWorkers, testEnvironment: raw.testEnvironment || 'node',
    fakeTimers: raw.fakeTimers || (raw.timers === 'fake' || raw.timers === 'modern' ? { enableGlobally: true } : {}),
    hoist: !(raw.transform && typeof raw.transform === 'object' && !Object.values(raw.transform).some((t) => /babel-jest/.test([].concat(t)[0]))),
    projects: raw.projects || null, preset: raw.preset || null, globals: raw.globals || {},
    unsupported: ['projects', 'preset', 'globalSetup', 'globalTeardown', 'snapshotSerializers', 'testRunner'].filter((k) => raw[k] && raw[k].length !== 0),
  };
  if (c.testEnvironment !== 'node' && !/jest-environment-node/.test(c.testEnvironment)) c.unsupported.push('testEnvironment=' + c.testEnvironment);
  return c;
}
// micromatch-style glob (with extglobs ?() +() *() @() !() and braces) -> RegExp
function globRe(g) {
  let i = 0;
  function seq(stop) {
    let s = '';
    while (i < g.length) {
      const ch = g[i];
      if (stop && stop.includes(ch)) return s;
      if ('?+*@!'.includes(ch) && g[i + 1] === '(') {
        i += 2; const alts = [seq(')|')];
        while (g[i] === '|') { i++; alts.push(seq(')|')); }
        i++;
        const grp = '(?:' + alts.join('|') + ')';
        s += ch === '?' ? grp + '?' : ch === '+' ? grp + '+' : ch === '*' ? grp + '*' : ch === '@' ? grp : '(?!' + grp + ')[^/]*';
        continue;
      }
      if (ch === '*' && g[i + 1] === '*') { i += 2; if (g[i] === '/') { i++; s += '(?:.*/)?'; } else s += '.*'; continue; }
      if (ch === '*') { i++; s += '[^/]*'; continue; }
      if (ch === '?') { i++; s += '[^/]'; continue; }
      if (ch === '[') { const j = g.indexOf(']', i); s += g.slice(i, j + 1).replace(/^\[!/, '[^'); i = j + 1; continue; }
      if (ch === '{') { i++; const alts = [seq('},')]; while (g[i] === ',') { i++; alts.push(seq('},')); } i++; s += '(?:' + alts.join('|') + ')'; continue; }
      i++; s += /[.^$()|\\/+]/.test(ch) ? '\\' + ch : ch;
    }
    return s;
  }
  const body = seq('');
  return new RegExp((g.startsWith('/') ? '^' : '(?:^|/)') + body + '$');
}
function discover(c) {
  const match = c.testMatch.map(globRe), rx = c.testRegex.map((r) => new RegExp(r)), ign = c.testPathIgnorePatterns.map((r) => new RegExp(r));
  const found = new Set();
  const walk = (d) => {
    let ents; try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '.git') walk(p); continue; }
      if (!e.isFile() && !e.isSymbolicLink()) continue;
      if (!(match.some((r) => r.test(p)) || rx.some((r) => r.test(p)))) continue;
      if (ign.some((r) => r.test(p))) continue;
      found.add(p);
    }
  };
  for (const r of c.roots) walk(r);
  return [...found].sort().map((p) => relative(process.cwd(), p));
}

// ================================ fake timers ================================================
function makeClock(ctxDate) {
  const RD = ctxDate;
  const ck = { now: RD.now(), timers: new Map(), seq: 0, ticks: [], limit: 100000, installed: false };
  const handle = (id) => ({ id, ref() { return this; }, unref() { return this; }, hasRef() { return true; }, refresh() { const t = ck.timers.get(id); if (t) t.at = ck.now + t.ms; return this; }, [Symbol.toPrimitive]() { return id; } });
  const add = (type, cb, ms, args, interval) => { const id = ++ck.seq; ms = Math.max(0, Number(ms) || 0); ck.timers.set(id, { id, type, cb, args, ms, at: ck.now + ms, interval, order: id }); return handle(id); };
  const clr = (h) => { if (h == null) return; ck.timers.delete(typeof h === 'object' ? h.id : Number(h)); };
  ck.api = {
    setTimeout: (cb, ms, ...a) => add('timeout', cb, ms, a, false),
    setInterval: (cb, ms, ...a) => add('interval', cb, ms, a, true),
    setImmediate: (cb, ...a) => add('immediate', cb, 0, a, false),
    clearTimeout: clr, clearInterval: clr, clearImmediate: clr,
    nextTick: (cb, ...a) => { ck.ticks.push(() => cb(...a)); },
    queueMicrotask: (cb) => { ck.ticks.push(cb); },
  };
  function FakeDate(...a) { if (!new.target) return new RD(ck.now).toString(); return a.length ? new RD(...a) : new RD(ck.now); }
  FakeDate.prototype = RD.prototype; FakeDate.now = () => ck.now; FakeDate.parse = RD.parse; FakeDate.UTC = RD.UTC;
  Object.defineProperty(FakeDate, 'name', { value: 'Date' });
  ck.Date = FakeDate;
  const next = (upTo) => { let best = null; for (const t of ck.timers.values()) if (t.at <= upTo && (!best || t.at < best.at || (t.at === best.at && t.order < best.order))) best = t; return best; };
  const fire = (t) => {
    ck.now = Math.max(ck.now, t.at);
    if (t.interval) { t.at = ck.now + (t.ms || 1); t.order = ++ck.seq; } else ck.timers.delete(t.id);
    typeof t.cb === 'function' ? t.cb(...t.args) : vm.runInThisContext(String(t.cb));
  };
  ck.runTicks = () => { let n = 0; while (ck.ticks.length) { if (++n > ck.limit) throw new Error('Ran ' + ck.limit + ' ticks, assuming an infinite loop'); ck.ticks.shift()(); } };
  ck.advance = (ms) => { const end = ck.now + Math.max(0, ms); let n = 0, t; while ((t = next(end))) { if (++n > ck.limit) throw new Error('Aborting after running ' + ck.limit + ' timers'); fire(t); } ck.now = end; };
  const yieldReal = () => new Promise((r) => REAL.setImmediate(r));
  ck.advanceAsync = async (ms) => { const end = ck.now + Math.max(0, ms); let n = 0, t; await yieldReal(); while ((t = next(end))) { if (++n > ck.limit) throw new Error('Aborting after running ' + ck.limit + ' timers'); fire(t); await yieldReal(); } ck.now = end; };
  ck.runAll = () => { let n = 0, t; ck.runTicks(); while ((t = next(Infinity))) { if (++n > ck.limit) throw new Error('Aborting after running ' + ck.limit + ' timers, assuming an infinite loop!'); fire(t); ck.runTicks(); } };
  ck.runAllAsync = async () => { let n = 0, t; await yieldReal(); while ((t = next(Infinity))) { if (++n > ck.limit) throw new Error('Aborting after running ' + ck.limit + ' timers, assuming an infinite loop!'); fire(t); await yieldReal(); } };
  ck.runPending = () => { const ids = new Set(ck.timers.keys()); const end = Math.max(ck.now, ...[...ck.timers.values()].map((t) => t.at)); let t; while ((t = next(end)) && ids.has(t.id)) { ids.delete(t.id); fire(t); } };
  ck.runPendingAsync = async () => { const ids = new Set(ck.timers.keys()); const end = Math.max(ck.now, ...[...ck.timers.values()].map((t) => t.at)); let t; await yieldReal(); while ((t = next(end)) && ids.has(t.id)) { ids.delete(t.id); fire(t); await yieldReal(); } };
  ck.toNext = (steps = 1) => { for (let i = 0; i < steps; i++) { const t = next(Infinity); if (!t) break; ck.advance(t.at - ck.now); } };
  return ck;
}

// ================================ per-file jest API ==========================================
function makeApi(file, cfg, ctxGlobal) {
  const P = ctxGlobal.Promise;
  const st = { timeout: cfg ? cfg.testTimeout : 5000, assertions: 0, expectN: null, hasAssertions: false, matchers: {}, mocks: new Set(), spies: new Set(), order: 0, clock: null, fakeOn: false, snapshots: false };
  // ---- tree ----------------------------------------------------------------------------------
  const mkSuite = (name, mode) => ({ name, mode, kids: [], before: [], after: [], beforeEach: [], afterEach: [] });
  const root = mkSuite('', 'run');
  let cur = root, anyOnly = false;
  const mk = (name, fn, mode, timeout, extra) => { if (mode === 'only') anyOnly = true; cur.kids.push({ test: true, name: fmtName(name), fn, mode, timeout, ...(extra || {}) }); };
  const fmtName = (n) => (typeof n === 'function' ? n.name : String(n));
  function fmtTitle(title, a, i) {
    let k = 0;
    let s = String(title).replace(/%([sdifjopP#%])/g, (m, c) => {
      if (c === '%') return '%';
      if (c === '#') return String(i);
      const v = a[k++];
      if (c === 'd' || c === 'i') return String(c === 'i' ? Math.trunc(Number(v)) : Number(v));
      if (c === 'f') return String(Number(v));
      if (c === 'j') return JSON.stringify(v);
      if (c === 's') return typeof v === 'string' ? v : inspect(v, { depth: 2 });
      return inspect(v, { depth: 2, breakLength: Infinity });
    });
    if (a.length === 1 && a[0] && typeof a[0] === 'object' && !Array.isArray(a[0])) {
      s = s.replace(/\$([A-Za-z_][\w.]*)/g, (m, p) => { let v = a[0]; for (const part of p.split('.')) v = v == null ? undefined : v[part]; return typeof v === 'string' ? v : inspect(v, { depth: 2 }); });
    }
    s = s.replace(/\$#/g, String(i));
    return s;
  }
  function eachRows(args) {
    const t = args[0];
    if (Array.isArray(t) && t.raw) {   // tagged template table
      const heads = t[0].split('|').map((h) => h.trim()).filter(Boolean);
      const vals = args.slice(1), rows = [];
      for (let i = 0; i < vals.length; i += heads.length) { const o = {}; heads.forEach((h, j) => { o[h] = vals[i + j]; }); rows.push([o]); }
      return rows;
    }
    return t.map((r) => (Array.isArray(r) ? r : [r]));
  }
  const each = (reg) => (...table) => (title, fn, timeout) => eachRows(table).forEach((a, i) => reg(fmtTitle(title, a, i), (...extra) => fn(...a, ...extra), timeout, fn.length > a.length));
  const testReg = (mode) => (name, fn, timeout, wantsDone) => mk(name, fn, fn ? mode : 'todo', timeout, { done: wantsDone === undefined ? !!fn && fn.length > 0 : wantsDone });
  function test(name, fn, timeout) { testReg('run')(name, fn, timeout); }
  test.skip = (n, f, t) => testReg('skip')(n, f, t);
  test.only = (n, f, t) => testReg('only')(n, f, t);
  test.todo = (n) => mk(n, null, 'todo');
  test.failing = (n, f, t) => mk(n, f, 'run', t, { failing: true, done: false });
  test.each = each(testReg('run')); test.skip.each = each(testReg('skip')); test.only.each = each(testReg('only'));
  test.concurrent = (n, f, t) => test(n, f, t);
  test.concurrent.each = test.each; test.concurrent.only = test.only; test.concurrent.skip = test.skip; test.concurrent.only.each = test.only.each; test.concurrent.skip.each = test.skip.each;
  test.failing.each = each((n, f, t) => mk(n, f, 'run', t, { failing: true }));
  const xtest = test.skip, fit = test.only;
  function descReg(mode) {
    return (name, fn) => {
      const s = mkSuite(fmtName(name), mode);
      if (mode === 'only') anyOnly = true;
      cur.kids.push(s);
      const prev = cur; cur = s;
      try { if (fn) fn(); } catch (e) { s.error = e; } finally { cur = prev; }
    };
  }
  const describe = descReg('run'); describe.skip = descReg('skip'); describe.only = descReg('only');
  describe.each = each((n, f) => describe(n, f)); describe.skip.each = each((n, f) => describe.skip(n, f)); describe.only.each = each((n, f) => describe.only(n, f));
  const hook = (k) => (f, timeout) => { cur[k].push({ fn: f, timeout }); };
  const G = {
    describe, xdescribe: describe.skip, fdescribe: describe.only, test, it: test, xit: xtest, xtest, fit,
    beforeAll: hook('before'), afterAll: hook('after'), beforeEach: hook('beforeEach'), afterEach: hook('afterEach'),
  };

  // ---- equality --------------------------------------------------------------------------------
  const isPlainKeyable = (v) => v && typeof v === 'object';
  function ownKeys(o, strict) { return [...Object.keys(o), ...Object.getOwnPropertySymbols(o).filter((s) => Object.prototype.propertyIsEnumerable.call(o, s))].filter((k) => strict || o[k] !== undefined); }
  function equals(a, b, strict, sa = [], sb = []) {
    if (isAsym(a)) return !!a.asymmetricMatch(b);
    if (isAsym(b)) return !!b.asymmetricMatch(a);
    if (Object.is(a, b)) return true;
    if (!isPlainKeyable(a) || !isPlainKeyable(b)) {
      if (typeof a === 'function' || typeof b === 'function') return false;
      return false;
    }
    const ta = tag(a);
    if (ta !== tag(b)) return false;
    switch (ta) {
      case '[object Date]': return Object.is(+a, +b);
      case '[object RegExp]': return a.source === b.source && a.flags === b.flags;
      case '[object Number]': case '[object String]': case '[object Boolean]': return Object.is(a.valueOf(), b.valueOf());
      case '[object Error]': if (a.message !== b.message) return false; if (strict && a.name !== b.name) return false; break;
    }
    if (strict && Object.getPrototypeOf(a) !== Object.getPrototypeOf(b) && !(a.constructor && b.constructor && a.constructor.name === b.constructor.name && a.constructor.name === 'Object')) return false;
    const i = sa.indexOf(a); if (i >= 0) return sb[i] === b;
    sa.push(a); sb.push(b);
    try {
      if (ta === '[object Map]') {
        if (a.size !== b.size) return false;
        for (const [k, v] of a) { if (b.has(k)) { if (!equals(v, b.get(k), strict, sa, sb)) return false; } else { let ok = false; for (const [k2, v2] of b) if (equals(k, k2, strict, sa, sb) && equals(v, v2, strict, sa, sb)) { ok = true; break; } if (!ok) return false; } }
        return true;
      }
      if (ta === '[object Set]') {
        if (a.size !== b.size) return false;
        for (const v of a) if (!b.has(v) && ![...b].some((w) => equals(v, w, strict, sa, sb))) return false;
        return true;
      }
      if (ArrayBuffer.isView(a) || ta === '[object ArrayBuffer]') {
        const x = ArrayBuffer.isView(a) ? a : new Uint8Array(a), y = ArrayBuffer.isView(b) ? b : new Uint8Array(b);
        if (x.length !== y.length) return false; for (let j = 0; j < x.length; j++) if (!Object.is(x[j], y[j])) return false; return true;
      }
      if (Array.isArray(a)) {
        if (a.length !== b.length) return false;
        for (let j = 0; j < a.length; j++) { if (strict && ((j in a) !== (j in b))) return false; if (!equals(a[j], b[j], strict, sa, sb)) return false; }
        const ka = Object.keys(a).filter((k) => !/^\d+$/.test(k)), kb = Object.keys(b).filter((k) => !/^\d+$/.test(k));
        return ka.length === kb.length ? ka.every((k) => equals(a[k], b[k], strict, sa, sb)) : false;
      }
      const ka = ownKeys(a, strict), kb = ownKeys(b, strict);
      if (ka.length !== kb.length) return false;
      for (const k of ka) { if (!Object.prototype.hasOwnProperty.call(b, k) && !(b[k] === undefined && !strict && a[k] === undefined)) return false; if (!equals(a[k], b[k], strict, sa, sb)) return false; }
      return true;
    } finally { sa.pop(); sb.pop(); }
  }
  function isA(C, v) {
    if (v == null) return false;
    if (C === String) return typeof v === 'string' || v instanceof String;
    if (C === Number) return typeof v === 'number' || v instanceof Number;
    if (C === Boolean) return typeof v === 'boolean' || v instanceof Boolean;
    if (C === Function) return typeof v === 'function';
    if (C === Object) return typeof v === 'object';
    if (C === BigInt || (C && C.name === 'BigInt')) return typeof v === 'bigint';
    if (C === Symbol || (C && C.name === 'Symbol')) return typeof v === 'symbol';
    if (typeof C === 'function' && Object(v) instanceof C) return true;
    if (C && C.name === 'String') return typeof v === 'string';
    if (C && C.name === 'Number') return typeof v === 'number';
    if (C && C.name === 'Boolean') return typeof v === 'boolean';
    if (C && C.name === 'Function') return typeof v === 'function';
    if (C && C.name === 'Object') return typeof v === 'object';
    if (C && C.name === 'Array') return Array.isArray(v);
    // cross-realm: compare constructor names along the prototype chain
    for (let p = Object.getPrototypeOf(Object(v)); p; p = Object.getPrototypeOf(p)) if (p.constructor && C && p.constructor.name === C.name && C.name) return true;
    return false;
  }
  const hasProp = (o, k) => o != null && (typeof o === 'object' || typeof o === 'function' ? k in o : k in Object(o));
  function subset(obj, sub, sa = []) {
    if (isAsym(sub)) return !!sub.asymmetricMatch(obj);
    if (Array.isArray(sub)) return Array.isArray(obj) && obj.length === sub.length && sub.every((s, i) => subset(obj[i], s, sa));
    if (sub && typeof sub === 'object' && tag(sub) === '[object Object]' || (sub && typeof sub === 'object' && tag(sub) === '[object Error]' && false)) {
      if (obj == null || (typeof obj !== 'object' && typeof obj !== 'function')) return false;
      if (sa.includes(sub)) return true;
      sa.push(sub);
      try { return ownKeys(sub, true).every((k) => hasProp(obj, k) && subset(obj[k], sub[k], sa)); } finally { sa.pop(); }
    }
    return equals(obj, sub, false);
  }
  // ---- asymmetric matchers -----------------------------------------------------------------------
  const asym = (name, sample, match, inverse) => ({ $$typeof: ASYM, sample, inverse: !!inverse, asymmetricMatch: (o) => { const r = match(o); return inverse ? !r : r; }, toString: () => (inverse ? 'Not' : '') + name + (sample === undefined ? '' : '<' + (typeof sample === 'function' ? sample.name : show(sample)) + '>'), toAsymmetricMatcher() { return this.toString(); }, getExpectedType() { return 'any'; } });
  const asymFactories = (inv) => ({
    anything: () => asym('Anything', undefined, (o) => o != null, inv),
    any: (C) => { if (C === undefined) throw new TypeError('any() expects to be passed a constructor function. Please pass one or use anything() to match any object.'); return asym('Any', C, (o) => isA(C, o), inv); },
    objectContaining: (s) => asym('ObjectContaining', s, (o) => o != null && typeof o === 'object' && ownKeys(s, true).every((k) => hasProp(o, k) && equals(o[k], s[k], false)), inv),
    arrayContaining: (s) => asym('ArrayContaining', s, (o) => Array.isArray(o) && s.every((x) => o.some((y) => equals(y, x, false))), inv),
    stringContaining: (s) => asym('StringContaining', s, (o) => typeof o === 'string' && o.includes(s), inv),
    stringMatching: (s) => asym('StringMatching', s, (o) => typeof o === 'string' && (typeof s === 'string' ? new RegExp(s) : s).test(o), inv),
    closeTo: (n, d = 2) => asym('CloseTo', n, (o) => typeof o === 'number' && Math.abs(o - n) < Math.pow(10, -d) / 2, inv),
  });

  // ---- matchers --------------------------------------------------------------------------------
  const isMock = (f) => typeof f === 'function' && f._isMockFunction === true;
  const needMock = (f, n) => { if (!isMock(f)) throw new Fail(`${n}: received value must be a mock or spy function, got ${show(f)}`, 'mock function', show(f)); };
  const errMsg = (t) => (t && typeof t === 'object' && 'message' in t ? t.message : String(t));
  function matchThrow(thrown, e) {
    if (e === undefined) return true;
    if (typeof e === 'string') return String(errMsg(thrown)).includes(e);
    if (tag(e) === '[object RegExp]') return e.test(String(errMsg(thrown)));
    if (isAsym(e)) return e.asymmetricMatch(thrown);
    if (typeof e === 'function') return isA(e, thrown);
    if (e && typeof e === 'object') return errMsg(thrown) === e.message;
    return false;
  }
  function makeMatchers(actual, neg, fromPromise) {
    const chk = (pass, msg, exp, act) => { st.assertions++; if (!!pass === neg) throw new Fail((neg ? 'not: ' : '') + msg, typeof exp === 'string' ? exp : show(exp), show(act === undefined ? actual : act)); };
    const calls = () => actual.mock.calls;
    const rets = () => actual.mock.results.filter((r) => r.type === 'return');
    const nthCall = (n) => (n) => calls()[n - 1];
    const m = {
      toBe: (e) => chk(Object.is(actual, e), `expected ${show(actual)} to be ${show(e)}${!Object.is(actual, e) && equals(actual, e, true) ? ' (equal structure, different reference: use toEqual)' : ''}`, e),
      toEqual: (e) => chk(equals(actual, e, false), `expected ${show(actual)} to equal ${show(e)}`, e),
      toStrictEqual: (e) => chk(equals(actual, e, true), `expected ${show(actual)} to strictly equal ${show(e)}`, e),
      toBeTruthy: () => chk(!!actual, `expected ${show(actual)} to be truthy`, 'truthy'),
      toBeFalsy: () => chk(!actual, `expected ${show(actual)} to be falsy`, 'falsy'),
      toBeNull: () => chk(actual === null, `expected ${show(actual)} to be null`, null),
      toBeUndefined: () => chk(actual === undefined, `expected ${show(actual)} to be undefined`, 'undefined'),
      toBeDefined: () => chk(actual !== undefined, `expected value to be defined`, 'defined'),
      toBeNaN: () => chk(Number.isNaN(actual), `expected ${show(actual)} to be NaN`, 'NaN'),
      toBeGreaterThan: (e) => chk(actual > e, `expected ${show(actual)} > ${show(e)}`, '> ' + show(e)),
      toBeGreaterThanOrEqual: (e) => chk(actual >= e, `expected ${show(actual)} >= ${show(e)}`, '>= ' + show(e)),
      toBeLessThan: (e) => chk(actual < e, `expected ${show(actual)} < ${show(e)}`, '< ' + show(e)),
      toBeLessThanOrEqual: (e) => chk(actual <= e, `expected ${show(actual)} <= ${show(e)}`, '<= ' + show(e)),
      toBeCloseTo: (e, d = 2) => chk((actual === Infinity && e === Infinity) || (actual === -Infinity && e === -Infinity) || Math.abs(actual - e) < Math.pow(10, -d) / 2, `expected ${show(actual)} to be close to ${show(e)} (${d} digits)`, e),
      toContain: (e) => chk(actual != null && (typeof actual === 'string' ? actual.includes(String(e)) : [...actual].some((x) => Object.is(x, e) || x === e)), `expected ${show(actual)} to contain ${show(e)}`, e),
      toContainEqual: (e) => chk(actual != null && [...actual].some((x) => equals(x, e, false)), `expected ${show(actual)} to contain equal ${show(e)}`, e),
      toHaveLength: (n) => chk(actual != null && actual.length === n, `expected length ${show(actual == null ? actual : actual.length)} to be ${n}`, n, actual == null ? actual : actual.length),
      toHaveProperty: (p, ...v) => {
        const parts = Array.isArray(p) ? p : String(p).split(/\.|\[(\d+)\]/).filter((x) => x !== undefined && x !== '');
        let o = actual, ok = actual != null;
        for (const k of parts) { if (o != null && hasProp(o, k)) o = o[k]; else { ok = false; break; } }
        chk(ok && (v.length === 0 || equals(o, v[0], false)), `expected ${show(actual)} to have property ${show(p)}${v.length ? ' = ' + show(v[0]) : ''}${ok && v.length ? ', got ' + show(o) : ''}`, v.length ? v[0] : p, ok ? o : undefined);
      },
      toMatch: (r) => chk(typeof actual === 'string' && (typeof r === 'string' ? actual.includes(r) : r.test(actual)), `expected ${show(actual)} to match ${show(r)}`, r),
      toMatchObject: (e) => chk(subset(actual, e), `expected ${show(actual)} to match object ${show(e)}`, e),
      toBeInstanceOf: (c) => chk(actual != null && isA(c, actual), `expected ${show(actual)} to be an instance of ${c && c.name}`, c && c.name),
      toThrow: (e) => {
        let thrown, did = false;
        if (fromPromise) { did = tag(actual) === '[object Error]' || isA(Error, actual); thrown = actual; }   // jest: only an Error counts as thrown
        else { if (typeof actual !== 'function') throw new Fail('toThrow: received value must be a function', 'function', show(actual)); try { actual(); } catch (x) { did = true; thrown = x; } }
        const ok = did && matchThrow(thrown, e);
        chk(ok, did ? `thrown ${show(errMsg(thrown))} ${neg ? 'matched' : 'did not match'} ${show(e)}` : 'expected function to throw', e === undefined ? 'a throw' : e, did ? errMsg(thrown) : 'no throw');
      },
      toHaveBeenCalled: () => { needMock(actual, 'toHaveBeenCalled'); chk(calls().length > 0, `expected mock to have been called${neg ? ', it was called ' + calls().length + ' times with ' + show(calls()) : ''}`, 'called', calls().length + ' calls'); },
      toHaveBeenCalledTimes: (n) => { needMock(actual, 'toHaveBeenCalledTimes'); chk(calls().length === n, `expected ${n} calls, got ${calls().length}`, n, calls().length); },
      toHaveBeenCalledWith: (...a) => { needMock(actual, 'toHaveBeenCalledWith'); chk(calls().some((c) => equals(c, a, false)), `expected a call with ${show(a)}; calls: ${show(calls())}`, a, calls()); },
      toHaveBeenLastCalledWith: (...a) => { needMock(actual, 'toHaveBeenLastCalledWith'); const c = calls(); chk(c.length > 0 && equals(c[c.length - 1], a, false), `expected last call with ${show(a)}; got ${show(c[c.length - 1])}`, a, c[c.length - 1]); },
      toHaveBeenNthCalledWith: (n, ...a) => { needMock(actual, 'toHaveBeenNthCalledWith'); const c = calls()[n - 1]; chk(c !== undefined && equals(c, a, false), `expected call #${n} with ${show(a)}; got ${show(c)}`, a, c); },
      toHaveReturned: () => { needMock(actual, 'toHaveReturned'); chk(rets().length > 0, 'expected mock to have returned', 'returned', actual.mock.results); },
      toHaveReturnedTimes: (n) => { needMock(actual, 'toHaveReturnedTimes'); chk(rets().length === n, `expected ${n} returns, got ${rets().length}`, n, rets().length); },
      toHaveReturnedWith: (v) => { needMock(actual, 'toHaveReturnedWith'); chk(rets().some((r) => equals(r.value, v, false)), `expected a return of ${show(v)}`, v, rets().map((r) => r.value)); },
      toHaveLastReturnedWith: (v) => { needMock(actual, 'toHaveLastReturnedWith'); const r = actual.mock.results[actual.mock.results.length - 1]; chk(r && r.type === 'return' && equals(r.value, v, false), `expected last return ${show(v)}`, v, r && r.value); },
      toHaveNthReturnedWith: (n, v) => { needMock(actual, 'toHaveNthReturnedWith'); const r = actual.mock.results[n - 1]; chk(r && r.type === 'return' && equals(r.value, v, false), `expected return #${n} ${show(v)}`, v, r && r.value); },
      toMatchSnapshot: () => { throw new Fail('matest: snapshots are not supported yet (toMatchSnapshot)', 'snapshot support', 'none'); },
      toMatchInlineSnapshot: () => { throw new Fail('matest: snapshots are not supported yet (toMatchInlineSnapshot)', 'snapshot support', 'none'); },
      toThrowErrorMatchingSnapshot: () => { throw new Fail('matest: snapshots are not supported yet', 'snapshot support', 'none'); },
      toThrowErrorMatchingInlineSnapshot: () => { throw new Fail('matest: snapshots are not supported yet', 'snapshot support', 'none'); },
    };
    Object.assign(m, { toBeCalled: m.toHaveBeenCalled, toBeCalledTimes: m.toHaveBeenCalledTimes, toBeCalledWith: m.toHaveBeenCalledWith, lastCalledWith: m.toHaveBeenLastCalledWith, nthCalledWith: m.toHaveBeenNthCalledWith, toReturn: m.toHaveReturned, toReturnTimes: m.toHaveReturnedTimes, toReturnWith: m.toHaveReturnedWith, lastReturnedWith: m.toHaveLastReturnedWith, nthReturnedWith: m.toHaveNthReturnedWith, toThrowError: m.toThrow });
    for (const [name, fn] of Object.entries(st.matchers)) {
      m[name] = (...a) => {
        st.assertions++;
        const r = fn.call(matcherCtx(neg, fromPromise), actual, ...a);
        const done = (res) => { if (!res || typeof res !== 'object') throw new Fail(`custom matcher ${name} must return {pass, message}`, '{pass,message}', show(res)); if (!!res.pass === neg) { const msg = typeof res.message === 'function' ? res.message() : String(res.message || name); throw new Fail(msg, '', ''); } };
        if (r && typeof r.then === 'function') return r.then(done);
        done(r);
      };
    }
    return m;
  }
  function matcherCtx(isNot, fromPromise) {
    return { isNot, promise: fromPromise ? 'rejects' : '', equals: (a, b) => equals(a, b, false), expand: false,
      utils: { printReceived: show, printExpected: show, stringify: show, matcherHint: (n) => n, diff: (a, b) => `- ${show(a)}\n+ ${show(b)}`, iterableEquality: () => undefined, subsetEquality: (a, b) => subset(a, b), EXPECTED_COLOR: (s) => s, RECEIVED_COLOR: (s) => s, BOLD_WEIGHT: (s) => s, DIM_COLOR: (s) => s, printWithType: (n, v) => show(v), ensureNoExpected: () => {}, ensureNumbers: () => {} } };
  }
  function expect(actual, ...rest) {
    if (rest.length) throw new Error('Expect takes at most one argument.');
    const api = makeMatchers(actual, false);
    api.not = makeMatchers(actual, true);
    const wrap = (rejects) => {
      const build = (neg) => new Proxy({}, { get: (_, k) => {
        if (k === 'not') return build(true);
        if (k === 'then') return undefined;
        return async (...a) => {
          const p = typeof actual === 'function' ? actual() : actual;
          if (!p || typeof p.then !== 'function') throw new Fail(`expected a promise for .${rejects ? 'rejects' : 'resolves'}, got ${show(p)}`, 'promise', show(p));
          let v, rejected = false;
          try { v = await p; } catch (x) { rejected = true; v = x; }
          if (rejects && !rejected) throw new Fail('expected promise to reject, it resolved with ' + show(v), 'rejection', show(v));
          if (!rejects && rejected) throw new Fail('expected promise to resolve, it rejected with ' + show(errMsg(v)), 'resolution', show(errMsg(v)));
          return makeMatchers(v, neg, true)[k](...a);
        };
      } });
      return build(false);
    };
    api.resolves = wrap(false);
    api.rejects = wrap(true);
    return api;
  }
  Object.assign(expect, asymFactories(false));
  expect.not = asymFactories(true);
  expect.assertions = (n) => { st.expectN = n; };
  expect.hasAssertions = () => { st.hasAssertions = true; };
  expect.extend = (ms) => { Object.assign(st.matchers, ms); for (const [name, fn] of Object.entries(ms)) { const mkAsym = (inv) => (...a) => asym(name, a, (o) => { const r = fn.call(matcherCtx(false), o, ...a); return !!(r && r.pass); }, inv); expect[name] = mkAsym(false); expect.not[name] = mkAsym(true); } };
  expect.getState = () => ({ assertionCalls: st.assertions, currentTestName: st.currentTestName, testPath: file, expectedAssertionsNumber: st.expectN });
  expect.setState = () => {};
  expect.addSnapshotSerializer = () => {};
  G.expect = expect;

  // ---- mock functions ---------------------------------------------------------------------------
  const freshState = () => { const s = { calls: [], contexts: [], instances: [], invocationCallOrder: [], results: [] }; Object.defineProperty(s, 'lastCall', { get() { return s.calls[s.calls.length - 1]; }, enumerable: false }); return s; };
  let globalOrder = 0;
  function fn(implementation) {
    let state = freshState();
    let conf = { impl: undefined, once: [], name: 'jest.fn()' };
    const f = function (...args) {
      state.calls.push(args); state.contexts.push(this); state.instances.push(this); state.invocationCallOrder.push(++globalOrder);
      const res = { type: 'incomplete', value: undefined }; state.results.push(res);
      const impl = conf.once.length ? conf.once.shift() : conf.impl;
      try {
        let r;
        if (impl) r = new.target && /^class[\s{]/.test(Function.prototype.toString.call(impl)) ? Reflect.construct(impl, args, new.target) : impl.apply(this, args);
        res.type = 'return'; res.value = r; return r;
      } catch (e) { res.type = 'throw'; res.value = e; throw e; }
    };
    Object.defineProperty(f, 'mock', { get: () => state, set: (v) => { state = v; }, enumerable: true, configurable: false });
    f._isMockFunction = true;
    f.getMockImplementation = () => conf.impl;
    f.mockClear = () => { state = freshState(); return f; };
    f.mockReset = () => { f.mockClear(); conf = { impl: undefined, once: [], name: 'jest.fn()' }; return f; };
    f.mockRestore = () => { f.mockReset(); if (f._restore) f._restore(); return undefined; };
    f.mockImplementation = (i) => { conf.impl = i; return f; };
    f.mockImplementationOnce = (i) => { conf.once.push(i); return f; };
    f.mockReturnValue = (v) => f.mockImplementation(() => v);
    f.mockReturnValueOnce = (v) => f.mockImplementationOnce(() => v);
    f.mockResolvedValue = (v) => f.mockImplementation(() => P.resolve(v));
    f.mockResolvedValueOnce = (v) => f.mockImplementationOnce(() => P.resolve(v));
    f.mockRejectedValue = (v) => f.mockImplementation(() => P.reject(v));
    f.mockRejectedValueOnce = (v) => f.mockImplementationOnce(() => P.reject(v));
    f.mockReturnThis = () => f.mockImplementation(function () { return this; });
    f.mockName = (n) => { conf.name = n; return f; };
    f.getMockName = () => conf.name;
    f.withImplementation = (i, cb) => { const prev = conf.impl; conf.impl = i; const r = cb(); if (r && typeof r.then === 'function') return r.finally(() => { conf.impl = prev; }); conf.impl = prev; };
    if (implementation) f.mockImplementation(implementation);
    st.mocks.add(f);
    return f;
  }
  function spyOn(obj, key, access) {
    if (obj == null || (typeof obj !== 'object' && typeof obj !== 'function')) throw new Error(`Cannot use spyOn on a primitive value; ${show(obj)} given`);
    if (access === 'get' || access === 'set') {
      let o = obj, d; while (o && !(d = Object.getOwnPropertyDescriptor(o, key))) o = Object.getPrototypeOf(o);
      if (!d) throw new Error(`Property \`${String(key)}\` does not exist in the provided object`);
      if (!d.configurable) throw new Error(`Property \`${String(key)}\` is not declared configurable`);
      const orig = d[access];
      if (isMock(orig)) return orig;
      const own = Object.prototype.hasOwnProperty.call(obj, key);
      const m = fn(function (...a) { return orig.apply(this, a); });
      Object.defineProperty(obj, key, { ...d, [access]: m });
      m._restore = () => { if (own) Object.defineProperty(obj, key, d); else delete obj[key]; };
      st.spies.add(m);
      return m;
    }
    const orig = obj[key];
    if (orig === undefined && !(key in obj)) throw new Error(`Property \`${String(key)}\` does not exist in the provided object`);
    if (typeof orig !== 'function') throw new Error(`Cannot spy on the \`${String(key)}\` property because it is not a function; ${typeof orig} given instead`);
    if (isMock(orig)) return orig;
    const own = Object.prototype.hasOwnProperty.call(obj, key);
    const m = fn(function (...a) { return new.target ? Reflect.construct(orig, a, new.target) : orig.apply(this, a); });
    for (const k of Object.getOwnPropertyNames(orig)) if (!['length', 'name', 'arguments', 'caller', 'prototype'].includes(k) && !(k in m)) { try { m[k] = orig[k]; } catch {} }
    if (orig.prototype) m.prototype = orig.prototype;
    const d = Object.getOwnPropertyDescriptor(obj, key);
    if (d && !d.writable && !d.set && d.configurable) Object.defineProperty(obj, key, { ...d, value: m }); else obj[key] = m;
    m._restore = () => { if (own) { if (d && !d.writable && !d.set) Object.defineProperty(obj, key, d); else obj[key] = orig; } else delete obj[key]; };
    st.spies.add(m);
    return m;
  }
  function automock(v, seen = new Map()) {
    if (v == null || (typeof v !== 'object' && typeof v !== 'function')) return v;
    if (seen.has(v)) return seen.get(v);
    if (typeof v === 'function') {
      const m = fn();
      seen.set(v, m);
      if (v.prototype) {
        const proto = Object.create(Object.getPrototypeOf(v.prototype) === Object.prototype ? Object.prototype : Object.prototype);
        for (let p = v.prototype; p && p !== Object.prototype && p !== Function.prototype; p = Object.getPrototypeOf(p))
          for (const k of Object.getOwnPropertyNames(p)) { if (k === 'constructor' || k in proto) continue; const d = Object.getOwnPropertyDescriptor(p, k); if (d && typeof d.value === 'function') proto[k] = fn(); }
        proto.constructor = m;
        m.prototype = proto;
      }
      for (const k of Object.getOwnPropertyNames(v)) { if (['length', 'name', 'arguments', 'caller', 'prototype'].includes(k)) continue; const d = Object.getOwnPropertyDescriptor(v, k); if (d && 'value' in d) { try { m[k] = automock(d.value, seen); } catch {} } }
      return m;
    }
    if (Array.isArray(v)) return [];
    if (tag(v) !== '[object Object]' && tag(v) !== '[object Module]' && !(typeof v === 'object' && v.constructor && v.constructor.name !== 'Object' && false)) {
      if (tag(v) === '[object Date]' || tag(v) === '[object RegExp]' || tag(v) === '[object Map]' || tag(v) === '[object Set]') return v;
    }
    const o = {};
    seen.set(v, o);
    const keys = new Set();
    for (let p = v; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) for (const k of Object.getOwnPropertyNames(p)) if (k !== 'constructor' && k !== '__proto__') keys.add(k);
    for (const k of keys) { let d; for (let p = v; p && !d; p = Object.getPrototypeOf(p)) d = Object.getOwnPropertyDescriptor(p, k); if (!d) continue; if ('value' in d) o[k] = automock(d.value, seen); else if (d.get) { try { o[k] = automock(v[k], seen); } catch {} } }
    return o;
  }

  // ---- fake timers --------------------------------------------------------------------------------
  const timerKeys = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'queueMicrotask'];
  const saved = {};
  function useFake(opts = {}) {
    if (st.fakeOn) useReal();
    const dnf = new Set(opts.doNotFake || []);
    if (!st.clock) st.clock = makeClock(ctxGlobal.Date);
    const ck = st.clock;
    if (opts.now !== undefined) ck.now = typeof opts.now === 'number' ? opts.now : +opts.now;
    if (opts.timerLimit) ck.limit = opts.timerLimit;
    for (const k of timerKeys) { if (dnf.has(k)) continue; saved[k] = ctxGlobal[k]; ctxGlobal[k] = ck.api[k]; }
    if (!dnf.has('Date')) { saved.Date = ctxGlobal.Date; ctxGlobal.Date = ck.Date; }
    if (!dnf.has('nextTick') && ctxGlobal.process) { saved.nextTick = ctxGlobal.process.nextTick; ctxGlobal.process.nextTick = ck.api.nextTick; }
    st.fakeOn = true;
    if (!dnf.has('performance') && ctxGlobal.performance) {
      const realPerf = ctxGlobal.performance;
      saved.performance = realPerf;
      const origin = ck.now - realPerf.now();
      ctxGlobal.performance = new Proxy(realPerf, { get: (t, k) => (k === 'now' ? () => ck.now - origin : typeof t[k] === 'function' ? t[k].bind(t) : t[k]) });
    }
  }
  function useReal() {
    if (!st.fakeOn) return;
    for (const k of Object.keys(saved)) { if (k === 'nextTick') ctxGlobal.process.nextTick = saved[k]; else ctxGlobal[k] = saved[k]; delete saved[k]; }
    st.fakeOn = false;
  }
  const needFake = (n) => { if (!st.fakeOn) { process.stderr.write(`matest: jest.${n}() called without fake timers (call jest.useFakeTimers())\n`); return false; } return true; };

  // ---- the jest object (module-bound parts are filled by the runtime) ------------------------------
  const jestBase = {
    fn, spyOn, isMockFunction: isMock, mocked: (x) => x,
    clearAllMocks() { for (const m of st.mocks) m.mockClear(); return this; },
    resetAllMocks() { for (const m of st.mocks) m.mockReset(); return this; },
    restoreAllMocks() { for (const m of st.spies) { if (m._restore) m._restore(); } st.spies = new Set(); return this; },
    replaceProperty(o, k, v) { const d = Object.getOwnPropertyDescriptor(o, k); const prev = o[k]; o[k] = v; const r = { replaceValue(n) { o[k] = n; return r; }, restore() { if (d) Object.defineProperty(o, k, d); else delete o[k]; } }; st.spies.add({ _restore: r.restore }); return r; },
    useFakeTimers(o) { useFake(o && typeof o === 'object' ? o : {}); return this; },
    useRealTimers() { useReal(); return this; },
    advanceTimersByTime(ms) { if (needFake('advanceTimersByTime')) st.clock.advance(ms); },
    advanceTimersByTimeAsync: async (ms) => { if (needFake('advanceTimersByTimeAsync')) await st.clock.advanceAsync(ms); },
    runAllTimers() { if (needFake('runAllTimers')) st.clock.runAll(); },
    runAllTimersAsync: async () => { if (needFake('runAllTimersAsync')) await st.clock.runAllAsync(); },
    runOnlyPendingTimers() { if (needFake('runOnlyPendingTimers')) st.clock.runPending(); },
    runOnlyPendingTimersAsync: async () => { if (needFake('runOnlyPendingTimersAsync')) await st.clock.runPendingAsync(); },
    advanceTimersToNextTimer(n) { if (needFake('advanceTimersToNextTimer')) st.clock.toNext(n); },
    advanceTimersToNextTimerAsync: async (n) => { if (needFake('advanceTimersToNextTimerAsync')) { st.clock.toNext(n); await new Promise((r) => REAL.setImmediate(r)); } },
    runAllTicks() { if (needFake('runAllTicks')) st.clock.runTicks(); },
    runAllImmediates() { if (needFake('runAllImmediates')) st.clock.advance(0); },
    clearAllTimers() { if (st.clock) st.clock.timers.clear(); },
    getTimerCount() { return st.clock && st.fakeOn ? st.clock.timers.size : 0; },
    now() { return st.fakeOn ? st.clock.now : Date.now(); },
    setSystemTime(t) { if (needFake('setSystemTime')) st.clock.now = t === undefined ? REAL.Date.now() : +t; },
    getRealSystemTime() { return REAL.Date.now(); },
    setTimeout(ms) { st.timeout = ms; return this; },
    retryTimes() { return this; },
    getSeed() { return Number(process.env.MATEST_SEED || 0); },
    isEnvironmentTornDown() { return false; },
  };
  return { G, st, root, anyOnly: () => anyOnly, fn, automock, jestBase, useFake, useReal };
}

// ================================ module runtime (jest-runtime's role) ===========================
const scriptCache = new Map();
const HOIST = /^jest\s*\.\s*(mock|unmock|enableAutomock|disableAutomock|deepUnmock)\s*\(/;
function hoistMocks(src) {
  // babel-plugin-jest-hoist, approximated: top-level `jest.mock(...)` statements move to the
  // top of the file. Line numbers are kept (the moved text is replaced by blank lines).
  if (!/^jest\s*\.\s*(mock|unmock|enableAutomock|disableAutomock|deepUnmock)\s*\(/m.test(src)) return src;
  const lines = src.split('\n');
  const moved = [];
  for (let i = 0; i < lines.length; i++) {
    if (!HOIST.test(lines[i])) continue;
    let depth = 0, j = i, text = '', done = false, q = null;
    for (; j < lines.length && !done; j++) {
      const L = lines[j];
      for (let c = 0; c < L.length; c++) {
        const ch = L[c];
        if (q) { if (ch === '\\') c++; else if (ch === q) q = null; continue; }
        if (ch === '"' || ch === "'" || ch === '`') { q = ch; continue; }
        if (ch === '/' && L[c + 1] === '/') break;
        if (ch === '(') depth++;
        if (ch === ')') { depth--; if (depth === 0) { done = true; break; } }
      }
      text += (text ? '\n' : '') + L;
    }
    if (!done) continue;
    moved.push(text.replace(/\n/g, ' '));
    for (let k = i; k < j; k++) lines[k] = '';
    i = j - 1;
  }
  if (!moved.length) return src;
  return moved.map((m) => (m.trim().endsWith(';') ? m : m + ';')).join(' ') + lines.join('\n');
}
// jest without --experimental-vm-modules rejects every import() from CommonJS; code under test
// often relies on that (falls back to a CJS path), so jest mode reproduces it
const VM_MODULES = /--experimental-vm-modules/.test((process.env.NODE_OPTIONS || '') + ' ' + process.execArgv.join(' '));
function jestNoDynamicImport() { const e = new TypeError('You need to run with a version of node that supports ES Modules in the VM API. See https://jestjs.io/docs/ecmascript-modules'); e.code = 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING'; throw e; }
let stripTS = null;
try { stripTS = Module.stripTypeScriptTypes || null; } catch { stripTS = null; }

function makeRuntime(cfg, ctx, api, testFile) {
  let registry = new Map();
  let mockRegistry = new Map();
  const factories = new Map();       // key -> factory | null (null = automock / __mocks__)
  const unmocked = new Set();
  const virtuals = new Set();
  let automockAll = !!(cfg && cfg.automock);
  const ctxJSON = vm.runInContext('JSON', ctx);
  const CJS = ['.js', '.cjs', '.json', '.node', '.ts', '.cts', '.jsx', '.tsx', '.mjs', '.mts'];
  const nodeResolve = (from, name) => createRequire(from).resolve(name);
  function mapName(name) {
    if (!cfg) return null;
    for (const [re, targets] of cfg.moduleNameMapper) {
      const m = name.match(new RegExp(re));
      if (!m) continue;
      for (const t of targets) {
        const mapped = t.replace(/\$(\d+)/g, (_, d) => m[+d] || '');
        try { return nodeResolve(join(cfg.rootDir, 'x.js'), mapped); } catch {}
      }
      throw new Error(`Configuration error: could not locate module ${name} mapped as ${targets.join(', ')}`);
    }
    return null;
  }
  function resolveFrom(from, name) {
    if (Module.isBuiltin(name)) return { builtin: true, key: name.startsWith('node:') ? name.slice(5) : name };
    const mapped = mapName(name);
    if (mapped) return { key: mapped };
    try { return { key: nodeResolve(from, name) }; } catch (e) {
      if (cfg && !name.startsWith('.') && !name.startsWith('/')) {
        const dirs = [];
        for (const md of cfg.moduleDirectories) if (md !== 'node_modules') { if (md.startsWith('/')) dirs.push(md); else for (let d = dirname(from); ; d = dirname(d)) { dirs.push(join(d, md)); if (dirname(d) === d) break; } }
        for (const d of [...dirs, ...cfg.modulePaths]) { try { return { key: nodeResolve(join(d, 'x.js'), './' + name) }; } catch {} }
      }
      if (virtuals.has(vkey(from, name))) return { key: vkey(from, name) };
      const err = new Error(`Cannot find module '${name}' from '${relative(process.cwd(), from)}'`);
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    }
  }
  function rootMock(name) {
    if (name.startsWith('.') || name.startsWith('/')) return null;
    const roots = cfg ? cfg.roots : [process.cwd()];
    for (const r of roots) for (const ext of ['.js', '.cjs', '.json', '.ts']) { const p = join(r, '__mocks__', name + ext); if (existsSync(p)) return p; }
    return null;
  }
  function adjacentMock(key) {
    if (key.startsWith('virtual:') || !key.startsWith('/')) return null;
    const p = join(dirname(key), '__mocks__', basename(key));
    return existsSync(p) ? p : null;
  }
  // a virtual mock of a relative path is keyed by the absolute path it points at, like jest
  const vkey = (from, name) => 'virtual:' + (name.startsWith('.') ? resolve(dirname(from), name) : name);
  function keyFor(from, name, virtual) {
    if (virtual) { try { return resolveFrom(from, name).key; } catch { const k = vkey(from, name); virtuals.add(k); return k; } }
    return resolveFrom(from, name).key;
  }
  function getMock(from, name, key) {
    if (mockRegistry.has(key)) return mockRegistry.get(key);
    let f = factories.get(key);
    let exp;
    if (f) exp = f();
    else {
      const mp = (Module.isBuiltin(name) || !name.startsWith('.') ? rootMock(name) : null) || adjacentMock(key);
      exp = mp ? loadModule(mp, from) : api.automock(requireActual(from, name));
    }
    mockRegistry.set(key, exp);
    return exp;
  }
  function requireModuleOrMock(from, name) {
    if (typeof name !== 'string') throw new TypeError('The "id" argument must be of type string');
    let r;
    try { r = resolveFrom(from, name); } catch (e) { const k = vkey(from, name); if (factories.has(k)) return getMock(from, name, k); throw e; }
    const key = r.key;
    if (unmocked.has(key)) return requireActual(from, name);
    if (factories.has(key)) return getMock(from, name, key);
    if (!r.builtin && !unmocked.has(key)) {
      const rm = rootMock(name);
      if (rm && /node_modules/.test(key)) { if (!mockRegistry.has(key)) mockRegistry.set(key, loadModule(rm, from)); return mockRegistry.get(key); }
      if (automockAll && !key.includes('/node_modules/')) return getMock(from, name, key);
    }
    return requireActual(from, name);
  }
  function requireActual(from, name) {
    const r = resolveFrom(from, name);
    if (r.builtin) return realRequire(name);
    return loadModule(r.key, from);
  }
  function compile(path, src) {
    let st;
    try { st = statSync(path); } catch { st = { mtimeMs: 0, size: 0 }; }
    const ck = path + '\0' + st.mtimeMs + '\0' + st.size + '\0' + (cfg && cfg.hoist ? 1 : 0) + (cfg ? 'j' : '');
    let s = scriptCache.get(ck);
    if (!s) {
      let code = src === undefined ? readFileSync(path, 'utf8') : src;
      if (code.startsWith('#!')) code = '//' + code;
      const ext = extname(path);
      if ((ext === '.ts' || ext === '.cts' || ext === '.mts') && stripTS) code = stripTS(code, { mode: 'transform' });
      if (cfg && cfg.hoist && !path.includes('/node_modules/')) code = hoistMocks(code);
      s = new vm.Script('(function (exports, require, module, __filename, __dirname, jest) {' + code + '\n})', {
        filename: path,
        importModuleDynamically: cfg && !VM_MODULES ? jestNoDynamicImport : vm.constants && vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      });
      scriptCache.set(ck, s);
    }
    return s;
  }
  function loadModule(path, from) {
    if (registry.has(path)) return registry.get(path).exports;
    const ext = extname(path);
    if (ext === '.node' || ext === '.mjs' || ext === '.mts') return realRequire(path);
    const mod = { id: path, filename: path, path: dirname(path), exports: {}, loaded: false, children: [], parent: null, paths: Module._nodeModulePaths(dirname(path)) };
    mod.require = makeRequire(mod);
    registry.set(path, mod);
    if (ext === '.json') { try { mod.exports = ctxJSON.parse(readFileSync(path, 'utf8')); } catch (e) { registry.delete(path); throw e; } mod.loaded = true; return mod.exports; }
    let fnc;
    try { fnc = compile(path).runInContext(ctx); }
    catch (e) {
      registry.delete(path);
      if (e && /Cannot use import statement|Unexpected token 'export'|import\.meta/.test(String(e.message))) return realRequire(path);
      throw e;
    }
    try { fnc.call(mod.exports, mod.exports, mod.require, mod, path, dirname(path), jestFor(path)); }
    catch (e) { registry.delete(path); throw e; }
    mod.loaded = true;
    return mod.exports;
  }
  // jest's require.cache is an inert empty object: deleting from it does not reload a module
  const cacheProxy = Object.create(null);
  let mainMod = null;
  function makeRequire(mod) {
    const req = (name) => requireModuleOrMock(mod.filename, name);
    req.resolve = (name, opts) => { const r = resolveFrom(mod.filename, name); return r.key; };
    req.resolve.paths = (name) => Module._resolveLookupPaths ? Module._resolveLookupPaths(name, { paths: mod.paths, filename: mod.filename }) : mod.paths;
    req.cache = cacheProxy;
    req.extensions = Module._extensions;
    Object.defineProperty(req, 'main', { get: () => mainMod, enumerable: true });
    req.requireActual = (n) => requireActual(mod.filename, n);
    req.requireMock = (n) => getMock(mod.filename, n, keyFor(mod.filename, n));
    return req;
  }
  const jestCache = new Map();
  function jestFor(from) {
    if (jestCache.has(from)) return jestCache.get(from);
    const j = Object.create(api.jestBase);
    const reg = (name, factory, opts) => { const key = keyFor(from, name, opts && opts.virtual); factories.set(key, factory || null); unmocked.delete(key); return j; };   // like jest: an already-built mock instance is kept until resetModules
    j.mock = reg;
    j.doMock = reg;
    j.setMock = (name, exp) => { const key = keyFor(from, name); factories.set(key, () => exp); return j; };
    j.unmock = (name) => { const key = keyFor(from, name); factories.delete(key); unmocked.add(key); return j; };
    j.dontMock = j.unmock;
    j.deepUnmock = j.unmock;
    j.requireActual = (name) => requireActual(from, name);
    j.requireMock = (name) => getMock(from, name, keyFor(from, name));
    j.createMockFromModule = (name) => api.automock(requireActual(from, name));
    j.genMockFromModule = j.createMockFromModule;
    j.resetModules = () => { registry = new Map(); mockRegistry = new Map(); return j; };
    j.isolateModules = (f) => { const r0 = registry, m0 = mockRegistry; registry = new Map(); mockRegistry = new Map(); try { f(); } finally { registry = r0; mockRegistry = m0; } return j; };
    j.isolateModulesAsync = async (f) => { const r0 = registry, m0 = mockRegistry; registry = new Map(); mockRegistry = new Map(); try { await f(); } finally { registry = r0; mockRegistry = m0; } };
    j.enableAutomock = () => { automockAll = true; return j; };
    j.disableAutomock = () => { automockAll = false; return j; };
    jestCache.set(from, j);
    return j;
  }
  function runMain(path) {
    const mod = { id: '.', filename: path, path: dirname(path), exports: {}, loaded: false, children: [], parent: null, paths: Module._nodeModulePaths(dirname(path)) };
    mod.require = makeRequire(mod);
    mainMod = mod;
    registry.set(path, mod);
    const fnc = compile(path).runInContext(ctx);
    fnc.call(mod.exports, mod.exports, mod.require, mod, path, dirname(path), jestFor(path));
    mod.loaded = true;
  }
  return { loadModule, runMain, jestFor };
}

// ================================ the per-file environment ======================================
const SKIP_GLOBALS = new Set(['global', 'globalThis', 'process', 'console', 'GLOBAL', 'root']);
let NODE_GLOBALS = null;   // computed once per process, like jest-environment-node's nodeGlobals
function makeContext() {
  const ctx = vm.createContext();
  const g = vm.runInContext('globalThis', ctx);
  if (!NODE_GLOBALS) {
    const own = new Set(Object.getOwnPropertyNames(g));
    NODE_GLOBALS = [];
    for (const k of Object.getOwnPropertyNames(globalThis)) {
      if (SKIP_GLOBALS.has(k) || own.has(k)) continue;
      const d = Object.getOwnPropertyDescriptor(globalThis, k);
      // accessor globals (crypto, navigator, ...) check their receiver: copy the value instead
      let v; if (!('value' in d)) { try { v = globalThis[k]; } catch { continue; } }
      NODE_GLOBALS.push([k, 'value' in d ? d : { value: v, writable: true, configurable: true, enumerable: d.enumerable }]);
    }
  }
  for (const [k, d] of NODE_GLOBALS) { try { Object.defineProperty(g, k, d); } catch {} }
  g.global = g;
  // as jest-environment-node: one Buffer/ArrayBuffer/Uint8Array shared with node's own modules,
  // so `instanceof Uint8Array` holds for buffers that come back from fs, zlib, crypto, ...
  g.Buffer = Buffer; g.ArrayBuffer = ArrayBuffer; g.Uint8Array = Uint8Array;
  vm.runInContext('Error.stackTraceLimit = 100', ctx);
  return { ctx, g };
}
function makeProcess(listeners) {
  const env = { ...process.env };
  if (env.NODE_ENV === undefined) env.NODE_ENV = 'test';
  if (JEST || env.MATEST_JEST) env.JEST_WORKER_ID = env.MATEST_WORKER_ID || '1';
  const proc = Object.create(process);
  Object.defineProperty(proc, 'env', { value: env, writable: true, enumerable: true, configurable: true });
  for (const m of ['on', 'addListener', 'once', 'prependListener', 'prependOnceListener']) proc[m] = (ev, l) => { listeners.push([ev, l]); process[m](ev, l); return proc; };
  proc.off = proc.removeListener = (ev, l) => { process.removeListener(ev, l); return proc; };
  proc.removeAllListeners = (ev) => { for (const [e, l] of listeners) if (!ev || e === ev) process.removeListener(e, l); return proc; };
  proc.exit = (c) => { process.stderr.write(`matest: process.exit(${c === undefined ? '' : c}) called by a test file was ignored\n`); };
  proc.nextTick = process.nextTick.bind(process);
  return proc;
}

// ---------------------------------- running a tree ------------------------------------------------
const loc = (file, e) => { const m = String((e && e.stack) || '').split('\n').find((l) => l.includes(file)); const r = m && m.match(/:(\d+):\d+\)?\s*$/); return r ? basename(file) + ':' + r[1] : ''; };
function timed(p, ms, what) {
  if (!ms || ms <= 0) return p;
  return new Promise((res, rej) => {
    const t = REAL.setTimeout(() => rej(Object.assign(new Error(`Exceeded timeout of ${ms} ms for ${what}.`), { timeout: true })), ms);
    Promise.resolve(p).then((v) => { REAL.clearTimeout(t); res(v); }, (e) => { REAL.clearTimeout(t); rej(e); });
  });
}
function invoke(f, wantsDone, ms, what) {
  if (wantsDone) {
    return timed(new Promise((res, rej) => {
      const done = (err) => (err ? rej(err instanceof Error || (err && err.message) ? err : new Error(String(err))) : res());
      done.fail = (e) => rej(e instanceof Error ? e : new Error(String(e)));
      try { f(done); } catch (e) { rej(e); }
    }), ms, what);
  }
  return timed((async () => f())(), ms, what);
}
// MATEST_FILTER selects tests before they run (a test id t_xxxxxxxx, or a wildcard on the name),
// so deselected tests are reported skipped and never execute, as with jest -t
function selector(rel) {
  const f = process.env.MATEST_FILTER || '';
  if (!f) return () => true;
  const re = new RegExp('^' + f.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 's');
  return (name) => re.test(name) || (/^t_[0-9a-f]{8}$/.test(f) && f === 't_' + createHash('sha256').update(rel + '\n' + name).digest('hex').slice(0, 8));
}
async function runTree(api, cfg, file, rel) {
  const selected = selector(rel);
  const { root, st } = api;
  const only = api.anyOnly();
  const counts = { passed: 0, failed: 0 };
  const isSel = (node, inOnly) => node.mode === 'only' || inOnly;
  const hasRunnable = (s, inOnly) => s.kids.some((k) => (k.test ? (k.mode === 'run' || k.mode === 'only') && (!only || isSel(k, inOnly)) : k.mode !== 'skip' && hasRunnable(k, isSel(k, inOnly))));
  const report = (name, status, ms, e) => {
    if (status === 'passed') { counts.passed++; out({ event: 'test_end', name, status, ms }); return; }
    if (status === 'skipped' || status === 'todo') { out({ event: 'test_end', name, status, ms: 0 }); return; }
    counts.failed++;
    const isFail = e instanceof Fail;
    out({ event: 'test_end', name, status: isFail ? 'failed' : (e && e.timeout ? 'failed' : 'errored'), ms, message: String((e && (process.env.MATEST_STACKS ? e.stack : e.message)) || e).slice(0, 4000), expected: isFail ? e.expected : '', actual: isFail ? e.actual : '', location: loc(file, e) });
  };
  const tmo = (h) => (h && h.timeout) || st.timeout;
  const skipAll = (s, path, status) => { for (const k of s.kids) { const name = [...path, k.name].filter(Boolean).join(' > '); if (k.test) report(name, k.mode === 'todo' ? 'todo' : status, 0); else skipAll(k, [...path, k.name], status); } };
  const failAll = (s, path, e) => { for (const k of s.kids) { const name = [...path, k.name].filter(Boolean).join(' > '); if (k.test) { if (k.mode === 'skip' || k.mode === 'todo') report(name, k.mode === 'todo' ? 'todo' : 'skipped', 0); else report(name, 'failed', 0, e); } else failAll(k, [...path, k.name], e); } };
  async function runSuite(s, path, bef, aft, inOnly, skipped) {
    if (s.error) { failAll(s, path, s.error); if (!s.kids.length) report(path.join(' > ') || '<describe>', 'errored', 0, s.error); return; }
    if (skipped || !hasRunnable(s, inOnly)) { skipAll(s, path, 'skipped'); return; }
    for (const h of s.before) {
      try { await invoke(h.fn, h.fn.length > 0, tmo(h), 'a beforeAll hook'); }
      catch (e) { failAll(s, path, e); for (const a of s.after) { try { await invoke(a.fn, a.fn.length > 0, tmo(a), 'an afterAll hook'); } catch {} } return; }
    }
    for (const k of s.kids) {
      const name = [...path, k.name].filter(Boolean).join(' > ');
      if (!k.test) { await runSuite(k, [...path, k.name], [...bef, ...k.beforeEach], [...k.afterEach, ...aft], isSel(k, inOnly), k.mode === 'skip'); continue; }
      if (k.mode === 'todo') { report(name, 'todo', 0); continue; }
      if (k.mode === 'skip' || (only && !isSel(k, inOnly)) || !selected(name)) { report(name, 'skipped', 0); continue; }
      const t0 = Date.now();
      st.assertions = 0; st.expectN = null; st.hasAssertions = false; st.currentTestName = name;
      if (cfg) { if (cfg.clearMocks) api.jestBase.clearAllMocks(); if (cfg.resetMocks) api.jestBase.resetAllMocks(); if (cfg.restoreMocks) api.jestBase.restoreAllMocks(); }
      let err = null;
      try { for (const h of bef) await invoke(h.fn, h.fn.length > 0, tmo(h), 'a beforeEach hook'); }
      catch (e) { err = e; }
      if (!err) {
        try {
          await invoke(k.fn, k.done, k.timeout || st.timeout, 'a test');
          if (st.expectN !== null && st.assertions !== st.expectN) throw new Fail(`expected ${st.expectN} assertion${st.expectN === 1 ? '' : 's'} to be called but received ${st.assertions}`, String(st.expectN), String(st.assertions));
          if (st.hasAssertions && st.assertions === 0) throw new Fail('expected at least one assertion to be called but received none', '>= 1', '0');
          if (k.failing) throw new Fail('failing test passed', 'a failure', 'pass');
        } catch (e) { if (k.failing && !(e instanceof Fail && e.message === 'failing test passed')) err = null; else err = e; }
      }
      for (const h of aft) { try { await invoke(h.fn, h.fn.length > 0, tmo(h), 'an afterEach hook'); } catch (e) { if (!err) err = e; } }
      report(name, err ? 'failed' : 'passed', Date.now() - t0, err);
    }
    for (const h of s.after) {
      try { await invoke(h.fn, h.fn.length > 0, tmo(h), 'an afterAll hook'); }
      catch (e) { report([...path, 'afterAll'].filter(Boolean).join(' > '), 'failed', 0, e); }
    }
  }
  await runSuite(root, [], root.beforeEach, root.afterEach, false, false);
  return counts;
}

// ---------------------------------- one CommonJS file in a fresh context ---------------------------
let JEST = null;
let SHARED_CONSOLE = null;
async function runFileInContext(f, rel) {
  const { ctx, g } = makeContext();
  const listeners = [];
  const proc = makeProcess(listeners);
  const api = makeApi(f, JEST, g);
  // test output goes to stderr (stdout carries the protocol); a per-file child object, so a
  // file that reassigns console.log does not leak into the next file
  if (!SHARED_CONSOLE) SHARED_CONSOLE = new Console({ stdout: process.stderr, stderr: process.stderr });
  const con = Object.create(SHARED_CONSOLE);
  Object.assign(g, api.G, { process: proc, console: con, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate, queueMicrotask });
  if (!JEST) api.st.timeout = parseInt(process.env.MATEST_TIMEOUT_MS || '5000', 10);
  const rt = makeRuntime(JEST, ctx, api, f);
  g.jest = rt.jestFor(f);
  if (JEST) for (const [k, v] of Object.entries(JEST.globals)) g[k] = v;
  const cleanup = () => { api.useReal(); for (const [e, l] of listeners) process.removeListener(e, l); };
  try {
    if (JEST && JEST.fakeTimers && (JEST.fakeTimers.enableGlobally || JEST.fakeTimers.legacyFakeTimers)) api.useFake(JEST.fakeTimers);
    if (JEST) for (const s of [...JEST.setupFiles, ...JEST.setupFilesAfterEnv]) rt.loadModule(s, f);
    rt.runMain(f);
  } catch (e) {
    out({ event: 'suite_error', status: 'errored', message: 'Test suite failed to run: ' + String((e && e.stack) || e).slice(0, 1500) });
    out({ event: 'summary', passed: 0, failed: 0 });
    cleanup();
    return;
  }
  await runTree(api, JEST, f, rel || relative(process.cwd(), f));
  cleanup();
  await new Promise((r) => REAL.setImmediate(r));   // let the file's own 0-ms timers fire while it is current
  out({ event: 'summary', passed: 0, failed: 0 });
}
async function runFileESM(f) {
  // ESM test files: real module loading on this realm (worker thread in batch mode)
  const g = globalThis;
  const api = makeApi(f, JEST, g);
  Object.assign(g, api.G);
  g.jest = Object.assign(Object.create(api.jestBase), { mock() { throw new Error('matest: jest.mock is not supported in ESM test files (use jest.unstable_mockModule-free code or CommonJS)'); } });
  try { await import(pathToFileURL(f).href); }
  catch (e) { out({ event: 'suite_error', status: 'errored', message: 'Test suite failed to run: ' + String((e && e.stack) || e).slice(0, 1500) }); out({ event: 'summary', passed: 0, failed: 0 }); return; }
  await runTree(api, JEST, f, process.argv[2] && process.argv[2] !== '--batch' ? process.argv[2] : relative(process.cwd(), f));
  out({ event: 'summary', passed: 0, failed: 0 });
}
const ESM = /^\s*(import\s+[\w{*'"]|import\{|export\s)/m;
const isESM = (f, src) => f.endsWith('.mjs') || (!f.endsWith('.cjs') && ESM.test(src));

async function initJest() {
  if (!process.env.MATEST_JEST) return;
  JEST = await loadJestConfig(resolve(process.env.MATEST_JEST));
}

// ================================ entry points ====================================================
const mode = process.argv[2];
if (mode === '--jest-config') {
  try {
    const c = await loadJestConfig(process.cwd());
    if (!c) { process.stdout.write(JSON.stringify({ ok: false, error: 'no jest config (jest.config.* or package.json "jest")' }) + '\n'); process.exit(0); }
    const files = discover(c);
    let jobs = 0;
    if (typeof c.maxWorkers === 'number') jobs = c.maxWorkers;
    else if (typeof c.maxWorkers === 'string' && c.maxWorkers.endsWith('%')) jobs = Math.max(1, Math.floor((await import('node:os')).cpus().length * parseInt(c.maxWorkers, 10) / 100));
    process.stdout.write(JSON.stringify({ ok: true, from: relative(process.cwd(), c.from), files, jobs, timeout_ms: c.testTimeout, unsupported: c.unsupported }) + '\n');
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, error: 'jest config failed to load: ' + String((e && e.message) || e) }) + '\n');
  }
  process.exit(0);
}
await initJest();
if (mode === '--batch') {
  const { Worker, isMainThread } = await import('node:worker_threads');
  const files = (process.env.MATEST_FILES || '').split('\n').filter(Boolean);
  let current = '';
  process.on('uncaughtException', (e) => out({ event: 'suite_error', status: 'errored', message: 'uncaught exception in ' + current + ': ' + String((e && e.stack) || e).slice(0, 800) }));
  process.on('unhandledRejection', (e) => out({ event: 'suite_error', status: 'errored', message: 'unhandled rejection in ' + current + ': ' + String((e && e.stack) || e).slice(0, 800) }));
  for (const f of files) {
    current = f;
    out({ event: 'file_begin', name: f });
    const t0 = Date.now();
    let src = '';
    try { src = readFileSync(resolve(f), 'utf8'); } catch { src = ''; }
    if (isESM(f, src)) {
      let buf = '';
      await new Promise((res) => {
        const w = new Worker(new URL(import.meta.url), { argv: [f], stdout: true, stderr: true, env: process.env });
        w.stdout.on('data', (d) => { buf += d; });
        w.stderr.on('data', (d) => { process.stderr.write(d); });
        w.on('error', (e) => { out({ event: 'suite_error', status: 'errored', message: 'worker failed: ' + String((e && e.stack) || e).slice(0, 800) }); });
        w.on('exit', () => res());
      });
      if (buf) writeSync(1, buf.endsWith('\n') ? buf : buf + '\n');
    } else {
      await runFileInContext(resolve(f), f);
    }
    out({ event: 'file_end', name: f, ms: Date.now() - t0 });
  }
  process.exit(0);
}
{
  const f = resolve(mode);
  let src = '';
  try { src = readFileSync(f, 'utf8'); } catch {}
  let isWorker = false;
  try { isWorker = !(await import('node:worker_threads')).isMainThread; } catch {}
  if (isESM(f, src) || isWorker) await runFileESM(f); else {
    process.on('uncaughtException', (e) => out({ event: 'suite_error', status: 'errored', message: 'uncaught exception: ' + String((e && e.stack) || e).slice(0, 800) }));
    process.on('unhandledRejection', (e) => out({ event: 'suite_error', status: 'errored', message: 'unhandled rejection: ' + String((e && e.stack) || e).slice(0, 800) }));
    await runFileInContext(f, mode);
  }
  process.exit(0);
}
