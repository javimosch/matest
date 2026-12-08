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
    collectCoverageFrom: raw.collectCoverageFrom || null,
    coveragePathIgnorePatterns: (raw.coveragePathIgnorePatterns || ['/node_modules/']).map(rd),
    coverageThreshold: raw.coverageThreshold || null,
    coverageDirectory: abs(raw.coverageDirectory || 'coverage'),
    coverageProvider: raw.coverageProvider || 'babel',
    unsupported: ['projects', 'preset', 'globalSetup', 'globalTeardown', 'snapshotSerializers', 'testRunner'].filter((k) => raw[k] && raw[k].length !== 0),
  };
  if (c.testEnvironment !== 'node' && !/jest-environment-node/.test(c.testEnvironment)) c.unsupported.push('testEnvironment=' + c.testEnvironment);
  return c;
}
// micromatch-style glob (with extglobs ?() +() *() @() !() and braces) -> RegExp
function globRe(g, anchored) {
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
  return new RegExp((g.startsWith('/') || anchored ? '^' : '(?:^|/)') + body + '$');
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
const COMPILED = new Map();   // path -> the code we compiled (after hoisting/type stripping), for coverage offsets
const WRAP = '({"Object.<anonymous>":function(module,exports,require,__dirname,__filename,jest){';   // jest's own wrapper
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
      COMPILED.set(path, code);
      s = new vm.Script(WRAP + code + '\n}});', {
        filename: path,
        importModuleDynamically: cfg && !VM_MODULES ? jestNoDynamicImport : vm.constants && vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      });
      scriptCache.set(ck, s);
    }
    return s;
  }
  function loadModule(path, from) {
    if (COV) COV.loaded.add(path);
    if (registry.has(path)) return registry.get(path).exports;
    const ext = extname(path);
    if (ext === '.node' || ext === '.mjs' || ext === '.mts') return realRequire(path);
    const mod = { id: path, filename: path, path: dirname(path), exports: {}, loaded: false, children: [], parent: null, paths: Module._nodeModulePaths(dirname(path)) };
    mod.require = makeRequire(mod);
    registry.set(path, mod);
    if (ext === '.json') { try { mod.exports = ctxJSON.parse(readFileSync(path, 'utf8')); } catch (e) { registry.delete(path); throw e; } mod.loaded = true; return mod.exports; }
    let fnc;
    try { fnc = compile(path).runInContext(ctx)['Object.<anonymous>']; }
    catch (e) {
      registry.delete(path);
      if (e && /Cannot use import statement|Unexpected token 'export'|import\.meta/.test(String(e.message))) return realRequire(path);
      throw e;
    }
    try { fnc.call(mod.exports, mod, mod.exports, mod.require, dirname(path), path, jestFor(path)); }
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
    const fnc = compile(path).runInContext(ctx)['Object.<anonymous>'];
    fnc.call(mod.exports, mod, mod.exports, mod.require, dirname(path), path, jestFor(path));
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
  await covReset();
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
  await covWindow();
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

// ---- vendored: @bcoe/v8-coverage 0.2.3 (dist/lib: compare, range-tree, normalize, merge), unmodified ----
// The merge jest uses for --coverageProvider=v8 (mergeProcessCovs); vendored so matest's numbers match.
/*
The MIT License (MIT)

Copyright © 2015-2017 Charles Samborski

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
const V8COV = (() => {
  const defs = {
  "compare": function (exports, require) {
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
/**
 * Compares two script coverages.
 *
 * The result corresponds to the comparison of their `url` value (alphabetical sort).
 */
function compareScriptCovs(a, b) {
    if (a.url === b.url) {
        return 0;
    }
    else if (a.url < b.url) {
        return -1;
    }
    else {
        return 1;
    }
}
exports.compareScriptCovs = compareScriptCovs;
/**
 * Compares two function coverages.
 *
 * The result corresponds to the comparison of the root ranges.
 */
function compareFunctionCovs(a, b) {
    return compareRangeCovs(a.ranges[0], b.ranges[0]);
}
exports.compareFunctionCovs = compareFunctionCovs;
/**
 * Compares two range coverages.
 *
 * The ranges are first ordered by ascending `startOffset` and then by
 * descending `endOffset`.
 * This corresponds to a pre-order tree traversal.
 */
function compareRangeCovs(a, b) {
    if (a.startOffset !== b.startOffset) {
        return a.startOffset - b.startOffset;
    }
    else {
        return b.endOffset - a.endOffset;
    }
}
exports.compareRangeCovs = compareRangeCovs;



  },
  "range-tree": function (exports, require) {
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
class RangeTree {
    constructor(start, end, delta, children) {
        this.start = start;
        this.end = end;
        this.delta = delta;
        this.children = children;
    }
    /**
     * @precodition `ranges` are well-formed and pre-order sorted
     */
    static fromSortedRanges(ranges) {
        let root;
        // Stack of parent trees and parent counts.
        const stack = [];
        for (const range of ranges) {
            const node = new RangeTree(range.startOffset, range.endOffset, range.count, []);
            if (root === undefined) {
                root = node;
                stack.push([node, range.count]);
                continue;
            }
            let parent;
            let parentCount;
            while (true) {
                [parent, parentCount] = stack[stack.length - 1];
                // assert: `top !== undefined` (the ranges are sorted)
                if (range.startOffset < parent.end) {
                    break;
                }
                else {
                    stack.pop();
                }
            }
            node.delta -= parentCount;
            parent.children.push(node);
            stack.push([node, range.count]);
        }
        return root;
    }
    normalize() {
        const children = [];
        let curEnd;
        let head;
        const tail = [];
        for (const child of this.children) {
            if (head === undefined) {
                head = child;
            }
            else if (child.delta === head.delta && child.start === curEnd) {
                tail.push(child);
            }
            else {
                endChain();
                head = child;
            }
            curEnd = child.end;
        }
        if (head !== undefined) {
            endChain();
        }
        if (children.length === 1) {
            const child = children[0];
            if (child.start === this.start && child.end === this.end) {
                this.delta += child.delta;
                this.children = child.children;
                // `.lazyCount` is zero for both (both are after normalization)
                return;
            }
        }
        this.children = children;
        function endChain() {
            if (tail.length !== 0) {
                head.end = tail[tail.length - 1].end;
                for (const tailTree of tail) {
                    for (const subChild of tailTree.children) {
                        subChild.delta += tailTree.delta - head.delta;
                        head.children.push(subChild);
                    }
                }
                tail.length = 0;
            }
            head.normalize();
            children.push(head);
        }
    }
    /**
     * @precondition `tree.start < value && value < tree.end`
     * @return RangeTree Right part
     */
    split(value) {
        let leftChildLen = this.children.length;
        let mid;
        // TODO(perf): Binary search (check overhead)
        for (let i = 0; i < this.children.length; i++) {
            const child = this.children[i];
            if (child.start < value && value < child.end) {
                mid = child.split(value);
                leftChildLen = i + 1;
                break;
            }
            else if (child.start >= value) {
                leftChildLen = i;
                break;
            }
        }
        const rightLen = this.children.length - leftChildLen;
        const rightChildren = this.children.splice(leftChildLen, rightLen);
        if (mid !== undefined) {
            rightChildren.unshift(mid);
        }
        const result = new RangeTree(value, this.end, this.delta, rightChildren);
        this.end = value;
        return result;
    }
    /**
     * Get the range coverages corresponding to the tree.
     *
     * The ranges are pre-order sorted.
     */
    toRanges() {
        const ranges = [];
        // Stack of parent trees and counts.
        const stack = [[this, 0]];
        while (stack.length > 0) {
            const [cur, parentCount] = stack.pop();
            const count = parentCount + cur.delta;
            ranges.push({ startOffset: cur.start, endOffset: cur.end, count });
            for (let i = cur.children.length - 1; i >= 0; i--) {
                stack.push([cur.children[i], count]);
            }
        }
        return ranges;
    }
}
exports.RangeTree = RangeTree;



  },
  "normalize": function (exports, require) {
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const compare_1 = require("./compare");
const range_tree_1 = require("./range-tree");
/**
 * Normalizes a process coverage.
 *
 * Sorts the scripts alphabetically by `url`.
 * Reassigns script ids: the script at index `0` receives `"0"`, the script at
 * index `1` receives `"1"` etc.
 * This does not normalize the script coverages.
 *
 * @param processCov Process coverage to normalize.
 */
function normalizeProcessCov(processCov) {
    processCov.result.sort(compare_1.compareScriptCovs);
    for (const [scriptId, scriptCov] of processCov.result.entries()) {
        scriptCov.scriptId = scriptId.toString(10);
    }
}
exports.normalizeProcessCov = normalizeProcessCov;
/**
 * Normalizes a process coverage deeply.
 *
 * Normalizes the script coverages deeply, then normalizes the process coverage
 * itself.
 *
 * @param processCov Process coverage to normalize.
 */
function deepNormalizeProcessCov(processCov) {
    for (const scriptCov of processCov.result) {
        deepNormalizeScriptCov(scriptCov);
    }
    normalizeProcessCov(processCov);
}
exports.deepNormalizeProcessCov = deepNormalizeProcessCov;
/**
 * Normalizes a script coverage.
 *
 * Sorts the function by root range (pre-order sort).
 * This does not normalize the function coverages.
 *
 * @param scriptCov Script coverage to normalize.
 */
function normalizeScriptCov(scriptCov) {
    scriptCov.functions.sort(compare_1.compareFunctionCovs);
}
exports.normalizeScriptCov = normalizeScriptCov;
/**
 * Normalizes a script coverage deeply.
 *
 * Normalizes the function coverages deeply, then normalizes the script coverage
 * itself.
 *
 * @param scriptCov Script coverage to normalize.
 */
function deepNormalizeScriptCov(scriptCov) {
    for (const funcCov of scriptCov.functions) {
        normalizeFunctionCov(funcCov);
    }
    normalizeScriptCov(scriptCov);
}
exports.deepNormalizeScriptCov = deepNormalizeScriptCov;
/**
 * Normalizes a function coverage.
 *
 * Sorts the ranges (pre-order sort).
 * TODO: Tree-based normalization of the ranges.
 *
 * @param funcCov Function coverage to normalize.
 */
function normalizeFunctionCov(funcCov) {
    funcCov.ranges.sort(compare_1.compareRangeCovs);
    const tree = range_tree_1.RangeTree.fromSortedRanges(funcCov.ranges);
    normalizeRangeTree(tree);
    funcCov.ranges = tree.toRanges();
}
exports.normalizeFunctionCov = normalizeFunctionCov;
/**
 * @internal
 */
function normalizeRangeTree(tree) {
    tree.normalize();
}
exports.normalizeRangeTree = normalizeRangeTree;



  },
  "merge": function (exports, require) {
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const normalize_1 = require("./normalize");
const range_tree_1 = require("./range-tree");
/**
 * Merges a list of process coverages.
 *
 * The result is normalized.
 * The input values may be mutated, it is not safe to use them after passing
 * them to this function.
 * The computation is synchronous.
 *
 * @param processCovs Process coverages to merge.
 * @return Merged process coverage.
 */
function mergeProcessCovs(processCovs) {
    if (processCovs.length === 0) {
        return { result: [] };
    }
    const urlToScripts = new Map();
    for (const processCov of processCovs) {
        for (const scriptCov of processCov.result) {
            let scriptCovs = urlToScripts.get(scriptCov.url);
            if (scriptCovs === undefined) {
                scriptCovs = [];
                urlToScripts.set(scriptCov.url, scriptCovs);
            }
            scriptCovs.push(scriptCov);
        }
    }
    const result = [];
    for (const scripts of urlToScripts.values()) {
        // assert: `scripts.length > 0`
        result.push(mergeScriptCovs(scripts));
    }
    const merged = { result };
    normalize_1.normalizeProcessCov(merged);
    return merged;
}
exports.mergeProcessCovs = mergeProcessCovs;
/**
 * Merges a list of matching script coverages.
 *
 * Scripts are matching if they have the same `url`.
 * The result is normalized.
 * The input values may be mutated, it is not safe to use them after passing
 * them to this function.
 * The computation is synchronous.
 *
 * @param scriptCovs Process coverages to merge.
 * @return Merged script coverage, or `undefined` if the input list was empty.
 */
function mergeScriptCovs(scriptCovs) {
    if (scriptCovs.length === 0) {
        return undefined;
    }
    else if (scriptCovs.length === 1) {
        const merged = scriptCovs[0];
        normalize_1.deepNormalizeScriptCov(merged);
        return merged;
    }
    const first = scriptCovs[0];
    const scriptId = first.scriptId;
    const url = first.url;
    const rangeToFuncs = new Map();
    for (const scriptCov of scriptCovs) {
        for (const funcCov of scriptCov.functions) {
            const rootRange = stringifyFunctionRootRange(funcCov);
            let funcCovs = rangeToFuncs.get(rootRange);
            if (funcCovs === undefined ||
                // if the entry in rangeToFuncs is function-level granularity and
                // the new coverage is block-level, prefer block-level.
                (!funcCovs[0].isBlockCoverage && funcCov.isBlockCoverage)) {
                funcCovs = [];
                rangeToFuncs.set(rootRange, funcCovs);
            }
            else if (funcCovs[0].isBlockCoverage && !funcCov.isBlockCoverage) {
                // if the entry in rangeToFuncs is block-level granularity, we should
                // not append function level granularity.
                continue;
            }
            funcCovs.push(funcCov);
        }
    }
    const functions = [];
    for (const funcCovs of rangeToFuncs.values()) {
        // assert: `funcCovs.length > 0`
        functions.push(mergeFunctionCovs(funcCovs));
    }
    const merged = { scriptId, url, functions };
    normalize_1.normalizeScriptCov(merged);
    return merged;
}
exports.mergeScriptCovs = mergeScriptCovs;
/**
 * Returns a string representation of the root range of the function.
 *
 * This string can be used to match function with same root range.
 * The string is derived from the start and end offsets of the root range of
 * the function.
 * This assumes that `ranges` is non-empty (true for valid function coverages).
 *
 * @param funcCov Function coverage with the range to stringify
 * @internal
 */
function stringifyFunctionRootRange(funcCov) {
    const rootRange = funcCov.ranges[0];
    return `${rootRange.startOffset.toString(10)};${rootRange.endOffset.toString(10)}`;
}
/**
 * Merges a list of matching function coverages.
 *
 * Functions are matching if their root ranges have the same span.
 * The result is normalized.
 * The input values may be mutated, it is not safe to use them after passing
 * them to this function.
 * The computation is synchronous.
 *
 * @param funcCovs Function coverages to merge.
 * @return Merged function coverage, or `undefined` if the input list was empty.
 */
function mergeFunctionCovs(funcCovs) {
    if (funcCovs.length === 0) {
        return undefined;
    }
    else if (funcCovs.length === 1) {
        const merged = funcCovs[0];
        normalize_1.normalizeFunctionCov(merged);
        return merged;
    }
    const functionName = funcCovs[0].functionName;
    const trees = [];
    for (const funcCov of funcCovs) {
        // assert: `fn.ranges.length > 0`
        // assert: `fn.ranges` is sorted
        trees.push(range_tree_1.RangeTree.fromSortedRanges(funcCov.ranges));
    }
    // assert: `trees.length > 0`
    const mergedTree = mergeRangeTrees(trees);
    normalize_1.normalizeRangeTree(mergedTree);
    const ranges = mergedTree.toRanges();
    const isBlockCoverage = !(ranges.length === 1 && ranges[0].count === 0);
    const merged = { functionName, ranges, isBlockCoverage };
    // assert: `merged` is normalized
    return merged;
}
exports.mergeFunctionCovs = mergeFunctionCovs;
/**
 * @precondition Same `start` and `end` for all the trees
 */
function mergeRangeTrees(trees) {
    if (trees.length <= 1) {
        return trees[0];
    }
    const first = trees[0];
    let delta = 0;
    for (const tree of trees) {
        delta += tree.delta;
    }
    const children = mergeRangeTreeChildren(trees);
    return new range_tree_1.RangeTree(first.start, first.end, delta, children);
}
class RangeTreeWithParent {
    constructor(parentIndex, tree) {
        this.parentIndex = parentIndex;
        this.tree = tree;
    }
}
class StartEvent {
    constructor(offset, trees) {
        this.offset = offset;
        this.trees = trees;
    }
    static compare(a, b) {
        return a.offset - b.offset;
    }
}
class StartEventQueue {
    constructor(queue) {
        this.queue = queue;
        this.nextIndex = 0;
        this.pendingOffset = 0;
        this.pendingTrees = undefined;
    }
    static fromParentTrees(parentTrees) {
        const startToTrees = new Map();
        for (const [parentIndex, parentTree] of parentTrees.entries()) {
            for (const child of parentTree.children) {
                let trees = startToTrees.get(child.start);
                if (trees === undefined) {
                    trees = [];
                    startToTrees.set(child.start, trees);
                }
                trees.push(new RangeTreeWithParent(parentIndex, child));
            }
        }
        const queue = [];
        for (const [startOffset, trees] of startToTrees) {
            queue.push(new StartEvent(startOffset, trees));
        }
        queue.sort(StartEvent.compare);
        return new StartEventQueue(queue);
    }
    setPendingOffset(offset) {
        this.pendingOffset = offset;
    }
    pushPendingTree(tree) {
        if (this.pendingTrees === undefined) {
            this.pendingTrees = [];
        }
        this.pendingTrees.push(tree);
    }
    next() {
        const pendingTrees = this.pendingTrees;
        const nextEvent = this.queue[this.nextIndex];
        if (pendingTrees === undefined) {
            this.nextIndex++;
            return nextEvent;
        }
        else if (nextEvent === undefined) {
            this.pendingTrees = undefined;
            return new StartEvent(this.pendingOffset, pendingTrees);
        }
        else {
            if (this.pendingOffset < nextEvent.offset) {
                this.pendingTrees = undefined;
                return new StartEvent(this.pendingOffset, pendingTrees);
            }
            else {
                if (this.pendingOffset === nextEvent.offset) {
                    this.pendingTrees = undefined;
                    for (const tree of pendingTrees) {
                        nextEvent.trees.push(tree);
                    }
                }
                this.nextIndex++;
                return nextEvent;
            }
        }
    }
}
function mergeRangeTreeChildren(parentTrees) {
    const result = [];
    const startEventQueue = StartEventQueue.fromParentTrees(parentTrees);
    const parentToNested = new Map();
    let openRange;
    while (true) {
        const event = startEventQueue.next();
        if (event === undefined) {
            break;
        }
        if (openRange !== undefined && openRange.end <= event.offset) {
            result.push(nextChild(openRange, parentToNested));
            openRange = undefined;
        }
        if (openRange === undefined) {
            let openRangeEnd = event.offset + 1;
            for (const { parentIndex, tree } of event.trees) {
                openRangeEnd = Math.max(openRangeEnd, tree.end);
                insertChild(parentToNested, parentIndex, tree);
            }
            startEventQueue.setPendingOffset(openRangeEnd);
            openRange = { start: event.offset, end: openRangeEnd };
        }
        else {
            for (const { parentIndex, tree } of event.trees) {
                if (tree.end > openRange.end) {
                    const right = tree.split(openRange.end);
                    startEventQueue.pushPendingTree(new RangeTreeWithParent(parentIndex, right));
                }
                insertChild(parentToNested, parentIndex, tree);
            }
        }
    }
    if (openRange !== undefined) {
        result.push(nextChild(openRange, parentToNested));
    }
    return result;
}
function insertChild(parentToNested, parentIndex, tree) {
    let nested = parentToNested.get(parentIndex);
    if (nested === undefined) {
        nested = [];
        parentToNested.set(parentIndex, nested);
    }
    nested.push(tree);
}
function nextChild(openRange, parentToNested) {
    const matchingTrees = [];
    for (const nested of parentToNested.values()) {
        if (nested.length === 1 && nested[0].start === openRange.start && nested[0].end === openRange.end) {
            matchingTrees.push(nested[0]);
        }
        else {
            matchingTrees.push(new range_tree_1.RangeTree(openRange.start, openRange.end, 0, nested));
        }
    }
    parentToNested.clear();
    return mergeRangeTrees(matchingTrees);
}



  },
  };
  const cache = {};
  const req = (n) => { const k = n.replace('./', ''); if (!cache[k]) { const e = {}; cache[k] = e; defs[k](e, req); } return cache[k]; };
  return req('./merge');
})();
// ---- end vendored ----
// ================================ coverage (jest's v8 provider semantics) =========================
// Each node process records V8 precise coverage and, at exit, appends the scripts of interest to
// $MATEST_COVERAGE_DIR/cov-w<worker>.json. `--coverage-report` merges the processes the way
// @bcoe/v8-coverage does, converts like v8-to-istanbul 9 (every line is a statement, every block range
// a branch, empty report for never-loaded files), then checks coverageThreshold like jest.
let COV = null;
async function covStart() {
  if (!process.env.MATEST_COVERAGE_DIR) return;
  const inspector = await import('node:inspector');
  const s = new inspector.Session(); s.connect();
  const post = (m, p) => new Promise((res, rej) => s.post(m, p || {}, (e, r) => (e ? rej(e) : res(r))));
  COV = { post, codes: {}, windows: [], loaded: new Set(), on: false };
}
function covFilter(cfg) {
  const root = cfg ? cfg.rootDir : process.cwd();
  const tests = cfg ? [...cfg.testMatch.map((g) => globRe(g)), ...cfg.testRegex.map((r) => new RegExp(r))] : DEFAULT_MATCH.map((g) => globRe(g));
  const ign = (cfg ? cfg.coveragePathIgnorePatterns : ['/node_modules/']).map((r) => new RegExp(r));
  const from = cfg && cfg.collectCoverageFrom ? cfg.collectCoverageFrom : null;
  const pos = from ? from.filter((g) => !g.startsWith('!')).map((g) => globRe(g, true)) : null;
  const neg = from ? from.filter((g) => g.startsWith('!')).map((g) => globRe(g.slice(1), true)) : [];
  const setup = new Set(cfg ? [...cfg.setupFiles, ...cfg.setupFilesAfterEnv] : []);
  const self = new URL(import.meta.url).pathname;
  return (p) => {
    if (p === self || p.includes(sep + '.matest' + sep)) return false;   // matest's own runtime + scratch
    if (!p.startsWith(root + sep) || p.includes(sep + 'node_modules' + sep)) return false;
    const rel = relative(root, p);
    if (pos) { if (!pos.some((r) => r.test(rel)) || neg.some((r) => r.test(rel))) return false; }
    else if (tests.some((r) => r.test(p))) return false;
    if (ign.some((r) => r.test(p)) || setup.has(p) || /__mocks__/.test(p)) return false;
    return true;
  };
}
// One coverage window per test file, as jest (collect-v8-coverage): counters restart when the file
// starts, and at its end only the files this test file itself loaded are credited (jest filters by
// URL, against its runtime's module list). V8 shares compiled scripts between files, so URL is the key.
// start/stop per test file exactly like collect-v8-coverage (startInstrumenting/stopInstrumenting)
async function covReset() {
  if (!COV) return;
  COV.loaded = new Set();
  await COV.post('Profiler.enable');
  await COV.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  COV.on = true;
}
async function covWindow() {
  if (!COV || !COV.on) return;
  const { result } = await COV.post('Profiler.takePreciseCoverage');
  await COV.post('Profiler.stopPreciseCoverage');
  await COV.post('Profiler.disable');
  COV.on = false;
  const keep = covFilter(JEST);
  const scripts = [];
  for (const sc of result) {
    let p = sc.url.startsWith('file://') ? decodeURIComponent(sc.url.slice(7)) : sc.url;
    if (!COV.loaded.has(p) || !keep(p)) continue;
    const ours = COMPILED.has(p);
    if (!COV.codes[p]) { if (ours) COV.codes[p] = COMPILED.get(p); else { try { COV.codes[p] = readFileSync(p, 'utf8'); } catch { continue; } } }
    scripts.push({ path: p, wrap: ours ? WRAP.length : 0, functions: sc.functions });
  }
  if (scripts.length) COV.windows.push(scripts);
}
async function covDump() {
  if (!COV) return;
  await covWindow();
  const f = join(process.env.MATEST_COVERAGE_DIR, 'cov-w' + (process.env.MATEST_WORKER_ID || '1') + '.json');
  let prev = { run: '', procs: [] };
  try { prev = JSON.parse(readFileSync(f, 'utf8')); } catch {}
  const run = process.env.MATEST_COV_RUN || '';
  const procs = prev.run === run ? prev.procs : [];
  const codes = prev.run === run ? prev.codes || {} : {};
  Object.assign(codes, COV.codes);
  procs.push(...COV.windows);
  const { writeFileSync, mkdirSync } = await import('node:fs');
  mkdirSync(process.env.MATEST_COVERAGE_DIR, { recursive: true });
  writeFileSync(f, JSON.stringify({ run, codes, procs }));
}
// merged count at an offset: innermost range containing it, summed over processes
function countAt(fns, off) {
  let best = null;
  for (const fn of fns) for (const r of fn.ranges) if (r.startOffset <= off && off < r.endOffset && (!best || r.endOffset - r.startOffset <= best.endOffset - best.startOffset)) best = r;
  return best ? best.count : 0;
}
function mergeScripts(list) {
  if (list.length === 1) return list[0];
  const byKey = new Map();
  for (const sc of list) for (const fn of sc.functions) {
    const r0 = fn.ranges[0], k = r0.startOffset + ':' + r0.endOffset;
    let m = byKey.get(k);
    if (!m) { m = { functionName: fn.functionName, isBlockCoverage: fn.isBlockCoverage, ranges: new Map() }; byKey.set(k, m); }
    m.isBlockCoverage = m.isBlockCoverage || fn.isBlockCoverage;
    for (const r of fn.ranges) m.ranges.set(r.startOffset + ':' + r.endOffset, r);
  }
  const functions = [];
  for (const m of byKey.values()) {
    const ranges = [...m.ranges.values()].map((r) => ({ startOffset: r.startOffset, endOffset: r.endOffset, count: list.reduce((a, sc) => a + countAt(sc.functions, r.startOffset), 0) }))
      .sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
    functions.push({ functionName: m.functionName, isBlockCoverage: m.isBlockCoverage, ranges });
  }
  functions.sort((a, b) => a.ranges[0].startOffset - b.ranges[0].startOffset || b.ranges[0].endOffset - a.ranges[0].endOffset);
  return { ...list[0], functions };
}
function toIstanbul(code, wrap, functions, empty) {
  const lines = [];
  let off = 0;
  for (const [i, s] of code.split(/(?<=\r?\n)/u).entries()) {
    const nl = (s.match(/\r?\n$/u) || [''])[0].length;
    lines.push({ line: i + 1, start: off, end: off + s.length - nl, count: 1, ignore: false, text: s });
    off += s.length;
  }
  // c8/v8 ignore comments, as v8-to-istanbul
  let ic = 0, all = false;
  for (const L of lines) {
    if (ic > 0) { L.ignore = true; ic--; } else if (all) L.ignore = true;
    const t = L.text;
    let m = t.match(/^\W*\/\* (?:[cv]8|node:coverage) ignore next (\d+)/);
    if (m) { L.ignore = true; ic = +m[1]; continue; }
    if (/^\W*\/\* (?:[cv]8|node:coverage) ignore next/.test(t)) { L.ignore = true; ic = 1; continue; }
    if (/\/\* ([cv]8|node:coverage) ignore next/.test(t)) { L.ignore = true; continue; }
    m = t.match(/\/\* [c|v]8 ignore (start|stop)/);
    if (m) { L.ignore = true; all = m[1] === 'start'; ic = 0; }
  }
  const br = [], fnc = [], brLines = [];
  if (empty) { for (const L of lines) L.count = 0; br.push(0); fnc.push(0); }
  else for (const fn of functions) fn.ranges.forEach((r, i) => {
    const s = Math.max(0, r.startOffset - wrap), e = Math.max(0, r.endOffset - wrap);
    const hit = lines.filter((L) => L.start <= e && L.end >= s);   // sliceRange
    if (!hit.length) return;
    if (fn.isBlockCoverage) { br.push(r.count); if (r.count === 0) brLines.push(hit[0].line); if (fn.functionName && i === 0) fnc.push(r.count); }
    else if (fn.functionName) fnc.push(r.count);
    for (const L of hit) if (s <= L.start && e >= L.end && !L.ignore) L.count = r.count;
  });
  const st = lines.map((L) => (L.ignore ? 1 : L.count));
  const unc = lines.filter((L, i) => st[i] === 0).map((L) => L.line);
  // like istanbul's text reporter: with no uncovered line, show the lines of uncovered branches
  return { statements: st, branches: br, functions: fnc, uncovered: unc.length ? unc : [...new Set(brLines)].sort((a, b) => a - b) };
}
const pct = (c, t) => (t === 0 ? 100 : Math.floor((1000 * 100 * c) / t / 10) / 100);
function summarize(d) {
  const m = (arr) => ({ total: arr.length, covered: arr.filter((x) => x > 0).length });
  const s = m(d.statements), b = m(d.branches), f = m(d.functions);
  const o = { lines: { ...s }, statements: { ...s }, branches: b, functions: f };
  for (const k of Object.keys(o)) { o[k].skipped = 0; o[k].pct = pct(o[k].covered, o[k].total); }
  return o;
}
function addSum(a, b) { for (const k of ['lines', 'statements', 'branches', 'functions']) { a[k].total += b[k].total; a[k].covered += b[k].covered; a[k].pct = pct(a[k].covered, a[k].total); } return a; }
const zeroSum = () => ({ lines: { total: 0, covered: 0, skipped: 0, pct: 100 }, statements: { total: 0, covered: 0, skipped: 0, pct: 100 }, branches: { total: 0, covered: 0, skipped: 0, pct: 100 }, functions: { total: 0, covered: 0, skipped: 0, pct: 100 } });
function walkFiles(root, keep) {
  const outF = [];
  const walk = (d) => { let es; try { es = readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = join(d, e.name); if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '.git') walk(p); } else if (/\.(c|m)?[jt]sx?$/.test(e.name) && keep(p)) outF.push(p); } };
  walk(root);
  return outF;
}
async function coverageReport() {
  const dir = process.env.MATEST_COVERAGE_DIR, run = process.env.MATEST_COV_RUN || '';
  const cfg = JEST;
  const root = cfg ? cfg.rootDir : process.cwd();
  const per = new Map();
  for (const n of readdirSync(dir)) {
    if (!/^cov-w\d+\.json$/.test(n)) continue;
    let d; try { d = JSON.parse(readFileSync(join(dir, n), 'utf8')); } catch { continue; }
    if (d.run !== run) continue;
    for (const proc of d.procs) for (const sc of proc) { if (!per.has(sc.path)) per.set(sc.path, []); per.get(sc.path).push({ ...sc, code: d.codes[sc.path] }); }
  }
  const files = {};
  for (const [p, list] of per) {
    // each window is one "process" to mergeProcessCovs, exactly as jest passes one per test file
    const merged = V8COV.mergeProcessCovs(list.map((sc) => ({ result: [{ scriptId: '0', url: p, functions: JSON.parse(JSON.stringify(sc.functions)) }] })));
    const sc = merged.result[0];
    files[p] = toIstanbul(list[0].code, list[0].wrap, sc.functions, false);
  }
  if (cfg && cfg.collectCoverageFrom) for (const p of walkFiles(root, covFilter(cfg))) if (!files[p]) files[p] = toIstanbul(readFileSync(p, 'utf8'), 0, [], true);
  const sums = {};
  const total = zeroSum();
  for (const p of Object.keys(files).sort()) { sums[p] = summarize(files[p]); addSum(total, sums[p]); }
  // text table on stderr
  const row = (name, s, unc) => `${name.padEnd(48).slice(0, 60)} | ${String(s.statements.pct).padStart(7)} | ${String(s.branches.pct).padStart(8)} | ${String(s.functions.pct).padStart(7)} | ${String(s.lines.pct).padStart(7)} | ${unc}`;
  const lines = [row('File', { statements: { pct: '% Stmts' }, branches: { pct: '% Branch' }, functions: { pct: '% Funcs' }, lines: { pct: '% Lines' } }, 'Uncovered Line #s'), row('All files', total, '')];
  const ranges = (ls) => { const o = []; for (let i = 0; i < ls.length; i++) { let j = i; while (j + 1 < ls.length && ls[j + 1] === ls[j] + 1) j++; o.push(i === j ? '' + ls[i] : ls[i] + '-' + ls[j]); i = j; } return o.join(','); };
  for (const p of Object.keys(sums).sort()) lines.push(row(' ' + relative(root, p), sums[p], ranges(files[p].uncovered).slice(0, 60)));
  process.stderr.write(lines.join('\n') + '\n');
  // thresholds, as jest: path keys (file, dir or glob) check their own files; global covers the rest
  const fails = [];
  const th = (cfg && cfg.coverageThreshold) || {};
  const claimed = new Set();
  const check = (label, sum, t) => {
    for (const k of ['statements', 'branches', 'lines', 'functions']) {
      if (t[k] === undefined) continue;
      if (t[k] < 0) { const unc = sum[k].total - sum[k].covered; if (-t[k] < unc) fails.push(`Jest: "${label}" coverage threshold for ${k} (${t[k]}) not met: ${unc} uncovered`); }
      else if (sum[k].pct < t[k]) fails.push(`Jest: "${label}" coverage threshold for ${k} (${t[k]}%) not met: ${sum[k].pct}%`);
    }
  };
  for (const [key, t] of Object.entries(th)) {
    if (key === 'global') continue;
    const a = resolve(root, key);
    let matched = Object.keys(sums).filter((p) => p === a || p.startsWith(a.endsWith(sep) ? a : a + sep));
    if (!matched.length && /[*?{[]/.test(key)) { const re = globRe(key.replace(/^\.\//, ''), true); matched = Object.keys(sums).filter((p) => re.test(relative(root, p))); }
    if (!matched.length) { fails.push(`Jest: Coverage data for ${key} was not found.`); continue; }
    matched.forEach((p) => claimed.add(p));
    if (existsSync(a) && statSync(a).isFile()) check(key, sums[a], t);
    else for (const p of matched) check(relative(root, p), sums[p], t);
  }
  if (th.global) { const g = zeroSum(); for (const p of Object.keys(sums)) if (!claimed.has(p)) addSum(g, sums[p]); check('global', g, th.global); }
  for (const f of fails) process.stderr.write(f + '\n');
  if (cfg && cfg.coverageProvider !== 'v8') process.stderr.write("matest: coverage is measured like jest's coverageProvider 'v8'; this jest config uses '" + cfg.coverageProvider + "' (istanbul), whose percentages differ (usually lower), so thresholds tuned for it may not carry over\n");
  const outDir = process.env.MATEST_COVERAGE_OUT || (cfg ? cfg.coverageDirectory : join(process.cwd(), 'coverage'));
  const { writeFileSync, mkdirSync } = await import('node:fs');
  mkdirSync(outDir, { recursive: true });
  const summary = { total };
  for (const p of Object.keys(sums)) summary[p] = sums[p];
  writeFileSync(join(outDir, 'coverage-summary.json'), JSON.stringify(summary));
  process.stdout.write(JSON.stringify({ provider: 'v8', config_provider: cfg ? cfg.coverageProvider : 'v8', files: Object.keys(sums).length, total: { lines: total.lines.pct, statements: total.statements.pct, branches: total.branches.pct, functions: total.functions.pct }, thresholds_ok: fails.length === 0, threshold_failures: fails, summary_json: relative(process.cwd(), join(outDir, 'coverage-summary.json')) }) + '\n');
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
if (mode === '--coverage-report') { await coverageReport(); process.exit(0); }
await covStart();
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
  await covDump();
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
  await covDump();
  process.exit(0);
}
