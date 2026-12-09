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
const show = (v) => (typeof v === 'string' ? JSON.stringify(v) : isAsym(v) ? (v.toAsymmetricMatcher ? v.toAsymmetricMatcher() : v.toString()) : inspect(v, { depth: 4, breakLength: Infinity }));
const tag = (v) => Object.prototype.toString.call(v);
const ASYM = Symbol.for('jest.asymmetricMatcher');
const isAsym = (v) => !!v && (typeof v === 'object' || typeof v === 'function') && v.$$typeof === ASYM && typeof v.asymmetricMatch === 'function';
class Fail extends Error { constructor(msg, expected, actual) { super(msg); this.expected = expected; this.actual = actual; } }

// ================================ jest config ================================================
const DEFAULT_MATCH = ['**/__tests__/**/*.[jt]s?(x)', '**/?(*.)+(spec|test).[jt]s?(x)'];
async function loadJestConfig(root, explicit, inherited) {
  let raw = null, from = '';
  const cfgName = explicit !== undefined ? explicit : process.env.MATEST_JEST_CONFIG;
  const named = cfgName && cfgName !== 'package.json' ? [cfgName] : [];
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
  return normalizeJest(raw, from, from ? dirname(from) : root, inherited);
}
async function normalizeJest(raw, from, root, inherited) {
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
    testEnvironmentOptions: raw.testEnvironmentOptions || {},
    testURL: raw.testURL || null,
    maxWorkers: raw.maxWorkers, testEnvironment: raw.testEnvironment || 'node',
    fakeTimers: raw.fakeTimers || (raw.timers === 'fake' || raw.timers === 'modern' ? { enableGlobally: true } : {}),
    rawTransform: raw.transform, preset: raw.preset || null,
    hoist: !(raw.transform && typeof raw.transform === 'object' && !Object.values(raw.transform).some((t) => /babel-jest/.test([].concat(t)[0]))),
    projects: raw.projects || null, globals: raw.globals || {},
    collectCoverageFrom: raw.collectCoverageFrom || null,
    collectCoverage: !!raw.collectCoverage,
    coveragePathIgnorePatterns: (raw.coveragePathIgnorePatterns || ['/node_modules/']).map(rd),
    coverageThreshold: raw.coverageThreshold || null,
    coverageDirectory: abs(raw.coverageDirectory || 'coverage'),
    coverageProvider: raw.coverageProvider || 'babel',
    coverageReporters: raw.coverageReporters || null,
    snapshotSerializers: (raw.snapshotSerializers || []).map(rd),
    unsupported: ['projects', 'globalSetup', 'globalTeardown', 'testRunner'].filter((k) => raw[k] && raw[k].length !== 0),
  };
  if (!/^(node|jsdom)$|jest-environment-(node|jsdom)/.test(c.testEnvironment)) c.unsupported.push('testEnvironment=' + c.testEnvironment);
  c.displayName = typeof raw.displayName === 'string' ? raw.displayName : raw.displayName && raw.displayName.name;
  c.unsupported = c.unsupported.filter((u) => u !== 'projects');
  // projects: each entry (a directory glob, a config file, or an inline object) is its own config;
  // global options (coverage, reporters, maxWorkers, ...) stay on the root config, as in jest
  if (Array.isArray(raw.projects) && raw.projects.length && !inherited) {
    c.projectList = [];
    for (const e of raw.projects) {
      if (e && typeof e === 'object') { c.projectList.push(await normalizeJest({ rootDir, ...e }, from, rootDir, c)); continue; }
      const pat = rd(e);
      const paths = /[*?{[]/.test(pat) ? expandDirGlob(resolve(rootDir, pat)) : [resolve(rootDir, pat)];
      for (const p of paths) {
        let pc = null;
        if (existsSync(p) && statSync(p).isDirectory()) pc = await loadJestConfig(p, '', c);
        else if (existsSync(p)) pc = await loadJestConfig(dirname(p), p, c);
        if (!pc && existsSync(p) && statSync(p).isDirectory()) pc = await normalizeJest({}, '', p, c);
        if (pc) c.projectList.push(pc);
      }
    }
  }
  return c;
}
function expandDirGlob(pat) {
  const re = globRe(pat, true);
  const base = pat.slice(0, pat.search(/[*?{[]/)).replace(/[^/]*$/, '');
  const outd = [];
  const walk = (d, depth) => { if (depth > 6) return; let es; try { es = readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { if (e.name === 'node_modules' || e.name.startsWith('.')) continue; const p = join(d, e.name); if (re.test(p) && (e.isDirectory() || e.isFile())) outd.push(p); if (e.isDirectory()) walk(p, depth + 1); } };
  walk(base || '/', 0);
  return outd.sort();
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
  ck.runAll = () => { let n = 0, t; ck.runTicks(); while ((t = next(Infinity))) { if (++n > ck.limit) throw new Error('Aborting after running ' + ck.limit + ' timers, assuming an infinite loop! Last timer: ' + t.type + ' ' + t.ms + 'ms ' + String(t.cb).replace(/\s+/g, ' ').slice(0, 160)); fire(t); ck.runTicks(); } };
  ck.runAllAsync = async () => { let n = 0, t; await yieldReal(); while ((t = next(Infinity))) { if (++n > ck.limit) throw new Error('Aborting after running ' + ck.limit + ' timers, assuming an infinite loop!'); fire(t); await yieldReal(); } };
  ck.runPending = () => { const ids = new Set(ck.timers.keys()); const end = Math.max(ck.now, ...[...ck.timers.values()].map((t) => t.at)); let t; while ((t = next(end)) && ids.has(t.id)) { ids.delete(t.id); fire(t); } };
  ck.runPendingAsync = async () => { const ids = new Set(ck.timers.keys()); const end = Math.max(ck.now, ...[...ck.timers.values()].map((t) => t.at)); let t; await yieldReal(); while ((t = next(end)) && ids.has(t.id)) { ids.delete(t.id); fire(t); await yieldReal(); } };
  ck.toNext = (steps = 1) => { for (let i = 0; i < steps; i++) { const t = next(Infinity); if (!t) break; ck.advance(t.at - ck.now); } };
  return ck;
}

// ================================ snapshots ===================================================
// jest-snapshot 29: serialize with pretty-format (snapshotFormat {escapeString:false, printBasicPrototype:false},
// escapeRegex, printFunctionName:false, indent 2), extra line breaks around multi-line values, keys
// "<test name> <n>", files __snapshots__/<test file>.snap with keys in natural order.
const SNAP_HEADER = '// Jest Snapshot v1, https://goo.gl/fbAQLP';
const snapSerialize = (v, plugins) => PF.format(v, { escapeRegex: true, indent: 2, plugins: plugins || PF.plugins, printFunctionName: false, escapeString: false, printBasicPrototype: false }).replace(/\r\n|\r/g, '\n');
const extraBreaks = (s) => (s.includes('\n') ? `\n${s}\n` : s);
const noExtraBreaks = (s) => (s.length > 2 && s.startsWith('\n') && s.endsWith('\n') ? s.slice(1, -1) : s);
const btick = (s) => '`' + s.replace(/`|\\|\$\{/g, '\\$&') + '`';
function isCI() { const e = process.env; return !!(e.CI && e.CI !== 'false') || !!(e.CONTINUOUS_INTEGRATION || e.BUILD_NUMBER || e.RUN_ID || e.GITHUB_ACTIONS || e.GITLAB_CI); }
function snapUpdateMode() {
  const u = process.env.MATEST_SNAPSHOT_UPDATE;
  if (u === 'all') return 'all';
  const ci = process.env.MATEST_CI !== undefined ? process.env.MATEST_CI === '1' : isCI();
  return ci ? 'none' : 'new';
}
function deepMerge(target, source) {
  const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
  const isAnyish = (x) => isAsym(x) && ['Any', 'Anything'].includes(x.toString());
  if (Array.isArray(target) && Array.isArray(source)) { const o = Array.from(target); source.forEach((s, i) => { const t = o[i]; o[i] = Array.isArray(t) && Array.isArray(s) ? deepMerge(t, s) : isObj(t) && !isAnyish(s) ? deepMerge(t, s) : s; }); return o; }
  if (isObj(target) && isObj(source)) { const o = { ...target }; for (const k of Object.keys(source)) o[k] = isObj(source[k]) && !source[k].$$typeof ? (k in target ? deepMerge(target[k], source[k]) : source[k]) : Array.isArray(source[k]) ? deepMerge(target[k], source[k]) : source[k]; return o; }
  return Array.isArray(target) ? source : target;
}
function lineDiff(a, b) {
  const x = String(a).split('\n'), y = String(b).split('\n'), out = [];
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) { if (x[i] === y[i]) out.push('  ' + x[i]); else { if (x[i] !== undefined) out.push('- ' + x[i]); if (y[i] !== undefined) out.push('+ ' + y[i]); } }
  return out.join('\n');
}
function stripAddedIndentation(snapshot) {
  const lines = snapshot.split('\n');
  if (lines.length <= 2) return snapshot;
  if (lines[0].trim() !== '' || lines[lines.length - 1].trim() !== '') return snapshot;
  const indentation = lines[1].match(/^\s*/)[0];
  for (let i = 1; i < lines.length - 1; i++) {
    if (lines[i] !== '') { if (lines[i].indexOf(indentation) !== 0) return snapshot; lines[i] = lines[i].substring(indentation.length); }
  }
  lines[lines.length - 1] = '';
  return lines.join('\n');
}
function makeSnapState(testFile) {
  const path = join(dirname(testFile), '__snapshots__', basename(testFile) + '.snap');
  const update = snapUpdateMode();
  const data = Object.create(null);
  let existed = existsSync(path);
  if (existed) { try { new Function('exports', readFileSync(path, 'utf8'))(data); } catch {} }
  const unchecked = new Set(Object.keys(data));
  const counters = new Map();
  const inlines = [];
  const S = { plugins: PF.plugins.slice(), path, update, added: 0, updated: 0, matched: 0, unmatched: 0, removed: 0, dirty: false };
  const next = (name) => { const c = (counters.get(name) || 0) + 1; counters.set(name, c); return c; };
  S.fail = (name) => { const c = next(name); unchecked.delete(name + ' ' + c); };
  S.markChecked = (name) => { for (const k of [...unchecked]) if (k.replace(/ \d+$/, '') === name) unchecked.delete(k); };
  S.match = (name, received, isInline, inlineSnap, site) => {
    const count = next(name), key = name + ' ' + count;
    if (!(isInline && data[key] !== undefined)) unchecked.delete(key);
    const rec = extraBreaks(snapSerialize(received, S.plugins));
    const expected = isInline ? (inlineSnap === undefined ? undefined : stripAddedIndentation(inlineSnap)) : data[key];
    const pass = expected === rec || (isInline && expected !== undefined && noExtraBreaks(expected) === noExtraBreaks(rec));
    const has = expected !== undefined;
    const persisted = isInline || existed;
    if (pass && !isInline) data[key] = rec;
    const write = () => { if (isInline) { if (site) inlines.push({ site, value: rec }); } else data[key] = rec; S.dirty = true; };
    if ((has && update === 'all') || ((!has || !persisted) && (update === 'new' || update === 'all'))) {
      if (update === 'all') { if (!pass) { if (has) S.updated++; else S.added++; write(); } else S.matched++; }
      else { write(); S.added++; }
      return { pass: true, key };
    }
    if (!pass) { S.unmatched++; return { pass: false, key, actual: noExtraBreaks(rec), expected: has ? noExtraBreaks(expected) : undefined }; }
    S.matched++;
    return { pass: true, key };
  };
  S.save = () => {
    if (update === 'all' && unchecked.size) { for (const k of unchecked) { delete data[k]; S.removed++; } S.dirty = true; }
    const keys = Object.keys(data);
    const { writeFileSync, mkdirSync, unlinkSync } = realRequire('node:fs');
    if ((S.dirty || unchecked.size) && keys.length) {   // jest rewrites (re-sorted) whenever keys went unchecked
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${SNAP_HEADER}\n\n${keys.sort(PF.naturalCompare).map((k) => `exports[${btick(k)}] = ${btick(data[k].replace(/\r\n|\r/g, '\n'))};`).join('\n\n')}\n`);
    } else if (!keys.length && existed && update === 'all') { unlinkSync(path); }
    if (inlines.length) writeInlineSnapshots(testFile, inlines);
    return { file: relative(process.cwd(), path), added: S.added, updated: S.updated, matched: S.matched, unmatched: S.unmatched, removed: S.removed, obsolete: update === 'all' ? 0 : unchecked.size };
  };
  return S;
}
// inline snapshots: splice a template literal into the matcher call (jest formats with prettier; matest
// indents the value two spaces past the line the call is on)
function writeInlineSnapshots(testFile, inlines) {
  const { writeFileSync } = realRequire('node:fs');
  let src = readFileSync(testFile, 'utf8');
  const { ast } = istParse(src.startsWith('#!') ? '//' + src.slice(2) : src);
  const calls = [];
  (function walk(n) {
    if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && !n.callee.computed && /^(toMatchInlineSnapshot|toThrowErrorMatchingInlineSnapshot)$/.test(n.callee.property.name)) calls.push(n);
    for (const k of Object.keys(n)) { const v = n[k]; for (const c of Array.isArray(v) ? v : [v]) if (c && typeof c === 'object' && typeof c.type === 'string') walk(c); }
  })(ast);
  const edits = [];
  for (const { site, value } of inlines) {
    const call = calls.find((c) => c.callee.property.loc.start.line === site.line && c.callee.property.loc.start.column === site.column);
    if (!call) { process.stderr.write(`matest: could not locate the inline snapshot call at ${basename(testFile)}:${site.line}\n`); continue; }
    const lineStart = src.lastIndexOf('\n', call.start) + 1;
    const indent = src.slice(lineStart).match(/^[ \t]*/)[0];
    const body = value.includes('\n') ? '\n' + noExtraBreaks(value).split('\n').map((l) => (l ? indent + '  ' + l : l)).join('\n') + '\n' + indent : value;
    const lit = btick(body);
    const isMatch = call.callee.property.name === 'toMatchInlineSnapshot';
    const last = call.arguments[call.arguments.length - 1];
    const lastIsSnap = last && (last.type === 'TemplateLiteral' || (last.type === 'Literal' && typeof last.value === 'string'));
    if (lastIsSnap) edits.push({ start: last.start, end: last.end, text: lit });
    else if (call.arguments.length && isMatch) edits.push({ start: last.end, end: last.end, text: ', ' + lit });
    else { const open = src.indexOf('(', call.callee.end); edits.push({ start: open + 1, end: open + 1, text: lit }); }
  }
  edits.sort((a, b) => b.start - a.start);
  for (const e of edits) src = src.slice(0, e.start) + e.text + src.slice(e.end);
  writeFileSync(testFile, src);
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
  // shaped like jest's AsymmetricMatcher classes (toString names, toAsymmetricMatcher), which is what
  // pretty-format's AsymmetricMatcher plugin prints in snapshots
  const asym = (str, sample, match, inverse, display) => ({ $$typeof: ASYM, sample, inverse: !!inverse, asymmetricMatch: (o) => { const r = match(o); return inverse ? !r : r; }, toString: () => str, toAsymmetricMatcher: () => (display || str), getExpectedType() { return 'any'; } });
  const fnName = (f) => (f && f.name) || (String(f).match(/^(?:async )?function\s*([\w$]*)/) || [])[1] || 'anonymous';
  const asymFactories = (inv) => ({
    anything: () => asym('Anything', undefined, (o) => o != null, inv),
    any: (C) => { if (C === undefined) throw new TypeError('any() expects to be passed a constructor function. Please pass one or use anything() to match any object.'); return asym('Any', C, (o) => isA(C, o), inv, `Any<${fnName(C)}>`); },
    objectContaining: (s) => asym(`Object${inv ? 'Not' : ''}Containing`, s, (o) => o != null && typeof o === 'object' && ownKeys(s, true).every((k) => hasProp(o, k) && equals(o[k], s[k], false)), inv),
    arrayContaining: (s) => asym(`Array${inv ? 'Not' : ''}Containing`, s, (o) => Array.isArray(o) && s.every((x) => o.some((y) => equals(y, x, false))), inv),
    stringContaining: (s) => asym(`String${inv ? 'Not' : ''}Containing`, s, (o) => typeof o === 'string' && o.includes(s), inv),
    stringMatching: (s) => { const re = typeof s === 'string' ? new RegExp(s) : s; return asym(`String${inv ? 'Not' : ''}Matching`, re, (o) => typeof o === 'string' && re.test(o), inv); },
    closeTo: (n, d = 2) => asym(`Number${inv ? 'Not' : ''}CloseTo`, n, (o) => typeof o === 'number' && Math.abs(o - n) < Math.pow(10, -d) / 2, inv, `Number${inv ? 'Not' : ''}CloseTo ${n} (${d} digit${d === 1 ? '' : 's'})`),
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
      toHaveBeenCalledOnce: () => { needMock(actual, 'toHaveBeenCalledOnce'); chk(calls().length === 1, `expected one call, got ${calls().length}`, 1, calls().length); },
      toHaveBeenCalledExactlyOnceWith: (...a) => { needMock(actual, 'toHaveBeenCalledExactlyOnceWith'); chk(calls().length === 1 && equals(calls()[0], a, false), `expected exactly one call with ${show(a)}; calls: ${show(calls())}`, a, calls()); },
      toBeTypeOf: (t) => chk(typeof actual === t, `expected ${show(actual)} to be type of ${t}`, t, typeof actual),
      toSatisfy: (fn) => chk(!!fn(actual), `expected ${show(actual)} to satisfy the predicate`, 'predicate', actual),
      toBeOneOf: (arr) => chk(arr.some((x) => equals(actual, x, false)), `expected ${show(actual)} to be one of ${show(arr)}`, arr),
      toHaveBeenCalledBefore: (other) => { needMock(actual, 'toHaveBeenCalledBefore'); const a = actual.mock.invocationCallOrder[0], b = other.mock.invocationCallOrder[0]; chk(a !== undefined && (b === undefined || a < b), 'expected the mock to have been called before the other', 'before', 'after'); },
      toHaveBeenCalledAfter: (other) => { needMock(actual, 'toHaveBeenCalledAfter'); const a = actual.mock.invocationCallOrder[0], b = other.mock.invocationCallOrder[0]; chk(a !== undefined && b !== undefined && a > b, 'expected the mock to have been called after the other', 'after', 'before'); },
      toHaveResolved: () => { needMock(actual, 'toHaveResolved'); chk(actual.mock.results.some((r) => r.type === 'return'), 'expected the mock to have resolved', 'resolved', 'no'); },
      toHaveNthReturnedWith: (n, v) => { needMock(actual, 'toHaveNthReturnedWith'); const r = actual.mock.results[n - 1]; chk(r && r.type === 'return' && equals(r.value, v, false), `expected return #${n} ${show(v)}`, v, r && r.value); },
      toMatchSnapshot: (a, b) => snapMatch(actual, neg, false, a, b, false, fromPromise),
      toMatchInlineSnapshot: (a, b) => snapMatch(actual, neg, true, a, b, false, fromPromise),
      toThrowErrorMatchingSnapshot: (hint) => snapMatch(actual, neg, false, hint, undefined, true, fromPromise),
      toThrowErrorMatchingInlineSnapshot: (inl) => snapMatch(actual, neg, true, inl, undefined, true, fromPromise),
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
  // ---- snapshots (jest-snapshot 29's State.match semantics) -----------------------------------------
  const snap = st.snap = makeSnapState(file);
  function snapMatch(actual, neg, inline, a, b, throws, fromPromise) {
    if (st.vtSnap) return vtSnapMatch(actual, neg, inline, a, b, throws, fromPromise);
    st.assertions++;
    if (neg) throw new Fail('Snapshot matchers cannot be used with not.', '', '');
    let received = actual;
    if (throws) {
      let err;
      if (fromPromise) err = actual; else { try { actual(); } catch (e) { err = e; } }
      if (err === undefined) throw new Fail('Received function did not throw', 'a throw', 'no throw');
      received = err && err.message !== undefined ? err.message : err;
    }
    let props, hint, inl;
    if (inline) { if (throws) inl = a; else if (typeof a === 'string') inl = a; else { props = a; inl = b; } }
    else if (typeof a === 'string') hint = a; else { props = a; hint = b; }
    const testName = st.jestName + (hint ? ': ' + hint : '');
    if (props !== undefined) {
      if (typeof props !== 'object' || props === null) throw new Fail('Expected properties must be an object', 'object', show(props));
      if (typeof received !== 'object' || received === null) throw new Fail('Received value must be an object when the matcher has properties', 'object', show(received));
      if (!subset(received, props)) { snap.fail(testName); throw new Fail(`Snapshot properties mismatched: expected ${show(received)} to match properties ${show(props)}`, show(props), show(received)); }
      received = deepMerge(received, props);
    }
    const r = snap.match(testName, received, inline, inl, inline ? callSite() : null);
    if (!r.pass) {
      if (r.expected === undefined) throw new Fail(`New snapshot was not written. The update flag must be explicitly passed to write a new snapshot.\n\nThis is likely because this test is run in a continuous integration (CI) environment in which snapshots are not written by default.\n\nReceived:${r.actual.includes('\n') ? '\n' : ' '}${r.actual}`, '(no snapshot)', r.actual);
      throw new Fail(`Snapshot \`${r.key}\` mismatched (run with -u to update)\n- Snapshot\n+ Received\n\n${lineDiff(r.expected, r.actual)}`, r.expected, r.actual);
    }
  }
  // vitest mode: @vitest/snapshot's SnapshotClient (vitest's own format, keys, update rules)
  function vtSnapMatch(actual, neg, inline, a, b, throws, fromPromise) {
    st.assertions++;
    if (neg) throw new Fail('Snapshot matchers cannot be used with not.', '', '');
    let received = actual;
    if (throws) {
      let err;
      if (fromPromise) err = actual; else { try { actual(); } catch (e) { err = e; } }
      if (err === undefined) throw new Fail('expected function to throw an error, but it didn\'t', 'a throw', 'no throw');
      received = err;   // vitest snapshots the thrown value itself ([Error: msg]), jest its message
    }
    let props, hint, inl;
    if (inline) { if (throws) inl = a; else if (typeof a === 'string') inl = a; else { props = a; inl = b; } }
    else if (typeof a === 'string') hint = a; else { props = a; hint = b; }
    if (inl) inl = st.vtSnap.strip(inl);   // as vitest's matchers: stripSnapshotIndentation first
    try {
      st.vtSnap.client.assert({ received, filepath: file, name: st.vtName, testId: st.vtName, message: hint, isInline: inline, properties: props, inlineSnapshot: inl, error: inline ? vtInlineError(file) : new Error('snapshot'), errorMessage: undefined, assertionName: throws ? (inline ? 'toThrowErrorMatchingInlineSnapshot' : 'toThrowErrorMatchingSnapshot') : inline ? 'toMatchInlineSnapshot' : 'toMatchSnapshot' });
    } catch (e) {
      throw new Fail(String(e.message) + (e.expected !== undefined ? `\n- Snapshot\n+ Received\n\n${lineDiff(e.expected, e.actual)}` : ''), String(e.expected), String(e.actual));
    }
  }
  function callSite() {
    const s = String(new Error().stack).split('\n').find((l) => l.includes(file) && !l.includes('matest-js'));
    const m = s && s.match(/:(\d+):(\d+)\)?\s*$/);
    return m ? { line: +m[1], column: +m[2] - 1 } : null;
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
  expect.extend = (ms) => { Object.assign(st.matchers, ms); for (const [name, fn] of Object.entries(ms)) { const mkAsym = (inv) => (...a) => asym((inv ? 'not.' : '') + name, a, (o) => { const r = fn.call(matcherCtx(false), o, ...a); return !!(r && r.pass); }, inv, `${inv ? 'not.' : ''}${name}<${a.map(String).join(', ')}>`); expect[name] = mkAsym(false); expect.not[name] = mkAsym(true); } };
  expect.getState = () => ({ assertionCalls: st.assertions, currentTestName: st.jestName, testPath: file, expectedAssertionsNumber: st.expectN });
  expect.setState = () => {};
  expect.addSnapshotSerializer = (plugin) => { st.snap.plugins.unshift(plugin); };   // last added is tried first, as jest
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
    f.mockReset = () => { f.mockClear(); conf = { impl: VITEST_MODE ? f._initialImpl : undefined, once: [], name: VITEST_MODE ? 'vi.fn()' : 'jest.fn()' }; return f; };   // vitest 3+: back to the vi.fn(impl) implementation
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
    if (implementation) { f.mockImplementation(implementation); f._initialImpl = implementation; }
    if (VITEST_MODE) { conf.name = 'vi.fn()'; Object.defineProperty(state, 'settledResults', { get: () => state.results.map((r) => r), enumerable: false }); }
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
    // modern fake timers (jest's default): every useFakeTimers() installs a fresh clock, dropping old timers
    const legacy = opts === 'legacy' || opts.legacyFakeTimers;
    if (!st.clock || !legacy) st.clock = makeClock(ctxGlobal.Date);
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
    useFakeTimers(o) { useFake(o && typeof o === 'object' ? o : o === 'legacy' ? { legacyFakeTimers: true } : {}); return this; },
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
  return { G, st, root, anyOnly: () => anyOnly, fn, automock, jestBase, useFake, useReal, subsetEquals: (r, p) => subset(r, p) };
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

// package.json "exports" with extra conditions (jest's customExportConditions, e.g. ['browser'] under jsdom)
function resolveExports(from, name, conditions) {
  const m = name.match(/^((?:@[^/]+\/)?[^/]+)(\/.*)?$/);
  if (!m || name.startsWith('.') || name.startsWith('/')) return null;
  const pkg = m[1], sub = '.' + (m[2] || '');
  for (const dir of Module._nodeModulePaths(dirname(from))) {
    const pj = join(dir, pkg, 'package.json');
    if (!existsSync(pj)) continue;
    let j; try { j = JSON.parse(readFileSync(pj, 'utf8')); } catch { return null; }
    let ex = j.exports;
    if (ex === undefined) return null;
    if (typeof ex === 'string' || Array.isArray(ex) || (ex && !Object.keys(ex).some((k) => k.startsWith('.')))) ex = { '.': ex };
    const conds = new Set([...conditions, 'require', 'node', 'default']);
    const pick = (t) => {
      if (t == null) return null;
      if (typeof t === 'string') return t;
      if (Array.isArray(t)) { for (const x of t) { const r = pick(x); if (r) return r; } return null; }
      for (const k of Object.keys(t)) if (conds.has(k)) { const r = pick(t[k]); if (r) return r; }
      return null;
    };
    let target = ex[sub] !== undefined ? pick(ex[sub]) : null;
    if (!target) for (const k of Object.keys(ex)) if (k.includes('*')) { const [a, b] = k.split('*'); if (sub.startsWith(a) && sub.endsWith(b) && sub.length >= a.length + b.length) { const t = pick(ex[k]); if (t) { target = t.replace(/\*/g, sub.slice(a.length, sub.length - b.length)); break; } } }
    if (!target) return null;
    const p = join(dir, pkg, target);
    return existsSync(p) ? p : null;
  }
  return null;
}
function makeRuntime(cfg, ctx, api, testFile, conditions) {
  let registry = new Map();
  let mockRegistry = new Map();
  const factories = new Map();       // key -> factory | null (null = automock / __mocks__)
  const unmocked = new Set();
  const virtuals = new Set();
  let automockAll = !!(cfg && cfg.automock);
  // ctx null = node's main realm (vitest mode: CommonJS dependencies, fresh per test file)
  const ctxJSON = ctx ? vm.runInContext('JSON', ctx) : JSON;
  const runIn = (s) => (ctx ? s.runInContext(ctx) : s.runInThisContext());
  const CJS = ['.js', '.cjs', '.json', '.node', '.ts', '.cts', '.jsx', '.tsx', '.mjs', '.mts'];
  // jest-resolve tries the path, then each moduleFileExtensions suffix, then <dir>/index.<ext>
  const withExts = (base) => {
    const exts = JT ? JT.exts : null;
    if (!exts) return null;
    const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
    if (isFile(base)) return base;
    for (const e of exts) if (isFile(base + '.' + e)) return base + '.' + e;
    for (const e of exts) if (isFile(join(base, 'index.' + e))) return join(base, 'index.' + e);
    return null;
  };
  const nodeResolve = (from, name) => {
    if (JT && (name.startsWith('.') || name.startsWith('/'))) { const r = withExts(resolve(dirname(from), name)); if (r) return r; }
    return createRequire(from).resolve(name);
  };
  function mapName(name) {
    if (!cfg) return null;
    for (const [re, targets] of cfg.moduleNameMapper) {
      const m = name.match(new RegExp(re));
      if (!m) continue;
      for (const t of targets) {
        const mapped = t.replace(/\$(\d+)/g, (_, d) => m[+d] || '');
        try { return nodeResolve(join(cfg.rootDir, 'x.js'), mapped); } catch {}
        { const r = withExts(resolve(cfg.rootDir, mapped)); if (r) return r; }
      }
      throw new Error(`Configuration error: could not locate module ${name} mapped as ${targets.join(', ')}`);
    }
    return null;
  }
  function resolveFrom(from, name) {
    if (Module.isBuiltin(name)) return { builtin: true, key: name.startsWith('node:') ? name.slice(5) : name };
    const mapped = mapName(name);
    if (mapped) return { key: mapped };
    if (conditions) { const r = resolveExports(from, name, conditions); if (r) return { key: r }; }
    try { return { key: nodeResolve(from, name) }; } catch (e) {
      if (cfg && !name.startsWith('.') && !name.startsWith('/')) {
        const dirs = [];
        for (const md of cfg.moduleDirectories) if (md !== 'node_modules') { if (md.startsWith('/')) dirs.push(md); else for (let d = dirname(from); ; d = dirname(d)) { dirs.push(join(d, md)); if (dirname(d) === d) break; } }
        for (const d of [...dirs, ...cfg.modulePaths]) { const r = withExts(join(d, name)); if (r) return { key: r }; try { return { key: nodeResolve(join(d, 'x.js'), './' + name) }; } catch {} }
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
  let outerMocks = null;   // while isolating: the main mock registry, which jest falls back to
  function getMock(from, name, key) {
    if (mockRegistry.has(key)) return mockRegistry.get(key);
    if (outerMocks && outerMocks.has(key)) return outerMocks.get(key);
    let f = factories.get(key);
    let exp;
    if (f) exp = f();
    else {
      const mp = (Module.isBuiltin(name) || !name.startsWith('.') ? rootMock(name) : null) || adjacentMock(key);
      exp = mp ? loadModule(mp, from) : api.automock(actualForAutomock(from, name, key));
    }
    mockRegistry.set(key, exp);
    return exp;
  }
  function requireModuleOrMock(from, name) {
    if (typeof name !== 'string') throw new TypeError('The "id" argument must be of type string');
    // jest-runtime answers @jest/globals itself (babel-jest's hoisting requires it for `jest`)
    if (name === '@jest/globals') return { ...api.G, jest: jestFor(from) };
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
  // jest's _generateMock: the real module is loaded once per test file in a throwaway registry,
  // so a later requireActual loads (and runs) it again
  const automockSrc = new Map();
  function actualForAutomock(from, name, key) {
    if (automockSrc.has(key)) return automockSrc.get(key);
    // jest seeds empty metadata first: a circular require met while generating this automock gets an empty mock
    automockSrc.set(key, {});
    const r0 = registry, m0 = mockRegistry;
    registry = new Map(); mockRegistry = new Map();
    let exp;
    try { exp = requireActual(from, name); } finally { registry = r0; mockRegistry = m0; }
    automockSrc.set(key, exp);
    return exp;
  }
  function requireActual(from, name) {
    const r = resolveFrom(from, name);
    if (r.builtin) return realRequire(name);
    return loadModule(r.key, from);
  }
  function compile(path, src) {
    let st;
    try { st = statSync(path); } catch { st = { mtimeMs: 0, size: 0 }; }
    const ck = path + '\0' + st.mtimeMs + '\0' + st.size + '\0' + (cfg && cfg.hoist ? 1 : 0) + (cfg ? 'j' : '') + (COV ? COV.mode : '') + (JT ? 't' : '');
    let s = scriptCache.get(ck);
    if (!s) {
      let code = src === undefined ? readFileSync(path, 'utf8') : src;
      let transformed = false;
      const instrumentHere = !!(COV && COV.mode === 'istanbul' && COV.keep(path));
      if (jtWants(path)) {
        // jest-runtime's coverage options: the transformer decides itself whether to instrument (shouldInstrument)
        const r = JT.transformer.transform(path, { instrument: instrumentHere, collectCoverage: instrumentHere, collectCoverageFrom: (JEST && JEST.collectCoverageFrom) || [], collectCoverageOnlyFrom: undefined, coverageProvider: 'babel', changedFiles: undefined, sourcesRelatedToTestsInChangedFiles: undefined, supportsDynamicImport: false, supportsExportNamespaceFrom: false, supportsStaticESM: false, supportsTopLevelAwait: false }, code);
        code = typeof r === 'string' ? r : r.code;
        transformed = true;
      }
      if (code.startsWith('#!')) code = '//' + code;
      const ext = transformed ? '.js' : extname(path);
      if ((ext === '.ts' || ext === '.cts' || ext === '.mts') && stripTS) code = stripTS(code, { mode: 'transform' });
      if (cfg && cfg.hoist && !transformed && !path.includes('/node_modules/')) code = hoistMocks(code);
      if (COV && COV.mode === 'istanbul' && COV.keep(path) && !transformed) {
        try { const r = istInstrument(code, path); code = r.code; COV.metas[path] = r.meta; }
        catch (e) { process.stderr.write(`matest: coverage: could not instrument ${path}: ${e.message}\n`); }
      }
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
    try { fnc = runIn(compile(path))['Object.<anonymous>']; }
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
    j.createMockFromModule = (name) => api.automock(actualForAutomock(from, name, keyFor(from, name)));
    j.genMockFromModule = j.createMockFromModule;
    j.resetModules = () => { registry = new Map(); mockRegistry = new Map(); return j; };
    j.isolateModules = (f) => { const r0 = registry, m0 = mockRegistry, o0 = outerMocks; outerMocks = mockRegistry; registry = new Map(); mockRegistry = new Map(); try { f(); } finally { registry = r0; mockRegistry = m0; outerMocks = o0; } return j; };
    j.isolateModulesAsync = async (f) => { const r0 = registry, m0 = mockRegistry, o0 = outerMocks; outerMocks = mockRegistry; registry = new Map(); mockRegistry = new Map(); try { await f(); } finally { registry = r0; mockRegistry = m0; outerMocks = o0; } };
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
    const fnc = runIn(compile(path))['Object.<anonymous>'];
    fnc.call(mod.exports, mod, mod.exports, mod.require, dirname(path), path, jestFor(path));
    mod.loaded = true;
  }
  return { loadModule, runMain, jestFor, requireFrom: (from, name) => requireModuleOrMock(from, name) };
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
// jest-circus reaches hooks and tests through chains of `await dispatch(...)`, so pending promise chains of
// the code under test (a router's first navigation, ...) get that many microtask turns first. Measured on
// jest 29: ~18 before the first beforeAll, ~69 before the first test's hooks, ~34 around a test, ~53 between
// tests. matest yields about the same, so code that relies on it behaves the same.
const hops = async (n) => { for (let i = 0; i < n; i++) await null; };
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
    if (s === root) await hops(18);
    for (const h of s.before) {
      try { await invoke(h.fn, h.fn.length > 0, tmo(h), 'a beforeAll hook'); }
      catch (e) { failAll(s, path, e); for (const a of s.after) { try { await invoke(a.fn, a.fn.length > 0, tmo(a), 'an afterAll hook'); } catch {} } return; }
    }
    if (s === root) await hops(12);
    for (const k of s.kids) {
      const name = [...path, k.name].filter(Boolean).join(' > ');
      if (!k.test) { await runSuite(k, [...path, k.name], [...bef, ...k.beforeEach], [...k.afterEach, ...aft], isSel(k, inOnly), k.mode === 'skip'); continue; }
      if (k.mode === 'todo') { report(name, 'todo', 0); continue; }
      const jestName = [...path, k.name].filter(Boolean).join(' ');
      if (k.mode === 'skip' || (only && !isSel(k, inOnly)) || !selected(name)) { if (st.vtSnap) st.vtSnap.client.skipTest(file, name); else if (st.snap) st.snap.markChecked(jestName); report(name, 'skipped', 0); continue; }
      st.jestName = jestName; st.vtName = name;
      await hops(51);
      const t0 = Date.now();
      st.assertions = 0; st.expectN = null; st.hasAssertions = false; st.currentTestName = name;
      if (cfg) { if (cfg.clearMocks) api.jestBase.clearAllMocks(); if (cfg.resetMocks) api.jestBase.resetAllMocks(); if (cfg.restoreMocks) api.jestBase.restoreAllMocks(); }
      if (api.beforeEachTest) api.beforeEachTest();
      let err = null;
      try { for (const h of bef) await invoke(h.fn, h.fn.length > 0, tmo(h), 'a beforeEach hook'); }
      catch (e) { err = e; }
      if (!err) {
        try {
          await invoke(k.fn, k.done, k.timeout || st.timeout, 'a test');
          if (st.expectN !== null && st.assertions !== st.expectN) throw new Fail(`expected ${st.expectN} assertion${st.expectN === 1 ? '' : 's'} to be called but received ${st.assertions}`, String(st.expectN), String(st.assertions));
          if (st.hasAssertions && st.assertions === 0) throw new Fail('expected at least one assertion to be called but received none', '>= 1', '0');
          if (k.failing) throw new Fail('failing test passed', 'a failure', 'pass');
          await hops(30);
        } catch (e) { if (k.failing && !(e instanceof Fail && e.message === 'failing test passed')) err = null; else err = e; }
      }
      for (const h of aft) { try { await invoke(h.fn, h.fn.length > 0, tmo(h), 'an afterEach hook'); } catch (e) { if (!err) err = e; } }
      if (err && st.snap && !st.vtSnap) st.snap.markChecked(jestName);   // jest: a failed test's snapshots are not obsolete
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
let VITEST_MODE = false;
let SHARED_CONSOLE = null;
// the file's environment: a `@jest-environment` docblock wins over the config, as in jest
function envFor(f) {
  let src = ''; try { src = readFileSync(f, 'utf8'); } catch {}
  const m = src.match(/^\s*(?:#![^\n]*\n\s*)?\/\*\*([\s\S]*?)\*\//);
  const d = m && m[1].match(/@jest-environment\s+(\S+)/);
  const name = d ? d[1] : JEST ? JEST.testEnvironment : 'node';
  return /jsdom/.test(name) ? 'jsdom' : 'node';
}
let JSDOM_MOD = null;
function loadJsdom() {
  if (JSDOM_MOD) return JSDOM_MOD;
  const root = JEST ? JEST.rootDir : process.cwd();
  const from = createRequire(join(root, 'x.js'));
  let p = null;
  try { p = from.resolve('jsdom'); } catch {}
  if (!p) { try { p = createRequire(from.resolve('jest-environment-jsdom')).resolve('jsdom'); } catch {} }
  if (!p) throw new Error('testEnvironment jsdom needs the jsdom package in the project (npm i -D jest-environment-jsdom)');
  JSDOM_MOD = realRequire(p);
  return JSDOM_MOD;
}
// jest-environment-jsdom: a JSDOM window is the global; node's globals are not copied (Buffer and process are)
function makeJsdomContext(con) {
  const { JSDOM, VirtualConsole, ResourceLoader } = loadJsdom();
  const opts = { ...((JEST && JEST.testEnvironmentOptions) || {}) };
  const html = typeof opts.html === 'string' ? opts.html : '<!DOCTYPE html>';
  const userAgent = opts.userAgent;
  delete opts.html; delete opts.userAgent; delete opts.customExportConditions;
  const dom = new JSDOM(html, {
    pretendToBeVisual: true,
    resources: typeof userAgent === 'string' ? new ResourceLoader({ userAgent }) : undefined,
    runScripts: 'dangerously',
    url: (JEST && JEST.testURL) || 'http://localhost/',
    virtualConsole: new VirtualConsole().sendTo(con),
    ...opts,
  });
  const g = dom.window.document.defaultView;
  const ctx = dom.getInternalVMContext();
  g.global = g;
  g.Error.stackTraceLimit = 100;
  g.Buffer = Buffer;
  let userErr = 0;
  const onErr = (ev) => { if (userErr === 0 && ev.error) process.emit('uncaughtException', ev.error); };
  g.addEventListener('error', onErr);
  const add = g.addEventListener, rem = g.removeEventListener;
  g.addEventListener = function (...a) { if (a[0] === 'error') userErr++; return add.apply(this, a); };
  g.removeEventListener = function (...a) { if (a[0] === 'error') userErr--; return rem.apply(this, a); };
  return { ctx, g, close: () => { try { rem.call(g, 'error', onErr); g.close(); } catch {} }, conditions: (JEST && JEST.testEnvironmentOptions && JEST.testEnvironmentOptions.customExportConditions) || ['browser'] };
}
async function runFileInContext(f, rel) {
  await covReset();
  if (!SHARED_CONSOLE) SHARED_CONSOLE = new Console({ stdout: process.stderr, stderr: process.stderr });
  const envName = envFor(f);
  let jsd = null;
  if (envName === 'jsdom') {
    try { jsd = makeJsdomContext(SHARED_CONSOLE); }
    catch (e) { out({ event: 'suite_error', status: 'errored', message: 'Test suite failed to run: ' + String((e && e.message) || e) }); out({ event: 'summary', passed: 0, failed: 0 }); return; }
  }
  const { ctx, g } = jsd || makeContext();
  const listeners = [];
  const proc = makeProcess(listeners);
  const api = makeApi(f, JEST, g);
  // test output goes to stderr (stdout carries the protocol); a per-file child object, so a
  // file that reassigns console.log does not leak into the next file
  if (!SHARED_CONSOLE) SHARED_CONSOLE = new Console({ stdout: process.stderr, stderr: process.stderr });
  // own enumerable copies of the methods, so `{ ...console }` works as with a real Console
  const con = Object.assign(Object.create(Object.getPrototypeOf(SHARED_CONSOLE)), SHARED_CONSOLE);
  Object.assign(g, api.G, { process: proc, console: con });
  if (!jsd) Object.assign(g, { setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate, queueMicrotask });
  if (!JEST) api.st.timeout = parseInt(process.env.MATEST_TIMEOUT_MS || '5000', 10);
  const rt = makeRuntime(JEST, ctx, api, f, jsd ? jsd.conditions : null);
  g.jest = rt.jestFor(f);
  if (JEST) for (const [k, v] of Object.entries(JEST.globals)) g[k] = v;
  if (COV) COV.curGlobal = g;
  if (COV && COV.mode === 'istanbul') {
    const store = () => COV.store;
    g.__MT_COV__ = (p, nS, nF, bLens) => { const st = store(); if (!st.has(p)) st.set(p, { s: new Array(nS).fill(0), f: new Array(nF).fill(0), b: bLens.map((n) => new Array(n).fill(0)) }); return st.get(p); };
  }
  const cleanup = () => { api.useReal(); for (const [e, l] of listeners) process.removeListener(e, l); if (jsd) jsd.close(); };
  try {
    if (JEST && JEST.fakeTimers && (JEST.fakeTimers.enableGlobally || JEST.fakeTimers.legacyFakeTimers)) api.useFake(JEST.fakeTimers);
    if (JEST) for (const s of [...JEST.setupFiles, ...JEST.setupFilesAfterEnv]) rt.loadModule(s, f);
    // config snapshotSerializers, loaded in the test file's own module registry like jest (first listed wins)
    if (JEST) for (const s of JEST.snapshotSerializers.slice().reverse()) { const m = rt.requireFrom(join(JEST.rootDir, 'x.js'), s); api.st.snap.plugins.unshift(m && m.default && m.default.test ? m.default : m); }
    rt.runMain(f);
  } catch (e) {
    out({ event: 'suite_error', status: 'errored', message: 'Test suite failed to run: ' + String((e && e.stack) || e).slice(0, 1500) });
    out({ event: 'summary', passed: 0, failed: 0 });
    cleanup();
    return;
  }
  await runTree(api, JEST, f, rel || relative(process.cwd(), f));
  cleanup();
  try { const sn = api.st.snap.save(); if (sn.added || sn.updated || sn.unmatched || sn.removed || sn.obsolete || sn.matched) out({ event: 'snapshot', ...sn }); }
  catch (e) { out({ event: 'suite_error', status: 'errored', message: 'saving snapshots failed: ' + String((e && e.message) || e) }); }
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
const isESM = (f, src) => !jtWants(resolve(f)) && (f.endsWith('.mjs') || (!f.endsWith('.cjs') && ESM.test(src)));

// custom transforms: the project's own jest (jest-config readConfig + @jest/transform ScriptTransformer) does
// the work, so presets, babel-jest/ts-jest/vue-jest, transformIgnorePatterns and jest.mock hoisting are jest's
let JT = null;
async function initTransforms() {
  if (!JEST) return;
  const t = JEST.rawTransform;
  const explicitNone = t && typeof t === 'object' && Object.keys(t).length === 0 && !JEST.preset;
  if (explicitNone) return;
  const jr = createRequire(join(JEST.rootDir, 'x.js'));
  const from = (name) => { try { return jr(name); } catch {} for (const via of ['jest', '@jest/core', 'jest-cli']) { try { return createRequire(jr.resolve(via + '/package.json'))(name); } catch {} } try { return createRequire(createRequire(jr.resolve('jest/package.json')).resolve('@jest/core/package.json'))(name); } catch {} return null; };
  const jestConfig = from('jest-config'), jtr = from('@jest/transform');
  if (!jestConfig || !jtr) { if (t || JEST.preset) JEST.unsupported.push('transform (jest-config/@jest/transform not found in the project)'); return; }
  const { projectConfig } = await jestConfig.readConfig({ _: [], $0: 'matest' }, JEST.from || JEST.rootDir);
  const cacheDirectory = join(resolve(process.env.MATEST_SCRATCH || '.matest'), 'jest-cache');
  const cfg = { ...projectConfig, cacheDirectory };
  const transformer = jtr.createScriptTransformer ? await jtr.createScriptTransformer(cfg) : new jtr.ScriptTransformer(cfg);
  JT = { transformer, cfg, exts: cfg.moduleFileExtensions || ['js'] };
}
const jtWants = (p) => { try { return !!JT && !p.includes('/node_modules/matest') && JT.transformer.shouldTransform(p) && !!JT.transformer._getTransformPath(p); } catch { return false; } };
async function initJest() {
  if (!process.env.MATEST_JEST) return;
  // as jest-cli and its workers: transformers (babel's api.env('test'), ...) read the real environment
  if (process.env.NODE_ENV == null) process.env.NODE_ENV = 'test';
  if (process.env.JEST_WORKER_ID == null) process.env.JEST_WORKER_ID = process.env.MATEST_WORKER_ID || '1';
  JEST = await loadJestConfig(resolve(process.env.MATEST_JEST));
  if (JEST && !process.env.MATEST_NO_TRANSFORM && !(JEST.projectList && process.env.MATEST_JEST_PROJECT === undefined)) { try { await initTransforms(); } catch (e) { process.stderr.write('matest: transforms unavailable: ' + ((e && e.message) || e) + '\n'); } }
  // a project's suite runs with that project's config (global options from the root, as in jest)
  if (JEST && JEST.projectList && process.env.MATEST_JEST_PROJECT !== undefined) {
    const root = JEST;
    JEST = { ...root.projectList[Number(process.env.MATEST_JEST_PROJECT)] };
    for (const k of ['coverageThreshold', 'coverageDirectory', 'coverageReporters', 'coverageProvider', 'collectCoverageFrom']) JEST[k] = root[k];
  }
}

// ---- vendored: pretty-format 29.7.0 (+ plugins), ansi-styles 5.2.0, react-is 18.3.1, jest-snapshot 29.7.0
// mockSerializer, natural-compare 1.4.0 (MIT, its notice in the file) -- unmodified apart from the require
// paths: jest's own snapshot serializer, so .snap files come out byte-identical to jest's ----
/*
--- pretty-format, jest-snapshot (mockSerializer) ---
MIT License

Copyright (c) Meta Platforms, Inc. and affiliates.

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
--- ansi-styles ---
MIT License

Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (sindresorhus.com)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
--- react-is ---
MIT License

Copyright (c) Facebook, Inc. and its affiliates.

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
const PF = (() => {
  const defs = {
  'pretty-format': function (exports, require, module) {
'use strict';

Object.defineProperty(exports, '__esModule', {
  value: true
});
exports.default = exports.DEFAULT_OPTIONS = void 0;
exports.format = format;
exports.plugins = void 0;
var _ansiStyles = _interopRequireDefault(require('ansi-styles'));
var _collections = require('pf/collections');
var _AsymmetricMatcher = _interopRequireDefault(
  require('pf/plugins/AsymmetricMatcher')
);
var _DOMCollection = _interopRequireDefault(require('pf/plugins/DOMCollection'));
var _DOMElement = _interopRequireDefault(require('pf/plugins/DOMElement'));
var _Immutable = _interopRequireDefault(require('pf/plugins/Immutable'));
var _ReactElement = _interopRequireDefault(require('pf/plugins/ReactElement'));
var _ReactTestComponent = _interopRequireDefault(
  require('pf/plugins/ReactTestComponent')
);
function _interopRequireDefault(obj) {
  return obj && obj.__esModule ? obj : {default: obj};
}
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/* eslint-disable local/ban-types-eventually */

const toString = Object.prototype.toString;
const toISOString = Date.prototype.toISOString;
const errorToString = Error.prototype.toString;
const regExpToString = RegExp.prototype.toString;

/**
 * Explicitly comparing typeof constructor to function avoids undefined as name
 * when mock identity-obj-proxy returns the key as the value for any key.
 */
const getConstructorName = val =>
  (typeof val.constructor === 'function' && val.constructor.name) || 'Object';

/* global window */
/** Is val is equal to global window object? Works even if it does not exist :) */
const isWindow = val => typeof window !== 'undefined' && val === window;
const SYMBOL_REGEXP = /^Symbol\((.*)\)(.*)$/;
const NEWLINE_REGEXP = /\n/gi;
class PrettyFormatPluginError extends Error {
  constructor(message, stack) {
    super(message);
    this.stack = stack;
    this.name = this.constructor.name;
  }
}
function isToStringedArrayType(toStringed) {
  return (
    toStringed === '[object Array]' ||
    toStringed === '[object ArrayBuffer]' ||
    toStringed === '[object DataView]' ||
    toStringed === '[object Float32Array]' ||
    toStringed === '[object Float64Array]' ||
    toStringed === '[object Int8Array]' ||
    toStringed === '[object Int16Array]' ||
    toStringed === '[object Int32Array]' ||
    toStringed === '[object Uint8Array]' ||
    toStringed === '[object Uint8ClampedArray]' ||
    toStringed === '[object Uint16Array]' ||
    toStringed === '[object Uint32Array]'
  );
}
function printNumber(val) {
  return Object.is(val, -0) ? '-0' : String(val);
}
function printBigInt(val) {
  return String(`${val}n`);
}
function printFunction(val, printFunctionName) {
  if (!printFunctionName) {
    return '[Function]';
  }
  return `[Function ${val.name || 'anonymous'}]`;
}
function printSymbol(val) {
  return String(val).replace(SYMBOL_REGEXP, 'Symbol($1)');
}
function printError(val) {
  return `[${errorToString.call(val)}]`;
}

/**
 * The first port of call for printing an object, handles most of the
 * data-types in JS.
 */
function printBasicValue(val, printFunctionName, escapeRegex, escapeString) {
  if (val === true || val === false) {
    return `${val}`;
  }
  if (val === undefined) {
    return 'undefined';
  }
  if (val === null) {
    return 'null';
  }
  const typeOf = typeof val;
  if (typeOf === 'number') {
    return printNumber(val);
  }
  if (typeOf === 'bigint') {
    return printBigInt(val);
  }
  if (typeOf === 'string') {
    if (escapeString) {
      return `"${val.replace(/"|\\/g, '\\$&')}"`;
    }
    return `"${val}"`;
  }
  if (typeOf === 'function') {
    return printFunction(val, printFunctionName);
  }
  if (typeOf === 'symbol') {
    return printSymbol(val);
  }
  const toStringed = toString.call(val);
  if (toStringed === '[object WeakMap]') {
    return 'WeakMap {}';
  }
  if (toStringed === '[object WeakSet]') {
    return 'WeakSet {}';
  }
  if (
    toStringed === '[object Function]' ||
    toStringed === '[object GeneratorFunction]'
  ) {
    return printFunction(val, printFunctionName);
  }
  if (toStringed === '[object Symbol]') {
    return printSymbol(val);
  }
  if (toStringed === '[object Date]') {
    return isNaN(+val) ? 'Date { NaN }' : toISOString.call(val);
  }
  if (toStringed === '[object Error]') {
    return printError(val);
  }
  if (toStringed === '[object RegExp]') {
    if (escapeRegex) {
      // https://github.com/benjamingr/RegExp.escape/blob/main/polyfill.js
      return regExpToString.call(val).replace(/[\\^$*+?.()|[\]{}]/g, '\\$&');
    }
    return regExpToString.call(val);
  }
  if (val instanceof Error) {
    return printError(val);
  }
  return null;
}

/**
 * Handles more complex objects ( such as objects with circular references.
 * maps and sets etc )
 */
function printComplexValue(
  val,
  config,
  indentation,
  depth,
  refs,
  hasCalledToJSON
) {
  if (refs.indexOf(val) !== -1) {
    return '[Circular]';
  }
  refs = refs.slice();
  refs.push(val);
  const hitMaxDepth = ++depth > config.maxDepth;
  const min = config.min;
  if (
    config.callToJSON &&
    !hitMaxDepth &&
    val.toJSON &&
    typeof val.toJSON === 'function' &&
    !hasCalledToJSON
  ) {
    return printer(val.toJSON(), config, indentation, depth, refs, true);
  }
  const toStringed = toString.call(val);
  if (toStringed === '[object Arguments]') {
    return hitMaxDepth
      ? '[Arguments]'
      : `${min ? '' : 'Arguments '}[${(0, _collections.printListItems)(
          val,
          config,
          indentation,
          depth,
          refs,
          printer
        )}]`;
  }
  if (isToStringedArrayType(toStringed)) {
    return hitMaxDepth
      ? `[${val.constructor.name}]`
      : `${
          min
            ? ''
            : !config.printBasicPrototype && val.constructor.name === 'Array'
            ? ''
            : `${val.constructor.name} `
        }[${(0, _collections.printListItems)(
          val,
          config,
          indentation,
          depth,
          refs,
          printer
        )}]`;
  }
  if (toStringed === '[object Map]') {
    return hitMaxDepth
      ? '[Map]'
      : `Map {${(0, _collections.printIteratorEntries)(
          val.entries(),
          config,
          indentation,
          depth,
          refs,
          printer,
          ' => '
        )}}`;
  }
  if (toStringed === '[object Set]') {
    return hitMaxDepth
      ? '[Set]'
      : `Set {${(0, _collections.printIteratorValues)(
          val.values(),
          config,
          indentation,
          depth,
          refs,
          printer
        )}}`;
  }

  // Avoid failure to serialize global window object in jsdom test environment.
  // For example, not even relevant if window is prop of React element.
  return hitMaxDepth || isWindow(val)
    ? `[${getConstructorName(val)}]`
    : `${
        min
          ? ''
          : !config.printBasicPrototype && getConstructorName(val) === 'Object'
          ? ''
          : `${getConstructorName(val)} `
      }{${(0, _collections.printObjectProperties)(
        val,
        config,
        indentation,
        depth,
        refs,
        printer
      )}}`;
}
function isNewPlugin(plugin) {
  return plugin.serialize != null;
}
function printPlugin(plugin, val, config, indentation, depth, refs) {
  let printed;
  try {
    printed = isNewPlugin(plugin)
      ? plugin.serialize(val, config, indentation, depth, refs, printer)
      : plugin.print(
          val,
          valChild => printer(valChild, config, indentation, depth, refs),
          str => {
            const indentationNext = indentation + config.indent;
            return (
              indentationNext +
              str.replace(NEWLINE_REGEXP, `\n${indentationNext}`)
            );
          },
          {
            edgeSpacing: config.spacingOuter,
            min: config.min,
            spacing: config.spacingInner
          },
          config.colors
        );
  } catch (error) {
    throw new PrettyFormatPluginError(error.message, error.stack);
  }
  if (typeof printed !== 'string') {
    throw new Error(
      `pretty-format: Plugin must return type "string" but instead returned "${typeof printed}".`
    );
  }
  return printed;
}
function findPlugin(plugins, val) {
  for (let p = 0; p < plugins.length; p++) {
    try {
      if (plugins[p].test(val)) {
        return plugins[p];
      }
    } catch (error) {
      throw new PrettyFormatPluginError(error.message, error.stack);
    }
  }
  return null;
}
function printer(val, config, indentation, depth, refs, hasCalledToJSON) {
  const plugin = findPlugin(config.plugins, val);
  if (plugin !== null) {
    return printPlugin(plugin, val, config, indentation, depth, refs);
  }
  const basicResult = printBasicValue(
    val,
    config.printFunctionName,
    config.escapeRegex,
    config.escapeString
  );
  if (basicResult !== null) {
    return basicResult;
  }
  return printComplexValue(
    val,
    config,
    indentation,
    depth,
    refs,
    hasCalledToJSON
  );
}
const DEFAULT_THEME = {
  comment: 'gray',
  content: 'reset',
  prop: 'yellow',
  tag: 'cyan',
  value: 'green'
};
const DEFAULT_THEME_KEYS = Object.keys(DEFAULT_THEME);

// could be replaced by `satisfies` operator in the future: https://github.com/microsoft/TypeScript/issues/47920
const toOptionsSubtype = options => options;
const DEFAULT_OPTIONS = toOptionsSubtype({
  callToJSON: true,
  compareKeys: undefined,
  escapeRegex: false,
  escapeString: true,
  highlight: false,
  indent: 2,
  maxDepth: Infinity,
  maxWidth: Infinity,
  min: false,
  plugins: [],
  printBasicPrototype: true,
  printFunctionName: true,
  theme: DEFAULT_THEME
});
exports.DEFAULT_OPTIONS = DEFAULT_OPTIONS;
function validateOptions(options) {
  Object.keys(options).forEach(key => {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_OPTIONS, key)) {
      throw new Error(`pretty-format: Unknown option "${key}".`);
    }
  });
  if (options.min && options.indent !== undefined && options.indent !== 0) {
    throw new Error(
      'pretty-format: Options "min" and "indent" cannot be used together.'
    );
  }
  if (options.theme !== undefined) {
    if (options.theme === null) {
      throw new Error('pretty-format: Option "theme" must not be null.');
    }
    if (typeof options.theme !== 'object') {
      throw new Error(
        `pretty-format: Option "theme" must be of type "object" but instead received "${typeof options.theme}".`
      );
    }
  }
}
const getColorsHighlight = options =>
  DEFAULT_THEME_KEYS.reduce((colors, key) => {
    const value =
      options.theme && options.theme[key] !== undefined
        ? options.theme[key]
        : DEFAULT_THEME[key];
    const color = value && _ansiStyles.default[value];
    if (
      color &&
      typeof color.close === 'string' &&
      typeof color.open === 'string'
    ) {
      colors[key] = color;
    } else {
      throw new Error(
        `pretty-format: Option "theme" has a key "${key}" whose value "${value}" is undefined in ansi-styles.`
      );
    }
    return colors;
  }, Object.create(null));
const getColorsEmpty = () =>
  DEFAULT_THEME_KEYS.reduce((colors, key) => {
    colors[key] = {
      close: '',
      open: ''
    };
    return colors;
  }, Object.create(null));
const getPrintFunctionName = options =>
  options?.printFunctionName ?? DEFAULT_OPTIONS.printFunctionName;
const getEscapeRegex = options =>
  options?.escapeRegex ?? DEFAULT_OPTIONS.escapeRegex;
const getEscapeString = options =>
  options?.escapeString ?? DEFAULT_OPTIONS.escapeString;
const getConfig = options => ({
  callToJSON: options?.callToJSON ?? DEFAULT_OPTIONS.callToJSON,
  colors: options?.highlight ? getColorsHighlight(options) : getColorsEmpty(),
  compareKeys:
    typeof options?.compareKeys === 'function' || options?.compareKeys === null
      ? options.compareKeys
      : DEFAULT_OPTIONS.compareKeys,
  escapeRegex: getEscapeRegex(options),
  escapeString: getEscapeString(options),
  indent: options?.min
    ? ''
    : createIndent(options?.indent ?? DEFAULT_OPTIONS.indent),
  maxDepth: options?.maxDepth ?? DEFAULT_OPTIONS.maxDepth,
  maxWidth: options?.maxWidth ?? DEFAULT_OPTIONS.maxWidth,
  min: options?.min ?? DEFAULT_OPTIONS.min,
  plugins: options?.plugins ?? DEFAULT_OPTIONS.plugins,
  printBasicPrototype: options?.printBasicPrototype ?? true,
  printFunctionName: getPrintFunctionName(options),
  spacingInner: options?.min ? ' ' : '\n',
  spacingOuter: options?.min ? '' : '\n'
});
function createIndent(indent) {
  return new Array(indent + 1).join(' ');
}

/**
 * Returns a presentation string of your `val` object
 * @param val any potential JavaScript object
 * @param options Custom settings
 */
function format(val, options) {
  if (options) {
    validateOptions(options);
    if (options.plugins) {
      const plugin = findPlugin(options.plugins, val);
      if (plugin !== null) {
        return printPlugin(plugin, val, getConfig(options), '', 0, []);
      }
    }
  }
  const basicResult = printBasicValue(
    val,
    getPrintFunctionName(options),
    getEscapeRegex(options),
    getEscapeString(options)
  );
  if (basicResult !== null) {
    return basicResult;
  }
  return printComplexValue(val, getConfig(options), '', 0, []);
}
const plugins = {
  AsymmetricMatcher: _AsymmetricMatcher.default,
  DOMCollection: _DOMCollection.default,
  DOMElement: _DOMElement.default,
  Immutable: _Immutable.default,
  ReactElement: _ReactElement.default,
  ReactTestComponent: _ReactTestComponent.default
};
exports.plugins = plugins;
var _default = format;
exports.default = _default;

  },
  'pf/collections': function (exports, require, module) {
'use strict';

Object.defineProperty(exports, '__esModule', {
  value: true
});
exports.printIteratorEntries = printIteratorEntries;
exports.printIteratorValues = printIteratorValues;
exports.printListItems = printListItems;
exports.printObjectProperties = printObjectProperties;
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

const getKeysOfEnumerableProperties = (object, compareKeys) => {
  const rawKeys = Object.keys(object);
  const keys = compareKeys !== null ? rawKeys.sort(compareKeys) : rawKeys;
  if (Object.getOwnPropertySymbols) {
    Object.getOwnPropertySymbols(object).forEach(symbol => {
      if (Object.getOwnPropertyDescriptor(object, symbol).enumerable) {
        keys.push(symbol);
      }
    });
  }
  return keys;
};

/**
 * Return entries (for example, of a map)
 * with spacing, indentation, and comma
 * without surrounding punctuation (for example, braces)
 */
function printIteratorEntries(
  iterator,
  config,
  indentation,
  depth,
  refs,
  printer,
  // Too bad, so sad that separator for ECMAScript Map has been ' => '
  // What a distracting diff if you change a data structure to/from
  // ECMAScript Object or Immutable.Map/OrderedMap which use the default.
  separator = ': '
) {
  let result = '';
  let width = 0;
  let current = iterator.next();
  if (!current.done) {
    result += config.spacingOuter;
    const indentationNext = indentation + config.indent;
    while (!current.done) {
      result += indentationNext;
      if (width++ === config.maxWidth) {
        result += '…';
        break;
      }
      const name = printer(
        current.value[0],
        config,
        indentationNext,
        depth,
        refs
      );
      const value = printer(
        current.value[1],
        config,
        indentationNext,
        depth,
        refs
      );
      result += name + separator + value;
      current = iterator.next();
      if (!current.done) {
        result += `,${config.spacingInner}`;
      } else if (!config.min) {
        result += ',';
      }
    }
    result += config.spacingOuter + indentation;
  }
  return result;
}

/**
 * Return values (for example, of a set)
 * with spacing, indentation, and comma
 * without surrounding punctuation (braces or brackets)
 */
function printIteratorValues(
  iterator,
  config,
  indentation,
  depth,
  refs,
  printer
) {
  let result = '';
  let width = 0;
  let current = iterator.next();
  if (!current.done) {
    result += config.spacingOuter;
    const indentationNext = indentation + config.indent;
    while (!current.done) {
      result += indentationNext;
      if (width++ === config.maxWidth) {
        result += '…';
        break;
      }
      result += printer(current.value, config, indentationNext, depth, refs);
      current = iterator.next();
      if (!current.done) {
        result += `,${config.spacingInner}`;
      } else if (!config.min) {
        result += ',';
      }
    }
    result += config.spacingOuter + indentation;
  }
  return result;
}

/**
 * Return items (for example, of an array)
 * with spacing, indentation, and comma
 * without surrounding punctuation (for example, brackets)
 **/
function printListItems(list, config, indentation, depth, refs, printer) {
  let result = '';
  if (list.length) {
    result += config.spacingOuter;
    const indentationNext = indentation + config.indent;
    for (let i = 0; i < list.length; i++) {
      result += indentationNext;
      if (i === config.maxWidth) {
        result += '…';
        break;
      }
      if (i in list) {
        result += printer(list[i], config, indentationNext, depth, refs);
      }
      if (i < list.length - 1) {
        result += `,${config.spacingInner}`;
      } else if (!config.min) {
        result += ',';
      }
    }
    result += config.spacingOuter + indentation;
  }
  return result;
}

/**
 * Return properties of an object
 * with spacing, indentation, and comma
 * without surrounding punctuation (for example, braces)
 */
function printObjectProperties(val, config, indentation, depth, refs, printer) {
  let result = '';
  const keys = getKeysOfEnumerableProperties(val, config.compareKeys);
  if (keys.length) {
    result += config.spacingOuter;
    const indentationNext = indentation + config.indent;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const name = printer(key, config, indentationNext, depth, refs);
      const value = printer(val[key], config, indentationNext, depth, refs);
      result += `${indentationNext + name}: ${value}`;
      if (i < keys.length - 1) {
        result += `,${config.spacingInner}`;
      } else if (!config.min) {
        result += ',';
      }
    }
    result += config.spacingOuter + indentation;
  }
  return result;
}

  },
  'pf/plugins/AsymmetricMatcher': function (exports, require, module) {
'use strict';

Object.defineProperty(exports, '__esModule', {
  value: true
});
exports.test = exports.serialize = exports.default = void 0;
var _collections = require('pf/collections');
var Symbol = globalThis['jest-symbol-do-not-touch'] || globalThis.Symbol;
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */
const asymmetricMatcher =
  typeof Symbol === 'function' && Symbol.for
    ? Symbol.for('jest.asymmetricMatcher')
    : 0x1357a5;
const SPACE = ' ';
const serialize = (val, config, indentation, depth, refs, printer) => {
  const stringedValue = val.toString();
  if (
    stringedValue === 'ArrayContaining' ||
    stringedValue === 'ArrayNotContaining'
  ) {
    if (++depth > config.maxDepth) {
      return `[${stringedValue}]`;
    }
    return `${stringedValue + SPACE}[${(0, _collections.printListItems)(
      val.sample,
      config,
      indentation,
      depth,
      refs,
      printer
    )}]`;
  }
  if (
    stringedValue === 'ObjectContaining' ||
    stringedValue === 'ObjectNotContaining'
  ) {
    if (++depth > config.maxDepth) {
      return `[${stringedValue}]`;
    }
    return `${stringedValue + SPACE}{${(0, _collections.printObjectProperties)(
      val.sample,
      config,
      indentation,
      depth,
      refs,
      printer
    )}}`;
  }
  if (
    stringedValue === 'StringMatching' ||
    stringedValue === 'StringNotMatching'
  ) {
    return (
      stringedValue +
      SPACE +
      printer(val.sample, config, indentation, depth, refs)
    );
  }
  if (
    stringedValue === 'StringContaining' ||
    stringedValue === 'StringNotContaining'
  ) {
    return (
      stringedValue +
      SPACE +
      printer(val.sample, config, indentation, depth, refs)
    );
  }
  if (typeof val.toAsymmetricMatcher !== 'function') {
    throw new Error(
      `Asymmetric matcher ${val.constructor.name} does not implement toAsymmetricMatcher()`
    );
  }
  return val.toAsymmetricMatcher();
};
exports.serialize = serialize;
const test = val => val && val.$$typeof === asymmetricMatcher;
exports.test = test;
const plugin = {
  serialize,
  test
};
var _default = plugin;
exports.default = _default;

  },
  'pf/plugins/DOMCollection': function (exports, require, module) {
'use strict';

Object.defineProperty(exports, '__esModule', {
  value: true
});
exports.test = exports.serialize = exports.default = void 0;
var _collections = require('pf/collections');
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

const SPACE = ' ';
const OBJECT_NAMES = ['DOMStringMap', 'NamedNodeMap'];
const ARRAY_REGEXP = /^(HTML\w*Collection|NodeList)$/;
const testName = name =>
  OBJECT_NAMES.indexOf(name) !== -1 || ARRAY_REGEXP.test(name);
const test = val =>
  val &&
  val.constructor &&
  !!val.constructor.name &&
  testName(val.constructor.name);
exports.test = test;
const isNamedNodeMap = collection =>
  collection.constructor.name === 'NamedNodeMap';
const serialize = (collection, config, indentation, depth, refs, printer) => {
  const name = collection.constructor.name;
  if (++depth > config.maxDepth) {
    return `[${name}]`;
  }
  return (
    (config.min ? '' : name + SPACE) +
    (OBJECT_NAMES.indexOf(name) !== -1
      ? `{${(0, _collections.printObjectProperties)(
          isNamedNodeMap(collection)
            ? Array.from(collection).reduce((props, attribute) => {
                props[attribute.name] = attribute.value;
                return props;
              }, {})
            : {
                ...collection
              },
          config,
          indentation,
          depth,
          refs,
          printer
        )}}`
      : `[${(0, _collections.printListItems)(
          Array.from(collection),
          config,
          indentation,
          depth,
          refs,
          printer
        )}]`)
  );
};
exports.serialize = serialize;
const plugin = {
  serialize,
  test
};
var _default = plugin;
exports.default = _default;

  },
  'pf/plugins/DOMElement': function (exports, require, module) {
'use strict';

Object.defineProperty(exports, '__esModule', {
  value: true
});
exports.test = exports.serialize = exports.default = void 0;
var _markup = require('pf/plugins/lib/markup');
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const COMMENT_NODE = 8;
const FRAGMENT_NODE = 11;
const ELEMENT_REGEXP = /^((HTML|SVG)\w*)?Element$/;
const testHasAttribute = val => {
  try {
    return typeof val.hasAttribute === 'function' && val.hasAttribute('is');
  } catch {
    return false;
  }
};
const testNode = val => {
  const constructorName = val.constructor.name;
  const {nodeType, tagName} = val;
  const isCustomElement =
    (typeof tagName === 'string' && tagName.includes('-')) ||
    testHasAttribute(val);
  return (
    (nodeType === ELEMENT_NODE &&
      (ELEMENT_REGEXP.test(constructorName) || isCustomElement)) ||
    (nodeType === TEXT_NODE && constructorName === 'Text') ||
    (nodeType === COMMENT_NODE && constructorName === 'Comment') ||
    (nodeType === FRAGMENT_NODE && constructorName === 'DocumentFragment')
  );
};
const test = val => val?.constructor?.name && testNode(val);
exports.test = test;
function nodeIsText(node) {
  return node.nodeType === TEXT_NODE;
}
function nodeIsComment(node) {
  return node.nodeType === COMMENT_NODE;
}
function nodeIsFragment(node) {
  return node.nodeType === FRAGMENT_NODE;
}
const serialize = (node, config, indentation, depth, refs, printer) => {
  if (nodeIsText(node)) {
    return (0, _markup.printText)(node.data, config);
  }
  if (nodeIsComment(node)) {
    return (0, _markup.printComment)(node.data, config);
  }
  const type = nodeIsFragment(node)
    ? 'DocumentFragment'
    : node.tagName.toLowerCase();
  if (++depth > config.maxDepth) {
    return (0, _markup.printElementAsLeaf)(type, config);
  }
  return (0, _markup.printElement)(
    type,
    (0, _markup.printProps)(
      nodeIsFragment(node)
        ? []
        : Array.from(node.attributes, attr => attr.name).sort(),
      nodeIsFragment(node)
        ? {}
        : Array.from(node.attributes).reduce((props, attribute) => {
            props[attribute.name] = attribute.value;
            return props;
          }, {}),
      config,
      indentation + config.indent,
      depth,
      refs,
      printer
    ),
    (0, _markup.printChildren)(
      Array.prototype.slice.call(node.childNodes || node.children),
      config,
      indentation + config.indent,
      depth,
      refs,
      printer
    ),
    config,
    indentation
  );
};
exports.serialize = serialize;
const plugin = {
  serialize,
  test
};
var _default = plugin;
exports.default = _default;

  },
  'pf/plugins/Immutable': function (exports, require, module) {
'use strict';

Object.defineProperty(exports, '__esModule', {
  value: true
});
exports.test = exports.serialize = exports.default = void 0;
var _collections = require('pf/collections');
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// SENTINEL constants are from https://github.com/facebook/immutable-js
const IS_ITERABLE_SENTINEL = '@@__IMMUTABLE_ITERABLE__@@';
const IS_LIST_SENTINEL = '@@__IMMUTABLE_LIST__@@';
const IS_KEYED_SENTINEL = '@@__IMMUTABLE_KEYED__@@';
const IS_MAP_SENTINEL = '@@__IMMUTABLE_MAP__@@';
const IS_ORDERED_SENTINEL = '@@__IMMUTABLE_ORDERED__@@';
const IS_RECORD_SENTINEL = '@@__IMMUTABLE_RECORD__@@'; // immutable v4
const IS_SEQ_SENTINEL = '@@__IMMUTABLE_SEQ__@@';
const IS_SET_SENTINEL = '@@__IMMUTABLE_SET__@@';
const IS_STACK_SENTINEL = '@@__IMMUTABLE_STACK__@@';
const getImmutableName = name => `Immutable.${name}`;
const printAsLeaf = name => `[${name}]`;
const SPACE = ' ';
const LAZY = '…'; // Seq is lazy if it calls a method like filter

const printImmutableEntries = (
  val,
  config,
  indentation,
  depth,
  refs,
  printer,
  type
) =>
  ++depth > config.maxDepth
    ? printAsLeaf(getImmutableName(type))
    : `${getImmutableName(type) + SPACE}{${(0,
      _collections.printIteratorEntries)(
        val.entries(),
        config,
        indentation,
        depth,
        refs,
        printer
      )}}`;

// Record has an entries method because it is a collection in immutable v3.
// Return an iterator for Immutable Record from version v3 or v4.
function getRecordEntries(val) {
  let i = 0;
  return {
    next() {
      if (i < val._keys.length) {
        const key = val._keys[i++];
        return {
          done: false,
          value: [key, val.get(key)]
        };
      }
      return {
        done: true,
        value: undefined
      };
    }
  };
}
const printImmutableRecord = (
  val,
  config,
  indentation,
  depth,
  refs,
  printer
) => {
  // _name property is defined only for an Immutable Record instance
  // which was constructed with a second optional descriptive name arg
  const name = getImmutableName(val._name || 'Record');
  return ++depth > config.maxDepth
    ? printAsLeaf(name)
    : `${name + SPACE}{${(0, _collections.printIteratorEntries)(
        getRecordEntries(val),
        config,
        indentation,
        depth,
        refs,
        printer
      )}}`;
};
const printImmutableSeq = (val, config, indentation, depth, refs, printer) => {
  const name = getImmutableName('Seq');
  if (++depth > config.maxDepth) {
    return printAsLeaf(name);
  }
  if (val[IS_KEYED_SENTINEL]) {
    return `${name + SPACE}{${
      // from Immutable collection of entries or from ECMAScript object
      val._iter || val._object
        ? (0, _collections.printIteratorEntries)(
            val.entries(),
            config,
            indentation,
            depth,
            refs,
            printer
          )
        : LAZY
    }}`;
  }
  return `${name + SPACE}[${
    val._iter ||
    // from Immutable collection of values
    val._array ||
    // from ECMAScript array
    val._collection ||
    // from ECMAScript collection in immutable v4
    val._iterable // from ECMAScript collection in immutable v3
      ? (0, _collections.printIteratorValues)(
          val.values(),
          config,
          indentation,
          depth,
          refs,
          printer
        )
      : LAZY
  }]`;
};
const printImmutableValues = (
  val,
  config,
  indentation,
  depth,
  refs,
  printer,
  type
) =>
  ++depth > config.maxDepth
    ? printAsLeaf(getImmutableName(type))
    : `${getImmutableName(type) + SPACE}[${(0,
      _collections.printIteratorValues)(
        val.values(),
        config,
        indentation,
        depth,
        refs,
        printer
      )}]`;
const serialize = (val, config, indentation, depth, refs, printer) => {
  if (val[IS_MAP_SENTINEL]) {
    return printImmutableEntries(
      val,
      config,
      indentation,
      depth,
      refs,
      printer,
      val[IS_ORDERED_SENTINEL] ? 'OrderedMap' : 'Map'
    );
  }
  if (val[IS_LIST_SENTINEL]) {
    return printImmutableValues(
      val,
      config,
      indentation,
      depth,
      refs,
      printer,
      'List'
    );
  }
  if (val[IS_SET_SENTINEL]) {
    return printImmutableValues(
      val,
      config,
      indentation,
      depth,
      refs,
      printer,
      val[IS_ORDERED_SENTINEL] ? 'OrderedSet' : 'Set'
    );
  }
  if (val[IS_STACK_SENTINEL]) {
    return printImmutableValues(
      val,
      config,
      indentation,
      depth,
      refs,
      printer,
      'Stack'
    );
  }
  if (val[IS_SEQ_SENTINEL]) {
    return printImmutableSeq(val, config, indentation, depth, refs, printer);
  }

  // For compatibility with immutable v3 and v4, let record be the default.
  return printImmutableRecord(val, config, indentation, depth, refs, printer);
};

// Explicitly comparing sentinel properties to true avoids false positive
// when mock identity-obj-proxy returns the key as the value for any key.
exports.serialize = serialize;
const test = val =>
  val &&
  (val[IS_ITERABLE_SENTINEL] === true || val[IS_RECORD_SENTINEL] === true);
exports.test = test;
const plugin = {
  serialize,
  test
};
var _default = plugin;
exports.default = _default;

  },
  'pf/plugins/ReactElement': function (exports, require, module) {
'use strict';

Object.defineProperty(exports, '__esModule', {
  value: true
});
exports.test = exports.serialize = exports.default = void 0;
var ReactIs = _interopRequireWildcard(require('react-is'));
var _markup = require('pf/plugins/lib/markup');
function _getRequireWildcardCache(nodeInterop) {
  if (typeof WeakMap !== 'function') return null;
  var cacheBabelInterop = new WeakMap();
  var cacheNodeInterop = new WeakMap();
  return (_getRequireWildcardCache = function (nodeInterop) {
    return nodeInterop ? cacheNodeInterop : cacheBabelInterop;
  })(nodeInterop);
}
function _interopRequireWildcard(obj, nodeInterop) {
  if (!nodeInterop && obj && obj.__esModule) {
    return obj;
  }
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) {
    return {default: obj};
  }
  var cache = _getRequireWildcardCache(nodeInterop);
  if (cache && cache.has(obj)) {
    return cache.get(obj);
  }
  var newObj = {};
  var hasPropertyDescriptor =
    Object.defineProperty && Object.getOwnPropertyDescriptor;
  for (var key in obj) {
    if (key !== 'default' && Object.prototype.hasOwnProperty.call(obj, key)) {
      var desc = hasPropertyDescriptor
        ? Object.getOwnPropertyDescriptor(obj, key)
        : null;
      if (desc && (desc.get || desc.set)) {
        Object.defineProperty(newObj, key, desc);
      } else {
        newObj[key] = obj[key];
      }
    }
  }
  newObj.default = obj;
  if (cache) {
    cache.set(obj, newObj);
  }
  return newObj;
}
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Given element.props.children, or subtree during recursive traversal,
// return flattened array of children.
const getChildren = (arg, children = []) => {
  if (Array.isArray(arg)) {
    arg.forEach(item => {
      getChildren(item, children);
    });
  } else if (arg != null && arg !== false) {
    children.push(arg);
  }
  return children;
};
const getType = element => {
  const type = element.type;
  if (typeof type === 'string') {
    return type;
  }
  if (typeof type === 'function') {
    return type.displayName || type.name || 'Unknown';
  }
  if (ReactIs.isFragment(element)) {
    return 'React.Fragment';
  }
  if (ReactIs.isSuspense(element)) {
    return 'React.Suspense';
  }
  if (typeof type === 'object' && type !== null) {
    if (ReactIs.isContextProvider(element)) {
      return 'Context.Provider';
    }
    if (ReactIs.isContextConsumer(element)) {
      return 'Context.Consumer';
    }
    if (ReactIs.isForwardRef(element)) {
      if (type.displayName) {
        return type.displayName;
      }
      const functionName = type.render.displayName || type.render.name || '';
      return functionName !== '' ? `ForwardRef(${functionName})` : 'ForwardRef';
    }
    if (ReactIs.isMemo(element)) {
      const functionName =
        type.displayName || type.type.displayName || type.type.name || '';
      return functionName !== '' ? `Memo(${functionName})` : 'Memo';
    }
  }
  return 'UNDEFINED';
};
const getPropKeys = element => {
  const {props} = element;
  return Object.keys(props)
    .filter(key => key !== 'children' && props[key] !== undefined)
    .sort();
};
const serialize = (element, config, indentation, depth, refs, printer) =>
  ++depth > config.maxDepth
    ? (0, _markup.printElementAsLeaf)(getType(element), config)
    : (0, _markup.printElement)(
        getType(element),
        (0, _markup.printProps)(
          getPropKeys(element),
          element.props,
          config,
          indentation + config.indent,
          depth,
          refs,
          printer
        ),
        (0, _markup.printChildren)(
          getChildren(element.props.children),
          config,
          indentation + config.indent,
          depth,
          refs,
          printer
        ),
        config,
        indentation
      );
exports.serialize = serialize;
const test = val => val != null && ReactIs.isElement(val);
exports.test = test;
const plugin = {
  serialize,
  test
};
var _default = plugin;
exports.default = _default;

  },
  'pf/plugins/ReactTestComponent': function (exports, require, module) {
'use strict';

Object.defineProperty(exports, '__esModule', {
  value: true
});
exports.test = exports.serialize = exports.default = void 0;
var _markup = require('pf/plugins/lib/markup');
var Symbol = globalThis['jest-symbol-do-not-touch'] || globalThis.Symbol;
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */
// Child can be `number` in Stack renderer but not in Fiber renderer.

const testSymbol =
  typeof Symbol === 'function' && Symbol.for
    ? Symbol.for('react.test.json')
    : 0xea71357;
const getPropKeys = object => {
  const {props} = object;
  return props
    ? Object.keys(props)
        .filter(key => props[key] !== undefined)
        .sort()
    : [];
};
const serialize = (object, config, indentation, depth, refs, printer) =>
  ++depth > config.maxDepth
    ? (0, _markup.printElementAsLeaf)(object.type, config)
    : (0, _markup.printElement)(
        object.type,
        object.props
          ? (0, _markup.printProps)(
              getPropKeys(object),
              object.props,
              config,
              indentation + config.indent,
              depth,
              refs,
              printer
            )
          : '',
        object.children
          ? (0, _markup.printChildren)(
              object.children,
              config,
              indentation + config.indent,
              depth,
              refs,
              printer
            )
          : '',
        config,
        indentation
      );
exports.serialize = serialize;
const test = val => val && val.$$typeof === testSymbol;
exports.test = test;
const plugin = {
  serialize,
  test
};
var _default = plugin;
exports.default = _default;

  },
  'pf/plugins/lib/markup': function (exports, require, module) {
'use strict';

Object.defineProperty(exports, '__esModule', {
  value: true
});
exports.printText =
  exports.printProps =
  exports.printElementAsLeaf =
  exports.printElement =
  exports.printComment =
  exports.printChildren =
    void 0;
var _escapeHTML = _interopRequireDefault(require('pf/plugins/lib/escapeHTML'));
function _interopRequireDefault(obj) {
  return obj && obj.__esModule ? obj : {default: obj};
}
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Return empty string if keys is empty.
const printProps = (keys, props, config, indentation, depth, refs, printer) => {
  const indentationNext = indentation + config.indent;
  const colors = config.colors;
  return keys
    .map(key => {
      const value = props[key];
      let printed = printer(value, config, indentationNext, depth, refs);
      if (typeof value !== 'string') {
        if (printed.indexOf('\n') !== -1) {
          printed =
            config.spacingOuter +
            indentationNext +
            printed +
            config.spacingOuter +
            indentation;
        }
        printed = `{${printed}}`;
      }
      return `${
        config.spacingInner +
        indentation +
        colors.prop.open +
        key +
        colors.prop.close
      }=${colors.value.open}${printed}${colors.value.close}`;
    })
    .join('');
};

// Return empty string if children is empty.
exports.printProps = printProps;
const printChildren = (children, config, indentation, depth, refs, printer) =>
  children
    .map(
      child =>
        config.spacingOuter +
        indentation +
        (typeof child === 'string'
          ? printText(child, config)
          : printer(child, config, indentation, depth, refs))
    )
    .join('');
exports.printChildren = printChildren;
const printText = (text, config) => {
  const contentColor = config.colors.content;
  return (
    contentColor.open + (0, _escapeHTML.default)(text) + contentColor.close
  );
};
exports.printText = printText;
const printComment = (comment, config) => {
  const commentColor = config.colors.comment;
  return `${commentColor.open}<!--${(0, _escapeHTML.default)(comment)}-->${
    commentColor.close
  }`;
};

// Separate the functions to format props, children, and element,
// so a plugin could override a particular function, if needed.
// Too bad, so sad: the traditional (but unnecessary) space
// in a self-closing tagColor requires a second test of printedProps.
exports.printComment = printComment;
const printElement = (
  type,
  printedProps,
  printedChildren,
  config,
  indentation
) => {
  const tagColor = config.colors.tag;
  return `${tagColor.open}<${type}${
    printedProps &&
    tagColor.close +
      printedProps +
      config.spacingOuter +
      indentation +
      tagColor.open
  }${
    printedChildren
      ? `>${tagColor.close}${printedChildren}${config.spacingOuter}${indentation}${tagColor.open}</${type}`
      : `${printedProps && !config.min ? '' : ' '}/`
  }>${tagColor.close}`;
};
exports.printElement = printElement;
const printElementAsLeaf = (type, config) => {
  const tagColor = config.colors.tag;
  return `${tagColor.open}<${type}${tagColor.close} …${tagColor.open} />${tagColor.close}`;
};
exports.printElementAsLeaf = printElementAsLeaf;

  },
  'pf/plugins/lib/escapeHTML': function (exports, require, module) {
'use strict';

Object.defineProperty(exports, '__esModule', {
  value: true
});
exports.default = escapeHTML;
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

function escapeHTML(str) {
  return str.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

  },
  'ansi-styles': function (exports, require, module) {
'use strict';

const ANSI_BACKGROUND_OFFSET = 10;

const wrapAnsi256 = (offset = 0) => code => `\u001B[${38 + offset};5;${code}m`;

const wrapAnsi16m = (offset = 0) => (red, green, blue) => `\u001B[${38 + offset};2;${red};${green};${blue}m`;

function assembleStyles() {
	const codes = new Map();
	const styles = {
		modifier: {
			reset: [0, 0],
			// 21 isn't widely supported and 22 does the same thing
			bold: [1, 22],
			dim: [2, 22],
			italic: [3, 23],
			underline: [4, 24],
			overline: [53, 55],
			inverse: [7, 27],
			hidden: [8, 28],
			strikethrough: [9, 29]
		},
		color: {
			black: [30, 39],
			red: [31, 39],
			green: [32, 39],
			yellow: [33, 39],
			blue: [34, 39],
			magenta: [35, 39],
			cyan: [36, 39],
			white: [37, 39],

			// Bright color
			blackBright: [90, 39],
			redBright: [91, 39],
			greenBright: [92, 39],
			yellowBright: [93, 39],
			blueBright: [94, 39],
			magentaBright: [95, 39],
			cyanBright: [96, 39],
			whiteBright: [97, 39]
		},
		bgColor: {
			bgBlack: [40, 49],
			bgRed: [41, 49],
			bgGreen: [42, 49],
			bgYellow: [43, 49],
			bgBlue: [44, 49],
			bgMagenta: [45, 49],
			bgCyan: [46, 49],
			bgWhite: [47, 49],

			// Bright color
			bgBlackBright: [100, 49],
			bgRedBright: [101, 49],
			bgGreenBright: [102, 49],
			bgYellowBright: [103, 49],
			bgBlueBright: [104, 49],
			bgMagentaBright: [105, 49],
			bgCyanBright: [106, 49],
			bgWhiteBright: [107, 49]
		}
	};

	// Alias bright black as gray (and grey)
	styles.color.gray = styles.color.blackBright;
	styles.bgColor.bgGray = styles.bgColor.bgBlackBright;
	styles.color.grey = styles.color.blackBright;
	styles.bgColor.bgGrey = styles.bgColor.bgBlackBright;

	for (const [groupName, group] of Object.entries(styles)) {
		for (const [styleName, style] of Object.entries(group)) {
			styles[styleName] = {
				open: `\u001B[${style[0]}m`,
				close: `\u001B[${style[1]}m`
			};

			group[styleName] = styles[styleName];

			codes.set(style[0], style[1]);
		}

		Object.defineProperty(styles, groupName, {
			value: group,
			enumerable: false
		});
	}

	Object.defineProperty(styles, 'codes', {
		value: codes,
		enumerable: false
	});

	styles.color.close = '\u001B[39m';
	styles.bgColor.close = '\u001B[49m';

	styles.color.ansi256 = wrapAnsi256();
	styles.color.ansi16m = wrapAnsi16m();
	styles.bgColor.ansi256 = wrapAnsi256(ANSI_BACKGROUND_OFFSET);
	styles.bgColor.ansi16m = wrapAnsi16m(ANSI_BACKGROUND_OFFSET);

	// From https://github.com/Qix-/color-convert/blob/3f0e0d4e92e235796ccb17f6e85c72094a651f49/conversions.js
	Object.defineProperties(styles, {
		rgbToAnsi256: {
			value: (red, green, blue) => {
				// We use the extended greyscale palette here, with the exception of
				// black and white. normal palette only has 4 greyscale shades.
				if (red === green && green === blue) {
					if (red < 8) {
						return 16;
					}

					if (red > 248) {
						return 231;
					}

					return Math.round(((red - 8) / 247) * 24) + 232;
				}

				return 16 +
					(36 * Math.round(red / 255 * 5)) +
					(6 * Math.round(green / 255 * 5)) +
					Math.round(blue / 255 * 5);
			},
			enumerable: false
		},
		hexToRgb: {
			value: hex => {
				const matches = /(?<colorString>[a-f\d]{6}|[a-f\d]{3})/i.exec(hex.toString(16));
				if (!matches) {
					return [0, 0, 0];
				}

				let {colorString} = matches.groups;

				if (colorString.length === 3) {
					colorString = colorString.split('').map(character => character + character).join('');
				}

				const integer = Number.parseInt(colorString, 16);

				return [
					(integer >> 16) & 0xFF,
					(integer >> 8) & 0xFF,
					integer & 0xFF
				];
			},
			enumerable: false
		},
		hexToAnsi256: {
			value: hex => styles.rgbToAnsi256(...styles.hexToRgb(hex)),
			enumerable: false
		}
	});

	return styles;
}

// Make the export immutable
Object.defineProperty(module, 'exports', {
	enumerable: true,
	get: assembleStyles
});

  },
  'react-is': function (exports, require, module) {
/**
 * @license React
 * react-is.development.js
 *
 * Copyright (c) Facebook, Inc. and its affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

'use strict';

if (true) {
  (function() {
'use strict';

// ATTENTION
// When adding new symbols to this file,
// Please consider also adding to 'react-devtools-shared/src/backend/ReactSymbols'
// The Symbol used to tag the ReactElement-like types.
var REACT_ELEMENT_TYPE = Symbol.for('react.element');
var REACT_PORTAL_TYPE = Symbol.for('react.portal');
var REACT_FRAGMENT_TYPE = Symbol.for('react.fragment');
var REACT_STRICT_MODE_TYPE = Symbol.for('react.strict_mode');
var REACT_PROFILER_TYPE = Symbol.for('react.profiler');
var REACT_PROVIDER_TYPE = Symbol.for('react.provider');
var REACT_CONTEXT_TYPE = Symbol.for('react.context');
var REACT_SERVER_CONTEXT_TYPE = Symbol.for('react.server_context');
var REACT_FORWARD_REF_TYPE = Symbol.for('react.forward_ref');
var REACT_SUSPENSE_TYPE = Symbol.for('react.suspense');
var REACT_SUSPENSE_LIST_TYPE = Symbol.for('react.suspense_list');
var REACT_MEMO_TYPE = Symbol.for('react.memo');
var REACT_LAZY_TYPE = Symbol.for('react.lazy');
var REACT_OFFSCREEN_TYPE = Symbol.for('react.offscreen');

// -----------------------------------------------------------------------------

var enableScopeAPI = false; // Experimental Create Event Handle API.
var enableCacheElement = false;
var enableTransitionTracing = false; // No known bugs, but needs performance testing

var enableLegacyHidden = false; // Enables unstable_avoidThisFallback feature in Fiber
// stuff. Intended to enable React core members to more easily debug scheduling
// issues in DEV builds.

var enableDebugTracing = false; // Track which Fiber(s) schedule render work.

var REACT_MODULE_REFERENCE;

{
  REACT_MODULE_REFERENCE = Symbol.for('react.module.reference');
}

function isValidElementType(type) {
  if (typeof type === 'string' || typeof type === 'function') {
    return true;
  } // Note: typeof might be other than 'symbol' or 'number' (e.g. if it's a polyfill).


  if (type === REACT_FRAGMENT_TYPE || type === REACT_PROFILER_TYPE || enableDebugTracing  || type === REACT_STRICT_MODE_TYPE || type === REACT_SUSPENSE_TYPE || type === REACT_SUSPENSE_LIST_TYPE || enableLegacyHidden  || type === REACT_OFFSCREEN_TYPE || enableScopeAPI  || enableCacheElement  || enableTransitionTracing ) {
    return true;
  }

  if (typeof type === 'object' && type !== null) {
    if (type.$$typeof === REACT_LAZY_TYPE || type.$$typeof === REACT_MEMO_TYPE || type.$$typeof === REACT_PROVIDER_TYPE || type.$$typeof === REACT_CONTEXT_TYPE || type.$$typeof === REACT_FORWARD_REF_TYPE || // This needs to include all possible module reference object
    // types supported by any Flight configuration anywhere since
    // we don't know which Flight build this will end up being used
    // with.
    type.$$typeof === REACT_MODULE_REFERENCE || type.getModuleId !== undefined) {
      return true;
    }
  }

  return false;
}

function typeOf(object) {
  if (typeof object === 'object' && object !== null) {
    var $$typeof = object.$$typeof;

    switch ($$typeof) {
      case REACT_ELEMENT_TYPE:
        var type = object.type;

        switch (type) {
          case REACT_FRAGMENT_TYPE:
          case REACT_PROFILER_TYPE:
          case REACT_STRICT_MODE_TYPE:
          case REACT_SUSPENSE_TYPE:
          case REACT_SUSPENSE_LIST_TYPE:
            return type;

          default:
            var $$typeofType = type && type.$$typeof;

            switch ($$typeofType) {
              case REACT_SERVER_CONTEXT_TYPE:
              case REACT_CONTEXT_TYPE:
              case REACT_FORWARD_REF_TYPE:
              case REACT_LAZY_TYPE:
              case REACT_MEMO_TYPE:
              case REACT_PROVIDER_TYPE:
                return $$typeofType;

              default:
                return $$typeof;
            }

        }

      case REACT_PORTAL_TYPE:
        return $$typeof;
    }
  }

  return undefined;
}
var ContextConsumer = REACT_CONTEXT_TYPE;
var ContextProvider = REACT_PROVIDER_TYPE;
var Element = REACT_ELEMENT_TYPE;
var ForwardRef = REACT_FORWARD_REF_TYPE;
var Fragment = REACT_FRAGMENT_TYPE;
var Lazy = REACT_LAZY_TYPE;
var Memo = REACT_MEMO_TYPE;
var Portal = REACT_PORTAL_TYPE;
var Profiler = REACT_PROFILER_TYPE;
var StrictMode = REACT_STRICT_MODE_TYPE;
var Suspense = REACT_SUSPENSE_TYPE;
var SuspenseList = REACT_SUSPENSE_LIST_TYPE;
var hasWarnedAboutDeprecatedIsAsyncMode = false;
var hasWarnedAboutDeprecatedIsConcurrentMode = false; // AsyncMode should be deprecated

function isAsyncMode(object) {
  {
    if (!hasWarnedAboutDeprecatedIsAsyncMode) {
      hasWarnedAboutDeprecatedIsAsyncMode = true; // Using console['warn'] to evade Babel and ESLint

      console['warn']('The ReactIs.isAsyncMode() alias has been deprecated, ' + 'and will be removed in React 18+.');
    }
  }

  return false;
}
function isConcurrentMode(object) {
  {
    if (!hasWarnedAboutDeprecatedIsConcurrentMode) {
      hasWarnedAboutDeprecatedIsConcurrentMode = true; // Using console['warn'] to evade Babel and ESLint

      console['warn']('The ReactIs.isConcurrentMode() alias has been deprecated, ' + 'and will be removed in React 18+.');
    }
  }

  return false;
}
function isContextConsumer(object) {
  return typeOf(object) === REACT_CONTEXT_TYPE;
}
function isContextProvider(object) {
  return typeOf(object) === REACT_PROVIDER_TYPE;
}
function isElement(object) {
  return typeof object === 'object' && object !== null && object.$$typeof === REACT_ELEMENT_TYPE;
}
function isForwardRef(object) {
  return typeOf(object) === REACT_FORWARD_REF_TYPE;
}
function isFragment(object) {
  return typeOf(object) === REACT_FRAGMENT_TYPE;
}
function isLazy(object) {
  return typeOf(object) === REACT_LAZY_TYPE;
}
function isMemo(object) {
  return typeOf(object) === REACT_MEMO_TYPE;
}
function isPortal(object) {
  return typeOf(object) === REACT_PORTAL_TYPE;
}
function isProfiler(object) {
  return typeOf(object) === REACT_PROFILER_TYPE;
}
function isStrictMode(object) {
  return typeOf(object) === REACT_STRICT_MODE_TYPE;
}
function isSuspense(object) {
  return typeOf(object) === REACT_SUSPENSE_TYPE;
}
function isSuspenseList(object) {
  return typeOf(object) === REACT_SUSPENSE_LIST_TYPE;
}

exports.ContextConsumer = ContextConsumer;
exports.ContextProvider = ContextProvider;
exports.Element = Element;
exports.ForwardRef = ForwardRef;
exports.Fragment = Fragment;
exports.Lazy = Lazy;
exports.Memo = Memo;
exports.Portal = Portal;
exports.Profiler = Profiler;
exports.StrictMode = StrictMode;
exports.Suspense = Suspense;
exports.SuspenseList = SuspenseList;
exports.isAsyncMode = isAsyncMode;
exports.isConcurrentMode = isConcurrentMode;
exports.isContextConsumer = isContextConsumer;
exports.isContextProvider = isContextProvider;
exports.isElement = isElement;
exports.isForwardRef = isForwardRef;
exports.isFragment = isFragment;
exports.isLazy = isLazy;
exports.isMemo = isMemo;
exports.isPortal = isPortal;
exports.isProfiler = isProfiler;
exports.isStrictMode = isStrictMode;
exports.isSuspense = isSuspense;
exports.isSuspenseList = isSuspenseList;
exports.isValidElementType = isValidElementType;
exports.typeOf = typeOf;
  })();
}

  },
  'mockSerializer': function (exports, require, module) {
'use strict';

Object.defineProperty(exports, '__esModule', {
  value: true
});
exports.test = exports.serialize = exports.default = void 0;
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

const serialize = (val, config, indentation, depth, refs, printer) => {
  // Serialize a non-default name, even if config.printFunctionName is false.
  const name = val.getMockName();
  const nameString = name === 'jest.fn()' ? '' : ` ${name}`;
  let callsString = '';
  if (val.mock.calls.length !== 0) {
    const indentationNext = indentation + config.indent;
    callsString = ` {${config.spacingOuter}${indentationNext}"calls": ${printer(
      val.mock.calls,
      config,
      indentationNext,
      depth,
      refs
    )}${config.min ? ', ' : ','}${
      config.spacingOuter
    }${indentationNext}"results": ${printer(
      val.mock.results,
      config,
      indentationNext,
      depth,
      refs
    )}${config.min ? '' : ','}${config.spacingOuter}${indentation}}`;
  }
  return `[MockFunction${nameString}]${callsString}`;
};
exports.serialize = serialize;
const test = val => val && !!val._isMockFunction;
exports.test = test;
const plugin = {
  serialize,
  test
};
var _default = plugin;
exports.default = _default;

  },
  'natural-compare': function (exports, require, module) {



/*
 * @version    1.4.0
 * @date       2015-10-26
 * @stability  3 - Stable
 * @author     Lauri Rooden (https://github.com/litejs/natural-compare-lite)
 * @license    MIT License
 */


var naturalCompare = function(a, b) {
	var i, codeA
	, codeB = 1
	, posA = 0
	, posB = 0
	, alphabet = String.alphabet

	function getCode(str, pos, code) {
		if (code) {
			for (i = pos; code = getCode(str, i), code < 76 && code > 65;) ++i;
			return +str.slice(pos - 1, i)
		}
		code = alphabet && alphabet.indexOf(str.charAt(pos))
		return code > -1 ? code + 76 : ((code = str.charCodeAt(pos) || 0), code < 45 || code > 127) ? code
			: code < 46 ? 65               // -
			: code < 48 ? code - 1
			: code < 58 ? code + 18        // 0-9
			: code < 65 ? code - 11
			: code < 91 ? code + 11        // A-Z
			: code < 97 ? code - 37
			: code < 123 ? code + 5        // a-z
			: code - 63
	}


	if ((a+="") != (b+="")) for (;codeB;) {
		codeA = getCode(a, posA++)
		codeB = getCode(b, posB++)

		if (codeA < 76 && codeB < 76 && codeA > 66 && codeB > 66) {
			codeA = getCode(a, posA, posA)
			codeB = getCode(b, posB, posA = i)
			posB = i
		}

		if (codeA != codeB) return (codeA < codeB) ? -1 : 1
	}
	return 0
}

try {
	module.exports = naturalCompare;
} catch (e) {
	String.naturalCompare = naturalCompare;
}

  },
  };
  const cache = {};
  const req = (k) => { if (!(k in defs)) throw new Error('vendored module missing: ' + k); if (!cache[k]) { const module = { exports: {} }; cache[k] = module; defs[k](module.exports, req, module); } return cache[k].exports; };
  const pf = req('pretty-format');
  const p = pf.plugins;
  const mock = req('mockSerializer');
  return { format: pf.format, plugins: [p.ReactTestComponent, p.ReactElement, p.DOMElement, p.DOMCollection, p.Immutable, mock.default || mock, p.AsymmetricMatcher], naturalCompare: req('natural-compare') };
})();
// ---- end vendored pretty-format ----
// ---- vendored: acorn 8.15.0 (dist/acorn.js), unmodified; the parser for istanbul-style coverage ----
/*
MIT License

Copyright (C) 2012-2022 by various contributors (see AUTHORS)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
*/
const ACORN = (() => { const module = { exports: {} }; const exports = module.exports; const define = undefined;
(function (global, factory) {
  typeof exports === 'object' && typeof module !== 'undefined' ? factory(exports) :
  typeof define === 'function' && define.amd ? define(['exports'], factory) :
  (global = typeof globalThis !== 'undefined' ? globalThis : global || self, factory(global.acorn = {}));
})(this, (function (exports) { 'use strict';

  // This file was generated. Do not modify manually!
  var astralIdentifierCodes = [509, 0, 227, 0, 150, 4, 294, 9, 1368, 2, 2, 1, 6, 3, 41, 2, 5, 0, 166, 1, 574, 3, 9, 9, 7, 9, 32, 4, 318, 1, 80, 3, 71, 10, 50, 3, 123, 2, 54, 14, 32, 10, 3, 1, 11, 3, 46, 10, 8, 0, 46, 9, 7, 2, 37, 13, 2, 9, 6, 1, 45, 0, 13, 2, 49, 13, 9, 3, 2, 11, 83, 11, 7, 0, 3, 0, 158, 11, 6, 9, 7, 3, 56, 1, 2, 6, 3, 1, 3, 2, 10, 0, 11, 1, 3, 6, 4, 4, 68, 8, 2, 0, 3, 0, 2, 3, 2, 4, 2, 0, 15, 1, 83, 17, 10, 9, 5, 0, 82, 19, 13, 9, 214, 6, 3, 8, 28, 1, 83, 16, 16, 9, 82, 12, 9, 9, 7, 19, 58, 14, 5, 9, 243, 14, 166, 9, 71, 5, 2, 1, 3, 3, 2, 0, 2, 1, 13, 9, 120, 6, 3, 6, 4, 0, 29, 9, 41, 6, 2, 3, 9, 0, 10, 10, 47, 15, 343, 9, 54, 7, 2, 7, 17, 9, 57, 21, 2, 13, 123, 5, 4, 0, 2, 1, 2, 6, 2, 0, 9, 9, 49, 4, 2, 1, 2, 4, 9, 9, 330, 3, 10, 1, 2, 0, 49, 6, 4, 4, 14, 10, 5350, 0, 7, 14, 11465, 27, 2343, 9, 87, 9, 39, 4, 60, 6, 26, 9, 535, 9, 470, 0, 2, 54, 8, 3, 82, 0, 12, 1, 19628, 1, 4178, 9, 519, 45, 3, 22, 543, 4, 4, 5, 9, 7, 3, 6, 31, 3, 149, 2, 1418, 49, 513, 54, 5, 49, 9, 0, 15, 0, 23, 4, 2, 14, 1361, 6, 2, 16, 3, 6, 2, 1, 2, 4, 101, 0, 161, 6, 10, 9, 357, 0, 62, 13, 499, 13, 245, 1, 2, 9, 726, 6, 110, 6, 6, 9, 4759, 9, 787719, 239];

  // This file was generated. Do not modify manually!
  var astralIdentifierStartCodes = [0, 11, 2, 25, 2, 18, 2, 1, 2, 14, 3, 13, 35, 122, 70, 52, 268, 28, 4, 48, 48, 31, 14, 29, 6, 37, 11, 29, 3, 35, 5, 7, 2, 4, 43, 157, 19, 35, 5, 35, 5, 39, 9, 51, 13, 10, 2, 14, 2, 6, 2, 1, 2, 10, 2, 14, 2, 6, 2, 1, 4, 51, 13, 310, 10, 21, 11, 7, 25, 5, 2, 41, 2, 8, 70, 5, 3, 0, 2, 43, 2, 1, 4, 0, 3, 22, 11, 22, 10, 30, 66, 18, 2, 1, 11, 21, 11, 25, 71, 55, 7, 1, 65, 0, 16, 3, 2, 2, 2, 28, 43, 28, 4, 28, 36, 7, 2, 27, 28, 53, 11, 21, 11, 18, 14, 17, 111, 72, 56, 50, 14, 50, 14, 35, 39, 27, 10, 22, 251, 41, 7, 1, 17, 2, 60, 28, 11, 0, 9, 21, 43, 17, 47, 20, 28, 22, 13, 52, 58, 1, 3, 0, 14, 44, 33, 24, 27, 35, 30, 0, 3, 0, 9, 34, 4, 0, 13, 47, 15, 3, 22, 0, 2, 0, 36, 17, 2, 24, 20, 1, 64, 6, 2, 0, 2, 3, 2, 14, 2, 9, 8, 46, 39, 7, 3, 1, 3, 21, 2, 6, 2, 1, 2, 4, 4, 0, 19, 0, 13, 4, 31, 9, 2, 0, 3, 0, 2, 37, 2, 0, 26, 0, 2, 0, 45, 52, 19, 3, 21, 2, 31, 47, 21, 1, 2, 0, 185, 46, 42, 3, 37, 47, 21, 0, 60, 42, 14, 0, 72, 26, 38, 6, 186, 43, 117, 63, 32, 7, 3, 0, 3, 7, 2, 1, 2, 23, 16, 0, 2, 0, 95, 7, 3, 38, 17, 0, 2, 0, 29, 0, 11, 39, 8, 0, 22, 0, 12, 45, 20, 0, 19, 72, 200, 32, 32, 8, 2, 36, 18, 0, 50, 29, 113, 6, 2, 1, 2, 37, 22, 0, 26, 5, 2, 1, 2, 31, 15, 0, 328, 18, 16, 0, 2, 12, 2, 33, 125, 0, 80, 921, 103, 110, 18, 195, 2637, 96, 16, 1071, 18, 5, 26, 3994, 6, 582, 6842, 29, 1763, 568, 8, 30, 18, 78, 18, 29, 19, 47, 17, 3, 32, 20, 6, 18, 433, 44, 212, 63, 129, 74, 6, 0, 67, 12, 65, 1, 2, 0, 29, 6135, 9, 1237, 42, 9, 8936, 3, 2, 6, 2, 1, 2, 290, 16, 0, 30, 2, 3, 0, 15, 3, 9, 395, 2309, 106, 6, 12, 4, 8, 8, 9, 5991, 84, 2, 70, 2, 1, 3, 0, 3, 1, 3, 3, 2, 11, 2, 0, 2, 6, 2, 64, 2, 3, 3, 7, 2, 6, 2, 27, 2, 3, 2, 4, 2, 0, 4, 6, 2, 339, 3, 24, 2, 24, 2, 30, 2, 24, 2, 30, 2, 24, 2, 30, 2, 24, 2, 30, 2, 24, 2, 7, 1845, 30, 7, 5, 262, 61, 147, 44, 11, 6, 17, 0, 322, 29, 19, 43, 485, 27, 229, 29, 3, 0, 496, 6, 2, 3, 2, 1, 2, 14, 2, 196, 60, 67, 8, 0, 1205, 3, 2, 26, 2, 1, 2, 0, 3, 0, 2, 9, 2, 3, 2, 0, 2, 0, 7, 0, 5, 0, 2, 0, 2, 0, 2, 2, 2, 1, 2, 0, 3, 0, 2, 0, 2, 0, 2, 0, 2, 0, 2, 1, 2, 0, 3, 3, 2, 6, 2, 3, 2, 3, 2, 0, 2, 9, 2, 16, 6, 2, 2, 4, 2, 16, 4421, 42719, 33, 4153, 7, 221, 3, 5761, 15, 7472, 16, 621, 2467, 541, 1507, 4938, 6, 4191];

  // This file was generated. Do not modify manually!
  var nonASCIIidentifierChars = "\u200c\u200d\xb7\u0300-\u036f\u0387\u0483-\u0487\u0591-\u05bd\u05bf\u05c1\u05c2\u05c4\u05c5\u05c7\u0610-\u061a\u064b-\u0669\u0670\u06d6-\u06dc\u06df-\u06e4\u06e7\u06e8\u06ea-\u06ed\u06f0-\u06f9\u0711\u0730-\u074a\u07a6-\u07b0\u07c0-\u07c9\u07eb-\u07f3\u07fd\u0816-\u0819\u081b-\u0823\u0825-\u0827\u0829-\u082d\u0859-\u085b\u0897-\u089f\u08ca-\u08e1\u08e3-\u0903\u093a-\u093c\u093e-\u094f\u0951-\u0957\u0962\u0963\u0966-\u096f\u0981-\u0983\u09bc\u09be-\u09c4\u09c7\u09c8\u09cb-\u09cd\u09d7\u09e2\u09e3\u09e6-\u09ef\u09fe\u0a01-\u0a03\u0a3c\u0a3e-\u0a42\u0a47\u0a48\u0a4b-\u0a4d\u0a51\u0a66-\u0a71\u0a75\u0a81-\u0a83\u0abc\u0abe-\u0ac5\u0ac7-\u0ac9\u0acb-\u0acd\u0ae2\u0ae3\u0ae6-\u0aef\u0afa-\u0aff\u0b01-\u0b03\u0b3c\u0b3e-\u0b44\u0b47\u0b48\u0b4b-\u0b4d\u0b55-\u0b57\u0b62\u0b63\u0b66-\u0b6f\u0b82\u0bbe-\u0bc2\u0bc6-\u0bc8\u0bca-\u0bcd\u0bd7\u0be6-\u0bef\u0c00-\u0c04\u0c3c\u0c3e-\u0c44\u0c46-\u0c48\u0c4a-\u0c4d\u0c55\u0c56\u0c62\u0c63\u0c66-\u0c6f\u0c81-\u0c83\u0cbc\u0cbe-\u0cc4\u0cc6-\u0cc8\u0cca-\u0ccd\u0cd5\u0cd6\u0ce2\u0ce3\u0ce6-\u0cef\u0cf3\u0d00-\u0d03\u0d3b\u0d3c\u0d3e-\u0d44\u0d46-\u0d48\u0d4a-\u0d4d\u0d57\u0d62\u0d63\u0d66-\u0d6f\u0d81-\u0d83\u0dca\u0dcf-\u0dd4\u0dd6\u0dd8-\u0ddf\u0de6-\u0def\u0df2\u0df3\u0e31\u0e34-\u0e3a\u0e47-\u0e4e\u0e50-\u0e59\u0eb1\u0eb4-\u0ebc\u0ec8-\u0ece\u0ed0-\u0ed9\u0f18\u0f19\u0f20-\u0f29\u0f35\u0f37\u0f39\u0f3e\u0f3f\u0f71-\u0f84\u0f86\u0f87\u0f8d-\u0f97\u0f99-\u0fbc\u0fc6\u102b-\u103e\u1040-\u1049\u1056-\u1059\u105e-\u1060\u1062-\u1064\u1067-\u106d\u1071-\u1074\u1082-\u108d\u108f-\u109d\u135d-\u135f\u1369-\u1371\u1712-\u1715\u1732-\u1734\u1752\u1753\u1772\u1773\u17b4-\u17d3\u17dd\u17e0-\u17e9\u180b-\u180d\u180f-\u1819\u18a9\u1920-\u192b\u1930-\u193b\u1946-\u194f\u19d0-\u19da\u1a17-\u1a1b\u1a55-\u1a5e\u1a60-\u1a7c\u1a7f-\u1a89\u1a90-\u1a99\u1ab0-\u1abd\u1abf-\u1ace\u1b00-\u1b04\u1b34-\u1b44\u1b50-\u1b59\u1b6b-\u1b73\u1b80-\u1b82\u1ba1-\u1bad\u1bb0-\u1bb9\u1be6-\u1bf3\u1c24-\u1c37\u1c40-\u1c49\u1c50-\u1c59\u1cd0-\u1cd2\u1cd4-\u1ce8\u1ced\u1cf4\u1cf7-\u1cf9\u1dc0-\u1dff\u200c\u200d\u203f\u2040\u2054\u20d0-\u20dc\u20e1\u20e5-\u20f0\u2cef-\u2cf1\u2d7f\u2de0-\u2dff\u302a-\u302f\u3099\u309a\u30fb\ua620-\ua629\ua66f\ua674-\ua67d\ua69e\ua69f\ua6f0\ua6f1\ua802\ua806\ua80b\ua823-\ua827\ua82c\ua880\ua881\ua8b4-\ua8c5\ua8d0-\ua8d9\ua8e0-\ua8f1\ua8ff-\ua909\ua926-\ua92d\ua947-\ua953\ua980-\ua983\ua9b3-\ua9c0\ua9d0-\ua9d9\ua9e5\ua9f0-\ua9f9\uaa29-\uaa36\uaa43\uaa4c\uaa4d\uaa50-\uaa59\uaa7b-\uaa7d\uaab0\uaab2-\uaab4\uaab7\uaab8\uaabe\uaabf\uaac1\uaaeb-\uaaef\uaaf5\uaaf6\uabe3-\uabea\uabec\uabed\uabf0-\uabf9\ufb1e\ufe00-\ufe0f\ufe20-\ufe2f\ufe33\ufe34\ufe4d-\ufe4f\uff10-\uff19\uff3f\uff65";

  // This file was generated. Do not modify manually!
  var nonASCIIidentifierStartChars = "\xaa\xb5\xba\xc0-\xd6\xd8-\xf6\xf8-\u02c1\u02c6-\u02d1\u02e0-\u02e4\u02ec\u02ee\u0370-\u0374\u0376\u0377\u037a-\u037d\u037f\u0386\u0388-\u038a\u038c\u038e-\u03a1\u03a3-\u03f5\u03f7-\u0481\u048a-\u052f\u0531-\u0556\u0559\u0560-\u0588\u05d0-\u05ea\u05ef-\u05f2\u0620-\u064a\u066e\u066f\u0671-\u06d3\u06d5\u06e5\u06e6\u06ee\u06ef\u06fa-\u06fc\u06ff\u0710\u0712-\u072f\u074d-\u07a5\u07b1\u07ca-\u07ea\u07f4\u07f5\u07fa\u0800-\u0815\u081a\u0824\u0828\u0840-\u0858\u0860-\u086a\u0870-\u0887\u0889-\u088e\u08a0-\u08c9\u0904-\u0939\u093d\u0950\u0958-\u0961\u0971-\u0980\u0985-\u098c\u098f\u0990\u0993-\u09a8\u09aa-\u09b0\u09b2\u09b6-\u09b9\u09bd\u09ce\u09dc\u09dd\u09df-\u09e1\u09f0\u09f1\u09fc\u0a05-\u0a0a\u0a0f\u0a10\u0a13-\u0a28\u0a2a-\u0a30\u0a32\u0a33\u0a35\u0a36\u0a38\u0a39\u0a59-\u0a5c\u0a5e\u0a72-\u0a74\u0a85-\u0a8d\u0a8f-\u0a91\u0a93-\u0aa8\u0aaa-\u0ab0\u0ab2\u0ab3\u0ab5-\u0ab9\u0abd\u0ad0\u0ae0\u0ae1\u0af9\u0b05-\u0b0c\u0b0f\u0b10\u0b13-\u0b28\u0b2a-\u0b30\u0b32\u0b33\u0b35-\u0b39\u0b3d\u0b5c\u0b5d\u0b5f-\u0b61\u0b71\u0b83\u0b85-\u0b8a\u0b8e-\u0b90\u0b92-\u0b95\u0b99\u0b9a\u0b9c\u0b9e\u0b9f\u0ba3\u0ba4\u0ba8-\u0baa\u0bae-\u0bb9\u0bd0\u0c05-\u0c0c\u0c0e-\u0c10\u0c12-\u0c28\u0c2a-\u0c39\u0c3d\u0c58-\u0c5a\u0c5d\u0c60\u0c61\u0c80\u0c85-\u0c8c\u0c8e-\u0c90\u0c92-\u0ca8\u0caa-\u0cb3\u0cb5-\u0cb9\u0cbd\u0cdd\u0cde\u0ce0\u0ce1\u0cf1\u0cf2\u0d04-\u0d0c\u0d0e-\u0d10\u0d12-\u0d3a\u0d3d\u0d4e\u0d54-\u0d56\u0d5f-\u0d61\u0d7a-\u0d7f\u0d85-\u0d96\u0d9a-\u0db1\u0db3-\u0dbb\u0dbd\u0dc0-\u0dc6\u0e01-\u0e30\u0e32\u0e33\u0e40-\u0e46\u0e81\u0e82\u0e84\u0e86-\u0e8a\u0e8c-\u0ea3\u0ea5\u0ea7-\u0eb0\u0eb2\u0eb3\u0ebd\u0ec0-\u0ec4\u0ec6\u0edc-\u0edf\u0f00\u0f40-\u0f47\u0f49-\u0f6c\u0f88-\u0f8c\u1000-\u102a\u103f\u1050-\u1055\u105a-\u105d\u1061\u1065\u1066\u106e-\u1070\u1075-\u1081\u108e\u10a0-\u10c5\u10c7\u10cd\u10d0-\u10fa\u10fc-\u1248\u124a-\u124d\u1250-\u1256\u1258\u125a-\u125d\u1260-\u1288\u128a-\u128d\u1290-\u12b0\u12b2-\u12b5\u12b8-\u12be\u12c0\u12c2-\u12c5\u12c8-\u12d6\u12d8-\u1310\u1312-\u1315\u1318-\u135a\u1380-\u138f\u13a0-\u13f5\u13f8-\u13fd\u1401-\u166c\u166f-\u167f\u1681-\u169a\u16a0-\u16ea\u16ee-\u16f8\u1700-\u1711\u171f-\u1731\u1740-\u1751\u1760-\u176c\u176e-\u1770\u1780-\u17b3\u17d7\u17dc\u1820-\u1878\u1880-\u18a8\u18aa\u18b0-\u18f5\u1900-\u191e\u1950-\u196d\u1970-\u1974\u1980-\u19ab\u19b0-\u19c9\u1a00-\u1a16\u1a20-\u1a54\u1aa7\u1b05-\u1b33\u1b45-\u1b4c\u1b83-\u1ba0\u1bae\u1baf\u1bba-\u1be5\u1c00-\u1c23\u1c4d-\u1c4f\u1c5a-\u1c7d\u1c80-\u1c8a\u1c90-\u1cba\u1cbd-\u1cbf\u1ce9-\u1cec\u1cee-\u1cf3\u1cf5\u1cf6\u1cfa\u1d00-\u1dbf\u1e00-\u1f15\u1f18-\u1f1d\u1f20-\u1f45\u1f48-\u1f4d\u1f50-\u1f57\u1f59\u1f5b\u1f5d\u1f5f-\u1f7d\u1f80-\u1fb4\u1fb6-\u1fbc\u1fbe\u1fc2-\u1fc4\u1fc6-\u1fcc\u1fd0-\u1fd3\u1fd6-\u1fdb\u1fe0-\u1fec\u1ff2-\u1ff4\u1ff6-\u1ffc\u2071\u207f\u2090-\u209c\u2102\u2107\u210a-\u2113\u2115\u2118-\u211d\u2124\u2126\u2128\u212a-\u2139\u213c-\u213f\u2145-\u2149\u214e\u2160-\u2188\u2c00-\u2ce4\u2ceb-\u2cee\u2cf2\u2cf3\u2d00-\u2d25\u2d27\u2d2d\u2d30-\u2d67\u2d6f\u2d80-\u2d96\u2da0-\u2da6\u2da8-\u2dae\u2db0-\u2db6\u2db8-\u2dbe\u2dc0-\u2dc6\u2dc8-\u2dce\u2dd0-\u2dd6\u2dd8-\u2dde\u3005-\u3007\u3021-\u3029\u3031-\u3035\u3038-\u303c\u3041-\u3096\u309b-\u309f\u30a1-\u30fa\u30fc-\u30ff\u3105-\u312f\u3131-\u318e\u31a0-\u31bf\u31f0-\u31ff\u3400-\u4dbf\u4e00-\ua48c\ua4d0-\ua4fd\ua500-\ua60c\ua610-\ua61f\ua62a\ua62b\ua640-\ua66e\ua67f-\ua69d\ua6a0-\ua6ef\ua717-\ua71f\ua722-\ua788\ua78b-\ua7cd\ua7d0\ua7d1\ua7d3\ua7d5-\ua7dc\ua7f2-\ua801\ua803-\ua805\ua807-\ua80a\ua80c-\ua822\ua840-\ua873\ua882-\ua8b3\ua8f2-\ua8f7\ua8fb\ua8fd\ua8fe\ua90a-\ua925\ua930-\ua946\ua960-\ua97c\ua984-\ua9b2\ua9cf\ua9e0-\ua9e4\ua9e6-\ua9ef\ua9fa-\ua9fe\uaa00-\uaa28\uaa40-\uaa42\uaa44-\uaa4b\uaa60-\uaa76\uaa7a\uaa7e-\uaaaf\uaab1\uaab5\uaab6\uaab9-\uaabd\uaac0\uaac2\uaadb-\uaadd\uaae0-\uaaea\uaaf2-\uaaf4\uab01-\uab06\uab09-\uab0e\uab11-\uab16\uab20-\uab26\uab28-\uab2e\uab30-\uab5a\uab5c-\uab69\uab70-\uabe2\uac00-\ud7a3\ud7b0-\ud7c6\ud7cb-\ud7fb\uf900-\ufa6d\ufa70-\ufad9\ufb00-\ufb06\ufb13-\ufb17\ufb1d\ufb1f-\ufb28\ufb2a-\ufb36\ufb38-\ufb3c\ufb3e\ufb40\ufb41\ufb43\ufb44\ufb46-\ufbb1\ufbd3-\ufd3d\ufd50-\ufd8f\ufd92-\ufdc7\ufdf0-\ufdfb\ufe70-\ufe74\ufe76-\ufefc\uff21-\uff3a\uff41-\uff5a\uff66-\uffbe\uffc2-\uffc7\uffca-\uffcf\uffd2-\uffd7\uffda-\uffdc";

  // These are a run-length and offset encoded representation of the
  // >0xffff code points that are a valid part of identifiers. The
  // offset starts at 0x10000, and each pair of numbers represents an
  // offset to the next range, and then a size of the range.

  // Reserved word lists for various dialects of the language

  var reservedWords = {
    3: "abstract boolean byte char class double enum export extends final float goto implements import int interface long native package private protected public short static super synchronized throws transient volatile",
    5: "class enum extends super const export import",
    6: "enum",
    strict: "implements interface let package private protected public static yield",
    strictBind: "eval arguments"
  };

  // And the keywords

  var ecma5AndLessKeywords = "break case catch continue debugger default do else finally for function if return switch throw try var while with null true false instanceof typeof void delete new in this";

  var keywords$1 = {
    5: ecma5AndLessKeywords,
    "5module": ecma5AndLessKeywords + " export import",
    6: ecma5AndLessKeywords + " const class extends export import super"
  };

  var keywordRelationalOperator = /^in(stanceof)?$/;

  // ## Character categories

  var nonASCIIidentifierStart = new RegExp("[" + nonASCIIidentifierStartChars + "]");
  var nonASCIIidentifier = new RegExp("[" + nonASCIIidentifierStartChars + nonASCIIidentifierChars + "]");

  // This has a complexity linear to the value of the code. The
  // assumption is that looking up astral identifier characters is
  // rare.
  function isInAstralSet(code, set) {
    var pos = 0x10000;
    for (var i = 0; i < set.length; i += 2) {
      pos += set[i];
      if (pos > code) { return false }
      pos += set[i + 1];
      if (pos >= code) { return true }
    }
    return false
  }

  // Test whether a given character code starts an identifier.

  function isIdentifierStart(code, astral) {
    if (code < 65) { return code === 36 }
    if (code < 91) { return true }
    if (code < 97) { return code === 95 }
    if (code < 123) { return true }
    if (code <= 0xffff) { return code >= 0xaa && nonASCIIidentifierStart.test(String.fromCharCode(code)) }
    if (astral === false) { return false }
    return isInAstralSet(code, astralIdentifierStartCodes)
  }

  // Test whether a given character is part of an identifier.

  function isIdentifierChar(code, astral) {
    if (code < 48) { return code === 36 }
    if (code < 58) { return true }
    if (code < 65) { return false }
    if (code < 91) { return true }
    if (code < 97) { return code === 95 }
    if (code < 123) { return true }
    if (code <= 0xffff) { return code >= 0xaa && nonASCIIidentifier.test(String.fromCharCode(code)) }
    if (astral === false) { return false }
    return isInAstralSet(code, astralIdentifierStartCodes) || isInAstralSet(code, astralIdentifierCodes)
  }

  // ## Token types

  // The assignment of fine-grained, information-carrying type objects
  // allows the tokenizer to store the information it has about a
  // token in a way that is very cheap for the parser to look up.

  // All token type variables start with an underscore, to make them
  // easy to recognize.

  // The `beforeExpr` property is used to disambiguate between regular
  // expressions and divisions. It is set on all token types that can
  // be followed by an expression (thus, a slash after them would be a
  // regular expression).
  //
  // The `startsExpr` property is used to check if the token ends a
  // `yield` expression. It is set on all token types that either can
  // directly start an expression (like a quotation mark) or can
  // continue an expression (like the body of a string).
  //
  // `isLoop` marks a keyword as starting a loop, which is important
  // to know when parsing a label, in order to allow or disallow
  // continue jumps to that label.

  var TokenType = function TokenType(label, conf) {
    if ( conf === void 0 ) conf = {};

    this.label = label;
    this.keyword = conf.keyword;
    this.beforeExpr = !!conf.beforeExpr;
    this.startsExpr = !!conf.startsExpr;
    this.isLoop = !!conf.isLoop;
    this.isAssign = !!conf.isAssign;
    this.prefix = !!conf.prefix;
    this.postfix = !!conf.postfix;
    this.binop = conf.binop || null;
    this.updateContext = null;
  };

  function binop(name, prec) {
    return new TokenType(name, {beforeExpr: true, binop: prec})
  }
  var beforeExpr = {beforeExpr: true}, startsExpr = {startsExpr: true};

  // Map keyword names to token types.

  var keywords = {};

  // Succinct definitions of keyword token types
  function kw(name, options) {
    if ( options === void 0 ) options = {};

    options.keyword = name;
    return keywords[name] = new TokenType(name, options)
  }

  var types$1 = {
    num: new TokenType("num", startsExpr),
    regexp: new TokenType("regexp", startsExpr),
    string: new TokenType("string", startsExpr),
    name: new TokenType("name", startsExpr),
    privateId: new TokenType("privateId", startsExpr),
    eof: new TokenType("eof"),

    // Punctuation token types.
    bracketL: new TokenType("[", {beforeExpr: true, startsExpr: true}),
    bracketR: new TokenType("]"),
    braceL: new TokenType("{", {beforeExpr: true, startsExpr: true}),
    braceR: new TokenType("}"),
    parenL: new TokenType("(", {beforeExpr: true, startsExpr: true}),
    parenR: new TokenType(")"),
    comma: new TokenType(",", beforeExpr),
    semi: new TokenType(";", beforeExpr),
    colon: new TokenType(":", beforeExpr),
    dot: new TokenType("."),
    question: new TokenType("?", beforeExpr),
    questionDot: new TokenType("?."),
    arrow: new TokenType("=>", beforeExpr),
    template: new TokenType("template"),
    invalidTemplate: new TokenType("invalidTemplate"),
    ellipsis: new TokenType("...", beforeExpr),
    backQuote: new TokenType("`", startsExpr),
    dollarBraceL: new TokenType("${", {beforeExpr: true, startsExpr: true}),

    // Operators. These carry several kinds of properties to help the
    // parser use them properly (the presence of these properties is
    // what categorizes them as operators).
    //
    // `binop`, when present, specifies that this operator is a binary
    // operator, and will refer to its precedence.
    //
    // `prefix` and `postfix` mark the operator as a prefix or postfix
    // unary operator.
    //
    // `isAssign` marks all of `=`, `+=`, `-=` etcetera, which act as
    // binary operators with a very low precedence, that should result
    // in AssignmentExpression nodes.

    eq: new TokenType("=", {beforeExpr: true, isAssign: true}),
    assign: new TokenType("_=", {beforeExpr: true, isAssign: true}),
    incDec: new TokenType("++/--", {prefix: true, postfix: true, startsExpr: true}),
    prefix: new TokenType("!/~", {beforeExpr: true, prefix: true, startsExpr: true}),
    logicalOR: binop("||", 1),
    logicalAND: binop("&&", 2),
    bitwiseOR: binop("|", 3),
    bitwiseXOR: binop("^", 4),
    bitwiseAND: binop("&", 5),
    equality: binop("==/!=/===/!==", 6),
    relational: binop("</>/<=/>=", 7),
    bitShift: binop("<</>>/>>>", 8),
    plusMin: new TokenType("+/-", {beforeExpr: true, binop: 9, prefix: true, startsExpr: true}),
    modulo: binop("%", 10),
    star: binop("*", 10),
    slash: binop("/", 10),
    starstar: new TokenType("**", {beforeExpr: true}),
    coalesce: binop("??", 1),

    // Keyword token types.
    _break: kw("break"),
    _case: kw("case", beforeExpr),
    _catch: kw("catch"),
    _continue: kw("continue"),
    _debugger: kw("debugger"),
    _default: kw("default", beforeExpr),
    _do: kw("do", {isLoop: true, beforeExpr: true}),
    _else: kw("else", beforeExpr),
    _finally: kw("finally"),
    _for: kw("for", {isLoop: true}),
    _function: kw("function", startsExpr),
    _if: kw("if"),
    _return: kw("return", beforeExpr),
    _switch: kw("switch"),
    _throw: kw("throw", beforeExpr),
    _try: kw("try"),
    _var: kw("var"),
    _const: kw("const"),
    _while: kw("while", {isLoop: true}),
    _with: kw("with"),
    _new: kw("new", {beforeExpr: true, startsExpr: true}),
    _this: kw("this", startsExpr),
    _super: kw("super", startsExpr),
    _class: kw("class", startsExpr),
    _extends: kw("extends", beforeExpr),
    _export: kw("export"),
    _import: kw("import", startsExpr),
    _null: kw("null", startsExpr),
    _true: kw("true", startsExpr),
    _false: kw("false", startsExpr),
    _in: kw("in", {beforeExpr: true, binop: 7}),
    _instanceof: kw("instanceof", {beforeExpr: true, binop: 7}),
    _typeof: kw("typeof", {beforeExpr: true, prefix: true, startsExpr: true}),
    _void: kw("void", {beforeExpr: true, prefix: true, startsExpr: true}),
    _delete: kw("delete", {beforeExpr: true, prefix: true, startsExpr: true})
  };

  // Matches a whole line break (where CRLF is considered a single
  // line break). Used to count lines.

  var lineBreak = /\r\n?|\n|\u2028|\u2029/;
  var lineBreakG = new RegExp(lineBreak.source, "g");

  function isNewLine(code) {
    return code === 10 || code === 13 || code === 0x2028 || code === 0x2029
  }

  function nextLineBreak(code, from, end) {
    if ( end === void 0 ) end = code.length;

    for (var i = from; i < end; i++) {
      var next = code.charCodeAt(i);
      if (isNewLine(next))
        { return i < end - 1 && next === 13 && code.charCodeAt(i + 1) === 10 ? i + 2 : i + 1 }
    }
    return -1
  }

  var nonASCIIwhitespace = /[\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]/;

  var skipWhiteSpace = /(?:\s|\/\/.*|\/\*[^]*?\*\/)*/g;

  var ref = Object.prototype;
  var hasOwnProperty = ref.hasOwnProperty;
  var toString = ref.toString;

  var hasOwn = Object.hasOwn || (function (obj, propName) { return (
    hasOwnProperty.call(obj, propName)
  ); });

  var isArray = Array.isArray || (function (obj) { return (
    toString.call(obj) === "[object Array]"
  ); });

  var regexpCache = Object.create(null);

  function wordsRegexp(words) {
    return regexpCache[words] || (regexpCache[words] = new RegExp("^(?:" + words.replace(/ /g, "|") + ")$"))
  }

  function codePointToString(code) {
    // UTF-16 Decoding
    if (code <= 0xFFFF) { return String.fromCharCode(code) }
    code -= 0x10000;
    return String.fromCharCode((code >> 10) + 0xD800, (code & 1023) + 0xDC00)
  }

  var loneSurrogate = /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF])/;

  // These are used when `options.locations` is on, for the
  // `startLoc` and `endLoc` properties.

  var Position = function Position(line, col) {
    this.line = line;
    this.column = col;
  };

  Position.prototype.offset = function offset (n) {
    return new Position(this.line, this.column + n)
  };

  var SourceLocation = function SourceLocation(p, start, end) {
    this.start = start;
    this.end = end;
    if (p.sourceFile !== null) { this.source = p.sourceFile; }
  };

  // The `getLineInfo` function is mostly useful when the
  // `locations` option is off (for performance reasons) and you
  // want to find the line/column position for a given character
  // offset. `input` should be the code string that the offset refers
  // into.

  function getLineInfo(input, offset) {
    for (var line = 1, cur = 0;;) {
      var nextBreak = nextLineBreak(input, cur, offset);
      if (nextBreak < 0) { return new Position(line, offset - cur) }
      ++line;
      cur = nextBreak;
    }
  }

  // A second argument must be given to configure the parser process.
  // These options are recognized (only `ecmaVersion` is required):

  var defaultOptions = {
    // `ecmaVersion` indicates the ECMAScript version to parse. Must be
    // either 3, 5, 6 (or 2015), 7 (2016), 8 (2017), 9 (2018), 10
    // (2019), 11 (2020), 12 (2021), 13 (2022), 14 (2023), or `"latest"`
    // (the latest version the library supports). This influences
    // support for strict mode, the set of reserved words, and support
    // for new syntax features.
    ecmaVersion: null,
    // `sourceType` indicates the mode the code should be parsed in.
    // Can be either `"script"` or `"module"`. This influences global
    // strict mode and parsing of `import` and `export` declarations.
    sourceType: "script",
    // `onInsertedSemicolon` can be a callback that will be called when
    // a semicolon is automatically inserted. It will be passed the
    // position of the inserted semicolon as an offset, and if
    // `locations` is enabled, it is given the location as a `{line,
    // column}` object as second argument.
    onInsertedSemicolon: null,
    // `onTrailingComma` is similar to `onInsertedSemicolon`, but for
    // trailing commas.
    onTrailingComma: null,
    // By default, reserved words are only enforced if ecmaVersion >= 5.
    // Set `allowReserved` to a boolean value to explicitly turn this on
    // an off. When this option has the value "never", reserved words
    // and keywords can also not be used as property names.
    allowReserved: null,
    // When enabled, a return at the top level is not considered an
    // error.
    allowReturnOutsideFunction: false,
    // When enabled, import/export statements are not constrained to
    // appearing at the top of the program, and an import.meta expression
    // in a script isn't considered an error.
    allowImportExportEverywhere: false,
    // By default, await identifiers are allowed to appear at the top-level scope only if ecmaVersion >= 2022.
    // When enabled, await identifiers are allowed to appear at the top-level scope,
    // but they are still not allowed in non-async functions.
    allowAwaitOutsideFunction: null,
    // When enabled, super identifiers are not constrained to
    // appearing in methods and do not raise an error when they appear elsewhere.
    allowSuperOutsideMethod: null,
    // When enabled, hashbang directive in the beginning of file is
    // allowed and treated as a line comment. Enabled by default when
    // `ecmaVersion` >= 2023.
    allowHashBang: false,
    // By default, the parser will verify that private properties are
    // only used in places where they are valid and have been declared.
    // Set this to false to turn such checks off.
    checkPrivateFields: true,
    // When `locations` is on, `loc` properties holding objects with
    // `start` and `end` properties in `{line, column}` form (with
    // line being 1-based and column 0-based) will be attached to the
    // nodes.
    locations: false,
    // A function can be passed as `onToken` option, which will
    // cause Acorn to call that function with object in the same
    // format as tokens returned from `tokenizer().getToken()`. Note
    // that you are not allowed to call the parser from the
    // callback—that will corrupt its internal state.
    onToken: null,
    // A function can be passed as `onComment` option, which will
    // cause Acorn to call that function with `(block, text, start,
    // end)` parameters whenever a comment is skipped. `block` is a
    // boolean indicating whether this is a block (`/* */`) comment,
    // `text` is the content of the comment, and `start` and `end` are
    // character offsets that denote the start and end of the comment.
    // When the `locations` option is on, two more parameters are
    // passed, the full `{line, column}` locations of the start and
    // end of the comments. Note that you are not allowed to call the
    // parser from the callback—that will corrupt its internal state.
    // When this option has an array as value, objects representing the
    // comments are pushed to it.
    onComment: null,
    // Nodes have their start and end characters offsets recorded in
    // `start` and `end` properties (directly on the node, rather than
    // the `loc` object, which holds line/column data. To also add a
    // [semi-standardized][range] `range` property holding a `[start,
    // end]` array with the same numbers, set the `ranges` option to
    // `true`.
    //
    // [range]: https://bugzilla.mozilla.org/show_bug.cgi?id=745678
    ranges: false,
    // It is possible to parse multiple files into a single AST by
    // passing the tree produced by parsing the first file as
    // `program` option in subsequent parses. This will add the
    // toplevel forms of the parsed file to the `Program` (top) node
    // of an existing parse tree.
    program: null,
    // When `locations` is on, you can pass this to record the source
    // file in every node's `loc` object.
    sourceFile: null,
    // This value, if given, is stored in every node, whether
    // `locations` is on or off.
    directSourceFile: null,
    // When enabled, parenthesized expressions are represented by
    // (non-standard) ParenthesizedExpression nodes
    preserveParens: false
  };

  // Interpret and default an options object

  var warnedAboutEcmaVersion = false;

  function getOptions(opts) {
    var options = {};

    for (var opt in defaultOptions)
      { options[opt] = opts && hasOwn(opts, opt) ? opts[opt] : defaultOptions[opt]; }

    if (options.ecmaVersion === "latest") {
      options.ecmaVersion = 1e8;
    } else if (options.ecmaVersion == null) {
      if (!warnedAboutEcmaVersion && typeof console === "object" && console.warn) {
        warnedAboutEcmaVersion = true;
        console.warn("Since Acorn 8.0.0, options.ecmaVersion is required.\nDefaulting to 2020, but this will stop working in the future.");
      }
      options.ecmaVersion = 11;
    } else if (options.ecmaVersion >= 2015) {
      options.ecmaVersion -= 2009;
    }

    if (options.allowReserved == null)
      { options.allowReserved = options.ecmaVersion < 5; }

    if (!opts || opts.allowHashBang == null)
      { options.allowHashBang = options.ecmaVersion >= 14; }

    if (isArray(options.onToken)) {
      var tokens = options.onToken;
      options.onToken = function (token) { return tokens.push(token); };
    }
    if (isArray(options.onComment))
      { options.onComment = pushComment(options, options.onComment); }

    return options
  }

  function pushComment(options, array) {
    return function(block, text, start, end, startLoc, endLoc) {
      var comment = {
        type: block ? "Block" : "Line",
        value: text,
        start: start,
        end: end
      };
      if (options.locations)
        { comment.loc = new SourceLocation(this, startLoc, endLoc); }
      if (options.ranges)
        { comment.range = [start, end]; }
      array.push(comment);
    }
  }

  // Each scope gets a bitset that may contain these flags
  var
      SCOPE_TOP = 1,
      SCOPE_FUNCTION = 2,
      SCOPE_ASYNC = 4,
      SCOPE_GENERATOR = 8,
      SCOPE_ARROW = 16,
      SCOPE_SIMPLE_CATCH = 32,
      SCOPE_SUPER = 64,
      SCOPE_DIRECT_SUPER = 128,
      SCOPE_CLASS_STATIC_BLOCK = 256,
      SCOPE_CLASS_FIELD_INIT = 512,
      SCOPE_VAR = SCOPE_TOP | SCOPE_FUNCTION | SCOPE_CLASS_STATIC_BLOCK;

  function functionFlags(async, generator) {
    return SCOPE_FUNCTION | (async ? SCOPE_ASYNC : 0) | (generator ? SCOPE_GENERATOR : 0)
  }

  // Used in checkLVal* and declareName to determine the type of a binding
  var
      BIND_NONE = 0, // Not a binding
      BIND_VAR = 1, // Var-style binding
      BIND_LEXICAL = 2, // Let- or const-style binding
      BIND_FUNCTION = 3, // Function declaration
      BIND_SIMPLE_CATCH = 4, // Simple (identifier pattern) catch binding
      BIND_OUTSIDE = 5; // Special case for function names as bound inside the function

  var Parser = function Parser(options, input, startPos) {
    this.options = options = getOptions(options);
    this.sourceFile = options.sourceFile;
    this.keywords = wordsRegexp(keywords$1[options.ecmaVersion >= 6 ? 6 : options.sourceType === "module" ? "5module" : 5]);
    var reserved = "";
    if (options.allowReserved !== true) {
      reserved = reservedWords[options.ecmaVersion >= 6 ? 6 : options.ecmaVersion === 5 ? 5 : 3];
      if (options.sourceType === "module") { reserved += " await"; }
    }
    this.reservedWords = wordsRegexp(reserved);
    var reservedStrict = (reserved ? reserved + " " : "") + reservedWords.strict;
    this.reservedWordsStrict = wordsRegexp(reservedStrict);
    this.reservedWordsStrictBind = wordsRegexp(reservedStrict + " " + reservedWords.strictBind);
    this.input = String(input);

    // Used to signal to callers of `readWord1` whether the word
    // contained any escape sequences. This is needed because words with
    // escape sequences must not be interpreted as keywords.
    this.containsEsc = false;

    // Set up token state

    // The current position of the tokenizer in the input.
    if (startPos) {
      this.pos = startPos;
      this.lineStart = this.input.lastIndexOf("\n", startPos - 1) + 1;
      this.curLine = this.input.slice(0, this.lineStart).split(lineBreak).length;
    } else {
      this.pos = this.lineStart = 0;
      this.curLine = 1;
    }

    // Properties of the current token:
    // Its type
    this.type = types$1.eof;
    // For tokens that include more information than their type, the value
    this.value = null;
    // Its start and end offset
    this.start = this.end = this.pos;
    // And, if locations are used, the {line, column} object
    // corresponding to those offsets
    this.startLoc = this.endLoc = this.curPosition();

    // Position information for the previous token
    this.lastTokEndLoc = this.lastTokStartLoc = null;
    this.lastTokStart = this.lastTokEnd = this.pos;

    // The context stack is used to superficially track syntactic
    // context to predict whether a regular expression is allowed in a
    // given position.
    this.context = this.initialContext();
    this.exprAllowed = true;

    // Figure out if it's a module code.
    this.inModule = options.sourceType === "module";
    this.strict = this.inModule || this.strictDirective(this.pos);

    // Used to signify the start of a potential arrow function
    this.potentialArrowAt = -1;
    this.potentialArrowInForAwait = false;

    // Positions to delayed-check that yield/await does not exist in default parameters.
    this.yieldPos = this.awaitPos = this.awaitIdentPos = 0;
    // Labels in scope.
    this.labels = [];
    // Thus-far undefined exports.
    this.undefinedExports = Object.create(null);

    // If enabled, skip leading hashbang line.
    if (this.pos === 0 && options.allowHashBang && this.input.slice(0, 2) === "#!")
      { this.skipLineComment(2); }

    // Scope tracking for duplicate variable names (see scope.js)
    this.scopeStack = [];
    this.enterScope(SCOPE_TOP);

    // For RegExp validation
    this.regexpState = null;

    // The stack of private names.
    // Each element has two properties: 'declared' and 'used'.
    // When it exited from the outermost class definition, all used private names must be declared.
    this.privateNameStack = [];
  };

  var prototypeAccessors = { inFunction: { configurable: true },inGenerator: { configurable: true },inAsync: { configurable: true },canAwait: { configurable: true },allowSuper: { configurable: true },allowDirectSuper: { configurable: true },treatFunctionsAsVar: { configurable: true },allowNewDotTarget: { configurable: true },inClassStaticBlock: { configurable: true } };

  Parser.prototype.parse = function parse () {
    var node = this.options.program || this.startNode();
    this.nextToken();
    return this.parseTopLevel(node)
  };

  prototypeAccessors.inFunction.get = function () { return (this.currentVarScope().flags & SCOPE_FUNCTION) > 0 };

  prototypeAccessors.inGenerator.get = function () { return (this.currentVarScope().flags & SCOPE_GENERATOR) > 0 };

  prototypeAccessors.inAsync.get = function () { return (this.currentVarScope().flags & SCOPE_ASYNC) > 0 };

  prototypeAccessors.canAwait.get = function () {
    for (var i = this.scopeStack.length - 1; i >= 0; i--) {
      var ref = this.scopeStack[i];
        var flags = ref.flags;
      if (flags & (SCOPE_CLASS_STATIC_BLOCK | SCOPE_CLASS_FIELD_INIT)) { return false }
      if (flags & SCOPE_FUNCTION) { return (flags & SCOPE_ASYNC) > 0 }
    }
    return (this.inModule && this.options.ecmaVersion >= 13) || this.options.allowAwaitOutsideFunction
  };

  prototypeAccessors.allowSuper.get = function () {
    var ref = this.currentThisScope();
      var flags = ref.flags;
    return (flags & SCOPE_SUPER) > 0 || this.options.allowSuperOutsideMethod
  };

  prototypeAccessors.allowDirectSuper.get = function () { return (this.currentThisScope().flags & SCOPE_DIRECT_SUPER) > 0 };

  prototypeAccessors.treatFunctionsAsVar.get = function () { return this.treatFunctionsAsVarInScope(this.currentScope()) };

  prototypeAccessors.allowNewDotTarget.get = function () {
    for (var i = this.scopeStack.length - 1; i >= 0; i--) {
      var ref = this.scopeStack[i];
        var flags = ref.flags;
      if (flags & (SCOPE_CLASS_STATIC_BLOCK | SCOPE_CLASS_FIELD_INIT) ||
          ((flags & SCOPE_FUNCTION) && !(flags & SCOPE_ARROW))) { return true }
    }
    return false
  };

  prototypeAccessors.inClassStaticBlock.get = function () {
    return (this.currentVarScope().flags & SCOPE_CLASS_STATIC_BLOCK) > 0
  };

  Parser.extend = function extend () {
      var plugins = [], len = arguments.length;
      while ( len-- ) plugins[ len ] = arguments[ len ];

    var cls = this;
    for (var i = 0; i < plugins.length; i++) { cls = plugins[i](cls); }
    return cls
  };

  Parser.parse = function parse (input, options) {
    return new this(options, input).parse()
  };

  Parser.parseExpressionAt = function parseExpressionAt (input, pos, options) {
    var parser = new this(options, input, pos);
    parser.nextToken();
    return parser.parseExpression()
  };

  Parser.tokenizer = function tokenizer (input, options) {
    return new this(options, input)
  };

  Object.defineProperties( Parser.prototype, prototypeAccessors );

  var pp$9 = Parser.prototype;

  // ## Parser utilities

  var literal = /^(?:'((?:\\[^]|[^'\\])*?)'|"((?:\\[^]|[^"\\])*?)")/;
  pp$9.strictDirective = function(start) {
    if (this.options.ecmaVersion < 5) { return false }
    for (;;) {
      // Try to find string literal.
      skipWhiteSpace.lastIndex = start;
      start += skipWhiteSpace.exec(this.input)[0].length;
      var match = literal.exec(this.input.slice(start));
      if (!match) { return false }
      if ((match[1] || match[2]) === "use strict") {
        skipWhiteSpace.lastIndex = start + match[0].length;
        var spaceAfter = skipWhiteSpace.exec(this.input), end = spaceAfter.index + spaceAfter[0].length;
        var next = this.input.charAt(end);
        return next === ";" || next === "}" ||
          (lineBreak.test(spaceAfter[0]) &&
           !(/[(`.[+\-/*%<>=,?^&]/.test(next) || next === "!" && this.input.charAt(end + 1) === "="))
      }
      start += match[0].length;

      // Skip semicolon, if any.
      skipWhiteSpace.lastIndex = start;
      start += skipWhiteSpace.exec(this.input)[0].length;
      if (this.input[start] === ";")
        { start++; }
    }
  };

  // Predicate that tests whether the next token is of the given
  // type, and if yes, consumes it as a side effect.

  pp$9.eat = function(type) {
    if (this.type === type) {
      this.next();
      return true
    } else {
      return false
    }
  };

  // Tests whether parsed token is a contextual keyword.

  pp$9.isContextual = function(name) {
    return this.type === types$1.name && this.value === name && !this.containsEsc
  };

  // Consumes contextual keyword if possible.

  pp$9.eatContextual = function(name) {
    if (!this.isContextual(name)) { return false }
    this.next();
    return true
  };

  // Asserts that following token is given contextual keyword.

  pp$9.expectContextual = function(name) {
    if (!this.eatContextual(name)) { this.unexpected(); }
  };

  // Test whether a semicolon can be inserted at the current position.

  pp$9.canInsertSemicolon = function() {
    return this.type === types$1.eof ||
      this.type === types$1.braceR ||
      lineBreak.test(this.input.slice(this.lastTokEnd, this.start))
  };

  pp$9.insertSemicolon = function() {
    if (this.canInsertSemicolon()) {
      if (this.options.onInsertedSemicolon)
        { this.options.onInsertedSemicolon(this.lastTokEnd, this.lastTokEndLoc); }
      return true
    }
  };

  // Consume a semicolon, or, failing that, see if we are allowed to
  // pretend that there is a semicolon at this position.

  pp$9.semicolon = function() {
    if (!this.eat(types$1.semi) && !this.insertSemicolon()) { this.unexpected(); }
  };

  pp$9.afterTrailingComma = function(tokType, notNext) {
    if (this.type === tokType) {
      if (this.options.onTrailingComma)
        { this.options.onTrailingComma(this.lastTokStart, this.lastTokStartLoc); }
      if (!notNext)
        { this.next(); }
      return true
    }
  };

  // Expect a token of a given type. If found, consume it, otherwise,
  // raise an unexpected token error.

  pp$9.expect = function(type) {
    this.eat(type) || this.unexpected();
  };

  // Raise an unexpected token error.

  pp$9.unexpected = function(pos) {
    this.raise(pos != null ? pos : this.start, "Unexpected token");
  };

  var DestructuringErrors = function DestructuringErrors() {
    this.shorthandAssign =
    this.trailingComma =
    this.parenthesizedAssign =
    this.parenthesizedBind =
    this.doubleProto =
      -1;
  };

  pp$9.checkPatternErrors = function(refDestructuringErrors, isAssign) {
    if (!refDestructuringErrors) { return }
    if (refDestructuringErrors.trailingComma > -1)
      { this.raiseRecoverable(refDestructuringErrors.trailingComma, "Comma is not permitted after the rest element"); }
    var parens = isAssign ? refDestructuringErrors.parenthesizedAssign : refDestructuringErrors.parenthesizedBind;
    if (parens > -1) { this.raiseRecoverable(parens, isAssign ? "Assigning to rvalue" : "Parenthesized pattern"); }
  };

  pp$9.checkExpressionErrors = function(refDestructuringErrors, andThrow) {
    if (!refDestructuringErrors) { return false }
    var shorthandAssign = refDestructuringErrors.shorthandAssign;
    var doubleProto = refDestructuringErrors.doubleProto;
    if (!andThrow) { return shorthandAssign >= 0 || doubleProto >= 0 }
    if (shorthandAssign >= 0)
      { this.raise(shorthandAssign, "Shorthand property assignments are valid only in destructuring patterns"); }
    if (doubleProto >= 0)
      { this.raiseRecoverable(doubleProto, "Redefinition of __proto__ property"); }
  };

  pp$9.checkYieldAwaitInDefaultParams = function() {
    if (this.yieldPos && (!this.awaitPos || this.yieldPos < this.awaitPos))
      { this.raise(this.yieldPos, "Yield expression cannot be a default value"); }
    if (this.awaitPos)
      { this.raise(this.awaitPos, "Await expression cannot be a default value"); }
  };

  pp$9.isSimpleAssignTarget = function(expr) {
    if (expr.type === "ParenthesizedExpression")
      { return this.isSimpleAssignTarget(expr.expression) }
    return expr.type === "Identifier" || expr.type === "MemberExpression"
  };

  var pp$8 = Parser.prototype;

  // ### Statement parsing

  // Parse a program. Initializes the parser, reads any number of
  // statements, and wraps them in a Program node.  Optionally takes a
  // `program` argument.  If present, the statements will be appended
  // to its body instead of creating a new node.

  pp$8.parseTopLevel = function(node) {
    var exports = Object.create(null);
    if (!node.body) { node.body = []; }
    while (this.type !== types$1.eof) {
      var stmt = this.parseStatement(null, true, exports);
      node.body.push(stmt);
    }
    if (this.inModule)
      { for (var i = 0, list = Object.keys(this.undefinedExports); i < list.length; i += 1)
        {
          var name = list[i];

          this.raiseRecoverable(this.undefinedExports[name].start, ("Export '" + name + "' is not defined"));
        } }
    this.adaptDirectivePrologue(node.body);
    this.next();
    node.sourceType = this.options.sourceType;
    return this.finishNode(node, "Program")
  };

  var loopLabel = {kind: "loop"}, switchLabel = {kind: "switch"};

  pp$8.isLet = function(context) {
    if (this.options.ecmaVersion < 6 || !this.isContextual("let")) { return false }
    skipWhiteSpace.lastIndex = this.pos;
    var skip = skipWhiteSpace.exec(this.input);
    var next = this.pos + skip[0].length, nextCh = this.input.charCodeAt(next);
    // For ambiguous cases, determine if a LexicalDeclaration (or only a
    // Statement) is allowed here. If context is not empty then only a Statement
    // is allowed. However, `let [` is an explicit negative lookahead for
    // ExpressionStatement, so special-case it first.
    if (nextCh === 91 || nextCh === 92) { return true } // '[', '\'
    if (context) { return false }

    if (nextCh === 123 || nextCh > 0xd7ff && nextCh < 0xdc00) { return true } // '{', astral
    if (isIdentifierStart(nextCh, true)) {
      var pos = next + 1;
      while (isIdentifierChar(nextCh = this.input.charCodeAt(pos), true)) { ++pos; }
      if (nextCh === 92 || nextCh > 0xd7ff && nextCh < 0xdc00) { return true }
      var ident = this.input.slice(next, pos);
      if (!keywordRelationalOperator.test(ident)) { return true }
    }
    return false
  };

  // check 'async [no LineTerminator here] function'
  // - 'async /*foo*/ function' is OK.
  // - 'async /*\n*/ function' is invalid.
  pp$8.isAsyncFunction = function() {
    if (this.options.ecmaVersion < 8 || !this.isContextual("async"))
      { return false }

    skipWhiteSpace.lastIndex = this.pos;
    var skip = skipWhiteSpace.exec(this.input);
    var next = this.pos + skip[0].length, after;
    return !lineBreak.test(this.input.slice(this.pos, next)) &&
      this.input.slice(next, next + 8) === "function" &&
      (next + 8 === this.input.length ||
       !(isIdentifierChar(after = this.input.charCodeAt(next + 8)) || after > 0xd7ff && after < 0xdc00))
  };

  pp$8.isUsingKeyword = function(isAwaitUsing, isFor) {
    if (this.options.ecmaVersion < 17 || !this.isContextual(isAwaitUsing ? "await" : "using"))
      { return false }

    skipWhiteSpace.lastIndex = this.pos;
    var skip = skipWhiteSpace.exec(this.input);
    var next = this.pos + skip[0].length;

    if (lineBreak.test(this.input.slice(this.pos, next))) { return false }

    if (isAwaitUsing) {
      var awaitEndPos = next + 5 /* await */, after;
      if (this.input.slice(next, awaitEndPos) !== "using" ||
        awaitEndPos === this.input.length ||
        isIdentifierChar(after = this.input.charCodeAt(awaitEndPos)) ||
        (after > 0xd7ff && after < 0xdc00)
      ) { return false }

      skipWhiteSpace.lastIndex = awaitEndPos;
      var skipAfterUsing = skipWhiteSpace.exec(this.input);
      if (skipAfterUsing && lineBreak.test(this.input.slice(awaitEndPos, awaitEndPos + skipAfterUsing[0].length))) { return false }
    }

    if (isFor) {
      var ofEndPos = next + 2 /* of */, after$1;
      if (this.input.slice(next, ofEndPos) === "of") {
        if (ofEndPos === this.input.length ||
          (!isIdentifierChar(after$1 = this.input.charCodeAt(ofEndPos)) && !(after$1 > 0xd7ff && after$1 < 0xdc00))) { return false }
      }
    }

    var ch = this.input.charCodeAt(next);
    return isIdentifierStart(ch, true) || ch === 92 // '\'
  };

  pp$8.isAwaitUsing = function(isFor) {
    return this.isUsingKeyword(true, isFor)
  };

  pp$8.isUsing = function(isFor) {
    return this.isUsingKeyword(false, isFor)
  };

  // Parse a single statement.
  //
  // If expecting a statement and finding a slash operator, parse a
  // regular expression literal. This is to handle cases like
  // `if (foo) /blah/.exec(foo)`, where looking at the previous token
  // does not help.

  pp$8.parseStatement = function(context, topLevel, exports) {
    var starttype = this.type, node = this.startNode(), kind;

    if (this.isLet(context)) {
      starttype = types$1._var;
      kind = "let";
    }

    // Most types of statements are recognized by the keyword they
    // start with. Many are trivial to parse, some require a bit of
    // complexity.

    switch (starttype) {
    case types$1._break: case types$1._continue: return this.parseBreakContinueStatement(node, starttype.keyword)
    case types$1._debugger: return this.parseDebuggerStatement(node)
    case types$1._do: return this.parseDoStatement(node)
    case types$1._for: return this.parseForStatement(node)
    case types$1._function:
      // Function as sole body of either an if statement or a labeled statement
      // works, but not when it is part of a labeled statement that is the sole
      // body of an if statement.
      if ((context && (this.strict || context !== "if" && context !== "label")) && this.options.ecmaVersion >= 6) { this.unexpected(); }
      return this.parseFunctionStatement(node, false, !context)
    case types$1._class:
      if (context) { this.unexpected(); }
      return this.parseClass(node, true)
    case types$1._if: return this.parseIfStatement(node)
    case types$1._return: return this.parseReturnStatement(node)
    case types$1._switch: return this.parseSwitchStatement(node)
    case types$1._throw: return this.parseThrowStatement(node)
    case types$1._try: return this.parseTryStatement(node)
    case types$1._const: case types$1._var:
      kind = kind || this.value;
      if (context && kind !== "var") { this.unexpected(); }
      return this.parseVarStatement(node, kind)
    case types$1._while: return this.parseWhileStatement(node)
    case types$1._with: return this.parseWithStatement(node)
    case types$1.braceL: return this.parseBlock(true, node)
    case types$1.semi: return this.parseEmptyStatement(node)
    case types$1._export:
    case types$1._import:
      if (this.options.ecmaVersion > 10 && starttype === types$1._import) {
        skipWhiteSpace.lastIndex = this.pos;
        var skip = skipWhiteSpace.exec(this.input);
        var next = this.pos + skip[0].length, nextCh = this.input.charCodeAt(next);
        if (nextCh === 40 || nextCh === 46) // '(' or '.'
          { return this.parseExpressionStatement(node, this.parseExpression()) }
      }

      if (!this.options.allowImportExportEverywhere) {
        if (!topLevel)
          { this.raise(this.start, "'import' and 'export' may only appear at the top level"); }
        if (!this.inModule)
          { this.raise(this.start, "'import' and 'export' may appear only with 'sourceType: module'"); }
      }
      return starttype === types$1._import ? this.parseImport(node) : this.parseExport(node, exports)

      // If the statement does not start with a statement keyword or a
      // brace, it's an ExpressionStatement or LabeledStatement. We
      // simply start parsing an expression, and afterwards, if the
      // next token is a colon and the expression was a simple
      // Identifier node, we switch to interpreting it as a label.
    default:
      if (this.isAsyncFunction()) {
        if (context) { this.unexpected(); }
        this.next();
        return this.parseFunctionStatement(node, true, !context)
      }

      var usingKind = this.isAwaitUsing(false) ? "await using" : this.isUsing(false) ? "using" : null;
      if (usingKind) {
        if (topLevel && this.options.sourceType === "script") {
          this.raise(this.start, "Using declaration cannot appear in the top level when source type is `script`");
        }
        if (usingKind === "await using") {
          if (!this.canAwait) {
            this.raise(this.start, "Await using cannot appear outside of async function");
          }
          this.next();
        }
        this.next();
        this.parseVar(node, false, usingKind);
        this.semicolon();
        return this.finishNode(node, "VariableDeclaration")
      }

      var maybeName = this.value, expr = this.parseExpression();
      if (starttype === types$1.name && expr.type === "Identifier" && this.eat(types$1.colon))
        { return this.parseLabeledStatement(node, maybeName, expr, context) }
      else { return this.parseExpressionStatement(node, expr) }
    }
  };

  pp$8.parseBreakContinueStatement = function(node, keyword) {
    var isBreak = keyword === "break";
    this.next();
    if (this.eat(types$1.semi) || this.insertSemicolon()) { node.label = null; }
    else if (this.type !== types$1.name) { this.unexpected(); }
    else {
      node.label = this.parseIdent();
      this.semicolon();
    }

    // Verify that there is an actual destination to break or
    // continue to.
    var i = 0;
    for (; i < this.labels.length; ++i) {
      var lab = this.labels[i];
      if (node.label == null || lab.name === node.label.name) {
        if (lab.kind != null && (isBreak || lab.kind === "loop")) { break }
        if (node.label && isBreak) { break }
      }
    }
    if (i === this.labels.length) { this.raise(node.start, "Unsyntactic " + keyword); }
    return this.finishNode(node, isBreak ? "BreakStatement" : "ContinueStatement")
  };

  pp$8.parseDebuggerStatement = function(node) {
    this.next();
    this.semicolon();
    return this.finishNode(node, "DebuggerStatement")
  };

  pp$8.parseDoStatement = function(node) {
    this.next();
    this.labels.push(loopLabel);
    node.body = this.parseStatement("do");
    this.labels.pop();
    this.expect(types$1._while);
    node.test = this.parseParenExpression();
    if (this.options.ecmaVersion >= 6)
      { this.eat(types$1.semi); }
    else
      { this.semicolon(); }
    return this.finishNode(node, "DoWhileStatement")
  };

  // Disambiguating between a `for` and a `for`/`in` or `for`/`of`
  // loop is non-trivial. Basically, we have to parse the init `var`
  // statement or expression, disallowing the `in` operator (see
  // the second parameter to `parseExpression`), and then check
  // whether the next token is `in` or `of`. When there is no init
  // part (semicolon immediately after the opening parenthesis), it
  // is a regular `for` loop.

  pp$8.parseForStatement = function(node) {
    this.next();
    var awaitAt = (this.options.ecmaVersion >= 9 && this.canAwait && this.eatContextual("await")) ? this.lastTokStart : -1;
    this.labels.push(loopLabel);
    this.enterScope(0);
    this.expect(types$1.parenL);
    if (this.type === types$1.semi) {
      if (awaitAt > -1) { this.unexpected(awaitAt); }
      return this.parseFor(node, null)
    }
    var isLet = this.isLet();
    if (this.type === types$1._var || this.type === types$1._const || isLet) {
      var init$1 = this.startNode(), kind = isLet ? "let" : this.value;
      this.next();
      this.parseVar(init$1, true, kind);
      this.finishNode(init$1, "VariableDeclaration");
      return this.parseForAfterInit(node, init$1, awaitAt)
    }
    var startsWithLet = this.isContextual("let"), isForOf = false;

    var usingKind = this.isUsing(true) ? "using" : this.isAwaitUsing(true) ? "await using" : null;
    if (usingKind) {
      var init$2 = this.startNode();
      this.next();
      if (usingKind === "await using") { this.next(); }
      this.parseVar(init$2, true, usingKind);
      this.finishNode(init$2, "VariableDeclaration");
      return this.parseForAfterInit(node, init$2, awaitAt)
    }
    var containsEsc = this.containsEsc;
    var refDestructuringErrors = new DestructuringErrors;
    var initPos = this.start;
    var init = awaitAt > -1
      ? this.parseExprSubscripts(refDestructuringErrors, "await")
      : this.parseExpression(true, refDestructuringErrors);
    if (this.type === types$1._in || (isForOf = this.options.ecmaVersion >= 6 && this.isContextual("of"))) {
      if (awaitAt > -1) { // implies `ecmaVersion >= 9` (see declaration of awaitAt)
        if (this.type === types$1._in) { this.unexpected(awaitAt); }
        node.await = true;
      } else if (isForOf && this.options.ecmaVersion >= 8) {
        if (init.start === initPos && !containsEsc && init.type === "Identifier" && init.name === "async") { this.unexpected(); }
        else if (this.options.ecmaVersion >= 9) { node.await = false; }
      }
      if (startsWithLet && isForOf) { this.raise(init.start, "The left-hand side of a for-of loop may not start with 'let'."); }
      this.toAssignable(init, false, refDestructuringErrors);
      this.checkLValPattern(init);
      return this.parseForIn(node, init)
    } else {
      this.checkExpressionErrors(refDestructuringErrors, true);
    }
    if (awaitAt > -1) { this.unexpected(awaitAt); }
    return this.parseFor(node, init)
  };

  // Helper method to parse for loop after variable initialization
  pp$8.parseForAfterInit = function(node, init, awaitAt) {
    if ((this.type === types$1._in || (this.options.ecmaVersion >= 6 && this.isContextual("of"))) && init.declarations.length === 1) {
      if (this.options.ecmaVersion >= 9) {
        if (this.type === types$1._in) {
          if (awaitAt > -1) { this.unexpected(awaitAt); }
        } else { node.await = awaitAt > -1; }
      }
      return this.parseForIn(node, init)
    }
    if (awaitAt > -1) { this.unexpected(awaitAt); }
    return this.parseFor(node, init)
  };

  pp$8.parseFunctionStatement = function(node, isAsync, declarationPosition) {
    this.next();
    return this.parseFunction(node, FUNC_STATEMENT | (declarationPosition ? 0 : FUNC_HANGING_STATEMENT), false, isAsync)
  };

  pp$8.parseIfStatement = function(node) {
    this.next();
    node.test = this.parseParenExpression();
    // allow function declarations in branches, but only in non-strict mode
    node.consequent = this.parseStatement("if");
    node.alternate = this.eat(types$1._else) ? this.parseStatement("if") : null;
    return this.finishNode(node, "IfStatement")
  };

  pp$8.parseReturnStatement = function(node) {
    if (!this.inFunction && !this.options.allowReturnOutsideFunction)
      { this.raise(this.start, "'return' outside of function"); }
    this.next();

    // In `return` (and `break`/`continue`), the keywords with
    // optional arguments, we eagerly look for a semicolon or the
    // possibility to insert one.

    if (this.eat(types$1.semi) || this.insertSemicolon()) { node.argument = null; }
    else { node.argument = this.parseExpression(); this.semicolon(); }
    return this.finishNode(node, "ReturnStatement")
  };

  pp$8.parseSwitchStatement = function(node) {
    this.next();
    node.discriminant = this.parseParenExpression();
    node.cases = [];
    this.expect(types$1.braceL);
    this.labels.push(switchLabel);
    this.enterScope(0);

    // Statements under must be grouped (by label) in SwitchCase
    // nodes. `cur` is used to keep the node that we are currently
    // adding statements to.

    var cur;
    for (var sawDefault = false; this.type !== types$1.braceR;) {
      if (this.type === types$1._case || this.type === types$1._default) {
        var isCase = this.type === types$1._case;
        if (cur) { this.finishNode(cur, "SwitchCase"); }
        node.cases.push(cur = this.startNode());
        cur.consequent = [];
        this.next();
        if (isCase) {
          cur.test = this.parseExpression();
        } else {
          if (sawDefault) { this.raiseRecoverable(this.lastTokStart, "Multiple default clauses"); }
          sawDefault = true;
          cur.test = null;
        }
        this.expect(types$1.colon);
      } else {
        if (!cur) { this.unexpected(); }
        cur.consequent.push(this.parseStatement(null));
      }
    }
    this.exitScope();
    if (cur) { this.finishNode(cur, "SwitchCase"); }
    this.next(); // Closing brace
    this.labels.pop();
    return this.finishNode(node, "SwitchStatement")
  };

  pp$8.parseThrowStatement = function(node) {
    this.next();
    if (lineBreak.test(this.input.slice(this.lastTokEnd, this.start)))
      { this.raise(this.lastTokEnd, "Illegal newline after throw"); }
    node.argument = this.parseExpression();
    this.semicolon();
    return this.finishNode(node, "ThrowStatement")
  };

  // Reused empty array added for node fields that are always empty.

  var empty$1 = [];

  pp$8.parseCatchClauseParam = function() {
    var param = this.parseBindingAtom();
    var simple = param.type === "Identifier";
    this.enterScope(simple ? SCOPE_SIMPLE_CATCH : 0);
    this.checkLValPattern(param, simple ? BIND_SIMPLE_CATCH : BIND_LEXICAL);
    this.expect(types$1.parenR);

    return param
  };

  pp$8.parseTryStatement = function(node) {
    this.next();
    node.block = this.parseBlock();
    node.handler = null;
    if (this.type === types$1._catch) {
      var clause = this.startNode();
      this.next();
      if (this.eat(types$1.parenL)) {
        clause.param = this.parseCatchClauseParam();
      } else {
        if (this.options.ecmaVersion < 10) { this.unexpected(); }
        clause.param = null;
        this.enterScope(0);
      }
      clause.body = this.parseBlock(false);
      this.exitScope();
      node.handler = this.finishNode(clause, "CatchClause");
    }
    node.finalizer = this.eat(types$1._finally) ? this.parseBlock() : null;
    if (!node.handler && !node.finalizer)
      { this.raise(node.start, "Missing catch or finally clause"); }
    return this.finishNode(node, "TryStatement")
  };

  pp$8.parseVarStatement = function(node, kind, allowMissingInitializer) {
    this.next();
    this.parseVar(node, false, kind, allowMissingInitializer);
    this.semicolon();
    return this.finishNode(node, "VariableDeclaration")
  };

  pp$8.parseWhileStatement = function(node) {
    this.next();
    node.test = this.parseParenExpression();
    this.labels.push(loopLabel);
    node.body = this.parseStatement("while");
    this.labels.pop();
    return this.finishNode(node, "WhileStatement")
  };

  pp$8.parseWithStatement = function(node) {
    if (this.strict) { this.raise(this.start, "'with' in strict mode"); }
    this.next();
    node.object = this.parseParenExpression();
    node.body = this.parseStatement("with");
    return this.finishNode(node, "WithStatement")
  };

  pp$8.parseEmptyStatement = function(node) {
    this.next();
    return this.finishNode(node, "EmptyStatement")
  };

  pp$8.parseLabeledStatement = function(node, maybeName, expr, context) {
    for (var i$1 = 0, list = this.labels; i$1 < list.length; i$1 += 1)
      {
      var label = list[i$1];

      if (label.name === maybeName)
        { this.raise(expr.start, "Label '" + maybeName + "' is already declared");
    } }
    var kind = this.type.isLoop ? "loop" : this.type === types$1._switch ? "switch" : null;
    for (var i = this.labels.length - 1; i >= 0; i--) {
      var label$1 = this.labels[i];
      if (label$1.statementStart === node.start) {
        // Update information about previous labels on this node
        label$1.statementStart = this.start;
        label$1.kind = kind;
      } else { break }
    }
    this.labels.push({name: maybeName, kind: kind, statementStart: this.start});
    node.body = this.parseStatement(context ? context.indexOf("label") === -1 ? context + "label" : context : "label");
    this.labels.pop();
    node.label = expr;
    return this.finishNode(node, "LabeledStatement")
  };

  pp$8.parseExpressionStatement = function(node, expr) {
    node.expression = expr;
    this.semicolon();
    return this.finishNode(node, "ExpressionStatement")
  };

  // Parse a semicolon-enclosed block of statements, handling `"use
  // strict"` declarations when `allowStrict` is true (used for
  // function bodies).

  pp$8.parseBlock = function(createNewLexicalScope, node, exitStrict) {
    if ( createNewLexicalScope === void 0 ) createNewLexicalScope = true;
    if ( node === void 0 ) node = this.startNode();

    node.body = [];
    this.expect(types$1.braceL);
    if (createNewLexicalScope) { this.enterScope(0); }
    while (this.type !== types$1.braceR) {
      var stmt = this.parseStatement(null);
      node.body.push(stmt);
    }
    if (exitStrict) { this.strict = false; }
    this.next();
    if (createNewLexicalScope) { this.exitScope(); }
    return this.finishNode(node, "BlockStatement")
  };

  // Parse a regular `for` loop. The disambiguation code in
  // `parseStatement` will already have parsed the init statement or
  // expression.

  pp$8.parseFor = function(node, init) {
    node.init = init;
    this.expect(types$1.semi);
    node.test = this.type === types$1.semi ? null : this.parseExpression();
    this.expect(types$1.semi);
    node.update = this.type === types$1.parenR ? null : this.parseExpression();
    this.expect(types$1.parenR);
    node.body = this.parseStatement("for");
    this.exitScope();
    this.labels.pop();
    return this.finishNode(node, "ForStatement")
  };

  // Parse a `for`/`in` and `for`/`of` loop, which are almost
  // same from parser's perspective.

  pp$8.parseForIn = function(node, init) {
    var isForIn = this.type === types$1._in;
    this.next();

    if (
      init.type === "VariableDeclaration" &&
      init.declarations[0].init != null &&
      (
        !isForIn ||
        this.options.ecmaVersion < 8 ||
        this.strict ||
        init.kind !== "var" ||
        init.declarations[0].id.type !== "Identifier"
      )
    ) {
      this.raise(
        init.start,
        ((isForIn ? "for-in" : "for-of") + " loop variable declaration may not have an initializer")
      );
    }
    node.left = init;
    node.right = isForIn ? this.parseExpression() : this.parseMaybeAssign();
    this.expect(types$1.parenR);
    node.body = this.parseStatement("for");
    this.exitScope();
    this.labels.pop();
    return this.finishNode(node, isForIn ? "ForInStatement" : "ForOfStatement")
  };

  // Parse a list of variable declarations.

  pp$8.parseVar = function(node, isFor, kind, allowMissingInitializer) {
    node.declarations = [];
    node.kind = kind;
    for (;;) {
      var decl = this.startNode();
      this.parseVarId(decl, kind);
      if (this.eat(types$1.eq)) {
        decl.init = this.parseMaybeAssign(isFor);
      } else if (!allowMissingInitializer && kind === "const" && !(this.type === types$1._in || (this.options.ecmaVersion >= 6 && this.isContextual("of")))) {
        this.unexpected();
      } else if (!allowMissingInitializer && (kind === "using" || kind === "await using") && this.options.ecmaVersion >= 17 && this.type !== types$1._in && !this.isContextual("of")) {
        this.raise(this.lastTokEnd, ("Missing initializer in " + kind + " declaration"));
      } else if (!allowMissingInitializer && decl.id.type !== "Identifier" && !(isFor && (this.type === types$1._in || this.isContextual("of")))) {
        this.raise(this.lastTokEnd, "Complex binding patterns require an initialization value");
      } else {
        decl.init = null;
      }
      node.declarations.push(this.finishNode(decl, "VariableDeclarator"));
      if (!this.eat(types$1.comma)) { break }
    }
    return node
  };

  pp$8.parseVarId = function(decl, kind) {
    decl.id = kind === "using" || kind === "await using"
      ? this.parseIdent()
      : this.parseBindingAtom();

    this.checkLValPattern(decl.id, kind === "var" ? BIND_VAR : BIND_LEXICAL, false);
  };

  var FUNC_STATEMENT = 1, FUNC_HANGING_STATEMENT = 2, FUNC_NULLABLE_ID = 4;

  // Parse a function declaration or literal (depending on the
  // `statement & FUNC_STATEMENT`).

  // Remove `allowExpressionBody` for 7.0.0, as it is only called with false
  pp$8.parseFunction = function(node, statement, allowExpressionBody, isAsync, forInit) {
    this.initFunction(node);
    if (this.options.ecmaVersion >= 9 || this.options.ecmaVersion >= 6 && !isAsync) {
      if (this.type === types$1.star && (statement & FUNC_HANGING_STATEMENT))
        { this.unexpected(); }
      node.generator = this.eat(types$1.star);
    }
    if (this.options.ecmaVersion >= 8)
      { node.async = !!isAsync; }

    if (statement & FUNC_STATEMENT) {
      node.id = (statement & FUNC_NULLABLE_ID) && this.type !== types$1.name ? null : this.parseIdent();
      if (node.id && !(statement & FUNC_HANGING_STATEMENT))
        // If it is a regular function declaration in sloppy mode, then it is
        // subject to Annex B semantics (BIND_FUNCTION). Otherwise, the binding
        // mode depends on properties of the current scope (see
        // treatFunctionsAsVar).
        { this.checkLValSimple(node.id, (this.strict || node.generator || node.async) ? this.treatFunctionsAsVar ? BIND_VAR : BIND_LEXICAL : BIND_FUNCTION); }
    }

    var oldYieldPos = this.yieldPos, oldAwaitPos = this.awaitPos, oldAwaitIdentPos = this.awaitIdentPos;
    this.yieldPos = 0;
    this.awaitPos = 0;
    this.awaitIdentPos = 0;
    this.enterScope(functionFlags(node.async, node.generator));

    if (!(statement & FUNC_STATEMENT))
      { node.id = this.type === types$1.name ? this.parseIdent() : null; }

    this.parseFunctionParams(node);
    this.parseFunctionBody(node, allowExpressionBody, false, forInit);

    this.yieldPos = oldYieldPos;
    this.awaitPos = oldAwaitPos;
    this.awaitIdentPos = oldAwaitIdentPos;
    return this.finishNode(node, (statement & FUNC_STATEMENT) ? "FunctionDeclaration" : "FunctionExpression")
  };

  pp$8.parseFunctionParams = function(node) {
    this.expect(types$1.parenL);
    node.params = this.parseBindingList(types$1.parenR, false, this.options.ecmaVersion >= 8);
    this.checkYieldAwaitInDefaultParams();
  };

  // Parse a class declaration or literal (depending on the
  // `isStatement` parameter).

  pp$8.parseClass = function(node, isStatement) {
    this.next();

    // ecma-262 14.6 Class Definitions
    // A class definition is always strict mode code.
    var oldStrict = this.strict;
    this.strict = true;

    this.parseClassId(node, isStatement);
    this.parseClassSuper(node);
    var privateNameMap = this.enterClassBody();
    var classBody = this.startNode();
    var hadConstructor = false;
    classBody.body = [];
    this.expect(types$1.braceL);
    while (this.type !== types$1.braceR) {
      var element = this.parseClassElement(node.superClass !== null);
      if (element) {
        classBody.body.push(element);
        if (element.type === "MethodDefinition" && element.kind === "constructor") {
          if (hadConstructor) { this.raiseRecoverable(element.start, "Duplicate constructor in the same class"); }
          hadConstructor = true;
        } else if (element.key && element.key.type === "PrivateIdentifier" && isPrivateNameConflicted(privateNameMap, element)) {
          this.raiseRecoverable(element.key.start, ("Identifier '#" + (element.key.name) + "' has already been declared"));
        }
      }
    }
    this.strict = oldStrict;
    this.next();
    node.body = this.finishNode(classBody, "ClassBody");
    this.exitClassBody();
    return this.finishNode(node, isStatement ? "ClassDeclaration" : "ClassExpression")
  };

  pp$8.parseClassElement = function(constructorAllowsSuper) {
    if (this.eat(types$1.semi)) { return null }

    var ecmaVersion = this.options.ecmaVersion;
    var node = this.startNode();
    var keyName = "";
    var isGenerator = false;
    var isAsync = false;
    var kind = "method";
    var isStatic = false;

    if (this.eatContextual("static")) {
      // Parse static init block
      if (ecmaVersion >= 13 && this.eat(types$1.braceL)) {
        this.parseClassStaticBlock(node);
        return node
      }
      if (this.isClassElementNameStart() || this.type === types$1.star) {
        isStatic = true;
      } else {
        keyName = "static";
      }
    }
    node.static = isStatic;
    if (!keyName && ecmaVersion >= 8 && this.eatContextual("async")) {
      if ((this.isClassElementNameStart() || this.type === types$1.star) && !this.canInsertSemicolon()) {
        isAsync = true;
      } else {
        keyName = "async";
      }
    }
    if (!keyName && (ecmaVersion >= 9 || !isAsync) && this.eat(types$1.star)) {
      isGenerator = true;
    }
    if (!keyName && !isAsync && !isGenerator) {
      var lastValue = this.value;
      if (this.eatContextual("get") || this.eatContextual("set")) {
        if (this.isClassElementNameStart()) {
          kind = lastValue;
        } else {
          keyName = lastValue;
        }
      }
    }

    // Parse element name
    if (keyName) {
      // 'async', 'get', 'set', or 'static' were not a keyword contextually.
      // The last token is any of those. Make it the element name.
      node.computed = false;
      node.key = this.startNodeAt(this.lastTokStart, this.lastTokStartLoc);
      node.key.name = keyName;
      this.finishNode(node.key, "Identifier");
    } else {
      this.parseClassElementName(node);
    }

    // Parse element value
    if (ecmaVersion < 13 || this.type === types$1.parenL || kind !== "method" || isGenerator || isAsync) {
      var isConstructor = !node.static && checkKeyName(node, "constructor");
      var allowsDirectSuper = isConstructor && constructorAllowsSuper;
      // Couldn't move this check into the 'parseClassMethod' method for backward compatibility.
      if (isConstructor && kind !== "method") { this.raise(node.key.start, "Constructor can't have get/set modifier"); }
      node.kind = isConstructor ? "constructor" : kind;
      this.parseClassMethod(node, isGenerator, isAsync, allowsDirectSuper);
    } else {
      this.parseClassField(node);
    }

    return node
  };

  pp$8.isClassElementNameStart = function() {
    return (
      this.type === types$1.name ||
      this.type === types$1.privateId ||
      this.type === types$1.num ||
      this.type === types$1.string ||
      this.type === types$1.bracketL ||
      this.type.keyword
    )
  };

  pp$8.parseClassElementName = function(element) {
    if (this.type === types$1.privateId) {
      if (this.value === "constructor") {
        this.raise(this.start, "Classes can't have an element named '#constructor'");
      }
      element.computed = false;
      element.key = this.parsePrivateIdent();
    } else {
      this.parsePropertyName(element);
    }
  };

  pp$8.parseClassMethod = function(method, isGenerator, isAsync, allowsDirectSuper) {
    // Check key and flags
    var key = method.key;
    if (method.kind === "constructor") {
      if (isGenerator) { this.raise(key.start, "Constructor can't be a generator"); }
      if (isAsync) { this.raise(key.start, "Constructor can't be an async method"); }
    } else if (method.static && checkKeyName(method, "prototype")) {
      this.raise(key.start, "Classes may not have a static property named prototype");
    }

    // Parse value
    var value = method.value = this.parseMethod(isGenerator, isAsync, allowsDirectSuper);

    // Check value
    if (method.kind === "get" && value.params.length !== 0)
      { this.raiseRecoverable(value.start, "getter should have no params"); }
    if (method.kind === "set" && value.params.length !== 1)
      { this.raiseRecoverable(value.start, "setter should have exactly one param"); }
    if (method.kind === "set" && value.params[0].type === "RestElement")
      { this.raiseRecoverable(value.params[0].start, "Setter cannot use rest params"); }

    return this.finishNode(method, "MethodDefinition")
  };

  pp$8.parseClassField = function(field) {
    if (checkKeyName(field, "constructor")) {
      this.raise(field.key.start, "Classes can't have a field named 'constructor'");
    } else if (field.static && checkKeyName(field, "prototype")) {
      this.raise(field.key.start, "Classes can't have a static field named 'prototype'");
    }

    if (this.eat(types$1.eq)) {
      // To raise SyntaxError if 'arguments' exists in the initializer.
      this.enterScope(SCOPE_CLASS_FIELD_INIT | SCOPE_SUPER);
      field.value = this.parseMaybeAssign();
      this.exitScope();
    } else {
      field.value = null;
    }
    this.semicolon();

    return this.finishNode(field, "PropertyDefinition")
  };

  pp$8.parseClassStaticBlock = function(node) {
    node.body = [];

    var oldLabels = this.labels;
    this.labels = [];
    this.enterScope(SCOPE_CLASS_STATIC_BLOCK | SCOPE_SUPER);
    while (this.type !== types$1.braceR) {
      var stmt = this.parseStatement(null);
      node.body.push(stmt);
    }
    this.next();
    this.exitScope();
    this.labels = oldLabels;

    return this.finishNode(node, "StaticBlock")
  };

  pp$8.parseClassId = function(node, isStatement) {
    if (this.type === types$1.name) {
      node.id = this.parseIdent();
      if (isStatement)
        { this.checkLValSimple(node.id, BIND_LEXICAL, false); }
    } else {
      if (isStatement === true)
        { this.unexpected(); }
      node.id = null;
    }
  };

  pp$8.parseClassSuper = function(node) {
    node.superClass = this.eat(types$1._extends) ? this.parseExprSubscripts(null, false) : null;
  };

  pp$8.enterClassBody = function() {
    var element = {declared: Object.create(null), used: []};
    this.privateNameStack.push(element);
    return element.declared
  };

  pp$8.exitClassBody = function() {
    var ref = this.privateNameStack.pop();
    var declared = ref.declared;
    var used = ref.used;
    if (!this.options.checkPrivateFields) { return }
    var len = this.privateNameStack.length;
    var parent = len === 0 ? null : this.privateNameStack[len - 1];
    for (var i = 0; i < used.length; ++i) {
      var id = used[i];
      if (!hasOwn(declared, id.name)) {
        if (parent) {
          parent.used.push(id);
        } else {
          this.raiseRecoverable(id.start, ("Private field '#" + (id.name) + "' must be declared in an enclosing class"));
        }
      }
    }
  };

  function isPrivateNameConflicted(privateNameMap, element) {
    var name = element.key.name;
    var curr = privateNameMap[name];

    var next = "true";
    if (element.type === "MethodDefinition" && (element.kind === "get" || element.kind === "set")) {
      next = (element.static ? "s" : "i") + element.kind;
    }

    // `class { get #a(){}; static set #a(_){} }` is also conflict.
    if (
      curr === "iget" && next === "iset" ||
      curr === "iset" && next === "iget" ||
      curr === "sget" && next === "sset" ||
      curr === "sset" && next === "sget"
    ) {
      privateNameMap[name] = "true";
      return false
    } else if (!curr) {
      privateNameMap[name] = next;
      return false
    } else {
      return true
    }
  }

  function checkKeyName(node, name) {
    var computed = node.computed;
    var key = node.key;
    return !computed && (
      key.type === "Identifier" && key.name === name ||
      key.type === "Literal" && key.value === name
    )
  }

  // Parses module export declaration.

  pp$8.parseExportAllDeclaration = function(node, exports) {
    if (this.options.ecmaVersion >= 11) {
      if (this.eatContextual("as")) {
        node.exported = this.parseModuleExportName();
        this.checkExport(exports, node.exported, this.lastTokStart);
      } else {
        node.exported = null;
      }
    }
    this.expectContextual("from");
    if (this.type !== types$1.string) { this.unexpected(); }
    node.source = this.parseExprAtom();
    if (this.options.ecmaVersion >= 16)
      { node.attributes = this.parseWithClause(); }
    this.semicolon();
    return this.finishNode(node, "ExportAllDeclaration")
  };

  pp$8.parseExport = function(node, exports) {
    this.next();
    // export * from '...'
    if (this.eat(types$1.star)) {
      return this.parseExportAllDeclaration(node, exports)
    }
    if (this.eat(types$1._default)) { // export default ...
      this.checkExport(exports, "default", this.lastTokStart);
      node.declaration = this.parseExportDefaultDeclaration();
      return this.finishNode(node, "ExportDefaultDeclaration")
    }
    // export var|const|let|function|class ...
    if (this.shouldParseExportStatement()) {
      node.declaration = this.parseExportDeclaration(node);
      if (node.declaration.type === "VariableDeclaration")
        { this.checkVariableExport(exports, node.declaration.declarations); }
      else
        { this.checkExport(exports, node.declaration.id, node.declaration.id.start); }
      node.specifiers = [];
      node.source = null;
      if (this.options.ecmaVersion >= 16)
        { node.attributes = []; }
    } else { // export { x, y as z } [from '...']
      node.declaration = null;
      node.specifiers = this.parseExportSpecifiers(exports);
      if (this.eatContextual("from")) {
        if (this.type !== types$1.string) { this.unexpected(); }
        node.source = this.parseExprAtom();
        if (this.options.ecmaVersion >= 16)
          { node.attributes = this.parseWithClause(); }
      } else {
        for (var i = 0, list = node.specifiers; i < list.length; i += 1) {
          // check for keywords used as local names
          var spec = list[i];

          this.checkUnreserved(spec.local);
          // check if export is defined
          this.checkLocalExport(spec.local);

          if (spec.local.type === "Literal") {
            this.raise(spec.local.start, "A string literal cannot be used as an exported binding without `from`.");
          }
        }

        node.source = null;
        if (this.options.ecmaVersion >= 16)
          { node.attributes = []; }
      }
      this.semicolon();
    }
    return this.finishNode(node, "ExportNamedDeclaration")
  };

  pp$8.parseExportDeclaration = function(node) {
    return this.parseStatement(null)
  };

  pp$8.parseExportDefaultDeclaration = function() {
    var isAsync;
    if (this.type === types$1._function || (isAsync = this.isAsyncFunction())) {
      var fNode = this.startNode();
      this.next();
      if (isAsync) { this.next(); }
      return this.parseFunction(fNode, FUNC_STATEMENT | FUNC_NULLABLE_ID, false, isAsync)
    } else if (this.type === types$1._class) {
      var cNode = this.startNode();
      return this.parseClass(cNode, "nullableID")
    } else {
      var declaration = this.parseMaybeAssign();
      this.semicolon();
      return declaration
    }
  };

  pp$8.checkExport = function(exports, name, pos) {
    if (!exports) { return }
    if (typeof name !== "string")
      { name = name.type === "Identifier" ? name.name : name.value; }
    if (hasOwn(exports, name))
      { this.raiseRecoverable(pos, "Duplicate export '" + name + "'"); }
    exports[name] = true;
  };

  pp$8.checkPatternExport = function(exports, pat) {
    var type = pat.type;
    if (type === "Identifier")
      { this.checkExport(exports, pat, pat.start); }
    else if (type === "ObjectPattern")
      { for (var i = 0, list = pat.properties; i < list.length; i += 1)
        {
          var prop = list[i];

          this.checkPatternExport(exports, prop);
        } }
    else if (type === "ArrayPattern")
      { for (var i$1 = 0, list$1 = pat.elements; i$1 < list$1.length; i$1 += 1) {
        var elt = list$1[i$1];

          if (elt) { this.checkPatternExport(exports, elt); }
      } }
    else if (type === "Property")
      { this.checkPatternExport(exports, pat.value); }
    else if (type === "AssignmentPattern")
      { this.checkPatternExport(exports, pat.left); }
    else if (type === "RestElement")
      { this.checkPatternExport(exports, pat.argument); }
  };

  pp$8.checkVariableExport = function(exports, decls) {
    if (!exports) { return }
    for (var i = 0, list = decls; i < list.length; i += 1)
      {
      var decl = list[i];

      this.checkPatternExport(exports, decl.id);
    }
  };

  pp$8.shouldParseExportStatement = function() {
    return this.type.keyword === "var" ||
      this.type.keyword === "const" ||
      this.type.keyword === "class" ||
      this.type.keyword === "function" ||
      this.isLet() ||
      this.isAsyncFunction()
  };

  // Parses a comma-separated list of module exports.

  pp$8.parseExportSpecifier = function(exports) {
    var node = this.startNode();
    node.local = this.parseModuleExportName();

    node.exported = this.eatContextual("as") ? this.parseModuleExportName() : node.local;
    this.checkExport(
      exports,
      node.exported,
      node.exported.start
    );

    return this.finishNode(node, "ExportSpecifier")
  };

  pp$8.parseExportSpecifiers = function(exports) {
    var nodes = [], first = true;
    // export { x, y as z } [from '...']
    this.expect(types$1.braceL);
    while (!this.eat(types$1.braceR)) {
      if (!first) {
        this.expect(types$1.comma);
        if (this.afterTrailingComma(types$1.braceR)) { break }
      } else { first = false; }

      nodes.push(this.parseExportSpecifier(exports));
    }
    return nodes
  };

  // Parses import declaration.

  pp$8.parseImport = function(node) {
    this.next();

    // import '...'
    if (this.type === types$1.string) {
      node.specifiers = empty$1;
      node.source = this.parseExprAtom();
    } else {
      node.specifiers = this.parseImportSpecifiers();
      this.expectContextual("from");
      node.source = this.type === types$1.string ? this.parseExprAtom() : this.unexpected();
    }
    if (this.options.ecmaVersion >= 16)
      { node.attributes = this.parseWithClause(); }
    this.semicolon();
    return this.finishNode(node, "ImportDeclaration")
  };

  // Parses a comma-separated list of module imports.

  pp$8.parseImportSpecifier = function() {
    var node = this.startNode();
    node.imported = this.parseModuleExportName();

    if (this.eatContextual("as")) {
      node.local = this.parseIdent();
    } else {
      this.checkUnreserved(node.imported);
      node.local = node.imported;
    }
    this.checkLValSimple(node.local, BIND_LEXICAL);

    return this.finishNode(node, "ImportSpecifier")
  };

  pp$8.parseImportDefaultSpecifier = function() {
    // import defaultObj, { x, y as z } from '...'
    var node = this.startNode();
    node.local = this.parseIdent();
    this.checkLValSimple(node.local, BIND_LEXICAL);
    return this.finishNode(node, "ImportDefaultSpecifier")
  };

  pp$8.parseImportNamespaceSpecifier = function() {
    var node = this.startNode();
    this.next();
    this.expectContextual("as");
    node.local = this.parseIdent();
    this.checkLValSimple(node.local, BIND_LEXICAL);
    return this.finishNode(node, "ImportNamespaceSpecifier")
  };

  pp$8.parseImportSpecifiers = function() {
    var nodes = [], first = true;
    if (this.type === types$1.name) {
      nodes.push(this.parseImportDefaultSpecifier());
      if (!this.eat(types$1.comma)) { return nodes }
    }
    if (this.type === types$1.star) {
      nodes.push(this.parseImportNamespaceSpecifier());
      return nodes
    }
    this.expect(types$1.braceL);
    while (!this.eat(types$1.braceR)) {
      if (!first) {
        this.expect(types$1.comma);
        if (this.afterTrailingComma(types$1.braceR)) { break }
      } else { first = false; }

      nodes.push(this.parseImportSpecifier());
    }
    return nodes
  };

  pp$8.parseWithClause = function() {
    var nodes = [];
    if (!this.eat(types$1._with)) {
      return nodes
    }
    this.expect(types$1.braceL);
    var attributeKeys = {};
    var first = true;
    while (!this.eat(types$1.braceR)) {
      if (!first) {
        this.expect(types$1.comma);
        if (this.afterTrailingComma(types$1.braceR)) { break }
      } else { first = false; }

      var attr = this.parseImportAttribute();
      var keyName = attr.key.type === "Identifier" ? attr.key.name : attr.key.value;
      if (hasOwn(attributeKeys, keyName))
        { this.raiseRecoverable(attr.key.start, "Duplicate attribute key '" + keyName + "'"); }
      attributeKeys[keyName] = true;
      nodes.push(attr);
    }
    return nodes
  };

  pp$8.parseImportAttribute = function() {
    var node = this.startNode();
    node.key = this.type === types$1.string ? this.parseExprAtom() : this.parseIdent(this.options.allowReserved !== "never");
    this.expect(types$1.colon);
    if (this.type !== types$1.string) {
      this.unexpected();
    }
    node.value = this.parseExprAtom();
    return this.finishNode(node, "ImportAttribute")
  };

  pp$8.parseModuleExportName = function() {
    if (this.options.ecmaVersion >= 13 && this.type === types$1.string) {
      var stringLiteral = this.parseLiteral(this.value);
      if (loneSurrogate.test(stringLiteral.value)) {
        this.raise(stringLiteral.start, "An export name cannot include a lone surrogate.");
      }
      return stringLiteral
    }
    return this.parseIdent(true)
  };

  // Set `ExpressionStatement#directive` property for directive prologues.
  pp$8.adaptDirectivePrologue = function(statements) {
    for (var i = 0; i < statements.length && this.isDirectiveCandidate(statements[i]); ++i) {
      statements[i].directive = statements[i].expression.raw.slice(1, -1);
    }
  };
  pp$8.isDirectiveCandidate = function(statement) {
    return (
      this.options.ecmaVersion >= 5 &&
      statement.type === "ExpressionStatement" &&
      statement.expression.type === "Literal" &&
      typeof statement.expression.value === "string" &&
      // Reject parenthesized strings.
      (this.input[statement.start] === "\"" || this.input[statement.start] === "'")
    )
  };

  var pp$7 = Parser.prototype;

  // Convert existing expression atom to assignable pattern
  // if possible.

  pp$7.toAssignable = function(node, isBinding, refDestructuringErrors) {
    if (this.options.ecmaVersion >= 6 && node) {
      switch (node.type) {
      case "Identifier":
        if (this.inAsync && node.name === "await")
          { this.raise(node.start, "Cannot use 'await' as identifier inside an async function"); }
        break

      case "ObjectPattern":
      case "ArrayPattern":
      case "AssignmentPattern":
      case "RestElement":
        break

      case "ObjectExpression":
        node.type = "ObjectPattern";
        if (refDestructuringErrors) { this.checkPatternErrors(refDestructuringErrors, true); }
        for (var i = 0, list = node.properties; i < list.length; i += 1) {
          var prop = list[i];

        this.toAssignable(prop, isBinding);
          // Early error:
          //   AssignmentRestProperty[Yield, Await] :
          //     `...` DestructuringAssignmentTarget[Yield, Await]
          //
          //   It is a Syntax Error if |DestructuringAssignmentTarget| is an |ArrayLiteral| or an |ObjectLiteral|.
          if (
            prop.type === "RestElement" &&
            (prop.argument.type === "ArrayPattern" || prop.argument.type === "ObjectPattern")
          ) {
            this.raise(prop.argument.start, "Unexpected token");
          }
        }
        break

      case "Property":
        // AssignmentProperty has type === "Property"
        if (node.kind !== "init") { this.raise(node.key.start, "Object pattern can't contain getter or setter"); }
        this.toAssignable(node.value, isBinding);
        break

      case "ArrayExpression":
        node.type = "ArrayPattern";
        if (refDestructuringErrors) { this.checkPatternErrors(refDestructuringErrors, true); }
        this.toAssignableList(node.elements, isBinding);
        break

      case "SpreadElement":
        node.type = "RestElement";
        this.toAssignable(node.argument, isBinding);
        if (node.argument.type === "AssignmentPattern")
          { this.raise(node.argument.start, "Rest elements cannot have a default value"); }
        break

      case "AssignmentExpression":
        if (node.operator !== "=") { this.raise(node.left.end, "Only '=' operator can be used for specifying default value."); }
        node.type = "AssignmentPattern";
        delete node.operator;
        this.toAssignable(node.left, isBinding);
        break

      case "ParenthesizedExpression":
        this.toAssignable(node.expression, isBinding, refDestructuringErrors);
        break

      case "ChainExpression":
        this.raiseRecoverable(node.start, "Optional chaining cannot appear in left-hand side");
        break

      case "MemberExpression":
        if (!isBinding) { break }

      default:
        this.raise(node.start, "Assigning to rvalue");
      }
    } else if (refDestructuringErrors) { this.checkPatternErrors(refDestructuringErrors, true); }
    return node
  };

  // Convert list of expression atoms to binding list.

  pp$7.toAssignableList = function(exprList, isBinding) {
    var end = exprList.length;
    for (var i = 0; i < end; i++) {
      var elt = exprList[i];
      if (elt) { this.toAssignable(elt, isBinding); }
    }
    if (end) {
      var last = exprList[end - 1];
      if (this.options.ecmaVersion === 6 && isBinding && last && last.type === "RestElement" && last.argument.type !== "Identifier")
        { this.unexpected(last.argument.start); }
    }
    return exprList
  };

  // Parses spread element.

  pp$7.parseSpread = function(refDestructuringErrors) {
    var node = this.startNode();
    this.next();
    node.argument = this.parseMaybeAssign(false, refDestructuringErrors);
    return this.finishNode(node, "SpreadElement")
  };

  pp$7.parseRestBinding = function() {
    var node = this.startNode();
    this.next();

    // RestElement inside of a function parameter must be an identifier
    if (this.options.ecmaVersion === 6 && this.type !== types$1.name)
      { this.unexpected(); }

    node.argument = this.parseBindingAtom();

    return this.finishNode(node, "RestElement")
  };

  // Parses lvalue (assignable) atom.

  pp$7.parseBindingAtom = function() {
    if (this.options.ecmaVersion >= 6) {
      switch (this.type) {
      case types$1.bracketL:
        var node = this.startNode();
        this.next();
        node.elements = this.parseBindingList(types$1.bracketR, true, true);
        return this.finishNode(node, "ArrayPattern")

      case types$1.braceL:
        return this.parseObj(true)
      }
    }
    return this.parseIdent()
  };

  pp$7.parseBindingList = function(close, allowEmpty, allowTrailingComma, allowModifiers) {
    var elts = [], first = true;
    while (!this.eat(close)) {
      if (first) { first = false; }
      else { this.expect(types$1.comma); }
      if (allowEmpty && this.type === types$1.comma) {
        elts.push(null);
      } else if (allowTrailingComma && this.afterTrailingComma(close)) {
        break
      } else if (this.type === types$1.ellipsis) {
        var rest = this.parseRestBinding();
        this.parseBindingListItem(rest);
        elts.push(rest);
        if (this.type === types$1.comma) { this.raiseRecoverable(this.start, "Comma is not permitted after the rest element"); }
        this.expect(close);
        break
      } else {
        elts.push(this.parseAssignableListItem(allowModifiers));
      }
    }
    return elts
  };

  pp$7.parseAssignableListItem = function(allowModifiers) {
    var elem = this.parseMaybeDefault(this.start, this.startLoc);
    this.parseBindingListItem(elem);
    return elem
  };

  pp$7.parseBindingListItem = function(param) {
    return param
  };

  // Parses assignment pattern around given atom if possible.

  pp$7.parseMaybeDefault = function(startPos, startLoc, left) {
    left = left || this.parseBindingAtom();
    if (this.options.ecmaVersion < 6 || !this.eat(types$1.eq)) { return left }
    var node = this.startNodeAt(startPos, startLoc);
    node.left = left;
    node.right = this.parseMaybeAssign();
    return this.finishNode(node, "AssignmentPattern")
  };

  // The following three functions all verify that a node is an lvalue —
  // something that can be bound, or assigned to. In order to do so, they perform
  // a variety of checks:
  //
  // - Check that none of the bound/assigned-to identifiers are reserved words.
  // - Record name declarations for bindings in the appropriate scope.
  // - Check duplicate argument names, if checkClashes is set.
  //
  // If a complex binding pattern is encountered (e.g., object and array
  // destructuring), the entire pattern is recursively checked.
  //
  // There are three versions of checkLVal*() appropriate for different
  // circumstances:
  //
  // - checkLValSimple() shall be used if the syntactic construct supports
  //   nothing other than identifiers and member expressions. Parenthesized
  //   expressions are also correctly handled. This is generally appropriate for
  //   constructs for which the spec says
  //
  //   > It is a Syntax Error if AssignmentTargetType of [the production] is not
  //   > simple.
  //
  //   It is also appropriate for checking if an identifier is valid and not
  //   defined elsewhere, like import declarations or function/class identifiers.
  //
  //   Examples where this is used include:
  //     a += …;
  //     import a from '…';
  //   where a is the node to be checked.
  //
  // - checkLValPattern() shall be used if the syntactic construct supports
  //   anything checkLValSimple() supports, as well as object and array
  //   destructuring patterns. This is generally appropriate for constructs for
  //   which the spec says
  //
  //   > It is a Syntax Error if [the production] is neither an ObjectLiteral nor
  //   > an ArrayLiteral and AssignmentTargetType of [the production] is not
  //   > simple.
  //
  //   Examples where this is used include:
  //     (a = …);
  //     const a = …;
  //     try { … } catch (a) { … }
  //   where a is the node to be checked.
  //
  // - checkLValInnerPattern() shall be used if the syntactic construct supports
  //   anything checkLValPattern() supports, as well as default assignment
  //   patterns, rest elements, and other constructs that may appear within an
  //   object or array destructuring pattern.
  //
  //   As a special case, function parameters also use checkLValInnerPattern(),
  //   as they also support defaults and rest constructs.
  //
  // These functions deliberately support both assignment and binding constructs,
  // as the logic for both is exceedingly similar. If the node is the target of
  // an assignment, then bindingType should be set to BIND_NONE. Otherwise, it
  // should be set to the appropriate BIND_* constant, like BIND_VAR or
  // BIND_LEXICAL.
  //
  // If the function is called with a non-BIND_NONE bindingType, then
  // additionally a checkClashes object may be specified to allow checking for
  // duplicate argument names. checkClashes is ignored if the provided construct
  // is an assignment (i.e., bindingType is BIND_NONE).

  pp$7.checkLValSimple = function(expr, bindingType, checkClashes) {
    if ( bindingType === void 0 ) bindingType = BIND_NONE;

    var isBind = bindingType !== BIND_NONE;

    switch (expr.type) {
    case "Identifier":
      if (this.strict && this.reservedWordsStrictBind.test(expr.name))
        { this.raiseRecoverable(expr.start, (isBind ? "Binding " : "Assigning to ") + expr.name + " in strict mode"); }
      if (isBind) {
        if (bindingType === BIND_LEXICAL && expr.name === "let")
          { this.raiseRecoverable(expr.start, "let is disallowed as a lexically bound name"); }
        if (checkClashes) {
          if (hasOwn(checkClashes, expr.name))
            { this.raiseRecoverable(expr.start, "Argument name clash"); }
          checkClashes[expr.name] = true;
        }
        if (bindingType !== BIND_OUTSIDE) { this.declareName(expr.name, bindingType, expr.start); }
      }
      break

    case "ChainExpression":
      this.raiseRecoverable(expr.start, "Optional chaining cannot appear in left-hand side");
      break

    case "MemberExpression":
      if (isBind) { this.raiseRecoverable(expr.start, "Binding member expression"); }
      break

    case "ParenthesizedExpression":
      if (isBind) { this.raiseRecoverable(expr.start, "Binding parenthesized expression"); }
      return this.checkLValSimple(expr.expression, bindingType, checkClashes)

    default:
      this.raise(expr.start, (isBind ? "Binding" : "Assigning to") + " rvalue");
    }
  };

  pp$7.checkLValPattern = function(expr, bindingType, checkClashes) {
    if ( bindingType === void 0 ) bindingType = BIND_NONE;

    switch (expr.type) {
    case "ObjectPattern":
      for (var i = 0, list = expr.properties; i < list.length; i += 1) {
        var prop = list[i];

      this.checkLValInnerPattern(prop, bindingType, checkClashes);
      }
      break

    case "ArrayPattern":
      for (var i$1 = 0, list$1 = expr.elements; i$1 < list$1.length; i$1 += 1) {
        var elem = list$1[i$1];

      if (elem) { this.checkLValInnerPattern(elem, bindingType, checkClashes); }
      }
      break

    default:
      this.checkLValSimple(expr, bindingType, checkClashes);
    }
  };

  pp$7.checkLValInnerPattern = function(expr, bindingType, checkClashes) {
    if ( bindingType === void 0 ) bindingType = BIND_NONE;

    switch (expr.type) {
    case "Property":
      // AssignmentProperty has type === "Property"
      this.checkLValInnerPattern(expr.value, bindingType, checkClashes);
      break

    case "AssignmentPattern":
      this.checkLValPattern(expr.left, bindingType, checkClashes);
      break

    case "RestElement":
      this.checkLValPattern(expr.argument, bindingType, checkClashes);
      break

    default:
      this.checkLValPattern(expr, bindingType, checkClashes);
    }
  };

  // The algorithm used to determine whether a regexp can appear at a
  // given point in the program is loosely based on sweet.js' approach.
  // See https://github.com/mozilla/sweet.js/wiki/design


  var TokContext = function TokContext(token, isExpr, preserveSpace, override, generator) {
    this.token = token;
    this.isExpr = !!isExpr;
    this.preserveSpace = !!preserveSpace;
    this.override = override;
    this.generator = !!generator;
  };

  var types = {
    b_stat: new TokContext("{", false),
    b_expr: new TokContext("{", true),
    b_tmpl: new TokContext("${", false),
    p_stat: new TokContext("(", false),
    p_expr: new TokContext("(", true),
    q_tmpl: new TokContext("`", true, true, function (p) { return p.tryReadTemplateToken(); }),
    f_stat: new TokContext("function", false),
    f_expr: new TokContext("function", true),
    f_expr_gen: new TokContext("function", true, false, null, true),
    f_gen: new TokContext("function", false, false, null, true)
  };

  var pp$6 = Parser.prototype;

  pp$6.initialContext = function() {
    return [types.b_stat]
  };

  pp$6.curContext = function() {
    return this.context[this.context.length - 1]
  };

  pp$6.braceIsBlock = function(prevType) {
    var parent = this.curContext();
    if (parent === types.f_expr || parent === types.f_stat)
      { return true }
    if (prevType === types$1.colon && (parent === types.b_stat || parent === types.b_expr))
      { return !parent.isExpr }

    // The check for `tt.name && exprAllowed` detects whether we are
    // after a `yield` or `of` construct. See the `updateContext` for
    // `tt.name`.
    if (prevType === types$1._return || prevType === types$1.name && this.exprAllowed)
      { return lineBreak.test(this.input.slice(this.lastTokEnd, this.start)) }
    if (prevType === types$1._else || prevType === types$1.semi || prevType === types$1.eof || prevType === types$1.parenR || prevType === types$1.arrow)
      { return true }
    if (prevType === types$1.braceL)
      { return parent === types.b_stat }
    if (prevType === types$1._var || prevType === types$1._const || prevType === types$1.name)
      { return false }
    return !this.exprAllowed
  };

  pp$6.inGeneratorContext = function() {
    for (var i = this.context.length - 1; i >= 1; i--) {
      var context = this.context[i];
      if (context.token === "function")
        { return context.generator }
    }
    return false
  };

  pp$6.updateContext = function(prevType) {
    var update, type = this.type;
    if (type.keyword && prevType === types$1.dot)
      { this.exprAllowed = false; }
    else if (update = type.updateContext)
      { update.call(this, prevType); }
    else
      { this.exprAllowed = type.beforeExpr; }
  };

  // Used to handle edge cases when token context could not be inferred correctly during tokenization phase

  pp$6.overrideContext = function(tokenCtx) {
    if (this.curContext() !== tokenCtx) {
      this.context[this.context.length - 1] = tokenCtx;
    }
  };

  // Token-specific context update code

  types$1.parenR.updateContext = types$1.braceR.updateContext = function() {
    if (this.context.length === 1) {
      this.exprAllowed = true;
      return
    }
    var out = this.context.pop();
    if (out === types.b_stat && this.curContext().token === "function") {
      out = this.context.pop();
    }
    this.exprAllowed = !out.isExpr;
  };

  types$1.braceL.updateContext = function(prevType) {
    this.context.push(this.braceIsBlock(prevType) ? types.b_stat : types.b_expr);
    this.exprAllowed = true;
  };

  types$1.dollarBraceL.updateContext = function() {
    this.context.push(types.b_tmpl);
    this.exprAllowed = true;
  };

  types$1.parenL.updateContext = function(prevType) {
    var statementParens = prevType === types$1._if || prevType === types$1._for || prevType === types$1._with || prevType === types$1._while;
    this.context.push(statementParens ? types.p_stat : types.p_expr);
    this.exprAllowed = true;
  };

  types$1.incDec.updateContext = function() {
    // tokExprAllowed stays unchanged
  };

  types$1._function.updateContext = types$1._class.updateContext = function(prevType) {
    if (prevType.beforeExpr && prevType !== types$1._else &&
        !(prevType === types$1.semi && this.curContext() !== types.p_stat) &&
        !(prevType === types$1._return && lineBreak.test(this.input.slice(this.lastTokEnd, this.start))) &&
        !((prevType === types$1.colon || prevType === types$1.braceL) && this.curContext() === types.b_stat))
      { this.context.push(types.f_expr); }
    else
      { this.context.push(types.f_stat); }
    this.exprAllowed = false;
  };

  types$1.colon.updateContext = function() {
    if (this.curContext().token === "function") { this.context.pop(); }
    this.exprAllowed = true;
  };

  types$1.backQuote.updateContext = function() {
    if (this.curContext() === types.q_tmpl)
      { this.context.pop(); }
    else
      { this.context.push(types.q_tmpl); }
    this.exprAllowed = false;
  };

  types$1.star.updateContext = function(prevType) {
    if (prevType === types$1._function) {
      var index = this.context.length - 1;
      if (this.context[index] === types.f_expr)
        { this.context[index] = types.f_expr_gen; }
      else
        { this.context[index] = types.f_gen; }
    }
    this.exprAllowed = true;
  };

  types$1.name.updateContext = function(prevType) {
    var allowed = false;
    if (this.options.ecmaVersion >= 6 && prevType !== types$1.dot) {
      if (this.value === "of" && !this.exprAllowed ||
          this.value === "yield" && this.inGeneratorContext())
        { allowed = true; }
    }
    this.exprAllowed = allowed;
  };

  // A recursive descent parser operates by defining functions for all
  // syntactic elements, and recursively calling those, each function
  // advancing the input stream and returning an AST node. Precedence
  // of constructs (for example, the fact that `!x[1]` means `!(x[1])`
  // instead of `(!x)[1]` is handled by the fact that the parser
  // function that parses unary prefix operators is called first, and
  // in turn calls the function that parses `[]` subscripts — that
  // way, it'll receive the node for `x[1]` already parsed, and wraps
  // *that* in the unary operator node.
  //
  // Acorn uses an [operator precedence parser][opp] to handle binary
  // operator precedence, because it is much more compact than using
  // the technique outlined above, which uses different, nesting
  // functions to specify precedence, for all of the ten binary
  // precedence levels that JavaScript defines.
  //
  // [opp]: http://en.wikipedia.org/wiki/Operator-precedence_parser


  var pp$5 = Parser.prototype;

  // Check if property name clashes with already added.
  // Object/class getters and setters are not allowed to clash —
  // either with each other or with an init property — and in
  // strict mode, init properties are also not allowed to be repeated.

  pp$5.checkPropClash = function(prop, propHash, refDestructuringErrors) {
    if (this.options.ecmaVersion >= 9 && prop.type === "SpreadElement")
      { return }
    if (this.options.ecmaVersion >= 6 && (prop.computed || prop.method || prop.shorthand))
      { return }
    var key = prop.key;
    var name;
    switch (key.type) {
    case "Identifier": name = key.name; break
    case "Literal": name = String(key.value); break
    default: return
    }
    var kind = prop.kind;
    if (this.options.ecmaVersion >= 6) {
      if (name === "__proto__" && kind === "init") {
        if (propHash.proto) {
          if (refDestructuringErrors) {
            if (refDestructuringErrors.doubleProto < 0) {
              refDestructuringErrors.doubleProto = key.start;
            }
          } else {
            this.raiseRecoverable(key.start, "Redefinition of __proto__ property");
          }
        }
        propHash.proto = true;
      }
      return
    }
    name = "$" + name;
    var other = propHash[name];
    if (other) {
      var redefinition;
      if (kind === "init") {
        redefinition = this.strict && other.init || other.get || other.set;
      } else {
        redefinition = other.init || other[kind];
      }
      if (redefinition)
        { this.raiseRecoverable(key.start, "Redefinition of property"); }
    } else {
      other = propHash[name] = {
        init: false,
        get: false,
        set: false
      };
    }
    other[kind] = true;
  };

  // ### Expression parsing

  // These nest, from the most general expression type at the top to
  // 'atomic', nondivisible expression types at the bottom. Most of
  // the functions will simply let the function(s) below them parse,
  // and, *if* the syntactic construct they handle is present, wrap
  // the AST node that the inner parser gave them in another node.

  // Parse a full expression. The optional arguments are used to
  // forbid the `in` operator (in for loops initalization expressions)
  // and provide reference for storing '=' operator inside shorthand
  // property assignment in contexts where both object expression
  // and object pattern might appear (so it's possible to raise
  // delayed syntax error at correct position).

  pp$5.parseExpression = function(forInit, refDestructuringErrors) {
    var startPos = this.start, startLoc = this.startLoc;
    var expr = this.parseMaybeAssign(forInit, refDestructuringErrors);
    if (this.type === types$1.comma) {
      var node = this.startNodeAt(startPos, startLoc);
      node.expressions = [expr];
      while (this.eat(types$1.comma)) { node.expressions.push(this.parseMaybeAssign(forInit, refDestructuringErrors)); }
      return this.finishNode(node, "SequenceExpression")
    }
    return expr
  };

  // Parse an assignment expression. This includes applications of
  // operators like `+=`.

  pp$5.parseMaybeAssign = function(forInit, refDestructuringErrors, afterLeftParse) {
    if (this.isContextual("yield")) {
      if (this.inGenerator) { return this.parseYield(forInit) }
      // The tokenizer will assume an expression is allowed after
      // `yield`, but this isn't that kind of yield
      else { this.exprAllowed = false; }
    }

    var ownDestructuringErrors = false, oldParenAssign = -1, oldTrailingComma = -1, oldDoubleProto = -1;
    if (refDestructuringErrors) {
      oldParenAssign = refDestructuringErrors.parenthesizedAssign;
      oldTrailingComma = refDestructuringErrors.trailingComma;
      oldDoubleProto = refDestructuringErrors.doubleProto;
      refDestructuringErrors.parenthesizedAssign = refDestructuringErrors.trailingComma = -1;
    } else {
      refDestructuringErrors = new DestructuringErrors;
      ownDestructuringErrors = true;
    }

    var startPos = this.start, startLoc = this.startLoc;
    if (this.type === types$1.parenL || this.type === types$1.name) {
      this.potentialArrowAt = this.start;
      this.potentialArrowInForAwait = forInit === "await";
    }
    var left = this.parseMaybeConditional(forInit, refDestructuringErrors);
    if (afterLeftParse) { left = afterLeftParse.call(this, left, startPos, startLoc); }
    if (this.type.isAssign) {
      var node = this.startNodeAt(startPos, startLoc);
      node.operator = this.value;
      if (this.type === types$1.eq)
        { left = this.toAssignable(left, false, refDestructuringErrors); }
      if (!ownDestructuringErrors) {
        refDestructuringErrors.parenthesizedAssign = refDestructuringErrors.trailingComma = refDestructuringErrors.doubleProto = -1;
      }
      if (refDestructuringErrors.shorthandAssign >= left.start)
        { refDestructuringErrors.shorthandAssign = -1; } // reset because shorthand default was used correctly
      if (this.type === types$1.eq)
        { this.checkLValPattern(left); }
      else
        { this.checkLValSimple(left); }
      node.left = left;
      this.next();
      node.right = this.parseMaybeAssign(forInit);
      if (oldDoubleProto > -1) { refDestructuringErrors.doubleProto = oldDoubleProto; }
      return this.finishNode(node, "AssignmentExpression")
    } else {
      if (ownDestructuringErrors) { this.checkExpressionErrors(refDestructuringErrors, true); }
    }
    if (oldParenAssign > -1) { refDestructuringErrors.parenthesizedAssign = oldParenAssign; }
    if (oldTrailingComma > -1) { refDestructuringErrors.trailingComma = oldTrailingComma; }
    return left
  };

  // Parse a ternary conditional (`?:`) operator.

  pp$5.parseMaybeConditional = function(forInit, refDestructuringErrors) {
    var startPos = this.start, startLoc = this.startLoc;
    var expr = this.parseExprOps(forInit, refDestructuringErrors);
    if (this.checkExpressionErrors(refDestructuringErrors)) { return expr }
    if (this.eat(types$1.question)) {
      var node = this.startNodeAt(startPos, startLoc);
      node.test = expr;
      node.consequent = this.parseMaybeAssign();
      this.expect(types$1.colon);
      node.alternate = this.parseMaybeAssign(forInit);
      return this.finishNode(node, "ConditionalExpression")
    }
    return expr
  };

  // Start the precedence parser.

  pp$5.parseExprOps = function(forInit, refDestructuringErrors) {
    var startPos = this.start, startLoc = this.startLoc;
    var expr = this.parseMaybeUnary(refDestructuringErrors, false, false, forInit);
    if (this.checkExpressionErrors(refDestructuringErrors)) { return expr }
    return expr.start === startPos && expr.type === "ArrowFunctionExpression" ? expr : this.parseExprOp(expr, startPos, startLoc, -1, forInit)
  };

  // Parse binary operators with the operator precedence parsing
  // algorithm. `left` is the left-hand side of the operator.
  // `minPrec` provides context that allows the function to stop and
  // defer further parser to one of its callers when it encounters an
  // operator that has a lower precedence than the set it is parsing.

  pp$5.parseExprOp = function(left, leftStartPos, leftStartLoc, minPrec, forInit) {
    var prec = this.type.binop;
    if (prec != null && (!forInit || this.type !== types$1._in)) {
      if (prec > minPrec) {
        var logical = this.type === types$1.logicalOR || this.type === types$1.logicalAND;
        var coalesce = this.type === types$1.coalesce;
        if (coalesce) {
          // Handle the precedence of `tt.coalesce` as equal to the range of logical expressions.
          // In other words, `node.right` shouldn't contain logical expressions in order to check the mixed error.
          prec = types$1.logicalAND.binop;
        }
        var op = this.value;
        this.next();
        var startPos = this.start, startLoc = this.startLoc;
        var right = this.parseExprOp(this.parseMaybeUnary(null, false, false, forInit), startPos, startLoc, prec, forInit);
        var node = this.buildBinary(leftStartPos, leftStartLoc, left, right, op, logical || coalesce);
        if ((logical && this.type === types$1.coalesce) || (coalesce && (this.type === types$1.logicalOR || this.type === types$1.logicalAND))) {
          this.raiseRecoverable(this.start, "Logical expressions and coalesce expressions cannot be mixed. Wrap either by parentheses");
        }
        return this.parseExprOp(node, leftStartPos, leftStartLoc, minPrec, forInit)
      }
    }
    return left
  };

  pp$5.buildBinary = function(startPos, startLoc, left, right, op, logical) {
    if (right.type === "PrivateIdentifier") { this.raise(right.start, "Private identifier can only be left side of binary expression"); }
    var node = this.startNodeAt(startPos, startLoc);
    node.left = left;
    node.operator = op;
    node.right = right;
    return this.finishNode(node, logical ? "LogicalExpression" : "BinaryExpression")
  };

  // Parse unary operators, both prefix and postfix.

  pp$5.parseMaybeUnary = function(refDestructuringErrors, sawUnary, incDec, forInit) {
    var startPos = this.start, startLoc = this.startLoc, expr;
    if (this.isContextual("await") && this.canAwait) {
      expr = this.parseAwait(forInit);
      sawUnary = true;
    } else if (this.type.prefix) {
      var node = this.startNode(), update = this.type === types$1.incDec;
      node.operator = this.value;
      node.prefix = true;
      this.next();
      node.argument = this.parseMaybeUnary(null, true, update, forInit);
      this.checkExpressionErrors(refDestructuringErrors, true);
      if (update) { this.checkLValSimple(node.argument); }
      else if (this.strict && node.operator === "delete" && isLocalVariableAccess(node.argument))
        { this.raiseRecoverable(node.start, "Deleting local variable in strict mode"); }
      else if (node.operator === "delete" && isPrivateFieldAccess(node.argument))
        { this.raiseRecoverable(node.start, "Private fields can not be deleted"); }
      else { sawUnary = true; }
      expr = this.finishNode(node, update ? "UpdateExpression" : "UnaryExpression");
    } else if (!sawUnary && this.type === types$1.privateId) {
      if ((forInit || this.privateNameStack.length === 0) && this.options.checkPrivateFields) { this.unexpected(); }
      expr = this.parsePrivateIdent();
      // only could be private fields in 'in', such as #x in obj
      if (this.type !== types$1._in) { this.unexpected(); }
    } else {
      expr = this.parseExprSubscripts(refDestructuringErrors, forInit);
      if (this.checkExpressionErrors(refDestructuringErrors)) { return expr }
      while (this.type.postfix && !this.canInsertSemicolon()) {
        var node$1 = this.startNodeAt(startPos, startLoc);
        node$1.operator = this.value;
        node$1.prefix = false;
        node$1.argument = expr;
        this.checkLValSimple(expr);
        this.next();
        expr = this.finishNode(node$1, "UpdateExpression");
      }
    }

    if (!incDec && this.eat(types$1.starstar)) {
      if (sawUnary)
        { this.unexpected(this.lastTokStart); }
      else
        { return this.buildBinary(startPos, startLoc, expr, this.parseMaybeUnary(null, false, false, forInit), "**", false) }
    } else {
      return expr
    }
  };

  function isLocalVariableAccess(node) {
    return (
      node.type === "Identifier" ||
      node.type === "ParenthesizedExpression" && isLocalVariableAccess(node.expression)
    )
  }

  function isPrivateFieldAccess(node) {
    return (
      node.type === "MemberExpression" && node.property.type === "PrivateIdentifier" ||
      node.type === "ChainExpression" && isPrivateFieldAccess(node.expression) ||
      node.type === "ParenthesizedExpression" && isPrivateFieldAccess(node.expression)
    )
  }

  // Parse call, dot, and `[]`-subscript expressions.

  pp$5.parseExprSubscripts = function(refDestructuringErrors, forInit) {
    var startPos = this.start, startLoc = this.startLoc;
    var expr = this.parseExprAtom(refDestructuringErrors, forInit);
    if (expr.type === "ArrowFunctionExpression" && this.input.slice(this.lastTokStart, this.lastTokEnd) !== ")")
      { return expr }
    var result = this.parseSubscripts(expr, startPos, startLoc, false, forInit);
    if (refDestructuringErrors && result.type === "MemberExpression") {
      if (refDestructuringErrors.parenthesizedAssign >= result.start) { refDestructuringErrors.parenthesizedAssign = -1; }
      if (refDestructuringErrors.parenthesizedBind >= result.start) { refDestructuringErrors.parenthesizedBind = -1; }
      if (refDestructuringErrors.trailingComma >= result.start) { refDestructuringErrors.trailingComma = -1; }
    }
    return result
  };

  pp$5.parseSubscripts = function(base, startPos, startLoc, noCalls, forInit) {
    var maybeAsyncArrow = this.options.ecmaVersion >= 8 && base.type === "Identifier" && base.name === "async" &&
        this.lastTokEnd === base.end && !this.canInsertSemicolon() && base.end - base.start === 5 &&
        this.potentialArrowAt === base.start;
    var optionalChained = false;

    while (true) {
      var element = this.parseSubscript(base, startPos, startLoc, noCalls, maybeAsyncArrow, optionalChained, forInit);

      if (element.optional) { optionalChained = true; }
      if (element === base || element.type === "ArrowFunctionExpression") {
        if (optionalChained) {
          var chainNode = this.startNodeAt(startPos, startLoc);
          chainNode.expression = element;
          element = this.finishNode(chainNode, "ChainExpression");
        }
        return element
      }

      base = element;
    }
  };

  pp$5.shouldParseAsyncArrow = function() {
    return !this.canInsertSemicolon() && this.eat(types$1.arrow)
  };

  pp$5.parseSubscriptAsyncArrow = function(startPos, startLoc, exprList, forInit) {
    return this.parseArrowExpression(this.startNodeAt(startPos, startLoc), exprList, true, forInit)
  };

  pp$5.parseSubscript = function(base, startPos, startLoc, noCalls, maybeAsyncArrow, optionalChained, forInit) {
    var optionalSupported = this.options.ecmaVersion >= 11;
    var optional = optionalSupported && this.eat(types$1.questionDot);
    if (noCalls && optional) { this.raise(this.lastTokStart, "Optional chaining cannot appear in the callee of new expressions"); }

    var computed = this.eat(types$1.bracketL);
    if (computed || (optional && this.type !== types$1.parenL && this.type !== types$1.backQuote) || this.eat(types$1.dot)) {
      var node = this.startNodeAt(startPos, startLoc);
      node.object = base;
      if (computed) {
        node.property = this.parseExpression();
        this.expect(types$1.bracketR);
      } else if (this.type === types$1.privateId && base.type !== "Super") {
        node.property = this.parsePrivateIdent();
      } else {
        node.property = this.parseIdent(this.options.allowReserved !== "never");
      }
      node.computed = !!computed;
      if (optionalSupported) {
        node.optional = optional;
      }
      base = this.finishNode(node, "MemberExpression");
    } else if (!noCalls && this.eat(types$1.parenL)) {
      var refDestructuringErrors = new DestructuringErrors, oldYieldPos = this.yieldPos, oldAwaitPos = this.awaitPos, oldAwaitIdentPos = this.awaitIdentPos;
      this.yieldPos = 0;
      this.awaitPos = 0;
      this.awaitIdentPos = 0;
      var exprList = this.parseExprList(types$1.parenR, this.options.ecmaVersion >= 8, false, refDestructuringErrors);
      if (maybeAsyncArrow && !optional && this.shouldParseAsyncArrow()) {
        this.checkPatternErrors(refDestructuringErrors, false);
        this.checkYieldAwaitInDefaultParams();
        if (this.awaitIdentPos > 0)
          { this.raise(this.awaitIdentPos, "Cannot use 'await' as identifier inside an async function"); }
        this.yieldPos = oldYieldPos;
        this.awaitPos = oldAwaitPos;
        this.awaitIdentPos = oldAwaitIdentPos;
        return this.parseSubscriptAsyncArrow(startPos, startLoc, exprList, forInit)
      }
      this.checkExpressionErrors(refDestructuringErrors, true);
      this.yieldPos = oldYieldPos || this.yieldPos;
      this.awaitPos = oldAwaitPos || this.awaitPos;
      this.awaitIdentPos = oldAwaitIdentPos || this.awaitIdentPos;
      var node$1 = this.startNodeAt(startPos, startLoc);
      node$1.callee = base;
      node$1.arguments = exprList;
      if (optionalSupported) {
        node$1.optional = optional;
      }
      base = this.finishNode(node$1, "CallExpression");
    } else if (this.type === types$1.backQuote) {
      if (optional || optionalChained) {
        this.raise(this.start, "Optional chaining cannot appear in the tag of tagged template expressions");
      }
      var node$2 = this.startNodeAt(startPos, startLoc);
      node$2.tag = base;
      node$2.quasi = this.parseTemplate({isTagged: true});
      base = this.finishNode(node$2, "TaggedTemplateExpression");
    }
    return base
  };

  // Parse an atomic expression — either a single token that is an
  // expression, an expression started by a keyword like `function` or
  // `new`, or an expression wrapped in punctuation like `()`, `[]`,
  // or `{}`.

  pp$5.parseExprAtom = function(refDestructuringErrors, forInit, forNew) {
    // If a division operator appears in an expression position, the
    // tokenizer got confused, and we force it to read a regexp instead.
    if (this.type === types$1.slash) { this.readRegexp(); }

    var node, canBeArrow = this.potentialArrowAt === this.start;
    switch (this.type) {
    case types$1._super:
      if (!this.allowSuper)
        { this.raise(this.start, "'super' keyword outside a method"); }
      node = this.startNode();
      this.next();
      if (this.type === types$1.parenL && !this.allowDirectSuper)
        { this.raise(node.start, "super() call outside constructor of a subclass"); }
      // The `super` keyword can appear at below:
      // SuperProperty:
      //     super [ Expression ]
      //     super . IdentifierName
      // SuperCall:
      //     super ( Arguments )
      if (this.type !== types$1.dot && this.type !== types$1.bracketL && this.type !== types$1.parenL)
        { this.unexpected(); }
      return this.finishNode(node, "Super")

    case types$1._this:
      node = this.startNode();
      this.next();
      return this.finishNode(node, "ThisExpression")

    case types$1.name:
      var startPos = this.start, startLoc = this.startLoc, containsEsc = this.containsEsc;
      var id = this.parseIdent(false);
      if (this.options.ecmaVersion >= 8 && !containsEsc && id.name === "async" && !this.canInsertSemicolon() && this.eat(types$1._function)) {
        this.overrideContext(types.f_expr);
        return this.parseFunction(this.startNodeAt(startPos, startLoc), 0, false, true, forInit)
      }
      if (canBeArrow && !this.canInsertSemicolon()) {
        if (this.eat(types$1.arrow))
          { return this.parseArrowExpression(this.startNodeAt(startPos, startLoc), [id], false, forInit) }
        if (this.options.ecmaVersion >= 8 && id.name === "async" && this.type === types$1.name && !containsEsc &&
            (!this.potentialArrowInForAwait || this.value !== "of" || this.containsEsc)) {
          id = this.parseIdent(false);
          if (this.canInsertSemicolon() || !this.eat(types$1.arrow))
            { this.unexpected(); }
          return this.parseArrowExpression(this.startNodeAt(startPos, startLoc), [id], true, forInit)
        }
      }
      return id

    case types$1.regexp:
      var value = this.value;
      node = this.parseLiteral(value.value);
      node.regex = {pattern: value.pattern, flags: value.flags};
      return node

    case types$1.num: case types$1.string:
      return this.parseLiteral(this.value)

    case types$1._null: case types$1._true: case types$1._false:
      node = this.startNode();
      node.value = this.type === types$1._null ? null : this.type === types$1._true;
      node.raw = this.type.keyword;
      this.next();
      return this.finishNode(node, "Literal")

    case types$1.parenL:
      var start = this.start, expr = this.parseParenAndDistinguishExpression(canBeArrow, forInit);
      if (refDestructuringErrors) {
        if (refDestructuringErrors.parenthesizedAssign < 0 && !this.isSimpleAssignTarget(expr))
          { refDestructuringErrors.parenthesizedAssign = start; }
        if (refDestructuringErrors.parenthesizedBind < 0)
          { refDestructuringErrors.parenthesizedBind = start; }
      }
      return expr

    case types$1.bracketL:
      node = this.startNode();
      this.next();
      node.elements = this.parseExprList(types$1.bracketR, true, true, refDestructuringErrors);
      return this.finishNode(node, "ArrayExpression")

    case types$1.braceL:
      this.overrideContext(types.b_expr);
      return this.parseObj(false, refDestructuringErrors)

    case types$1._function:
      node = this.startNode();
      this.next();
      return this.parseFunction(node, 0)

    case types$1._class:
      return this.parseClass(this.startNode(), false)

    case types$1._new:
      return this.parseNew()

    case types$1.backQuote:
      return this.parseTemplate()

    case types$1._import:
      if (this.options.ecmaVersion >= 11) {
        return this.parseExprImport(forNew)
      } else {
        return this.unexpected()
      }

    default:
      return this.parseExprAtomDefault()
    }
  };

  pp$5.parseExprAtomDefault = function() {
    this.unexpected();
  };

  pp$5.parseExprImport = function(forNew) {
    var node = this.startNode();

    // Consume `import` as an identifier for `import.meta`.
    // Because `this.parseIdent(true)` doesn't check escape sequences, it needs the check of `this.containsEsc`.
    if (this.containsEsc) { this.raiseRecoverable(this.start, "Escape sequence in keyword import"); }
    this.next();

    if (this.type === types$1.parenL && !forNew) {
      return this.parseDynamicImport(node)
    } else if (this.type === types$1.dot) {
      var meta = this.startNodeAt(node.start, node.loc && node.loc.start);
      meta.name = "import";
      node.meta = this.finishNode(meta, "Identifier");
      return this.parseImportMeta(node)
    } else {
      this.unexpected();
    }
  };

  pp$5.parseDynamicImport = function(node) {
    this.next(); // skip `(`

    // Parse node.source.
    node.source = this.parseMaybeAssign();

    if (this.options.ecmaVersion >= 16) {
      if (!this.eat(types$1.parenR)) {
        this.expect(types$1.comma);
        if (!this.afterTrailingComma(types$1.parenR)) {
          node.options = this.parseMaybeAssign();
          if (!this.eat(types$1.parenR)) {
            this.expect(types$1.comma);
            if (!this.afterTrailingComma(types$1.parenR)) {
              this.unexpected();
            }
          }
        } else {
          node.options = null;
        }
      } else {
        node.options = null;
      }
    } else {
      // Verify ending.
      if (!this.eat(types$1.parenR)) {
        var errorPos = this.start;
        if (this.eat(types$1.comma) && this.eat(types$1.parenR)) {
          this.raiseRecoverable(errorPos, "Trailing comma is not allowed in import()");
        } else {
          this.unexpected(errorPos);
        }
      }
    }

    return this.finishNode(node, "ImportExpression")
  };

  pp$5.parseImportMeta = function(node) {
    this.next(); // skip `.`

    var containsEsc = this.containsEsc;
    node.property = this.parseIdent(true);

    if (node.property.name !== "meta")
      { this.raiseRecoverable(node.property.start, "The only valid meta property for import is 'import.meta'"); }
    if (containsEsc)
      { this.raiseRecoverable(node.start, "'import.meta' must not contain escaped characters"); }
    if (this.options.sourceType !== "module" && !this.options.allowImportExportEverywhere)
      { this.raiseRecoverable(node.start, "Cannot use 'import.meta' outside a module"); }

    return this.finishNode(node, "MetaProperty")
  };

  pp$5.parseLiteral = function(value) {
    var node = this.startNode();
    node.value = value;
    node.raw = this.input.slice(this.start, this.end);
    if (node.raw.charCodeAt(node.raw.length - 1) === 110)
      { node.bigint = node.value != null ? node.value.toString() : node.raw.slice(0, -1).replace(/_/g, ""); }
    this.next();
    return this.finishNode(node, "Literal")
  };

  pp$5.parseParenExpression = function() {
    this.expect(types$1.parenL);
    var val = this.parseExpression();
    this.expect(types$1.parenR);
    return val
  };

  pp$5.shouldParseArrow = function(exprList) {
    return !this.canInsertSemicolon()
  };

  pp$5.parseParenAndDistinguishExpression = function(canBeArrow, forInit) {
    var startPos = this.start, startLoc = this.startLoc, val, allowTrailingComma = this.options.ecmaVersion >= 8;
    if (this.options.ecmaVersion >= 6) {
      this.next();

      var innerStartPos = this.start, innerStartLoc = this.startLoc;
      var exprList = [], first = true, lastIsComma = false;
      var refDestructuringErrors = new DestructuringErrors, oldYieldPos = this.yieldPos, oldAwaitPos = this.awaitPos, spreadStart;
      this.yieldPos = 0;
      this.awaitPos = 0;
      // Do not save awaitIdentPos to allow checking awaits nested in parameters
      while (this.type !== types$1.parenR) {
        first ? first = false : this.expect(types$1.comma);
        if (allowTrailingComma && this.afterTrailingComma(types$1.parenR, true)) {
          lastIsComma = true;
          break
        } else if (this.type === types$1.ellipsis) {
          spreadStart = this.start;
          exprList.push(this.parseParenItem(this.parseRestBinding()));
          if (this.type === types$1.comma) {
            this.raiseRecoverable(
              this.start,
              "Comma is not permitted after the rest element"
            );
          }
          break
        } else {
          exprList.push(this.parseMaybeAssign(false, refDestructuringErrors, this.parseParenItem));
        }
      }
      var innerEndPos = this.lastTokEnd, innerEndLoc = this.lastTokEndLoc;
      this.expect(types$1.parenR);

      if (canBeArrow && this.shouldParseArrow(exprList) && this.eat(types$1.arrow)) {
        this.checkPatternErrors(refDestructuringErrors, false);
        this.checkYieldAwaitInDefaultParams();
        this.yieldPos = oldYieldPos;
        this.awaitPos = oldAwaitPos;
        return this.parseParenArrowList(startPos, startLoc, exprList, forInit)
      }

      if (!exprList.length || lastIsComma) { this.unexpected(this.lastTokStart); }
      if (spreadStart) { this.unexpected(spreadStart); }
      this.checkExpressionErrors(refDestructuringErrors, true);
      this.yieldPos = oldYieldPos || this.yieldPos;
      this.awaitPos = oldAwaitPos || this.awaitPos;

      if (exprList.length > 1) {
        val = this.startNodeAt(innerStartPos, innerStartLoc);
        val.expressions = exprList;
        this.finishNodeAt(val, "SequenceExpression", innerEndPos, innerEndLoc);
      } else {
        val = exprList[0];
      }
    } else {
      val = this.parseParenExpression();
    }

    if (this.options.preserveParens) {
      var par = this.startNodeAt(startPos, startLoc);
      par.expression = val;
      return this.finishNode(par, "ParenthesizedExpression")
    } else {
      return val
    }
  };

  pp$5.parseParenItem = function(item) {
    return item
  };

  pp$5.parseParenArrowList = function(startPos, startLoc, exprList, forInit) {
    return this.parseArrowExpression(this.startNodeAt(startPos, startLoc), exprList, false, forInit)
  };

  // New's precedence is slightly tricky. It must allow its argument to
  // be a `[]` or dot subscript expression, but not a call — at least,
  // not without wrapping it in parentheses. Thus, it uses the noCalls
  // argument to parseSubscripts to prevent it from consuming the
  // argument list.

  var empty = [];

  pp$5.parseNew = function() {
    if (this.containsEsc) { this.raiseRecoverable(this.start, "Escape sequence in keyword new"); }
    var node = this.startNode();
    this.next();
    if (this.options.ecmaVersion >= 6 && this.type === types$1.dot) {
      var meta = this.startNodeAt(node.start, node.loc && node.loc.start);
      meta.name = "new";
      node.meta = this.finishNode(meta, "Identifier");
      this.next();
      var containsEsc = this.containsEsc;
      node.property = this.parseIdent(true);
      if (node.property.name !== "target")
        { this.raiseRecoverable(node.property.start, "The only valid meta property for new is 'new.target'"); }
      if (containsEsc)
        { this.raiseRecoverable(node.start, "'new.target' must not contain escaped characters"); }
      if (!this.allowNewDotTarget)
        { this.raiseRecoverable(node.start, "'new.target' can only be used in functions and class static block"); }
      return this.finishNode(node, "MetaProperty")
    }
    var startPos = this.start, startLoc = this.startLoc;
    node.callee = this.parseSubscripts(this.parseExprAtom(null, false, true), startPos, startLoc, true, false);
    if (this.eat(types$1.parenL)) { node.arguments = this.parseExprList(types$1.parenR, this.options.ecmaVersion >= 8, false); }
    else { node.arguments = empty; }
    return this.finishNode(node, "NewExpression")
  };

  // Parse template expression.

  pp$5.parseTemplateElement = function(ref) {
    var isTagged = ref.isTagged;

    var elem = this.startNode();
    if (this.type === types$1.invalidTemplate) {
      if (!isTagged) {
        this.raiseRecoverable(this.start, "Bad escape sequence in untagged template literal");
      }
      elem.value = {
        raw: this.value.replace(/\r\n?/g, "\n"),
        cooked: null
      };
    } else {
      elem.value = {
        raw: this.input.slice(this.start, this.end).replace(/\r\n?/g, "\n"),
        cooked: this.value
      };
    }
    this.next();
    elem.tail = this.type === types$1.backQuote;
    return this.finishNode(elem, "TemplateElement")
  };

  pp$5.parseTemplate = function(ref) {
    if ( ref === void 0 ) ref = {};
    var isTagged = ref.isTagged; if ( isTagged === void 0 ) isTagged = false;

    var node = this.startNode();
    this.next();
    node.expressions = [];
    var curElt = this.parseTemplateElement({isTagged: isTagged});
    node.quasis = [curElt];
    while (!curElt.tail) {
      if (this.type === types$1.eof) { this.raise(this.pos, "Unterminated template literal"); }
      this.expect(types$1.dollarBraceL);
      node.expressions.push(this.parseExpression());
      this.expect(types$1.braceR);
      node.quasis.push(curElt = this.parseTemplateElement({isTagged: isTagged}));
    }
    this.next();
    return this.finishNode(node, "TemplateLiteral")
  };

  pp$5.isAsyncProp = function(prop) {
    return !prop.computed && prop.key.type === "Identifier" && prop.key.name === "async" &&
      (this.type === types$1.name || this.type === types$1.num || this.type === types$1.string || this.type === types$1.bracketL || this.type.keyword || (this.options.ecmaVersion >= 9 && this.type === types$1.star)) &&
      !lineBreak.test(this.input.slice(this.lastTokEnd, this.start))
  };

  // Parse an object literal or binding pattern.

  pp$5.parseObj = function(isPattern, refDestructuringErrors) {
    var node = this.startNode(), first = true, propHash = {};
    node.properties = [];
    this.next();
    while (!this.eat(types$1.braceR)) {
      if (!first) {
        this.expect(types$1.comma);
        if (this.options.ecmaVersion >= 5 && this.afterTrailingComma(types$1.braceR)) { break }
      } else { first = false; }

      var prop = this.parseProperty(isPattern, refDestructuringErrors);
      if (!isPattern) { this.checkPropClash(prop, propHash, refDestructuringErrors); }
      node.properties.push(prop);
    }
    return this.finishNode(node, isPattern ? "ObjectPattern" : "ObjectExpression")
  };

  pp$5.parseProperty = function(isPattern, refDestructuringErrors) {
    var prop = this.startNode(), isGenerator, isAsync, startPos, startLoc;
    if (this.options.ecmaVersion >= 9 && this.eat(types$1.ellipsis)) {
      if (isPattern) {
        prop.argument = this.parseIdent(false);
        if (this.type === types$1.comma) {
          this.raiseRecoverable(this.start, "Comma is not permitted after the rest element");
        }
        return this.finishNode(prop, "RestElement")
      }
      // Parse argument.
      prop.argument = this.parseMaybeAssign(false, refDestructuringErrors);
      // To disallow trailing comma via `this.toAssignable()`.
      if (this.type === types$1.comma && refDestructuringErrors && refDestructuringErrors.trailingComma < 0) {
        refDestructuringErrors.trailingComma = this.start;
      }
      // Finish
      return this.finishNode(prop, "SpreadElement")
    }
    if (this.options.ecmaVersion >= 6) {
      prop.method = false;
      prop.shorthand = false;
      if (isPattern || refDestructuringErrors) {
        startPos = this.start;
        startLoc = this.startLoc;
      }
      if (!isPattern)
        { isGenerator = this.eat(types$1.star); }
    }
    var containsEsc = this.containsEsc;
    this.parsePropertyName(prop);
    if (!isPattern && !containsEsc && this.options.ecmaVersion >= 8 && !isGenerator && this.isAsyncProp(prop)) {
      isAsync = true;
      isGenerator = this.options.ecmaVersion >= 9 && this.eat(types$1.star);
      this.parsePropertyName(prop);
    } else {
      isAsync = false;
    }
    this.parsePropertyValue(prop, isPattern, isGenerator, isAsync, startPos, startLoc, refDestructuringErrors, containsEsc);
    return this.finishNode(prop, "Property")
  };

  pp$5.parseGetterSetter = function(prop) {
    var kind = prop.key.name;
    this.parsePropertyName(prop);
    prop.value = this.parseMethod(false);
    prop.kind = kind;
    var paramCount = prop.kind === "get" ? 0 : 1;
    if (prop.value.params.length !== paramCount) {
      var start = prop.value.start;
      if (prop.kind === "get")
        { this.raiseRecoverable(start, "getter should have no params"); }
      else
        { this.raiseRecoverable(start, "setter should have exactly one param"); }
    } else {
      if (prop.kind === "set" && prop.value.params[0].type === "RestElement")
        { this.raiseRecoverable(prop.value.params[0].start, "Setter cannot use rest params"); }
    }
  };

  pp$5.parsePropertyValue = function(prop, isPattern, isGenerator, isAsync, startPos, startLoc, refDestructuringErrors, containsEsc) {
    if ((isGenerator || isAsync) && this.type === types$1.colon)
      { this.unexpected(); }

    if (this.eat(types$1.colon)) {
      prop.value = isPattern ? this.parseMaybeDefault(this.start, this.startLoc) : this.parseMaybeAssign(false, refDestructuringErrors);
      prop.kind = "init";
    } else if (this.options.ecmaVersion >= 6 && this.type === types$1.parenL) {
      if (isPattern) { this.unexpected(); }
      prop.method = true;
      prop.value = this.parseMethod(isGenerator, isAsync);
      prop.kind = "init";
    } else if (!isPattern && !containsEsc &&
               this.options.ecmaVersion >= 5 && !prop.computed && prop.key.type === "Identifier" &&
               (prop.key.name === "get" || prop.key.name === "set") &&
               (this.type !== types$1.comma && this.type !== types$1.braceR && this.type !== types$1.eq)) {
      if (isGenerator || isAsync) { this.unexpected(); }
      this.parseGetterSetter(prop);
    } else if (this.options.ecmaVersion >= 6 && !prop.computed && prop.key.type === "Identifier") {
      if (isGenerator || isAsync) { this.unexpected(); }
      this.checkUnreserved(prop.key);
      if (prop.key.name === "await" && !this.awaitIdentPos)
        { this.awaitIdentPos = startPos; }
      if (isPattern) {
        prop.value = this.parseMaybeDefault(startPos, startLoc, this.copyNode(prop.key));
      } else if (this.type === types$1.eq && refDestructuringErrors) {
        if (refDestructuringErrors.shorthandAssign < 0)
          { refDestructuringErrors.shorthandAssign = this.start; }
        prop.value = this.parseMaybeDefault(startPos, startLoc, this.copyNode(prop.key));
      } else {
        prop.value = this.copyNode(prop.key);
      }
      prop.kind = "init";
      prop.shorthand = true;
    } else { this.unexpected(); }
  };

  pp$5.parsePropertyName = function(prop) {
    if (this.options.ecmaVersion >= 6) {
      if (this.eat(types$1.bracketL)) {
        prop.computed = true;
        prop.key = this.parseMaybeAssign();
        this.expect(types$1.bracketR);
        return prop.key
      } else {
        prop.computed = false;
      }
    }
    return prop.key = this.type === types$1.num || this.type === types$1.string ? this.parseExprAtom() : this.parseIdent(this.options.allowReserved !== "never")
  };

  // Initialize empty function node.

  pp$5.initFunction = function(node) {
    node.id = null;
    if (this.options.ecmaVersion >= 6) { node.generator = node.expression = false; }
    if (this.options.ecmaVersion >= 8) { node.async = false; }
  };

  // Parse object or class method.

  pp$5.parseMethod = function(isGenerator, isAsync, allowDirectSuper) {
    var node = this.startNode(), oldYieldPos = this.yieldPos, oldAwaitPos = this.awaitPos, oldAwaitIdentPos = this.awaitIdentPos;

    this.initFunction(node);
    if (this.options.ecmaVersion >= 6)
      { node.generator = isGenerator; }
    if (this.options.ecmaVersion >= 8)
      { node.async = !!isAsync; }

    this.yieldPos = 0;
    this.awaitPos = 0;
    this.awaitIdentPos = 0;
    this.enterScope(functionFlags(isAsync, node.generator) | SCOPE_SUPER | (allowDirectSuper ? SCOPE_DIRECT_SUPER : 0));

    this.expect(types$1.parenL);
    node.params = this.parseBindingList(types$1.parenR, false, this.options.ecmaVersion >= 8);
    this.checkYieldAwaitInDefaultParams();
    this.parseFunctionBody(node, false, true, false);

    this.yieldPos = oldYieldPos;
    this.awaitPos = oldAwaitPos;
    this.awaitIdentPos = oldAwaitIdentPos;
    return this.finishNode(node, "FunctionExpression")
  };

  // Parse arrow function expression with given parameters.

  pp$5.parseArrowExpression = function(node, params, isAsync, forInit) {
    var oldYieldPos = this.yieldPos, oldAwaitPos = this.awaitPos, oldAwaitIdentPos = this.awaitIdentPos;

    this.enterScope(functionFlags(isAsync, false) | SCOPE_ARROW);
    this.initFunction(node);
    if (this.options.ecmaVersion >= 8) { node.async = !!isAsync; }

    this.yieldPos = 0;
    this.awaitPos = 0;
    this.awaitIdentPos = 0;

    node.params = this.toAssignableList(params, true);
    this.parseFunctionBody(node, true, false, forInit);

    this.yieldPos = oldYieldPos;
    this.awaitPos = oldAwaitPos;
    this.awaitIdentPos = oldAwaitIdentPos;
    return this.finishNode(node, "ArrowFunctionExpression")
  };

  // Parse function body and check parameters.

  pp$5.parseFunctionBody = function(node, isArrowFunction, isMethod, forInit) {
    var isExpression = isArrowFunction && this.type !== types$1.braceL;
    var oldStrict = this.strict, useStrict = false;

    if (isExpression) {
      node.body = this.parseMaybeAssign(forInit);
      node.expression = true;
      this.checkParams(node, false);
    } else {
      var nonSimple = this.options.ecmaVersion >= 7 && !this.isSimpleParamList(node.params);
      if (!oldStrict || nonSimple) {
        useStrict = this.strictDirective(this.end);
        // If this is a strict mode function, verify that argument names
        // are not repeated, and it does not try to bind the words `eval`
        // or `arguments`.
        if (useStrict && nonSimple)
          { this.raiseRecoverable(node.start, "Illegal 'use strict' directive in function with non-simple parameter list"); }
      }
      // Start a new scope with regard to labels and the `inFunction`
      // flag (restore them to their old value afterwards).
      var oldLabels = this.labels;
      this.labels = [];
      if (useStrict) { this.strict = true; }

      // Add the params to varDeclaredNames to ensure that an error is thrown
      // if a let/const declaration in the function clashes with one of the params.
      this.checkParams(node, !oldStrict && !useStrict && !isArrowFunction && !isMethod && this.isSimpleParamList(node.params));
      // Ensure the function name isn't a forbidden identifier in strict mode, e.g. 'eval'
      if (this.strict && node.id) { this.checkLValSimple(node.id, BIND_OUTSIDE); }
      node.body = this.parseBlock(false, undefined, useStrict && !oldStrict);
      node.expression = false;
      this.adaptDirectivePrologue(node.body.body);
      this.labels = oldLabels;
    }
    this.exitScope();
  };

  pp$5.isSimpleParamList = function(params) {
    for (var i = 0, list = params; i < list.length; i += 1)
      {
      var param = list[i];

      if (param.type !== "Identifier") { return false
    } }
    return true
  };

  // Checks function params for various disallowed patterns such as using "eval"
  // or "arguments" and duplicate parameters.

  pp$5.checkParams = function(node, allowDuplicates) {
    var nameHash = Object.create(null);
    for (var i = 0, list = node.params; i < list.length; i += 1)
      {
      var param = list[i];

      this.checkLValInnerPattern(param, BIND_VAR, allowDuplicates ? null : nameHash);
    }
  };

  // Parses a comma-separated list of expressions, and returns them as
  // an array. `close` is the token type that ends the list, and
  // `allowEmpty` can be turned on to allow subsequent commas with
  // nothing in between them to be parsed as `null` (which is needed
  // for array literals).

  pp$5.parseExprList = function(close, allowTrailingComma, allowEmpty, refDestructuringErrors) {
    var elts = [], first = true;
    while (!this.eat(close)) {
      if (!first) {
        this.expect(types$1.comma);
        if (allowTrailingComma && this.afterTrailingComma(close)) { break }
      } else { first = false; }

      var elt = (void 0);
      if (allowEmpty && this.type === types$1.comma)
        { elt = null; }
      else if (this.type === types$1.ellipsis) {
        elt = this.parseSpread(refDestructuringErrors);
        if (refDestructuringErrors && this.type === types$1.comma && refDestructuringErrors.trailingComma < 0)
          { refDestructuringErrors.trailingComma = this.start; }
      } else {
        elt = this.parseMaybeAssign(false, refDestructuringErrors);
      }
      elts.push(elt);
    }
    return elts
  };

  pp$5.checkUnreserved = function(ref) {
    var start = ref.start;
    var end = ref.end;
    var name = ref.name;

    if (this.inGenerator && name === "yield")
      { this.raiseRecoverable(start, "Cannot use 'yield' as identifier inside a generator"); }
    if (this.inAsync && name === "await")
      { this.raiseRecoverable(start, "Cannot use 'await' as identifier inside an async function"); }
    if (!(this.currentThisScope().flags & SCOPE_VAR) && name === "arguments")
      { this.raiseRecoverable(start, "Cannot use 'arguments' in class field initializer"); }
    if (this.inClassStaticBlock && (name === "arguments" || name === "await"))
      { this.raise(start, ("Cannot use " + name + " in class static initialization block")); }
    if (this.keywords.test(name))
      { this.raise(start, ("Unexpected keyword '" + name + "'")); }
    if (this.options.ecmaVersion < 6 &&
      this.input.slice(start, end).indexOf("\\") !== -1) { return }
    var re = this.strict ? this.reservedWordsStrict : this.reservedWords;
    if (re.test(name)) {
      if (!this.inAsync && name === "await")
        { this.raiseRecoverable(start, "Cannot use keyword 'await' outside an async function"); }
      this.raiseRecoverable(start, ("The keyword '" + name + "' is reserved"));
    }
  };

  // Parse the next token as an identifier. If `liberal` is true (used
  // when parsing properties), it will also convert keywords into
  // identifiers.

  pp$5.parseIdent = function(liberal) {
    var node = this.parseIdentNode();
    this.next(!!liberal);
    this.finishNode(node, "Identifier");
    if (!liberal) {
      this.checkUnreserved(node);
      if (node.name === "await" && !this.awaitIdentPos)
        { this.awaitIdentPos = node.start; }
    }
    return node
  };

  pp$5.parseIdentNode = function() {
    var node = this.startNode();
    if (this.type === types$1.name) {
      node.name = this.value;
    } else if (this.type.keyword) {
      node.name = this.type.keyword;

      // To fix https://github.com/acornjs/acorn/issues/575
      // `class` and `function` keywords push new context into this.context.
      // But there is no chance to pop the context if the keyword is consumed as an identifier such as a property name.
      // If the previous token is a dot, this does not apply because the context-managing code already ignored the keyword
      if ((node.name === "class" || node.name === "function") &&
        (this.lastTokEnd !== this.lastTokStart + 1 || this.input.charCodeAt(this.lastTokStart) !== 46)) {
        this.context.pop();
      }
      this.type = types$1.name;
    } else {
      this.unexpected();
    }
    return node
  };

  pp$5.parsePrivateIdent = function() {
    var node = this.startNode();
    if (this.type === types$1.privateId) {
      node.name = this.value;
    } else {
      this.unexpected();
    }
    this.next();
    this.finishNode(node, "PrivateIdentifier");

    // For validating existence
    if (this.options.checkPrivateFields) {
      if (this.privateNameStack.length === 0) {
        this.raise(node.start, ("Private field '#" + (node.name) + "' must be declared in an enclosing class"));
      } else {
        this.privateNameStack[this.privateNameStack.length - 1].used.push(node);
      }
    }

    return node
  };

  // Parses yield expression inside generator.

  pp$5.parseYield = function(forInit) {
    if (!this.yieldPos) { this.yieldPos = this.start; }

    var node = this.startNode();
    this.next();
    if (this.type === types$1.semi || this.canInsertSemicolon() || (this.type !== types$1.star && !this.type.startsExpr)) {
      node.delegate = false;
      node.argument = null;
    } else {
      node.delegate = this.eat(types$1.star);
      node.argument = this.parseMaybeAssign(forInit);
    }
    return this.finishNode(node, "YieldExpression")
  };

  pp$5.parseAwait = function(forInit) {
    if (!this.awaitPos) { this.awaitPos = this.start; }

    var node = this.startNode();
    this.next();
    node.argument = this.parseMaybeUnary(null, true, false, forInit);
    return this.finishNode(node, "AwaitExpression")
  };

  var pp$4 = Parser.prototype;

  // This function is used to raise exceptions on parse errors. It
  // takes an offset integer (into the current `input`) to indicate
  // the location of the error, attaches the position to the end
  // of the error message, and then raises a `SyntaxError` with that
  // message.

  pp$4.raise = function(pos, message) {
    var loc = getLineInfo(this.input, pos);
    message += " (" + loc.line + ":" + loc.column + ")";
    if (this.sourceFile) {
      message += " in " + this.sourceFile;
    }
    var err = new SyntaxError(message);
    err.pos = pos; err.loc = loc; err.raisedAt = this.pos;
    throw err
  };

  pp$4.raiseRecoverable = pp$4.raise;

  pp$4.curPosition = function() {
    if (this.options.locations) {
      return new Position(this.curLine, this.pos - this.lineStart)
    }
  };

  var pp$3 = Parser.prototype;

  var Scope = function Scope(flags) {
    this.flags = flags;
    // A list of var-declared names in the current lexical scope
    this.var = [];
    // A list of lexically-declared names in the current lexical scope
    this.lexical = [];
    // A list of lexically-declared FunctionDeclaration names in the current lexical scope
    this.functions = [];
  };

  // The functions in this module keep track of declared variables in the current scope in order to detect duplicate variable names.

  pp$3.enterScope = function(flags) {
    this.scopeStack.push(new Scope(flags));
  };

  pp$3.exitScope = function() {
    this.scopeStack.pop();
  };

  // The spec says:
  // > At the top level of a function, or script, function declarations are
  // > treated like var declarations rather than like lexical declarations.
  pp$3.treatFunctionsAsVarInScope = function(scope) {
    return (scope.flags & SCOPE_FUNCTION) || !this.inModule && (scope.flags & SCOPE_TOP)
  };

  pp$3.declareName = function(name, bindingType, pos) {
    var redeclared = false;
    if (bindingType === BIND_LEXICAL) {
      var scope = this.currentScope();
      redeclared = scope.lexical.indexOf(name) > -1 || scope.functions.indexOf(name) > -1 || scope.var.indexOf(name) > -1;
      scope.lexical.push(name);
      if (this.inModule && (scope.flags & SCOPE_TOP))
        { delete this.undefinedExports[name]; }
    } else if (bindingType === BIND_SIMPLE_CATCH) {
      var scope$1 = this.currentScope();
      scope$1.lexical.push(name);
    } else if (bindingType === BIND_FUNCTION) {
      var scope$2 = this.currentScope();
      if (this.treatFunctionsAsVar)
        { redeclared = scope$2.lexical.indexOf(name) > -1; }
      else
        { redeclared = scope$2.lexical.indexOf(name) > -1 || scope$2.var.indexOf(name) > -1; }
      scope$2.functions.push(name);
    } else {
      for (var i = this.scopeStack.length - 1; i >= 0; --i) {
        var scope$3 = this.scopeStack[i];
        if (scope$3.lexical.indexOf(name) > -1 && !((scope$3.flags & SCOPE_SIMPLE_CATCH) && scope$3.lexical[0] === name) ||
            !this.treatFunctionsAsVarInScope(scope$3) && scope$3.functions.indexOf(name) > -1) {
          redeclared = true;
          break
        }
        scope$3.var.push(name);
        if (this.inModule && (scope$3.flags & SCOPE_TOP))
          { delete this.undefinedExports[name]; }
        if (scope$3.flags & SCOPE_VAR) { break }
      }
    }
    if (redeclared) { this.raiseRecoverable(pos, ("Identifier '" + name + "' has already been declared")); }
  };

  pp$3.checkLocalExport = function(id) {
    // scope.functions must be empty as Module code is always strict.
    if (this.scopeStack[0].lexical.indexOf(id.name) === -1 &&
        this.scopeStack[0].var.indexOf(id.name) === -1) {
      this.undefinedExports[id.name] = id;
    }
  };

  pp$3.currentScope = function() {
    return this.scopeStack[this.scopeStack.length - 1]
  };

  pp$3.currentVarScope = function() {
    for (var i = this.scopeStack.length - 1;; i--) {
      var scope = this.scopeStack[i];
      if (scope.flags & (SCOPE_VAR | SCOPE_CLASS_FIELD_INIT | SCOPE_CLASS_STATIC_BLOCK)) { return scope }
    }
  };

  // Could be useful for `this`, `new.target`, `super()`, `super.property`, and `super[property]`.
  pp$3.currentThisScope = function() {
    for (var i = this.scopeStack.length - 1;; i--) {
      var scope = this.scopeStack[i];
      if (scope.flags & (SCOPE_VAR | SCOPE_CLASS_FIELD_INIT | SCOPE_CLASS_STATIC_BLOCK) &&
          !(scope.flags & SCOPE_ARROW)) { return scope }
    }
  };

  var Node = function Node(parser, pos, loc) {
    this.type = "";
    this.start = pos;
    this.end = 0;
    if (parser.options.locations)
      { this.loc = new SourceLocation(parser, loc); }
    if (parser.options.directSourceFile)
      { this.sourceFile = parser.options.directSourceFile; }
    if (parser.options.ranges)
      { this.range = [pos, 0]; }
  };

  // Start an AST node, attaching a start offset.

  var pp$2 = Parser.prototype;

  pp$2.startNode = function() {
    return new Node(this, this.start, this.startLoc)
  };

  pp$2.startNodeAt = function(pos, loc) {
    return new Node(this, pos, loc)
  };

  // Finish an AST node, adding `type` and `end` properties.

  function finishNodeAt(node, type, pos, loc) {
    node.type = type;
    node.end = pos;
    if (this.options.locations)
      { node.loc.end = loc; }
    if (this.options.ranges)
      { node.range[1] = pos; }
    return node
  }

  pp$2.finishNode = function(node, type) {
    return finishNodeAt.call(this, node, type, this.lastTokEnd, this.lastTokEndLoc)
  };

  // Finish node at given position

  pp$2.finishNodeAt = function(node, type, pos, loc) {
    return finishNodeAt.call(this, node, type, pos, loc)
  };

  pp$2.copyNode = function(node) {
    var newNode = new Node(this, node.start, this.startLoc);
    for (var prop in node) { newNode[prop] = node[prop]; }
    return newNode
  };

  // This file was generated by "bin/generate-unicode-script-values.js". Do not modify manually!
  var scriptValuesAddedInUnicode = "Gara Garay Gukh Gurung_Khema Hrkt Katakana_Or_Hiragana Kawi Kirat_Rai Krai Nag_Mundari Nagm Ol_Onal Onao Sunu Sunuwar Todhri Todr Tulu_Tigalari Tutg Unknown Zzzz";

  // This file contains Unicode properties extracted from the ECMAScript specification.
  // The lists are extracted like so:
  // $$('#table-binary-unicode-properties > figure > table > tbody > tr > td:nth-child(1) code').map(el => el.innerText)

  // #table-binary-unicode-properties
  var ecma9BinaryProperties = "ASCII ASCII_Hex_Digit AHex Alphabetic Alpha Any Assigned Bidi_Control Bidi_C Bidi_Mirrored Bidi_M Case_Ignorable CI Cased Changes_When_Casefolded CWCF Changes_When_Casemapped CWCM Changes_When_Lowercased CWL Changes_When_NFKC_Casefolded CWKCF Changes_When_Titlecased CWT Changes_When_Uppercased CWU Dash Default_Ignorable_Code_Point DI Deprecated Dep Diacritic Dia Emoji Emoji_Component Emoji_Modifier Emoji_Modifier_Base Emoji_Presentation Extender Ext Grapheme_Base Gr_Base Grapheme_Extend Gr_Ext Hex_Digit Hex IDS_Binary_Operator IDSB IDS_Trinary_Operator IDST ID_Continue IDC ID_Start IDS Ideographic Ideo Join_Control Join_C Logical_Order_Exception LOE Lowercase Lower Math Noncharacter_Code_Point NChar Pattern_Syntax Pat_Syn Pattern_White_Space Pat_WS Quotation_Mark QMark Radical Regional_Indicator RI Sentence_Terminal STerm Soft_Dotted SD Terminal_Punctuation Term Unified_Ideograph UIdeo Uppercase Upper Variation_Selector VS White_Space space XID_Continue XIDC XID_Start XIDS";
  var ecma10BinaryProperties = ecma9BinaryProperties + " Extended_Pictographic";
  var ecma11BinaryProperties = ecma10BinaryProperties;
  var ecma12BinaryProperties = ecma11BinaryProperties + " EBase EComp EMod EPres ExtPict";
  var ecma13BinaryProperties = ecma12BinaryProperties;
  var ecma14BinaryProperties = ecma13BinaryProperties;

  var unicodeBinaryProperties = {
    9: ecma9BinaryProperties,
    10: ecma10BinaryProperties,
    11: ecma11BinaryProperties,
    12: ecma12BinaryProperties,
    13: ecma13BinaryProperties,
    14: ecma14BinaryProperties
  };

  // #table-binary-unicode-properties-of-strings
  var ecma14BinaryPropertiesOfStrings = "Basic_Emoji Emoji_Keycap_Sequence RGI_Emoji_Modifier_Sequence RGI_Emoji_Flag_Sequence RGI_Emoji_Tag_Sequence RGI_Emoji_ZWJ_Sequence RGI_Emoji";

  var unicodeBinaryPropertiesOfStrings = {
    9: "",
    10: "",
    11: "",
    12: "",
    13: "",
    14: ecma14BinaryPropertiesOfStrings
  };

  // #table-unicode-general-category-values
  var unicodeGeneralCategoryValues = "Cased_Letter LC Close_Punctuation Pe Connector_Punctuation Pc Control Cc cntrl Currency_Symbol Sc Dash_Punctuation Pd Decimal_Number Nd digit Enclosing_Mark Me Final_Punctuation Pf Format Cf Initial_Punctuation Pi Letter L Letter_Number Nl Line_Separator Zl Lowercase_Letter Ll Mark M Combining_Mark Math_Symbol Sm Modifier_Letter Lm Modifier_Symbol Sk Nonspacing_Mark Mn Number N Open_Punctuation Ps Other C Other_Letter Lo Other_Number No Other_Punctuation Po Other_Symbol So Paragraph_Separator Zp Private_Use Co Punctuation P punct Separator Z Space_Separator Zs Spacing_Mark Mc Surrogate Cs Symbol S Titlecase_Letter Lt Unassigned Cn Uppercase_Letter Lu";

  // #table-unicode-script-values
  var ecma9ScriptValues = "Adlam Adlm Ahom Anatolian_Hieroglyphs Hluw Arabic Arab Armenian Armn Avestan Avst Balinese Bali Bamum Bamu Bassa_Vah Bass Batak Batk Bengali Beng Bhaiksuki Bhks Bopomofo Bopo Brahmi Brah Braille Brai Buginese Bugi Buhid Buhd Canadian_Aboriginal Cans Carian Cari Caucasian_Albanian Aghb Chakma Cakm Cham Cham Cherokee Cher Common Zyyy Coptic Copt Qaac Cuneiform Xsux Cypriot Cprt Cyrillic Cyrl Deseret Dsrt Devanagari Deva Duployan Dupl Egyptian_Hieroglyphs Egyp Elbasan Elba Ethiopic Ethi Georgian Geor Glagolitic Glag Gothic Goth Grantha Gran Greek Grek Gujarati Gujr Gurmukhi Guru Han Hani Hangul Hang Hanunoo Hano Hatran Hatr Hebrew Hebr Hiragana Hira Imperial_Aramaic Armi Inherited Zinh Qaai Inscriptional_Pahlavi Phli Inscriptional_Parthian Prti Javanese Java Kaithi Kthi Kannada Knda Katakana Kana Kayah_Li Kali Kharoshthi Khar Khmer Khmr Khojki Khoj Khudawadi Sind Lao Laoo Latin Latn Lepcha Lepc Limbu Limb Linear_A Lina Linear_B Linb Lisu Lisu Lycian Lyci Lydian Lydi Mahajani Mahj Malayalam Mlym Mandaic Mand Manichaean Mani Marchen Marc Masaram_Gondi Gonm Meetei_Mayek Mtei Mende_Kikakui Mend Meroitic_Cursive Merc Meroitic_Hieroglyphs Mero Miao Plrd Modi Mongolian Mong Mro Mroo Multani Mult Myanmar Mymr Nabataean Nbat New_Tai_Lue Talu Newa Newa Nko Nkoo Nushu Nshu Ogham Ogam Ol_Chiki Olck Old_Hungarian Hung Old_Italic Ital Old_North_Arabian Narb Old_Permic Perm Old_Persian Xpeo Old_South_Arabian Sarb Old_Turkic Orkh Oriya Orya Osage Osge Osmanya Osma Pahawh_Hmong Hmng Palmyrene Palm Pau_Cin_Hau Pauc Phags_Pa Phag Phoenician Phnx Psalter_Pahlavi Phlp Rejang Rjng Runic Runr Samaritan Samr Saurashtra Saur Sharada Shrd Shavian Shaw Siddham Sidd SignWriting Sgnw Sinhala Sinh Sora_Sompeng Sora Soyombo Soyo Sundanese Sund Syloti_Nagri Sylo Syriac Syrc Tagalog Tglg Tagbanwa Tagb Tai_Le Tale Tai_Tham Lana Tai_Viet Tavt Takri Takr Tamil Taml Tangut Tang Telugu Telu Thaana Thaa Thai Thai Tibetan Tibt Tifinagh Tfng Tirhuta Tirh Ugaritic Ugar Vai Vaii Warang_Citi Wara Yi Yiii Zanabazar_Square Zanb";
  var ecma10ScriptValues = ecma9ScriptValues + " Dogra Dogr Gunjala_Gondi Gong Hanifi_Rohingya Rohg Makasar Maka Medefaidrin Medf Old_Sogdian Sogo Sogdian Sogd";
  var ecma11ScriptValues = ecma10ScriptValues + " Elymaic Elym Nandinagari Nand Nyiakeng_Puachue_Hmong Hmnp Wancho Wcho";
  var ecma12ScriptValues = ecma11ScriptValues + " Chorasmian Chrs Diak Dives_Akuru Khitan_Small_Script Kits Yezi Yezidi";
  var ecma13ScriptValues = ecma12ScriptValues + " Cypro_Minoan Cpmn Old_Uyghur Ougr Tangsa Tnsa Toto Vithkuqi Vith";
  var ecma14ScriptValues = ecma13ScriptValues + " " + scriptValuesAddedInUnicode;

  var unicodeScriptValues = {
    9: ecma9ScriptValues,
    10: ecma10ScriptValues,
    11: ecma11ScriptValues,
    12: ecma12ScriptValues,
    13: ecma13ScriptValues,
    14: ecma14ScriptValues
  };

  var data = {};
  function buildUnicodeData(ecmaVersion) {
    var d = data[ecmaVersion] = {
      binary: wordsRegexp(unicodeBinaryProperties[ecmaVersion] + " " + unicodeGeneralCategoryValues),
      binaryOfStrings: wordsRegexp(unicodeBinaryPropertiesOfStrings[ecmaVersion]),
      nonBinary: {
        General_Category: wordsRegexp(unicodeGeneralCategoryValues),
        Script: wordsRegexp(unicodeScriptValues[ecmaVersion])
      }
    };
    d.nonBinary.Script_Extensions = d.nonBinary.Script;

    d.nonBinary.gc = d.nonBinary.General_Category;
    d.nonBinary.sc = d.nonBinary.Script;
    d.nonBinary.scx = d.nonBinary.Script_Extensions;
  }

  for (var i = 0, list = [9, 10, 11, 12, 13, 14]; i < list.length; i += 1) {
    var ecmaVersion = list[i];

    buildUnicodeData(ecmaVersion);
  }

  var pp$1 = Parser.prototype;

  // Track disjunction structure to determine whether a duplicate
  // capture group name is allowed because it is in a separate branch.
  var BranchID = function BranchID(parent, base) {
    // Parent disjunction branch
    this.parent = parent;
    // Identifies this set of sibling branches
    this.base = base || this;
  };

  BranchID.prototype.separatedFrom = function separatedFrom (alt) {
    // A branch is separate from another branch if they or any of
    // their parents are siblings in a given disjunction
    for (var self = this; self; self = self.parent) {
      for (var other = alt; other; other = other.parent) {
        if (self.base === other.base && self !== other) { return true }
      }
    }
    return false
  };

  BranchID.prototype.sibling = function sibling () {
    return new BranchID(this.parent, this.base)
  };

  var RegExpValidationState = function RegExpValidationState(parser) {
    this.parser = parser;
    this.validFlags = "gim" + (parser.options.ecmaVersion >= 6 ? "uy" : "") + (parser.options.ecmaVersion >= 9 ? "s" : "") + (parser.options.ecmaVersion >= 13 ? "d" : "") + (parser.options.ecmaVersion >= 15 ? "v" : "");
    this.unicodeProperties = data[parser.options.ecmaVersion >= 14 ? 14 : parser.options.ecmaVersion];
    this.source = "";
    this.flags = "";
    this.start = 0;
    this.switchU = false;
    this.switchV = false;
    this.switchN = false;
    this.pos = 0;
    this.lastIntValue = 0;
    this.lastStringValue = "";
    this.lastAssertionIsQuantifiable = false;
    this.numCapturingParens = 0;
    this.maxBackReference = 0;
    this.groupNames = Object.create(null);
    this.backReferenceNames = [];
    this.branchID = null;
  };

  RegExpValidationState.prototype.reset = function reset (start, pattern, flags) {
    var unicodeSets = flags.indexOf("v") !== -1;
    var unicode = flags.indexOf("u") !== -1;
    this.start = start | 0;
    this.source = pattern + "";
    this.flags = flags;
    if (unicodeSets && this.parser.options.ecmaVersion >= 15) {
      this.switchU = true;
      this.switchV = true;
      this.switchN = true;
    } else {
      this.switchU = unicode && this.parser.options.ecmaVersion >= 6;
      this.switchV = false;
      this.switchN = unicode && this.parser.options.ecmaVersion >= 9;
    }
  };

  RegExpValidationState.prototype.raise = function raise (message) {
    this.parser.raiseRecoverable(this.start, ("Invalid regular expression: /" + (this.source) + "/: " + message));
  };

  // If u flag is given, this returns the code point at the index (it combines a surrogate pair).
  // Otherwise, this returns the code unit of the index (can be a part of a surrogate pair).
  RegExpValidationState.prototype.at = function at (i, forceU) {
      if ( forceU === void 0 ) forceU = false;

    var s = this.source;
    var l = s.length;
    if (i >= l) {
      return -1
    }
    var c = s.charCodeAt(i);
    if (!(forceU || this.switchU) || c <= 0xD7FF || c >= 0xE000 || i + 1 >= l) {
      return c
    }
    var next = s.charCodeAt(i + 1);
    return next >= 0xDC00 && next <= 0xDFFF ? (c << 10) + next - 0x35FDC00 : c
  };

  RegExpValidationState.prototype.nextIndex = function nextIndex (i, forceU) {
      if ( forceU === void 0 ) forceU = false;

    var s = this.source;
    var l = s.length;
    if (i >= l) {
      return l
    }
    var c = s.charCodeAt(i), next;
    if (!(forceU || this.switchU) || c <= 0xD7FF || c >= 0xE000 || i + 1 >= l ||
        (next = s.charCodeAt(i + 1)) < 0xDC00 || next > 0xDFFF) {
      return i + 1
    }
    return i + 2
  };

  RegExpValidationState.prototype.current = function current (forceU) {
      if ( forceU === void 0 ) forceU = false;

    return this.at(this.pos, forceU)
  };

  RegExpValidationState.prototype.lookahead = function lookahead (forceU) {
      if ( forceU === void 0 ) forceU = false;

    return this.at(this.nextIndex(this.pos, forceU), forceU)
  };

  RegExpValidationState.prototype.advance = function advance (forceU) {
      if ( forceU === void 0 ) forceU = false;

    this.pos = this.nextIndex(this.pos, forceU);
  };

  RegExpValidationState.prototype.eat = function eat (ch, forceU) {
      if ( forceU === void 0 ) forceU = false;

    if (this.current(forceU) === ch) {
      this.advance(forceU);
      return true
    }
    return false
  };

  RegExpValidationState.prototype.eatChars = function eatChars (chs, forceU) {
      if ( forceU === void 0 ) forceU = false;

    var pos = this.pos;
    for (var i = 0, list = chs; i < list.length; i += 1) {
      var ch = list[i];

        var current = this.at(pos, forceU);
      if (current === -1 || current !== ch) {
        return false
      }
      pos = this.nextIndex(pos, forceU);
    }
    this.pos = pos;
    return true
  };

  /**
   * Validate the flags part of a given RegExpLiteral.
   *
   * @param {RegExpValidationState} state The state to validate RegExp.
   * @returns {void}
   */
  pp$1.validateRegExpFlags = function(state) {
    var validFlags = state.validFlags;
    var flags = state.flags;

    var u = false;
    var v = false;

    for (var i = 0; i < flags.length; i++) {
      var flag = flags.charAt(i);
      if (validFlags.indexOf(flag) === -1) {
        this.raise(state.start, "Invalid regular expression flag");
      }
      if (flags.indexOf(flag, i + 1) > -1) {
        this.raise(state.start, "Duplicate regular expression flag");
      }
      if (flag === "u") { u = true; }
      if (flag === "v") { v = true; }
    }
    if (this.options.ecmaVersion >= 15 && u && v) {
      this.raise(state.start, "Invalid regular expression flag");
    }
  };

  function hasProp(obj) {
    for (var _ in obj) { return true }
    return false
  }

  /**
   * Validate the pattern part of a given RegExpLiteral.
   *
   * @param {RegExpValidationState} state The state to validate RegExp.
   * @returns {void}
   */
  pp$1.validateRegExpPattern = function(state) {
    this.regexp_pattern(state);

    // The goal symbol for the parse is |Pattern[~U, ~N]|. If the result of
    // parsing contains a |GroupName|, reparse with the goal symbol
    // |Pattern[~U, +N]| and use this result instead. Throw a *SyntaxError*
    // exception if _P_ did not conform to the grammar, if any elements of _P_
    // were not matched by the parse, or if any Early Error conditions exist.
    if (!state.switchN && this.options.ecmaVersion >= 9 && hasProp(state.groupNames)) {
      state.switchN = true;
      this.regexp_pattern(state);
    }
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-Pattern
  pp$1.regexp_pattern = function(state) {
    state.pos = 0;
    state.lastIntValue = 0;
    state.lastStringValue = "";
    state.lastAssertionIsQuantifiable = false;
    state.numCapturingParens = 0;
    state.maxBackReference = 0;
    state.groupNames = Object.create(null);
    state.backReferenceNames.length = 0;
    state.branchID = null;

    this.regexp_disjunction(state);

    if (state.pos !== state.source.length) {
      // Make the same messages as V8.
      if (state.eat(0x29 /* ) */)) {
        state.raise("Unmatched ')'");
      }
      if (state.eat(0x5D /* ] */) || state.eat(0x7D /* } */)) {
        state.raise("Lone quantifier brackets");
      }
    }
    if (state.maxBackReference > state.numCapturingParens) {
      state.raise("Invalid escape");
    }
    for (var i = 0, list = state.backReferenceNames; i < list.length; i += 1) {
      var name = list[i];

      if (!state.groupNames[name]) {
        state.raise("Invalid named capture referenced");
      }
    }
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-Disjunction
  pp$1.regexp_disjunction = function(state) {
    var trackDisjunction = this.options.ecmaVersion >= 16;
    if (trackDisjunction) { state.branchID = new BranchID(state.branchID, null); }
    this.regexp_alternative(state);
    while (state.eat(0x7C /* | */)) {
      if (trackDisjunction) { state.branchID = state.branchID.sibling(); }
      this.regexp_alternative(state);
    }
    if (trackDisjunction) { state.branchID = state.branchID.parent; }

    // Make the same message as V8.
    if (this.regexp_eatQuantifier(state, true)) {
      state.raise("Nothing to repeat");
    }
    if (state.eat(0x7B /* { */)) {
      state.raise("Lone quantifier brackets");
    }
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-Alternative
  pp$1.regexp_alternative = function(state) {
    while (state.pos < state.source.length && this.regexp_eatTerm(state)) {}
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-annexB-Term
  pp$1.regexp_eatTerm = function(state) {
    if (this.regexp_eatAssertion(state)) {
      // Handle `QuantifiableAssertion Quantifier` alternative.
      // `state.lastAssertionIsQuantifiable` is true if the last eaten Assertion
      // is a QuantifiableAssertion.
      if (state.lastAssertionIsQuantifiable && this.regexp_eatQuantifier(state)) {
        // Make the same message as V8.
        if (state.switchU) {
          state.raise("Invalid quantifier");
        }
      }
      return true
    }

    if (state.switchU ? this.regexp_eatAtom(state) : this.regexp_eatExtendedAtom(state)) {
      this.regexp_eatQuantifier(state);
      return true
    }

    return false
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-annexB-Assertion
  pp$1.regexp_eatAssertion = function(state) {
    var start = state.pos;
    state.lastAssertionIsQuantifiable = false;

    // ^, $
    if (state.eat(0x5E /* ^ */) || state.eat(0x24 /* $ */)) {
      return true
    }

    // \b \B
    if (state.eat(0x5C /* \ */)) {
      if (state.eat(0x42 /* B */) || state.eat(0x62 /* b */)) {
        return true
      }
      state.pos = start;
    }

    // Lookahead / Lookbehind
    if (state.eat(0x28 /* ( */) && state.eat(0x3F /* ? */)) {
      var lookbehind = false;
      if (this.options.ecmaVersion >= 9) {
        lookbehind = state.eat(0x3C /* < */);
      }
      if (state.eat(0x3D /* = */) || state.eat(0x21 /* ! */)) {
        this.regexp_disjunction(state);
        if (!state.eat(0x29 /* ) */)) {
          state.raise("Unterminated group");
        }
        state.lastAssertionIsQuantifiable = !lookbehind;
        return true
      }
    }

    state.pos = start;
    return false
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-Quantifier
  pp$1.regexp_eatQuantifier = function(state, noError) {
    if ( noError === void 0 ) noError = false;

    if (this.regexp_eatQuantifierPrefix(state, noError)) {
      state.eat(0x3F /* ? */);
      return true
    }
    return false
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-QuantifierPrefix
  pp$1.regexp_eatQuantifierPrefix = function(state, noError) {
    return (
      state.eat(0x2A /* * */) ||
      state.eat(0x2B /* + */) ||
      state.eat(0x3F /* ? */) ||
      this.regexp_eatBracedQuantifier(state, noError)
    )
  };
  pp$1.regexp_eatBracedQuantifier = function(state, noError) {
    var start = state.pos;
    if (state.eat(0x7B /* { */)) {
      var min = 0, max = -1;
      if (this.regexp_eatDecimalDigits(state)) {
        min = state.lastIntValue;
        if (state.eat(0x2C /* , */) && this.regexp_eatDecimalDigits(state)) {
          max = state.lastIntValue;
        }
        if (state.eat(0x7D /* } */)) {
          // SyntaxError in https://www.ecma-international.org/ecma-262/8.0/#sec-term
          if (max !== -1 && max < min && !noError) {
            state.raise("numbers out of order in {} quantifier");
          }
          return true
        }
      }
      if (state.switchU && !noError) {
        state.raise("Incomplete quantifier");
      }
      state.pos = start;
    }
    return false
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-Atom
  pp$1.regexp_eatAtom = function(state) {
    return (
      this.regexp_eatPatternCharacters(state) ||
      state.eat(0x2E /* . */) ||
      this.regexp_eatReverseSolidusAtomEscape(state) ||
      this.regexp_eatCharacterClass(state) ||
      this.regexp_eatUncapturingGroup(state) ||
      this.regexp_eatCapturingGroup(state)
    )
  };
  pp$1.regexp_eatReverseSolidusAtomEscape = function(state) {
    var start = state.pos;
    if (state.eat(0x5C /* \ */)) {
      if (this.regexp_eatAtomEscape(state)) {
        return true
      }
      state.pos = start;
    }
    return false
  };
  pp$1.regexp_eatUncapturingGroup = function(state) {
    var start = state.pos;
    if (state.eat(0x28 /* ( */)) {
      if (state.eat(0x3F /* ? */)) {
        if (this.options.ecmaVersion >= 16) {
          var addModifiers = this.regexp_eatModifiers(state);
          var hasHyphen = state.eat(0x2D /* - */);
          if (addModifiers || hasHyphen) {
            for (var i = 0; i < addModifiers.length; i++) {
              var modifier = addModifiers.charAt(i);
              if (addModifiers.indexOf(modifier, i + 1) > -1) {
                state.raise("Duplicate regular expression modifiers");
              }
            }
            if (hasHyphen) {
              var removeModifiers = this.regexp_eatModifiers(state);
              if (!addModifiers && !removeModifiers && state.current() === 0x3A /* : */) {
                state.raise("Invalid regular expression modifiers");
              }
              for (var i$1 = 0; i$1 < removeModifiers.length; i$1++) {
                var modifier$1 = removeModifiers.charAt(i$1);
                if (
                  removeModifiers.indexOf(modifier$1, i$1 + 1) > -1 ||
                  addModifiers.indexOf(modifier$1) > -1
                ) {
                  state.raise("Duplicate regular expression modifiers");
                }
              }
            }
          }
        }
        if (state.eat(0x3A /* : */)) {
          this.regexp_disjunction(state);
          if (state.eat(0x29 /* ) */)) {
            return true
          }
          state.raise("Unterminated group");
        }
      }
      state.pos = start;
    }
    return false
  };
  pp$1.regexp_eatCapturingGroup = function(state) {
    if (state.eat(0x28 /* ( */)) {
      if (this.options.ecmaVersion >= 9) {
        this.regexp_groupSpecifier(state);
      } else if (state.current() === 0x3F /* ? */) {
        state.raise("Invalid group");
      }
      this.regexp_disjunction(state);
      if (state.eat(0x29 /* ) */)) {
        state.numCapturingParens += 1;
        return true
      }
      state.raise("Unterminated group");
    }
    return false
  };
  // RegularExpressionModifiers ::
  //   [empty]
  //   RegularExpressionModifiers RegularExpressionModifier
  pp$1.regexp_eatModifiers = function(state) {
    var modifiers = "";
    var ch = 0;
    while ((ch = state.current()) !== -1 && isRegularExpressionModifier(ch)) {
      modifiers += codePointToString(ch);
      state.advance();
    }
    return modifiers
  };
  // RegularExpressionModifier :: one of
  //   `i` `m` `s`
  function isRegularExpressionModifier(ch) {
    return ch === 0x69 /* i */ || ch === 0x6d /* m */ || ch === 0x73 /* s */
  }

  // https://www.ecma-international.org/ecma-262/8.0/#prod-annexB-ExtendedAtom
  pp$1.regexp_eatExtendedAtom = function(state) {
    return (
      state.eat(0x2E /* . */) ||
      this.regexp_eatReverseSolidusAtomEscape(state) ||
      this.regexp_eatCharacterClass(state) ||
      this.regexp_eatUncapturingGroup(state) ||
      this.regexp_eatCapturingGroup(state) ||
      this.regexp_eatInvalidBracedQuantifier(state) ||
      this.regexp_eatExtendedPatternCharacter(state)
    )
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-annexB-InvalidBracedQuantifier
  pp$1.regexp_eatInvalidBracedQuantifier = function(state) {
    if (this.regexp_eatBracedQuantifier(state, true)) {
      state.raise("Nothing to repeat");
    }
    return false
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-SyntaxCharacter
  pp$1.regexp_eatSyntaxCharacter = function(state) {
    var ch = state.current();
    if (isSyntaxCharacter(ch)) {
      state.lastIntValue = ch;
      state.advance();
      return true
    }
    return false
  };
  function isSyntaxCharacter(ch) {
    return (
      ch === 0x24 /* $ */ ||
      ch >= 0x28 /* ( */ && ch <= 0x2B /* + */ ||
      ch === 0x2E /* . */ ||
      ch === 0x3F /* ? */ ||
      ch >= 0x5B /* [ */ && ch <= 0x5E /* ^ */ ||
      ch >= 0x7B /* { */ && ch <= 0x7D /* } */
    )
  }

  // https://www.ecma-international.org/ecma-262/8.0/#prod-PatternCharacter
  // But eat eager.
  pp$1.regexp_eatPatternCharacters = function(state) {
    var start = state.pos;
    var ch = 0;
    while ((ch = state.current()) !== -1 && !isSyntaxCharacter(ch)) {
      state.advance();
    }
    return state.pos !== start
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-annexB-ExtendedPatternCharacter
  pp$1.regexp_eatExtendedPatternCharacter = function(state) {
    var ch = state.current();
    if (
      ch !== -1 &&
      ch !== 0x24 /* $ */ &&
      !(ch >= 0x28 /* ( */ && ch <= 0x2B /* + */) &&
      ch !== 0x2E /* . */ &&
      ch !== 0x3F /* ? */ &&
      ch !== 0x5B /* [ */ &&
      ch !== 0x5E /* ^ */ &&
      ch !== 0x7C /* | */
    ) {
      state.advance();
      return true
    }
    return false
  };

  // GroupSpecifier ::
  //   [empty]
  //   `?` GroupName
  pp$1.regexp_groupSpecifier = function(state) {
    if (state.eat(0x3F /* ? */)) {
      if (!this.regexp_eatGroupName(state)) { state.raise("Invalid group"); }
      var trackDisjunction = this.options.ecmaVersion >= 16;
      var known = state.groupNames[state.lastStringValue];
      if (known) {
        if (trackDisjunction) {
          for (var i = 0, list = known; i < list.length; i += 1) {
            var altID = list[i];

            if (!altID.separatedFrom(state.branchID))
              { state.raise("Duplicate capture group name"); }
          }
        } else {
          state.raise("Duplicate capture group name");
        }
      }
      if (trackDisjunction) {
        (known || (state.groupNames[state.lastStringValue] = [])).push(state.branchID);
      } else {
        state.groupNames[state.lastStringValue] = true;
      }
    }
  };

  // GroupName ::
  //   `<` RegExpIdentifierName `>`
  // Note: this updates `state.lastStringValue` property with the eaten name.
  pp$1.regexp_eatGroupName = function(state) {
    state.lastStringValue = "";
    if (state.eat(0x3C /* < */)) {
      if (this.regexp_eatRegExpIdentifierName(state) && state.eat(0x3E /* > */)) {
        return true
      }
      state.raise("Invalid capture group name");
    }
    return false
  };

  // RegExpIdentifierName ::
  //   RegExpIdentifierStart
  //   RegExpIdentifierName RegExpIdentifierPart
  // Note: this updates `state.lastStringValue` property with the eaten name.
  pp$1.regexp_eatRegExpIdentifierName = function(state) {
    state.lastStringValue = "";
    if (this.regexp_eatRegExpIdentifierStart(state)) {
      state.lastStringValue += codePointToString(state.lastIntValue);
      while (this.regexp_eatRegExpIdentifierPart(state)) {
        state.lastStringValue += codePointToString(state.lastIntValue);
      }
      return true
    }
    return false
  };

  // RegExpIdentifierStart ::
  //   UnicodeIDStart
  //   `$`
  //   `_`
  //   `\` RegExpUnicodeEscapeSequence[+U]
  pp$1.regexp_eatRegExpIdentifierStart = function(state) {
    var start = state.pos;
    var forceU = this.options.ecmaVersion >= 11;
    var ch = state.current(forceU);
    state.advance(forceU);

    if (ch === 0x5C /* \ */ && this.regexp_eatRegExpUnicodeEscapeSequence(state, forceU)) {
      ch = state.lastIntValue;
    }
    if (isRegExpIdentifierStart(ch)) {
      state.lastIntValue = ch;
      return true
    }

    state.pos = start;
    return false
  };
  function isRegExpIdentifierStart(ch) {
    return isIdentifierStart(ch, true) || ch === 0x24 /* $ */ || ch === 0x5F /* _ */
  }

  // RegExpIdentifierPart ::
  //   UnicodeIDContinue
  //   `$`
  //   `_`
  //   `\` RegExpUnicodeEscapeSequence[+U]
  //   <ZWNJ>
  //   <ZWJ>
  pp$1.regexp_eatRegExpIdentifierPart = function(state) {
    var start = state.pos;
    var forceU = this.options.ecmaVersion >= 11;
    var ch = state.current(forceU);
    state.advance(forceU);

    if (ch === 0x5C /* \ */ && this.regexp_eatRegExpUnicodeEscapeSequence(state, forceU)) {
      ch = state.lastIntValue;
    }
    if (isRegExpIdentifierPart(ch)) {
      state.lastIntValue = ch;
      return true
    }

    state.pos = start;
    return false
  };
  function isRegExpIdentifierPart(ch) {
    return isIdentifierChar(ch, true) || ch === 0x24 /* $ */ || ch === 0x5F /* _ */ || ch === 0x200C /* <ZWNJ> */ || ch === 0x200D /* <ZWJ> */
  }

  // https://www.ecma-international.org/ecma-262/8.0/#prod-annexB-AtomEscape
  pp$1.regexp_eatAtomEscape = function(state) {
    if (
      this.regexp_eatBackReference(state) ||
      this.regexp_eatCharacterClassEscape(state) ||
      this.regexp_eatCharacterEscape(state) ||
      (state.switchN && this.regexp_eatKGroupName(state))
    ) {
      return true
    }
    if (state.switchU) {
      // Make the same message as V8.
      if (state.current() === 0x63 /* c */) {
        state.raise("Invalid unicode escape");
      }
      state.raise("Invalid escape");
    }
    return false
  };
  pp$1.regexp_eatBackReference = function(state) {
    var start = state.pos;
    if (this.regexp_eatDecimalEscape(state)) {
      var n = state.lastIntValue;
      if (state.switchU) {
        // For SyntaxError in https://www.ecma-international.org/ecma-262/8.0/#sec-atomescape
        if (n > state.maxBackReference) {
          state.maxBackReference = n;
        }
        return true
      }
      if (n <= state.numCapturingParens) {
        return true
      }
      state.pos = start;
    }
    return false
  };
  pp$1.regexp_eatKGroupName = function(state) {
    if (state.eat(0x6B /* k */)) {
      if (this.regexp_eatGroupName(state)) {
        state.backReferenceNames.push(state.lastStringValue);
        return true
      }
      state.raise("Invalid named reference");
    }
    return false
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-annexB-CharacterEscape
  pp$1.regexp_eatCharacterEscape = function(state) {
    return (
      this.regexp_eatControlEscape(state) ||
      this.regexp_eatCControlLetter(state) ||
      this.regexp_eatZero(state) ||
      this.regexp_eatHexEscapeSequence(state) ||
      this.regexp_eatRegExpUnicodeEscapeSequence(state, false) ||
      (!state.switchU && this.regexp_eatLegacyOctalEscapeSequence(state)) ||
      this.regexp_eatIdentityEscape(state)
    )
  };
  pp$1.regexp_eatCControlLetter = function(state) {
    var start = state.pos;
    if (state.eat(0x63 /* c */)) {
      if (this.regexp_eatControlLetter(state)) {
        return true
      }
      state.pos = start;
    }
    return false
  };
  pp$1.regexp_eatZero = function(state) {
    if (state.current() === 0x30 /* 0 */ && !isDecimalDigit(state.lookahead())) {
      state.lastIntValue = 0;
      state.advance();
      return true
    }
    return false
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-ControlEscape
  pp$1.regexp_eatControlEscape = function(state) {
    var ch = state.current();
    if (ch === 0x74 /* t */) {
      state.lastIntValue = 0x09; /* \t */
      state.advance();
      return true
    }
    if (ch === 0x6E /* n */) {
      state.lastIntValue = 0x0A; /* \n */
      state.advance();
      return true
    }
    if (ch === 0x76 /* v */) {
      state.lastIntValue = 0x0B; /* \v */
      state.advance();
      return true
    }
    if (ch === 0x66 /* f */) {
      state.lastIntValue = 0x0C; /* \f */
      state.advance();
      return true
    }
    if (ch === 0x72 /* r */) {
      state.lastIntValue = 0x0D; /* \r */
      state.advance();
      return true
    }
    return false
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-ControlLetter
  pp$1.regexp_eatControlLetter = function(state) {
    var ch = state.current();
    if (isControlLetter(ch)) {
      state.lastIntValue = ch % 0x20;
      state.advance();
      return true
    }
    return false
  };
  function isControlLetter(ch) {
    return (
      (ch >= 0x41 /* A */ && ch <= 0x5A /* Z */) ||
      (ch >= 0x61 /* a */ && ch <= 0x7A /* z */)
    )
  }

  // https://www.ecma-international.org/ecma-262/8.0/#prod-RegExpUnicodeEscapeSequence
  pp$1.regexp_eatRegExpUnicodeEscapeSequence = function(state, forceU) {
    if ( forceU === void 0 ) forceU = false;

    var start = state.pos;
    var switchU = forceU || state.switchU;

    if (state.eat(0x75 /* u */)) {
      if (this.regexp_eatFixedHexDigits(state, 4)) {
        var lead = state.lastIntValue;
        if (switchU && lead >= 0xD800 && lead <= 0xDBFF) {
          var leadSurrogateEnd = state.pos;
          if (state.eat(0x5C /* \ */) && state.eat(0x75 /* u */) && this.regexp_eatFixedHexDigits(state, 4)) {
            var trail = state.lastIntValue;
            if (trail >= 0xDC00 && trail <= 0xDFFF) {
              state.lastIntValue = (lead - 0xD800) * 0x400 + (trail - 0xDC00) + 0x10000;
              return true
            }
          }
          state.pos = leadSurrogateEnd;
          state.lastIntValue = lead;
        }
        return true
      }
      if (
        switchU &&
        state.eat(0x7B /* { */) &&
        this.regexp_eatHexDigits(state) &&
        state.eat(0x7D /* } */) &&
        isValidUnicode(state.lastIntValue)
      ) {
        return true
      }
      if (switchU) {
        state.raise("Invalid unicode escape");
      }
      state.pos = start;
    }

    return false
  };
  function isValidUnicode(ch) {
    return ch >= 0 && ch <= 0x10FFFF
  }

  // https://www.ecma-international.org/ecma-262/8.0/#prod-annexB-IdentityEscape
  pp$1.regexp_eatIdentityEscape = function(state) {
    if (state.switchU) {
      if (this.regexp_eatSyntaxCharacter(state)) {
        return true
      }
      if (state.eat(0x2F /* / */)) {
        state.lastIntValue = 0x2F; /* / */
        return true
      }
      return false
    }

    var ch = state.current();
    if (ch !== 0x63 /* c */ && (!state.switchN || ch !== 0x6B /* k */)) {
      state.lastIntValue = ch;
      state.advance();
      return true
    }

    return false
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-DecimalEscape
  pp$1.regexp_eatDecimalEscape = function(state) {
    state.lastIntValue = 0;
    var ch = state.current();
    if (ch >= 0x31 /* 1 */ && ch <= 0x39 /* 9 */) {
      do {
        state.lastIntValue = 10 * state.lastIntValue + (ch - 0x30 /* 0 */);
        state.advance();
      } while ((ch = state.current()) >= 0x30 /* 0 */ && ch <= 0x39 /* 9 */)
      return true
    }
    return false
  };

  // Return values used by character set parsing methods, needed to
  // forbid negation of sets that can match strings.
  var CharSetNone = 0; // Nothing parsed
  var CharSetOk = 1; // Construct parsed, cannot contain strings
  var CharSetString = 2; // Construct parsed, can contain strings

  // https://www.ecma-international.org/ecma-262/8.0/#prod-CharacterClassEscape
  pp$1.regexp_eatCharacterClassEscape = function(state) {
    var ch = state.current();

    if (isCharacterClassEscape(ch)) {
      state.lastIntValue = -1;
      state.advance();
      return CharSetOk
    }

    var negate = false;
    if (
      state.switchU &&
      this.options.ecmaVersion >= 9 &&
      ((negate = ch === 0x50 /* P */) || ch === 0x70 /* p */)
    ) {
      state.lastIntValue = -1;
      state.advance();
      var result;
      if (
        state.eat(0x7B /* { */) &&
        (result = this.regexp_eatUnicodePropertyValueExpression(state)) &&
        state.eat(0x7D /* } */)
      ) {
        if (negate && result === CharSetString) { state.raise("Invalid property name"); }
        return result
      }
      state.raise("Invalid property name");
    }

    return CharSetNone
  };

  function isCharacterClassEscape(ch) {
    return (
      ch === 0x64 /* d */ ||
      ch === 0x44 /* D */ ||
      ch === 0x73 /* s */ ||
      ch === 0x53 /* S */ ||
      ch === 0x77 /* w */ ||
      ch === 0x57 /* W */
    )
  }

  // UnicodePropertyValueExpression ::
  //   UnicodePropertyName `=` UnicodePropertyValue
  //   LoneUnicodePropertyNameOrValue
  pp$1.regexp_eatUnicodePropertyValueExpression = function(state) {
    var start = state.pos;

    // UnicodePropertyName `=` UnicodePropertyValue
    if (this.regexp_eatUnicodePropertyName(state) && state.eat(0x3D /* = */)) {
      var name = state.lastStringValue;
      if (this.regexp_eatUnicodePropertyValue(state)) {
        var value = state.lastStringValue;
        this.regexp_validateUnicodePropertyNameAndValue(state, name, value);
        return CharSetOk
      }
    }
    state.pos = start;

    // LoneUnicodePropertyNameOrValue
    if (this.regexp_eatLoneUnicodePropertyNameOrValue(state)) {
      var nameOrValue = state.lastStringValue;
      return this.regexp_validateUnicodePropertyNameOrValue(state, nameOrValue)
    }
    return CharSetNone
  };

  pp$1.regexp_validateUnicodePropertyNameAndValue = function(state, name, value) {
    if (!hasOwn(state.unicodeProperties.nonBinary, name))
      { state.raise("Invalid property name"); }
    if (!state.unicodeProperties.nonBinary[name].test(value))
      { state.raise("Invalid property value"); }
  };

  pp$1.regexp_validateUnicodePropertyNameOrValue = function(state, nameOrValue) {
    if (state.unicodeProperties.binary.test(nameOrValue)) { return CharSetOk }
    if (state.switchV && state.unicodeProperties.binaryOfStrings.test(nameOrValue)) { return CharSetString }
    state.raise("Invalid property name");
  };

  // UnicodePropertyName ::
  //   UnicodePropertyNameCharacters
  pp$1.regexp_eatUnicodePropertyName = function(state) {
    var ch = 0;
    state.lastStringValue = "";
    while (isUnicodePropertyNameCharacter(ch = state.current())) {
      state.lastStringValue += codePointToString(ch);
      state.advance();
    }
    return state.lastStringValue !== ""
  };

  function isUnicodePropertyNameCharacter(ch) {
    return isControlLetter(ch) || ch === 0x5F /* _ */
  }

  // UnicodePropertyValue ::
  //   UnicodePropertyValueCharacters
  pp$1.regexp_eatUnicodePropertyValue = function(state) {
    var ch = 0;
    state.lastStringValue = "";
    while (isUnicodePropertyValueCharacter(ch = state.current())) {
      state.lastStringValue += codePointToString(ch);
      state.advance();
    }
    return state.lastStringValue !== ""
  };
  function isUnicodePropertyValueCharacter(ch) {
    return isUnicodePropertyNameCharacter(ch) || isDecimalDigit(ch)
  }

  // LoneUnicodePropertyNameOrValue ::
  //   UnicodePropertyValueCharacters
  pp$1.regexp_eatLoneUnicodePropertyNameOrValue = function(state) {
    return this.regexp_eatUnicodePropertyValue(state)
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-CharacterClass
  pp$1.regexp_eatCharacterClass = function(state) {
    if (state.eat(0x5B /* [ */)) {
      var negate = state.eat(0x5E /* ^ */);
      var result = this.regexp_classContents(state);
      if (!state.eat(0x5D /* ] */))
        { state.raise("Unterminated character class"); }
      if (negate && result === CharSetString)
        { state.raise("Negated character class may contain strings"); }
      return true
    }
    return false
  };

  // https://tc39.es/ecma262/#prod-ClassContents
  // https://www.ecma-international.org/ecma-262/8.0/#prod-ClassRanges
  pp$1.regexp_classContents = function(state) {
    if (state.current() === 0x5D /* ] */) { return CharSetOk }
    if (state.switchV) { return this.regexp_classSetExpression(state) }
    this.regexp_nonEmptyClassRanges(state);
    return CharSetOk
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-NonemptyClassRanges
  // https://www.ecma-international.org/ecma-262/8.0/#prod-NonemptyClassRangesNoDash
  pp$1.regexp_nonEmptyClassRanges = function(state) {
    while (this.regexp_eatClassAtom(state)) {
      var left = state.lastIntValue;
      if (state.eat(0x2D /* - */) && this.regexp_eatClassAtom(state)) {
        var right = state.lastIntValue;
        if (state.switchU && (left === -1 || right === -1)) {
          state.raise("Invalid character class");
        }
        if (left !== -1 && right !== -1 && left > right) {
          state.raise("Range out of order in character class");
        }
      }
    }
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-ClassAtom
  // https://www.ecma-international.org/ecma-262/8.0/#prod-ClassAtomNoDash
  pp$1.regexp_eatClassAtom = function(state) {
    var start = state.pos;

    if (state.eat(0x5C /* \ */)) {
      if (this.regexp_eatClassEscape(state)) {
        return true
      }
      if (state.switchU) {
        // Make the same message as V8.
        var ch$1 = state.current();
        if (ch$1 === 0x63 /* c */ || isOctalDigit(ch$1)) {
          state.raise("Invalid class escape");
        }
        state.raise("Invalid escape");
      }
      state.pos = start;
    }

    var ch = state.current();
    if (ch !== 0x5D /* ] */) {
      state.lastIntValue = ch;
      state.advance();
      return true
    }

    return false
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-annexB-ClassEscape
  pp$1.regexp_eatClassEscape = function(state) {
    var start = state.pos;

    if (state.eat(0x62 /* b */)) {
      state.lastIntValue = 0x08; /* <BS> */
      return true
    }

    if (state.switchU && state.eat(0x2D /* - */)) {
      state.lastIntValue = 0x2D; /* - */
      return true
    }

    if (!state.switchU && state.eat(0x63 /* c */)) {
      if (this.regexp_eatClassControlLetter(state)) {
        return true
      }
      state.pos = start;
    }

    return (
      this.regexp_eatCharacterClassEscape(state) ||
      this.regexp_eatCharacterEscape(state)
    )
  };

  // https://tc39.es/ecma262/#prod-ClassSetExpression
  // https://tc39.es/ecma262/#prod-ClassUnion
  // https://tc39.es/ecma262/#prod-ClassIntersection
  // https://tc39.es/ecma262/#prod-ClassSubtraction
  pp$1.regexp_classSetExpression = function(state) {
    var result = CharSetOk, subResult;
    if (this.regexp_eatClassSetRange(state)) ; else if (subResult = this.regexp_eatClassSetOperand(state)) {
      if (subResult === CharSetString) { result = CharSetString; }
      // https://tc39.es/ecma262/#prod-ClassIntersection
      var start = state.pos;
      while (state.eatChars([0x26, 0x26] /* && */)) {
        if (
          state.current() !== 0x26 /* & */ &&
          (subResult = this.regexp_eatClassSetOperand(state))
        ) {
          if (subResult !== CharSetString) { result = CharSetOk; }
          continue
        }
        state.raise("Invalid character in character class");
      }
      if (start !== state.pos) { return result }
      // https://tc39.es/ecma262/#prod-ClassSubtraction
      while (state.eatChars([0x2D, 0x2D] /* -- */)) {
        if (this.regexp_eatClassSetOperand(state)) { continue }
        state.raise("Invalid character in character class");
      }
      if (start !== state.pos) { return result }
    } else {
      state.raise("Invalid character in character class");
    }
    // https://tc39.es/ecma262/#prod-ClassUnion
    for (;;) {
      if (this.regexp_eatClassSetRange(state)) { continue }
      subResult = this.regexp_eatClassSetOperand(state);
      if (!subResult) { return result }
      if (subResult === CharSetString) { result = CharSetString; }
    }
  };

  // https://tc39.es/ecma262/#prod-ClassSetRange
  pp$1.regexp_eatClassSetRange = function(state) {
    var start = state.pos;
    if (this.regexp_eatClassSetCharacter(state)) {
      var left = state.lastIntValue;
      if (state.eat(0x2D /* - */) && this.regexp_eatClassSetCharacter(state)) {
        var right = state.lastIntValue;
        if (left !== -1 && right !== -1 && left > right) {
          state.raise("Range out of order in character class");
        }
        return true
      }
      state.pos = start;
    }
    return false
  };

  // https://tc39.es/ecma262/#prod-ClassSetOperand
  pp$1.regexp_eatClassSetOperand = function(state) {
    if (this.regexp_eatClassSetCharacter(state)) { return CharSetOk }
    return this.regexp_eatClassStringDisjunction(state) || this.regexp_eatNestedClass(state)
  };

  // https://tc39.es/ecma262/#prod-NestedClass
  pp$1.regexp_eatNestedClass = function(state) {
    var start = state.pos;
    if (state.eat(0x5B /* [ */)) {
      var negate = state.eat(0x5E /* ^ */);
      var result = this.regexp_classContents(state);
      if (state.eat(0x5D /* ] */)) {
        if (negate && result === CharSetString) {
          state.raise("Negated character class may contain strings");
        }
        return result
      }
      state.pos = start;
    }
    if (state.eat(0x5C /* \ */)) {
      var result$1 = this.regexp_eatCharacterClassEscape(state);
      if (result$1) {
        return result$1
      }
      state.pos = start;
    }
    return null
  };

  // https://tc39.es/ecma262/#prod-ClassStringDisjunction
  pp$1.regexp_eatClassStringDisjunction = function(state) {
    var start = state.pos;
    if (state.eatChars([0x5C, 0x71] /* \q */)) {
      if (state.eat(0x7B /* { */)) {
        var result = this.regexp_classStringDisjunctionContents(state);
        if (state.eat(0x7D /* } */)) {
          return result
        }
      } else {
        // Make the same message as V8.
        state.raise("Invalid escape");
      }
      state.pos = start;
    }
    return null
  };

  // https://tc39.es/ecma262/#prod-ClassStringDisjunctionContents
  pp$1.regexp_classStringDisjunctionContents = function(state) {
    var result = this.regexp_classString(state);
    while (state.eat(0x7C /* | */)) {
      if (this.regexp_classString(state) === CharSetString) { result = CharSetString; }
    }
    return result
  };

  // https://tc39.es/ecma262/#prod-ClassString
  // https://tc39.es/ecma262/#prod-NonEmptyClassString
  pp$1.regexp_classString = function(state) {
    var count = 0;
    while (this.regexp_eatClassSetCharacter(state)) { count++; }
    return count === 1 ? CharSetOk : CharSetString
  };

  // https://tc39.es/ecma262/#prod-ClassSetCharacter
  pp$1.regexp_eatClassSetCharacter = function(state) {
    var start = state.pos;
    if (state.eat(0x5C /* \ */)) {
      if (
        this.regexp_eatCharacterEscape(state) ||
        this.regexp_eatClassSetReservedPunctuator(state)
      ) {
        return true
      }
      if (state.eat(0x62 /* b */)) {
        state.lastIntValue = 0x08; /* <BS> */
        return true
      }
      state.pos = start;
      return false
    }
    var ch = state.current();
    if (ch < 0 || ch === state.lookahead() && isClassSetReservedDoublePunctuatorCharacter(ch)) { return false }
    if (isClassSetSyntaxCharacter(ch)) { return false }
    state.advance();
    state.lastIntValue = ch;
    return true
  };

  // https://tc39.es/ecma262/#prod-ClassSetReservedDoublePunctuator
  function isClassSetReservedDoublePunctuatorCharacter(ch) {
    return (
      ch === 0x21 /* ! */ ||
      ch >= 0x23 /* # */ && ch <= 0x26 /* & */ ||
      ch >= 0x2A /* * */ && ch <= 0x2C /* , */ ||
      ch === 0x2E /* . */ ||
      ch >= 0x3A /* : */ && ch <= 0x40 /* @ */ ||
      ch === 0x5E /* ^ */ ||
      ch === 0x60 /* ` */ ||
      ch === 0x7E /* ~ */
    )
  }

  // https://tc39.es/ecma262/#prod-ClassSetSyntaxCharacter
  function isClassSetSyntaxCharacter(ch) {
    return (
      ch === 0x28 /* ( */ ||
      ch === 0x29 /* ) */ ||
      ch === 0x2D /* - */ ||
      ch === 0x2F /* / */ ||
      ch >= 0x5B /* [ */ && ch <= 0x5D /* ] */ ||
      ch >= 0x7B /* { */ && ch <= 0x7D /* } */
    )
  }

  // https://tc39.es/ecma262/#prod-ClassSetReservedPunctuator
  pp$1.regexp_eatClassSetReservedPunctuator = function(state) {
    var ch = state.current();
    if (isClassSetReservedPunctuator(ch)) {
      state.lastIntValue = ch;
      state.advance();
      return true
    }
    return false
  };

  // https://tc39.es/ecma262/#prod-ClassSetReservedPunctuator
  function isClassSetReservedPunctuator(ch) {
    return (
      ch === 0x21 /* ! */ ||
      ch === 0x23 /* # */ ||
      ch === 0x25 /* % */ ||
      ch === 0x26 /* & */ ||
      ch === 0x2C /* , */ ||
      ch === 0x2D /* - */ ||
      ch >= 0x3A /* : */ && ch <= 0x3E /* > */ ||
      ch === 0x40 /* @ */ ||
      ch === 0x60 /* ` */ ||
      ch === 0x7E /* ~ */
    )
  }

  // https://www.ecma-international.org/ecma-262/8.0/#prod-annexB-ClassControlLetter
  pp$1.regexp_eatClassControlLetter = function(state) {
    var ch = state.current();
    if (isDecimalDigit(ch) || ch === 0x5F /* _ */) {
      state.lastIntValue = ch % 0x20;
      state.advance();
      return true
    }
    return false
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-HexEscapeSequence
  pp$1.regexp_eatHexEscapeSequence = function(state) {
    var start = state.pos;
    if (state.eat(0x78 /* x */)) {
      if (this.regexp_eatFixedHexDigits(state, 2)) {
        return true
      }
      if (state.switchU) {
        state.raise("Invalid escape");
      }
      state.pos = start;
    }
    return false
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-DecimalDigits
  pp$1.regexp_eatDecimalDigits = function(state) {
    var start = state.pos;
    var ch = 0;
    state.lastIntValue = 0;
    while (isDecimalDigit(ch = state.current())) {
      state.lastIntValue = 10 * state.lastIntValue + (ch - 0x30 /* 0 */);
      state.advance();
    }
    return state.pos !== start
  };
  function isDecimalDigit(ch) {
    return ch >= 0x30 /* 0 */ && ch <= 0x39 /* 9 */
  }

  // https://www.ecma-international.org/ecma-262/8.0/#prod-HexDigits
  pp$1.regexp_eatHexDigits = function(state) {
    var start = state.pos;
    var ch = 0;
    state.lastIntValue = 0;
    while (isHexDigit(ch = state.current())) {
      state.lastIntValue = 16 * state.lastIntValue + hexToInt(ch);
      state.advance();
    }
    return state.pos !== start
  };
  function isHexDigit(ch) {
    return (
      (ch >= 0x30 /* 0 */ && ch <= 0x39 /* 9 */) ||
      (ch >= 0x41 /* A */ && ch <= 0x46 /* F */) ||
      (ch >= 0x61 /* a */ && ch <= 0x66 /* f */)
    )
  }
  function hexToInt(ch) {
    if (ch >= 0x41 /* A */ && ch <= 0x46 /* F */) {
      return 10 + (ch - 0x41 /* A */)
    }
    if (ch >= 0x61 /* a */ && ch <= 0x66 /* f */) {
      return 10 + (ch - 0x61 /* a */)
    }
    return ch - 0x30 /* 0 */
  }

  // https://www.ecma-international.org/ecma-262/8.0/#prod-annexB-LegacyOctalEscapeSequence
  // Allows only 0-377(octal) i.e. 0-255(decimal).
  pp$1.regexp_eatLegacyOctalEscapeSequence = function(state) {
    if (this.regexp_eatOctalDigit(state)) {
      var n1 = state.lastIntValue;
      if (this.regexp_eatOctalDigit(state)) {
        var n2 = state.lastIntValue;
        if (n1 <= 3 && this.regexp_eatOctalDigit(state)) {
          state.lastIntValue = n1 * 64 + n2 * 8 + state.lastIntValue;
        } else {
          state.lastIntValue = n1 * 8 + n2;
        }
      } else {
        state.lastIntValue = n1;
      }
      return true
    }
    return false
  };

  // https://www.ecma-international.org/ecma-262/8.0/#prod-OctalDigit
  pp$1.regexp_eatOctalDigit = function(state) {
    var ch = state.current();
    if (isOctalDigit(ch)) {
      state.lastIntValue = ch - 0x30; /* 0 */
      state.advance();
      return true
    }
    state.lastIntValue = 0;
    return false
  };
  function isOctalDigit(ch) {
    return ch >= 0x30 /* 0 */ && ch <= 0x37 /* 7 */
  }

  // https://www.ecma-international.org/ecma-262/8.0/#prod-Hex4Digits
  // https://www.ecma-international.org/ecma-262/8.0/#prod-HexDigit
  // And HexDigit HexDigit in https://www.ecma-international.org/ecma-262/8.0/#prod-HexEscapeSequence
  pp$1.regexp_eatFixedHexDigits = function(state, length) {
    var start = state.pos;
    state.lastIntValue = 0;
    for (var i = 0; i < length; ++i) {
      var ch = state.current();
      if (!isHexDigit(ch)) {
        state.pos = start;
        return false
      }
      state.lastIntValue = 16 * state.lastIntValue + hexToInt(ch);
      state.advance();
    }
    return true
  };

  // Object type used to represent tokens. Note that normally, tokens
  // simply exist as properties on the parser object. This is only
  // used for the onToken callback and the external tokenizer.

  var Token = function Token(p) {
    this.type = p.type;
    this.value = p.value;
    this.start = p.start;
    this.end = p.end;
    if (p.options.locations)
      { this.loc = new SourceLocation(p, p.startLoc, p.endLoc); }
    if (p.options.ranges)
      { this.range = [p.start, p.end]; }
  };

  // ## Tokenizer

  var pp = Parser.prototype;

  // Move to the next token

  pp.next = function(ignoreEscapeSequenceInKeyword) {
    if (!ignoreEscapeSequenceInKeyword && this.type.keyword && this.containsEsc)
      { this.raiseRecoverable(this.start, "Escape sequence in keyword " + this.type.keyword); }
    if (this.options.onToken)
      { this.options.onToken(new Token(this)); }

    this.lastTokEnd = this.end;
    this.lastTokStart = this.start;
    this.lastTokEndLoc = this.endLoc;
    this.lastTokStartLoc = this.startLoc;
    this.nextToken();
  };

  pp.getToken = function() {
    this.next();
    return new Token(this)
  };

  // If we're in an ES6 environment, make parsers iterable
  if (typeof Symbol !== "undefined")
    { pp[Symbol.iterator] = function() {
      var this$1$1 = this;

      return {
        next: function () {
          var token = this$1$1.getToken();
          return {
            done: token.type === types$1.eof,
            value: token
          }
        }
      }
    }; }

  // Toggle strict mode. Re-reads the next number or string to please
  // pedantic tests (`"use strict"; 010;` should fail).

  // Read a single token, updating the parser object's token-related
  // properties.

  pp.nextToken = function() {
    var curContext = this.curContext();
    if (!curContext || !curContext.preserveSpace) { this.skipSpace(); }

    this.start = this.pos;
    if (this.options.locations) { this.startLoc = this.curPosition(); }
    if (this.pos >= this.input.length) { return this.finishToken(types$1.eof) }

    if (curContext.override) { return curContext.override(this) }
    else { this.readToken(this.fullCharCodeAtPos()); }
  };

  pp.readToken = function(code) {
    // Identifier or keyword. '\uXXXX' sequences are allowed in
    // identifiers, so '\' also dispatches to that.
    if (isIdentifierStart(code, this.options.ecmaVersion >= 6) || code === 92 /* '\' */)
      { return this.readWord() }

    return this.getTokenFromCode(code)
  };

  pp.fullCharCodeAtPos = function() {
    var code = this.input.charCodeAt(this.pos);
    if (code <= 0xd7ff || code >= 0xdc00) { return code }
    var next = this.input.charCodeAt(this.pos + 1);
    return next <= 0xdbff || next >= 0xe000 ? code : (code << 10) + next - 0x35fdc00
  };

  pp.skipBlockComment = function() {
    var startLoc = this.options.onComment && this.curPosition();
    var start = this.pos, end = this.input.indexOf("*/", this.pos += 2);
    if (end === -1) { this.raise(this.pos - 2, "Unterminated comment"); }
    this.pos = end + 2;
    if (this.options.locations) {
      for (var nextBreak = (void 0), pos = start; (nextBreak = nextLineBreak(this.input, pos, this.pos)) > -1;) {
        ++this.curLine;
        pos = this.lineStart = nextBreak;
      }
    }
    if (this.options.onComment)
      { this.options.onComment(true, this.input.slice(start + 2, end), start, this.pos,
                             startLoc, this.curPosition()); }
  };

  pp.skipLineComment = function(startSkip) {
    var start = this.pos;
    var startLoc = this.options.onComment && this.curPosition();
    var ch = this.input.charCodeAt(this.pos += startSkip);
    while (this.pos < this.input.length && !isNewLine(ch)) {
      ch = this.input.charCodeAt(++this.pos);
    }
    if (this.options.onComment)
      { this.options.onComment(false, this.input.slice(start + startSkip, this.pos), start, this.pos,
                             startLoc, this.curPosition()); }
  };

  // Called at the start of the parse and after every token. Skips
  // whitespace and comments, and.

  pp.skipSpace = function() {
    loop: while (this.pos < this.input.length) {
      var ch = this.input.charCodeAt(this.pos);
      switch (ch) {
      case 32: case 160: // ' '
        ++this.pos;
        break
      case 13:
        if (this.input.charCodeAt(this.pos + 1) === 10) {
          ++this.pos;
        }
      case 10: case 8232: case 8233:
        ++this.pos;
        if (this.options.locations) {
          ++this.curLine;
          this.lineStart = this.pos;
        }
        break
      case 47: // '/'
        switch (this.input.charCodeAt(this.pos + 1)) {
        case 42: // '*'
          this.skipBlockComment();
          break
        case 47:
          this.skipLineComment(2);
          break
        default:
          break loop
        }
        break
      default:
        if (ch > 8 && ch < 14 || ch >= 5760 && nonASCIIwhitespace.test(String.fromCharCode(ch))) {
          ++this.pos;
        } else {
          break loop
        }
      }
    }
  };

  // Called at the end of every token. Sets `end`, `val`, and
  // maintains `context` and `exprAllowed`, and skips the space after
  // the token, so that the next one's `start` will point at the
  // right position.

  pp.finishToken = function(type, val) {
    this.end = this.pos;
    if (this.options.locations) { this.endLoc = this.curPosition(); }
    var prevType = this.type;
    this.type = type;
    this.value = val;

    this.updateContext(prevType);
  };

  // ### Token reading

  // This is the function that is called to fetch the next token. It
  // is somewhat obscure, because it works in character codes rather
  // than characters, and because operator parsing has been inlined
  // into it.
  //
  // All in the name of speed.
  //
  pp.readToken_dot = function() {
    var next = this.input.charCodeAt(this.pos + 1);
    if (next >= 48 && next <= 57) { return this.readNumber(true) }
    var next2 = this.input.charCodeAt(this.pos + 2);
    if (this.options.ecmaVersion >= 6 && next === 46 && next2 === 46) { // 46 = dot '.'
      this.pos += 3;
      return this.finishToken(types$1.ellipsis)
    } else {
      ++this.pos;
      return this.finishToken(types$1.dot)
    }
  };

  pp.readToken_slash = function() { // '/'
    var next = this.input.charCodeAt(this.pos + 1);
    if (this.exprAllowed) { ++this.pos; return this.readRegexp() }
    if (next === 61) { return this.finishOp(types$1.assign, 2) }
    return this.finishOp(types$1.slash, 1)
  };

  pp.readToken_mult_modulo_exp = function(code) { // '%*'
    var next = this.input.charCodeAt(this.pos + 1);
    var size = 1;
    var tokentype = code === 42 ? types$1.star : types$1.modulo;

    // exponentiation operator ** and **=
    if (this.options.ecmaVersion >= 7 && code === 42 && next === 42) {
      ++size;
      tokentype = types$1.starstar;
      next = this.input.charCodeAt(this.pos + 2);
    }

    if (next === 61) { return this.finishOp(types$1.assign, size + 1) }
    return this.finishOp(tokentype, size)
  };

  pp.readToken_pipe_amp = function(code) { // '|&'
    var next = this.input.charCodeAt(this.pos + 1);
    if (next === code) {
      if (this.options.ecmaVersion >= 12) {
        var next2 = this.input.charCodeAt(this.pos + 2);
        if (next2 === 61) { return this.finishOp(types$1.assign, 3) }
      }
      return this.finishOp(code === 124 ? types$1.logicalOR : types$1.logicalAND, 2)
    }
    if (next === 61) { return this.finishOp(types$1.assign, 2) }
    return this.finishOp(code === 124 ? types$1.bitwiseOR : types$1.bitwiseAND, 1)
  };

  pp.readToken_caret = function() { // '^'
    var next = this.input.charCodeAt(this.pos + 1);
    if (next === 61) { return this.finishOp(types$1.assign, 2) }
    return this.finishOp(types$1.bitwiseXOR, 1)
  };

  pp.readToken_plus_min = function(code) { // '+-'
    var next = this.input.charCodeAt(this.pos + 1);
    if (next === code) {
      if (next === 45 && !this.inModule && this.input.charCodeAt(this.pos + 2) === 62 &&
          (this.lastTokEnd === 0 || lineBreak.test(this.input.slice(this.lastTokEnd, this.pos)))) {
        // A `-->` line comment
        this.skipLineComment(3);
        this.skipSpace();
        return this.nextToken()
      }
      return this.finishOp(types$1.incDec, 2)
    }
    if (next === 61) { return this.finishOp(types$1.assign, 2) }
    return this.finishOp(types$1.plusMin, 1)
  };

  pp.readToken_lt_gt = function(code) { // '<>'
    var next = this.input.charCodeAt(this.pos + 1);
    var size = 1;
    if (next === code) {
      size = code === 62 && this.input.charCodeAt(this.pos + 2) === 62 ? 3 : 2;
      if (this.input.charCodeAt(this.pos + size) === 61) { return this.finishOp(types$1.assign, size + 1) }
      return this.finishOp(types$1.bitShift, size)
    }
    if (next === 33 && code === 60 && !this.inModule && this.input.charCodeAt(this.pos + 2) === 45 &&
        this.input.charCodeAt(this.pos + 3) === 45) {
      // `<!--`, an XML-style comment that should be interpreted as a line comment
      this.skipLineComment(4);
      this.skipSpace();
      return this.nextToken()
    }
    if (next === 61) { size = 2; }
    return this.finishOp(types$1.relational, size)
  };

  pp.readToken_eq_excl = function(code) { // '=!'
    var next = this.input.charCodeAt(this.pos + 1);
    if (next === 61) { return this.finishOp(types$1.equality, this.input.charCodeAt(this.pos + 2) === 61 ? 3 : 2) }
    if (code === 61 && next === 62 && this.options.ecmaVersion >= 6) { // '=>'
      this.pos += 2;
      return this.finishToken(types$1.arrow)
    }
    return this.finishOp(code === 61 ? types$1.eq : types$1.prefix, 1)
  };

  pp.readToken_question = function() { // '?'
    var ecmaVersion = this.options.ecmaVersion;
    if (ecmaVersion >= 11) {
      var next = this.input.charCodeAt(this.pos + 1);
      if (next === 46) {
        var next2 = this.input.charCodeAt(this.pos + 2);
        if (next2 < 48 || next2 > 57) { return this.finishOp(types$1.questionDot, 2) }
      }
      if (next === 63) {
        if (ecmaVersion >= 12) {
          var next2$1 = this.input.charCodeAt(this.pos + 2);
          if (next2$1 === 61) { return this.finishOp(types$1.assign, 3) }
        }
        return this.finishOp(types$1.coalesce, 2)
      }
    }
    return this.finishOp(types$1.question, 1)
  };

  pp.readToken_numberSign = function() { // '#'
    var ecmaVersion = this.options.ecmaVersion;
    var code = 35; // '#'
    if (ecmaVersion >= 13) {
      ++this.pos;
      code = this.fullCharCodeAtPos();
      if (isIdentifierStart(code, true) || code === 92 /* '\' */) {
        return this.finishToken(types$1.privateId, this.readWord1())
      }
    }

    this.raise(this.pos, "Unexpected character '" + codePointToString(code) + "'");
  };

  pp.getTokenFromCode = function(code) {
    switch (code) {
    // The interpretation of a dot depends on whether it is followed
    // by a digit or another two dots.
    case 46: // '.'
      return this.readToken_dot()

    // Punctuation tokens.
    case 40: ++this.pos; return this.finishToken(types$1.parenL)
    case 41: ++this.pos; return this.finishToken(types$1.parenR)
    case 59: ++this.pos; return this.finishToken(types$1.semi)
    case 44: ++this.pos; return this.finishToken(types$1.comma)
    case 91: ++this.pos; return this.finishToken(types$1.bracketL)
    case 93: ++this.pos; return this.finishToken(types$1.bracketR)
    case 123: ++this.pos; return this.finishToken(types$1.braceL)
    case 125: ++this.pos; return this.finishToken(types$1.braceR)
    case 58: ++this.pos; return this.finishToken(types$1.colon)

    case 96: // '`'
      if (this.options.ecmaVersion < 6) { break }
      ++this.pos;
      return this.finishToken(types$1.backQuote)

    case 48: // '0'
      var next = this.input.charCodeAt(this.pos + 1);
      if (next === 120 || next === 88) { return this.readRadixNumber(16) } // '0x', '0X' - hex number
      if (this.options.ecmaVersion >= 6) {
        if (next === 111 || next === 79) { return this.readRadixNumber(8) } // '0o', '0O' - octal number
        if (next === 98 || next === 66) { return this.readRadixNumber(2) } // '0b', '0B' - binary number
      }

    // Anything else beginning with a digit is an integer, octal
    // number, or float.
    case 49: case 50: case 51: case 52: case 53: case 54: case 55: case 56: case 57: // 1-9
      return this.readNumber(false)

    // Quotes produce strings.
    case 34: case 39: // '"', "'"
      return this.readString(code)

    // Operators are parsed inline in tiny state machines. '=' (61) is
    // often referred to. `finishOp` simply skips the amount of
    // characters it is given as second argument, and returns a token
    // of the type given by its first argument.
    case 47: // '/'
      return this.readToken_slash()

    case 37: case 42: // '%*'
      return this.readToken_mult_modulo_exp(code)

    case 124: case 38: // '|&'
      return this.readToken_pipe_amp(code)

    case 94: // '^'
      return this.readToken_caret()

    case 43: case 45: // '+-'
      return this.readToken_plus_min(code)

    case 60: case 62: // '<>'
      return this.readToken_lt_gt(code)

    case 61: case 33: // '=!'
      return this.readToken_eq_excl(code)

    case 63: // '?'
      return this.readToken_question()

    case 126: // '~'
      return this.finishOp(types$1.prefix, 1)

    case 35: // '#'
      return this.readToken_numberSign()
    }

    this.raise(this.pos, "Unexpected character '" + codePointToString(code) + "'");
  };

  pp.finishOp = function(type, size) {
    var str = this.input.slice(this.pos, this.pos + size);
    this.pos += size;
    return this.finishToken(type, str)
  };

  pp.readRegexp = function() {
    var escaped, inClass, start = this.pos;
    for (;;) {
      if (this.pos >= this.input.length) { this.raise(start, "Unterminated regular expression"); }
      var ch = this.input.charAt(this.pos);
      if (lineBreak.test(ch)) { this.raise(start, "Unterminated regular expression"); }
      if (!escaped) {
        if (ch === "[") { inClass = true; }
        else if (ch === "]" && inClass) { inClass = false; }
        else if (ch === "/" && !inClass) { break }
        escaped = ch === "\\";
      } else { escaped = false; }
      ++this.pos;
    }
    var pattern = this.input.slice(start, this.pos);
    ++this.pos;
    var flagsStart = this.pos;
    var flags = this.readWord1();
    if (this.containsEsc) { this.unexpected(flagsStart); }

    // Validate pattern
    var state = this.regexpState || (this.regexpState = new RegExpValidationState(this));
    state.reset(start, pattern, flags);
    this.validateRegExpFlags(state);
    this.validateRegExpPattern(state);

    // Create Literal#value property value.
    var value = null;
    try {
      value = new RegExp(pattern, flags);
    } catch (e) {
      // ESTree requires null if it failed to instantiate RegExp object.
      // https://github.com/estree/estree/blob/a27003adf4fd7bfad44de9cef372a2eacd527b1c/es5.md#regexpliteral
    }

    return this.finishToken(types$1.regexp, {pattern: pattern, flags: flags, value: value})
  };

  // Read an integer in the given radix. Return null if zero digits
  // were read, the integer value otherwise. When `len` is given, this
  // will return `null` unless the integer has exactly `len` digits.

  pp.readInt = function(radix, len, maybeLegacyOctalNumericLiteral) {
    // `len` is used for character escape sequences. In that case, disallow separators.
    var allowSeparators = this.options.ecmaVersion >= 12 && len === undefined;

    // `maybeLegacyOctalNumericLiteral` is true if it doesn't have prefix (0x,0o,0b)
    // and isn't fraction part nor exponent part. In that case, if the first digit
    // is zero then disallow separators.
    var isLegacyOctalNumericLiteral = maybeLegacyOctalNumericLiteral && this.input.charCodeAt(this.pos) === 48;

    var start = this.pos, total = 0, lastCode = 0;
    for (var i = 0, e = len == null ? Infinity : len; i < e; ++i, ++this.pos) {
      var code = this.input.charCodeAt(this.pos), val = (void 0);

      if (allowSeparators && code === 95) {
        if (isLegacyOctalNumericLiteral) { this.raiseRecoverable(this.pos, "Numeric separator is not allowed in legacy octal numeric literals"); }
        if (lastCode === 95) { this.raiseRecoverable(this.pos, "Numeric separator must be exactly one underscore"); }
        if (i === 0) { this.raiseRecoverable(this.pos, "Numeric separator is not allowed at the first of digits"); }
        lastCode = code;
        continue
      }

      if (code >= 97) { val = code - 97 + 10; } // a
      else if (code >= 65) { val = code - 65 + 10; } // A
      else if (code >= 48 && code <= 57) { val = code - 48; } // 0-9
      else { val = Infinity; }
      if (val >= radix) { break }
      lastCode = code;
      total = total * radix + val;
    }

    if (allowSeparators && lastCode === 95) { this.raiseRecoverable(this.pos - 1, "Numeric separator is not allowed at the last of digits"); }
    if (this.pos === start || len != null && this.pos - start !== len) { return null }

    return total
  };

  function stringToNumber(str, isLegacyOctalNumericLiteral) {
    if (isLegacyOctalNumericLiteral) {
      return parseInt(str, 8)
    }

    // `parseFloat(value)` stops parsing at the first numeric separator then returns a wrong value.
    return parseFloat(str.replace(/_/g, ""))
  }

  function stringToBigInt(str) {
    if (typeof BigInt !== "function") {
      return null
    }

    // `BigInt(value)` throws syntax error if the string contains numeric separators.
    return BigInt(str.replace(/_/g, ""))
  }

  pp.readRadixNumber = function(radix) {
    var start = this.pos;
    this.pos += 2; // 0x
    var val = this.readInt(radix);
    if (val == null) { this.raise(this.start + 2, "Expected number in radix " + radix); }
    if (this.options.ecmaVersion >= 11 && this.input.charCodeAt(this.pos) === 110) {
      val = stringToBigInt(this.input.slice(start, this.pos));
      ++this.pos;
    } else if (isIdentifierStart(this.fullCharCodeAtPos())) { this.raise(this.pos, "Identifier directly after number"); }
    return this.finishToken(types$1.num, val)
  };

  // Read an integer, octal integer, or floating-point number.

  pp.readNumber = function(startsWithDot) {
    var start = this.pos;
    if (!startsWithDot && this.readInt(10, undefined, true) === null) { this.raise(start, "Invalid number"); }
    var octal = this.pos - start >= 2 && this.input.charCodeAt(start) === 48;
    if (octal && this.strict) { this.raise(start, "Invalid number"); }
    var next = this.input.charCodeAt(this.pos);
    if (!octal && !startsWithDot && this.options.ecmaVersion >= 11 && next === 110) {
      var val$1 = stringToBigInt(this.input.slice(start, this.pos));
      ++this.pos;
      if (isIdentifierStart(this.fullCharCodeAtPos())) { this.raise(this.pos, "Identifier directly after number"); }
      return this.finishToken(types$1.num, val$1)
    }
    if (octal && /[89]/.test(this.input.slice(start, this.pos))) { octal = false; }
    if (next === 46 && !octal) { // '.'
      ++this.pos;
      this.readInt(10);
      next = this.input.charCodeAt(this.pos);
    }
    if ((next === 69 || next === 101) && !octal) { // 'eE'
      next = this.input.charCodeAt(++this.pos);
      if (next === 43 || next === 45) { ++this.pos; } // '+-'
      if (this.readInt(10) === null) { this.raise(start, "Invalid number"); }
    }
    if (isIdentifierStart(this.fullCharCodeAtPos())) { this.raise(this.pos, "Identifier directly after number"); }

    var val = stringToNumber(this.input.slice(start, this.pos), octal);
    return this.finishToken(types$1.num, val)
  };

  // Read a string value, interpreting backslash-escapes.

  pp.readCodePoint = function() {
    var ch = this.input.charCodeAt(this.pos), code;

    if (ch === 123) { // '{'
      if (this.options.ecmaVersion < 6) { this.unexpected(); }
      var codePos = ++this.pos;
      code = this.readHexChar(this.input.indexOf("}", this.pos) - this.pos);
      ++this.pos;
      if (code > 0x10FFFF) { this.invalidStringToken(codePos, "Code point out of bounds"); }
    } else {
      code = this.readHexChar(4);
    }
    return code
  };

  pp.readString = function(quote) {
    var out = "", chunkStart = ++this.pos;
    for (;;) {
      if (this.pos >= this.input.length) { this.raise(this.start, "Unterminated string constant"); }
      var ch = this.input.charCodeAt(this.pos);
      if (ch === quote) { break }
      if (ch === 92) { // '\'
        out += this.input.slice(chunkStart, this.pos);
        out += this.readEscapedChar(false);
        chunkStart = this.pos;
      } else if (ch === 0x2028 || ch === 0x2029) {
        if (this.options.ecmaVersion < 10) { this.raise(this.start, "Unterminated string constant"); }
        ++this.pos;
        if (this.options.locations) {
          this.curLine++;
          this.lineStart = this.pos;
        }
      } else {
        if (isNewLine(ch)) { this.raise(this.start, "Unterminated string constant"); }
        ++this.pos;
      }
    }
    out += this.input.slice(chunkStart, this.pos++);
    return this.finishToken(types$1.string, out)
  };

  // Reads template string tokens.

  var INVALID_TEMPLATE_ESCAPE_ERROR = {};

  pp.tryReadTemplateToken = function() {
    this.inTemplateElement = true;
    try {
      this.readTmplToken();
    } catch (err) {
      if (err === INVALID_TEMPLATE_ESCAPE_ERROR) {
        this.readInvalidTemplateToken();
      } else {
        throw err
      }
    }

    this.inTemplateElement = false;
  };

  pp.invalidStringToken = function(position, message) {
    if (this.inTemplateElement && this.options.ecmaVersion >= 9) {
      throw INVALID_TEMPLATE_ESCAPE_ERROR
    } else {
      this.raise(position, message);
    }
  };

  pp.readTmplToken = function() {
    var out = "", chunkStart = this.pos;
    for (;;) {
      if (this.pos >= this.input.length) { this.raise(this.start, "Unterminated template"); }
      var ch = this.input.charCodeAt(this.pos);
      if (ch === 96 || ch === 36 && this.input.charCodeAt(this.pos + 1) === 123) { // '`', '${'
        if (this.pos === this.start && (this.type === types$1.template || this.type === types$1.invalidTemplate)) {
          if (ch === 36) {
            this.pos += 2;
            return this.finishToken(types$1.dollarBraceL)
          } else {
            ++this.pos;
            return this.finishToken(types$1.backQuote)
          }
        }
        out += this.input.slice(chunkStart, this.pos);
        return this.finishToken(types$1.template, out)
      }
      if (ch === 92) { // '\'
        out += this.input.slice(chunkStart, this.pos);
        out += this.readEscapedChar(true);
        chunkStart = this.pos;
      } else if (isNewLine(ch)) {
        out += this.input.slice(chunkStart, this.pos);
        ++this.pos;
        switch (ch) {
        case 13:
          if (this.input.charCodeAt(this.pos) === 10) { ++this.pos; }
        case 10:
          out += "\n";
          break
        default:
          out += String.fromCharCode(ch);
          break
        }
        if (this.options.locations) {
          ++this.curLine;
          this.lineStart = this.pos;
        }
        chunkStart = this.pos;
      } else {
        ++this.pos;
      }
    }
  };

  // Reads a template token to search for the end, without validating any escape sequences
  pp.readInvalidTemplateToken = function() {
    for (; this.pos < this.input.length; this.pos++) {
      switch (this.input[this.pos]) {
      case "\\":
        ++this.pos;
        break

      case "$":
        if (this.input[this.pos + 1] !== "{") { break }
        // fall through
      case "`":
        return this.finishToken(types$1.invalidTemplate, this.input.slice(this.start, this.pos))

      case "\r":
        if (this.input[this.pos + 1] === "\n") { ++this.pos; }
        // fall through
      case "\n": case "\u2028": case "\u2029":
        ++this.curLine;
        this.lineStart = this.pos + 1;
        break
      }
    }
    this.raise(this.start, "Unterminated template");
  };

  // Used to read escaped characters

  pp.readEscapedChar = function(inTemplate) {
    var ch = this.input.charCodeAt(++this.pos);
    ++this.pos;
    switch (ch) {
    case 110: return "\n" // 'n' -> '\n'
    case 114: return "\r" // 'r' -> '\r'
    case 120: return String.fromCharCode(this.readHexChar(2)) // 'x'
    case 117: return codePointToString(this.readCodePoint()) // 'u'
    case 116: return "\t" // 't' -> '\t'
    case 98: return "\b" // 'b' -> '\b'
    case 118: return "\u000b" // 'v' -> '\u000b'
    case 102: return "\f" // 'f' -> '\f'
    case 13: if (this.input.charCodeAt(this.pos) === 10) { ++this.pos; } // '\r\n'
    case 10: // ' \n'
      if (this.options.locations) { this.lineStart = this.pos; ++this.curLine; }
      return ""
    case 56:
    case 57:
      if (this.strict) {
        this.invalidStringToken(
          this.pos - 1,
          "Invalid escape sequence"
        );
      }
      if (inTemplate) {
        var codePos = this.pos - 1;

        this.invalidStringToken(
          codePos,
          "Invalid escape sequence in template string"
        );
      }
    default:
      if (ch >= 48 && ch <= 55) {
        var octalStr = this.input.substr(this.pos - 1, 3).match(/^[0-7]+/)[0];
        var octal = parseInt(octalStr, 8);
        if (octal > 255) {
          octalStr = octalStr.slice(0, -1);
          octal = parseInt(octalStr, 8);
        }
        this.pos += octalStr.length - 1;
        ch = this.input.charCodeAt(this.pos);
        if ((octalStr !== "0" || ch === 56 || ch === 57) && (this.strict || inTemplate)) {
          this.invalidStringToken(
            this.pos - 1 - octalStr.length,
            inTemplate
              ? "Octal literal in template string"
              : "Octal literal in strict mode"
          );
        }
        return String.fromCharCode(octal)
      }
      if (isNewLine(ch)) {
        // Unicode new line characters after \ get removed from output in both
        // template literals and strings
        if (this.options.locations) { this.lineStart = this.pos; ++this.curLine; }
        return ""
      }
      return String.fromCharCode(ch)
    }
  };

  // Used to read character escape sequences ('\x', '\u', '\U').

  pp.readHexChar = function(len) {
    var codePos = this.pos;
    var n = this.readInt(16, len);
    if (n === null) { this.invalidStringToken(codePos, "Bad character escape sequence"); }
    return n
  };

  // Read an identifier, and return it as a string. Sets `this.containsEsc`
  // to whether the word contained a '\u' escape.
  //
  // Incrementally adds only escaped chars, adding other chunks as-is
  // as a micro-optimization.

  pp.readWord1 = function() {
    this.containsEsc = false;
    var word = "", first = true, chunkStart = this.pos;
    var astral = this.options.ecmaVersion >= 6;
    while (this.pos < this.input.length) {
      var ch = this.fullCharCodeAtPos();
      if (isIdentifierChar(ch, astral)) {
        this.pos += ch <= 0xffff ? 1 : 2;
      } else if (ch === 92) { // "\"
        this.containsEsc = true;
        word += this.input.slice(chunkStart, this.pos);
        var escStart = this.pos;
        if (this.input.charCodeAt(++this.pos) !== 117) // "u"
          { this.invalidStringToken(this.pos, "Expecting Unicode escape sequence \\uXXXX"); }
        ++this.pos;
        var esc = this.readCodePoint();
        if (!(first ? isIdentifierStart : isIdentifierChar)(esc, astral))
          { this.invalidStringToken(escStart, "Invalid Unicode escape"); }
        word += codePointToString(esc);
        chunkStart = this.pos;
      } else {
        break
      }
      first = false;
    }
    return word + this.input.slice(chunkStart, this.pos)
  };

  // Read an identifier or keyword token. Will check for reserved
  // words when necessary.

  pp.readWord = function() {
    var word = this.readWord1();
    var type = types$1.name;
    if (this.keywords.test(word)) {
      type = keywords[word];
    }
    return this.finishToken(type, word)
  };

  // Acorn is a tiny, fast JavaScript parser written in JavaScript.
  //
  // Acorn was written by Marijn Haverbeke, Ingvar Stepanyan, and
  // various contributors and released under an MIT license.
  //
  // Git repositories for Acorn are available at
  //
  //     http://marijnhaverbeke.nl/git/acorn
  //     https://github.com/acornjs/acorn.git
  //
  // Please use the [github bug tracker][ghbt] to report issues.
  //
  // [ghbt]: https://github.com/acornjs/acorn/issues


  var version = "8.15.0";

  Parser.acorn = {
    Parser: Parser,
    version: version,
    defaultOptions: defaultOptions,
    Position: Position,
    SourceLocation: SourceLocation,
    getLineInfo: getLineInfo,
    Node: Node,
    TokenType: TokenType,
    tokTypes: types$1,
    keywordTypes: keywords,
    TokContext: TokContext,
    tokContexts: types,
    isIdentifierChar: isIdentifierChar,
    isIdentifierStart: isIdentifierStart,
    Token: Token,
    isNewLine: isNewLine,
    lineBreak: lineBreak,
    lineBreakG: lineBreakG,
    nonASCIIwhitespace: nonASCIIwhitespace
  };

  // The main exported interface (under `self.acorn` when in the
  // browser) is a `parse` function that takes a code string and returns
  // an abstract syntax tree as specified by the [ESTree spec][estree].
  //
  // [estree]: https://github.com/estree/estree

  function parse(input, options) {
    return Parser.parse(input, options)
  }

  // This function tries to parse a single expression at a given
  // offset in a string. Useful for parsing mixed-language formats
  // that embed JavaScript expressions.

  function parseExpressionAt(input, pos, options) {
    return Parser.parseExpressionAt(input, pos, options)
  }

  // Acorn is organized as a tokenizer and a recursive-descent parser.
  // The `tokenizer` export provides an interface to the tokenizer.

  function tokenizer(input, options) {
    return Parser.tokenizer(input, options)
  }

  exports.Node = Node;
  exports.Parser = Parser;
  exports.Position = Position;
  exports.SourceLocation = SourceLocation;
  exports.TokContext = TokContext;
  exports.Token = Token;
  exports.TokenType = TokenType;
  exports.defaultOptions = defaultOptions;
  exports.getLineInfo = getLineInfo;
  exports.isIdentifierChar = isIdentifierChar;
  exports.isIdentifierStart = isIdentifierStart;
  exports.isNewLine = isNewLine;
  exports.keywordTypes = keywords;
  exports.lineBreak = lineBreak;
  exports.lineBreakG = lineBreakG;
  exports.nonASCIIwhitespace = nonASCIIwhitespace;
  exports.parse = parse;
  exports.parseExpressionAt = parseExpressionAt;
  exports.tokContexts = types;
  exports.tokTypes = types$1;
  exports.tokenizer = tokenizer;
  exports.version = version;

}));

; return module.exports; })();
// ---- end vendored acorn ----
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
// ================================ istanbul-style coverage (jest's default 'babel' provider) =========
// A port of istanbul-lib-instrument 5.2.1's visitor (what babel-plugin-istanbul runs under jest) onto
// acorn's ESTree: the same statements, functions and branch paths, the same ignore hints. Counters are
// spliced into the original text (no code generation), so line numbers do not move.
const IST_HINT = /^\s*istanbul\s+ignore\s+(if|else|next)(?=\W|$)/;
const IST_FILE = /^\s*istanbul\s+ignore\s+(file)(?=\W|$)/;
function istParse(code) {
  const comments = [];
  const opts = { ecmaVersion: 'latest', locations: true, allowReturnOutsideFunction: true, allowHashBang: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true, onComment: comments };
  let ast;
  try { ast = ACORN.parse(code, { ...opts, sourceType: 'script' }); }
  catch { comments.length = 0; ast = ACORN.parse(code, { ...opts, sourceType: 'module' }); }
  return { ast, comments };
}
// plan(code, varName) -> { inserts, meta: { sLines, fCount, bLens, bLines }, ignoredFile }
function istPlan(code, varName) {
  const { ast, comments } = istParse(code);
  const meta = { sLines: [], fCount: 0, bLens: [], bLines: [], fNames: [], fLines: [], sMap: [], fMap: [], bMap: [] };
  const cl = (loc) => ({ start: { line: loc && loc.start.line, column: loc && loc.start.column }, end: { line: loc && loc.end.line, column: loc && loc.end.column } });
  if (comments.some((c) => IST_FILE.test(c.value))) return { inserts: [], meta, ignoredFile: true };
  const ins = [];   // { pos, text, kind: 'open'|'close', span, prio }
  const add = (pos, text, kind, span, prio) => ins.push({ pos, text, kind, span, prio });
  const C = (k, i, j) => `${varName}.${k}[${i}]${j === undefined ? '' : '[' + j + ']'}++`;
  // leading comments: those separated from the node only by whitespace (babel attaches them as leading)
  const cEnds = comments.map((c) => c.end);
  function hintFor(node) {
    if (!node || !comments.length) return null;
    let lo = 0, hi = comments.length - 1, k = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (cEnds[m] <= node.start) { k = m; lo = m + 1; } else hi = m - 1; }
    let hint = null, pos = node.start;
    const found = [];
    while (k >= 0 && /^\s*$/.test(code.slice(comments[k].end, pos))) { found.push(comments[k]); pos = comments[k].start; k--; }
    for (const c of found.reverse()) { const g = c.value.trim().match(IST_HINT); if (g) hint = g[1]; }
    return hint;
  }
  const newBranch = (loc, type) => { meta.bLens.push(0); meta.bLines.push(loc ? loc.start.line : undefined); meta.bMap.push({ loc: cl(loc), type, locations: [], line: loc && loc.start.line }); return meta.bLens.length - 1; };
  const addPath = (b, loc) => { meta.bLens[b]++; meta.bMap[b].locations.push(cl(loc)); };
  const newStmt = (loc) => { meta.sLines.push(loc ? loc.start.line : undefined); meta.sMap.push(cl(loc)); return meta.sLines.length - 1; };
  const wrapExpr = (node, inc, prio) => { add(node.start, '(' + inc + ', ', 'open', node.end - node.start, prio); add(node.end, ')', 'close', node.end - node.start, prio); };
  const BODY_PARENTS = { IfStatement: ['consequent', 'alternate'], ForStatement: ['body'], ForInStatement: ['body'], ForOfStatement: ['body'], WhileStatement: ['body'], DoWhileStatement: ['body'], WithStatement: ['body'] };
  // where a statement-level insertion for `node` goes (babel's insertBefore delegates through labels)
  const stmtPos = (node, parentOf) => { let n = node; while (parentOf.get(n) && parentOf.get(n).type === 'LabeledStatement') n = parentOf.get(n); return n; };
  const wrapped = new Set();   // non-block bodies we brace (babel makeBlock)
  const skipAll = new Set();
  const methodFn = new Set();  // FunctionExpressions that are the value of an object/class method
  const parentOf = new Map();
  const isBlockish = (n) => n && (n.type === 'BlockStatement' || n.type === 'Program' || wrapped.has(n));
  function bodyInsertPos(body) {
    // after the directive prologue, if any (babel keeps directives first)
    let pos = body.start + 1, pre = '';
    for (const st of body.body) { if (st.type === 'ExpressionStatement' && st.directive !== undefined) { pos = st.end; pre = ';'; } else break; }
    return { pos, pre };
  }
  function insertCounterInBlockStart(block, inc, prio) {
    if (block.type === 'BlockStatement') { const { pos, pre } = bodyInsertPos(block); add(pos, pre + inc + ';', 'open', block.end - block.start, prio); }
    else add(block.start, inc + ';', 'open', block.end - block.start, prio);   // a braced (wrapped) single statement
  }
  function statementCounter(node) {
    if (!node || !node.loc) return;
    const i = newStmt(node.loc);
    const inc = C('s', i);
    const target = stmtPos(node, parentOf);
    add(target.start, inc + ';', 'open', target.end - target.start, 2);
  }
  function exprStatementCounter(node, parent) {   // insertStatementCounter on an expression (declarator init, class value)
    if (!node || !node.loc) return;
    const i = newStmt(node.loc);
    const inc = C('s', i);
    const hoistable = (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' || node.type === 'ClassExpression') && parent && parent.type === 'VariableDeclarator';
    if (hoistable) {
      const decl = parentOf.get(parent);
      const dp = decl && parentOf.get(decl);
      if (decl && dp && dp.type === 'ExportNamedDeclaration') { add(dp.start, inc + ';', 'open', dp.end - dp.start, 2); return; }
      if (decl && dp && (dp.type === 'Program' || dp.type === 'BlockStatement' || wrapped.has(decl))) { add(decl.start, inc + ';', 'open', decl.end - decl.start, 2); return; }
    }
    wrapExpr(node, inc, 3);
  }
  function functionCounter(fnNode, holder) {
    // holder: the node babel counts (ObjectMethod/ClassMethod = the property/method node), fnNode has the body
    meta.fCount++;
    const i = meta.fCount - 1;
    const named = (fnNode.type === 'FunctionDeclaration' || fnNode.type === 'FunctionExpression') && fnNode.id && holder === fnNode;
    meta.fNames.push(named ? fnNode.id.name : '(anonymous_' + i + ')');
    meta.fLines.push(named ? fnNode.id.loc.start.line : holder.loc.start.line);
    const decl = named ? cl(fnNode.id.loc) : { start: { line: holder.loc.start.line, column: holder.loc.start.column }, end: { line: holder.loc.start.line, column: holder.loc.start.column + 1 } };
    meta.fMap.push({ name: meta.fNames[i], decl, loc: cl(fnNode.body.loc), line: fnNode.body.loc.start.line });
    const inc = C('f', i);
    const body = fnNode.body;
    if (body.type === 'BlockStatement') { const { pos, pre } = bodyInsertPos(body); add(pos, pre + inc + ';', 'open', (holder.end - holder.start) + 1, 1); }
    else {
      // arrow with an expression body: babel turns it into { return body } and counts that return statement
      const head = code.slice(fnNode.start, body.start);
      const at = fnNode.start + head.lastIndexOf('=>') + 2;
      const si = newStmt(body.loc);
      // `return (` keeps a body that starts on the next line from being cut off by ASI
      add(at, '{' + inc + ';' + C('s', si) + ';return (', 'open', (fnNode.end - at) + 1, 1);
      add(fnNode.end, ');}', 'close', (fnNode.end - at) + 1, 1);
    }
  }
  const VISITED = new Set(['ArrowFunctionExpression', 'AssignmentPattern', 'BlockStatement', 'ExportDefaultDeclaration', 'ExportNamedDeclaration', 'ClassMethod', 'ClassDeclaration', 'ClassProperty', 'ClassPrivateProperty', 'ObjectMethod', 'ExpressionStatement', 'BreakStatement', 'ContinueStatement', 'DebuggerStatement', 'ReturnStatement', 'ThrowStatement', 'TryStatement', 'VariableDeclaration', 'VariableDeclarator', 'IfStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement', 'SwitchStatement', 'SwitchCase', 'WithStatement', 'FunctionDeclaration', 'FunctionExpression', 'LabeledStatement', 'ConditionalExpression', 'LogicalExpression']);
  function babelType(n) {
    if (n.type === 'Property' && (n.method || n.kind === 'get' || n.kind === 'set')) return 'ObjectMethod';
    if (n.type === 'MethodDefinition') return n.key.type === 'PrivateIdentifier' ? 'ClassPrivateMethod' : 'ClassMethod';
    if (n.type === 'PropertyDefinition') return n.key.type === 'PrivateIdentifier' ? 'ClassPrivateProperty' : 'ClassProperty';
    if (n.type === 'FunctionExpression' && methodFn.has(n)) return 'MethodValue';
    if (n.type === 'ExpressionStatement' && n.directive !== undefined) return 'Directive';
    return n.type;
  }
  let nextIgnore = null;
  function leaves(node, acc) { if (node.type === 'LogicalExpression' && hintFor(node) !== 'next') { leaves(node.left, acc); leaves(node.right, acc); } else if (node.type !== 'LogicalExpression') acc.push(node); }
  function visit(n, parent) {
    const bt = babelType(n);
    let active = false;
    if (VISITED.has(bt)) {
      // onEnter
      if (nextIgnore === null) {
        const hint = hintFor(n);
        if (hint === 'next') nextIgnore = n;
        else if (skipAll.has(n)) nextIgnore = n;
      }
      active = nextIgnore === null && !!n.loc;
    }
    if (active) {
      switch (bt) {
        case 'ArrowFunctionExpression': functionCounter(n, n); break;
        case 'FunctionDeclaration': case 'FunctionExpression': functionCounter(n, n); break;
        case 'ObjectMethod': case 'ClassMethod': functionCounter(n.value, n); break;
        case 'AssignmentPattern': { const b = newBranch(n.loc, 'default-arg'); addPath(b, n.right.loc); wrapExpr(n.right, C('b', b, meta.bLens[b] - 1), 3); break; }
        case 'ClassProperty': case 'ClassPrivateProperty': exprStatementCounter(n.value, n); break;
        case 'VariableDeclarator': exprStatementCounter(n.init, n); break;
        case 'ExpressionStatement': case 'BreakStatement': case 'ContinueStatement': case 'DebuggerStatement': case 'ReturnStatement': case 'ThrowStatement': case 'TryStatement': case 'LabeledStatement':
        case 'ForStatement': case 'ForInStatement': case 'ForOfStatement': case 'WhileStatement': case 'DoWhileStatement': case 'WithStatement':
          statementCounter(n); break;
        case 'SwitchStatement': { n.__b = newBranch(n.loc, 'switch'); statementCounter(n); break; }
        case 'SwitchCase': {
          const b = parent.__b; addPath(b, n.loc);
          let p = n.test ? n.test.end : n.start + 'default'.length;
          const m = /^(\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*:/.exec(code.slice(p));
          p += m ? m[0].length : 0;
          add(p, C('b', b, meta.bLens[b] - 1) + ';', 'open', 0, 1);
          break;
        }
        case 'IfStatement': {
          statementCounter(n);
          const hint = hintFor(n);
          const b = newBranch(n.loc, 'if');
          if (hint === 'if') skipAll.add(n.consequent); else { addPath(b, n.loc); insertCounterInBlockStart(n.consequent, C('b', b, meta.bLens[b] - 1), 1); }
          if (hint === 'else') { if (n.alternate) skipAll.add(n.alternate); }
          else {
            addPath(b, n.alternate ? n.alternate.loc : undefined);
            const inc = C('b', b, meta.bLens[b] - 1);
            if (n.alternate) insertCounterInBlockStart(n.alternate, inc, 1);
            else add(n.consequent.end, ' else {' + inc + ';}', 'close', n.end - n.start + 0.25, 9);
          }
          break;
        }
        case 'ConditionalExpression': {
          const b = newBranch(n.loc, 'cond-expr');
          if (hintFor(n.consequent) !== 'next') { addPath(b, n.consequent.loc); wrapExpr(n.consequent, C('b', b, meta.bLens[b] - 1), 3); }
          if (hintFor(n.alternate) !== 'next') { addPath(b, n.alternate.loc); wrapExpr(n.alternate, C('b', b, meta.bLens[b] - 1), 3); }
          break;
        }
        case 'LogicalExpression': {
          if (parent && parent.type === 'LogicalExpression') break;
          const acc = []; leaves(n, acc);
          const b = newBranch(n.loc, 'binary-expr');
          for (const leaf of acc) { if (hintFor(leaf) === 'next') continue; addPath(b, leaf.loc); wrapExpr(leaf, C('b', b, meta.bLens[b] - 1), 3); }
          break;
        }
      }
    }
    // children
    for (const key of Object.keys(n)) {
      if (key === 'type' || key === 'loc' || key === 'start' || key === 'end' || key === '__b') continue;
      const v = n[key];
      const kids = Array.isArray(v) ? v : [v];
      for (const c of kids) if (c && typeof c === 'object' && typeof c.type === 'string') { parentOf.set(c, n); visit(c, n); }
    }
    if (n === nextIgnore) nextIgnore = null;
  }
  // pre-pass: babel's makeBlock for non-block statement bodies, and method values
  (function pre(n) {
    if (BODY_PARENTS[n.type]) for (const k of BODY_PARENTS[n.type]) { const b = n[k]; if (b && b.type !== 'BlockStatement') { wrapped.add(b); add(b.start, '{', 'open', b.end - b.start + 0.5, 0); add(b.end, '}', 'close', b.end - b.start + 0.5, 0); } }
    if ((n.type === 'Property' && (n.method || n.kind === 'get' || n.kind === 'set')) || n.type === 'MethodDefinition') methodFn.add(n.value);
    for (const key of Object.keys(n)) { const v = n[key]; for (const c of Array.isArray(v) ? v : [v]) if (c && typeof c === 'object' && typeof c.type === 'string') pre(c); }
  })(ast);
  visit(ast, null);
  return { inserts: ins, meta, ignoredFile: false, ast };
}
function istApply(code, inserts, header, headerPos) {
  const all = inserts.slice();
  if (header) all.push({ pos: headerPos, text: header, kind: 'open', span: Infinity, prio: -1 });
  // at one position: closers first (innermost first), then openers (outermost first)
  all.sort((a, b) => a.pos - b.pos || (a.kind === b.kind ? (a.kind === 'close' ? a.span - b.span || a.prio - b.prio : b.span - a.span || a.prio - b.prio) : a.kind === 'close' ? -1 : 1));
  let out = '', last = 0;
  for (const x of all) { out += code.slice(last, x.pos) + x.text; last = x.pos; }
  return out + code.slice(last);
}
function istInstrument(code, path) {
  const varName = 'cov_' + createHash('sha256').update(path).digest('hex').slice(0, 10);
  const plan = istPlan(code, varName);
  if (plan.ignoredFile) return { code, meta: plan.meta };
  // the counters object, after the program's directive prologue
  let pos = 0, pre = '';
  for (const st of plan.ast.body) { if (st.type === 'ExpressionStatement' && st.directive !== undefined) { pos = st.end; pre = ';'; } else break; }
  const header = pre + `var ${varName} = __MT_COV__(${JSON.stringify(path)}, ${plan.meta.sLines.length}, ${plan.meta.fCount}, ${JSON.stringify(plan.meta.bLens)});`;
  return { code: istApply(code, plan.inserts, header, pos), meta: plan.meta };
}
// ================================ coverage (jest's v8 provider semantics) =========================
// Each node process records V8 precise coverage and, at exit, appends the scripts of interest to
// $MATEST_COVERAGE_DIR/cov-w<worker>.json. `--coverage-report` merges the processes the way
// @bcoe/v8-coverage does, converts like v8-to-istanbul 9 (every line is a statement, every block range
// a branch, empty report for never-loaded files), then checks coverageThreshold like jest.
let COV = null;
async function covStart() {
  if (!process.env.MATEST_COVERAGE_DIR) return;
  const mode = JEST && (process.env.MATEST_COVERAGE_PROVIDER || JEST.coverageProvider) !== 'v8' ? 'istanbul' : 'v8';
  if (mode === 'istanbul') { COV = { mode, keep: covFilter(JEST), metas: {}, codes: {}, windows: [], loaded: new Set(), store: new Map(), on: false }; return; }
  const inspector = await import('node:inspector');
  const s = new inspector.Session(); s.connect();
  const post = (m, p) => new Promise((res, rej) => s.post(m, p || {}, (e, r) => (e ? rej(e) : res(r))));
  COV = { mode, post, codes: {}, windows: [], loaded: new Set(), on: false };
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
  if (COV.mode === 'istanbul') { COV.store = new Map(); COV.on = true; return; }
  await COV.post('Profiler.enable');
  await COV.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  COV.on = true;
}
async function covWindow() {
  if (!COV || !COV.on) return;
  if (COV.mode === 'istanbul') {
    // jest reads each test file's own __coverage__ object at its end; later increments are lost
    const w = [];
    for (const [p, d] of COV.store) w.push({ path: p, s: d.s.slice(), f: d.f.slice(), b: d.b.map((x) => x.slice()) });
    const gc = COV.curGlobal && COV.curGlobal.__coverage__;
    if (gc) for (const p of Object.keys(gc)) w.push({ path: p, full: JSON.parse(JSON.stringify(gc[p].data || gc[p])) });
    if (w.length) COV.windows.push(w);
    COV.store = new Map(); COV.on = false;
    return;
  }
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
  const metas = prev.run === run ? prev.metas || {} : {};
  Object.assign(metas, COV.metas || {});
  procs.push(...COV.windows);
  const { writeFileSync, mkdirSync } = await import('node:fs');
  mkdirSync(process.env.MATEST_COVERAGE_DIR, { recursive: true });
  writeFileSync(f, JSON.stringify({ run, mode: COV.mode, codes, metas, procs }));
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
// v8-to-istanbul 9's sliceRange, ported as is (its binary search included): which lines a range touches
function sliceRange(lines, startCol, endCol) {
  let start = 0, end = lines.length;
  while (start < end) {
    let mid = (start + end) >> 1;
    if (startCol >= lines[mid].end) start = mid + 1;
    else if (endCol < lines[mid].start) end = mid - 1;
    else {
      end = mid;
      while (mid >= 0 && startCol < lines[mid].end && endCol >= lines[mid].start) --mid;
      start = mid + 1;
      break;
    }
  }
  while (end < lines.length && startCol < lines[end].end && endCol >= lines[end].start) ++end;
  return lines.slice(start, end);
}
function toIstanbul(code, wrap, functions, empty) {
  code = code ? code.trimEnd() : '';   // v8-to-istanbul's CovSource trims the end (eof, trailing blank lines)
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
  const br = [], fnc = [], brLines = [], fnMeta = [], brMeta = [];
  if (empty) {
    for (const L of lines) L.count = 0;
    const last = lines[lines.length - 1] || { line: 1, start: 0 };
    const loc = { start: { line: 1, column: 0 }, end: { line: last.line, column: Math.min(code.length, Buffer.byteLength(code)) - last.start } };
    br.push(0); fnc.push(0); brMeta.push({ line: 1, count: 0, loc }); fnMeta.push({ line: 1, name: '(empty-report)', count: 0, loc });
  }
  else for (const fn of functions) fn.ranges.forEach((r, i) => {
    const s = Math.max(0, r.startOffset - wrap), e = Math.min(code.length, Math.max(0, r.endOffset - wrap));   // v8-to-istanbul clamps to eof
    const hit = sliceRange(lines, s, e);
    if (!hit.length) return;
    const last = hit[hit.length - 1];
    const loc = { start: { line: hit[0].line, column: s - hit[0].start }, end: { line: last.line, column: e - last.start } };
    const ign = lines[hit[0].line - 1] === undefined ? true : lines[hit[0].line - 1].ignore;
    const c = ign ? 1 : r.count;
    if (fn.isBlockCoverage) { br.push(c); brMeta.push({ line: hit[0].line, count: c, loc }); if (c === 0) brLines.push(hit[0].line); if (fn.functionName && i === 0) { fnc.push(c); fnMeta.push({ line: hit[0].line, name: fn.functionName, count: c, loc }); } }
    else if (fn.functionName) { fnc.push(c); fnMeta.push({ line: hit[0].line, name: fn.functionName, count: c, loc }); }
    for (const L of hit) if (s <= L.start && e >= L.end && !L.ignore) L.count = r.count;
  });
  const st = lines.map((L) => (L.ignore ? 1 : L.count));
  const unc = lines.filter((L, i) => st[i] === 0).map((L) => L.line);
  // like istanbul's text reporter: with no uncovered line, show the lines of uncovered branches
  const lcov = { fns: fnMeta, lines: lines.map((L, i) => [L.line, st[i]]), brs: brMeta.map((b, k) => ({ line: b.line, key: k, i: 0, count: b.count })) };
  // v8-to-istanbul 9's toIstanbul() data, key order included
  const fc = { path: null, all: !!empty && lines.length > 0, statementMap: {}, s: {}, branchMap: {}, b: {}, fnMap: {}, f: {} };
  lines.forEach((L, i) => { fc.statementMap[i] = { start: { line: L.line, column: 0 }, end: { line: L.line, column: L.end - L.start } }; fc.s[i] = st[i]; });
  brMeta.forEach((b, k) => { const loc = b.loc || { start: { line: 1, column: 0 }, end: { line: lines.length ? lines[lines.length - 1].line : 1, column: lines.length ? lines[lines.length - 1].end - lines[lines.length - 1].start : 0 } }; fc.branchMap[k] = { type: 'branch', line: b.line, loc, locations: [Object.assign({}, loc)] }; fc.b[k] = [b.count]; });
  fnMeta.forEach((f, k) => { const loc = f.loc || { start: { line: 1, column: 0 }, end: { line: lines.length ? lines[lines.length - 1].line : 1, column: lines.length ? lines[lines.length - 1].end - lines[lines.length - 1].start : 0 } }; fc.fnMap[k] = { name: f.name, decl: loc, loc, line: f.line }; fc.f[k] = f.count; });
  return { fc, statements: st, branches: br, functions: fnc, lcov, uncovered: unc.length ? unc : [...new Set(brLines)].sort((a, b) => a - b) };
}
// a project module, resolved from the project or from inside jest's own packages
function projectModule(name, via) {
  const root = JEST ? JEST.rootDir : process.cwd();
  const jr = createRequire(join(root, 'x.js'));
  try { return jr(name); } catch {}
  for (const v of via) { try { return createRequire(jr.resolve(v + '/package.json'))(name); } catch {} }
  for (const v of via) { try { return createRequire(createRequire(jr.resolve('jest/package.json')).resolve('@jest/core/package.json'))(v) && createRequire(createRequire(createRequire(jr.resolve('jest/package.json')).resolve('@jest/core/package.json')).resolve(v + '/package.json'))(name); } catch {} }
  return null;
}
// summary/lcov/json for a complete istanbul FileCoverage data object (what jest-instrumented code records)
function fromIstanbulData(d) {
  const ks = Object.keys(d.statementMap), kf = Object.keys(d.fnMap), kb = Object.keys(d.branchMap);
  const meta = { sLines: ks.map((k) => d.statementMap[k].start.line), fCount: kf.length, fNames: kf.map((k) => d.fnMap[k].name), fLines: kf.map((k) => (d.fnMap[k].decl || d.fnMap[k].loc).start.line), bLens: kb.map((k) => d.b[k].length), bLines: kb.map((k) => d.branchMap[k].line || d.branchMap[k].loc.start.line) };
  const x = { s: ks.map((k) => d.s[k]), f: kf.map((k) => d.f[k]), b: kb.map((k) => d.b[k]) };
  const r = istSummary(meta, x, d.path);
  r.fc = d;
  // lcov branch keys are the data's own keys
  r.lcov.brs = []; kb.forEach((k) => d.b[k].forEach((c, i) => r.lcov.brs.push({ line: d.branchMap[k].loc.start.line, key: k, i, count: c })));
  return r;
}
// istanbul FileCoverage totals: lines = statements grouped by start line (max count per line)
const IST_SCHEMA = createHash('sha1').update('istanbul-lib-instrument@4').digest('hex');
function istFileCoverage(path, meta, x) {
  // istanbul-lib-instrument's FileCoverage data: zero-path branches dropped (freeze), hash over the zero counts
  const d = { path, statementMap: {}, fnMap: {}, branchMap: {}, s: {}, f: {}, b: {} };
  (meta.sMap || []).forEach((l, i) => { d.statementMap[i] = l; d.s[i] = 0; });
  (meta.fMap || []).forEach((m, i) => { d.fnMap[i] = m; d.f[i] = 0; });
  (meta.bMap || []).forEach((m, i) => { if (m.locations.length) { d.branchMap[i] = m; d.b[i] = m.locations.map(() => 0); } });
  d.inputSourceMap = null;   // jest's ScriptTransformer hands babel-plugin-istanbul inputSourceMap: null
  d._coverageSchema = IST_SCHEMA;
  const hash = createHash('sha1').update(JSON.stringify(d)).digest('hex');
  Object.keys(d.s).forEach((k) => { d.s[k] = x.s[k]; });
  Object.keys(d.f).forEach((k) => { d.f[k] = x.f[k]; });
  Object.keys(d.b).forEach((k) => { d.b[k] = x.b[k].slice(); });
  d.hash = hash;
  return d;
}
function istSummary(meta, x, path) {
  const byLine = new Map();
  meta.sLines.forEach((l, i) => { const v = x.s[i]; if (!byLine.has(l) || byLine.get(l) < v) byLine.set(l, v); });
  const lines = [...byLine.values()];
  const unc = [...byLine.entries()].filter(([, v]) => v === 0).map(([l]) => l).filter((l) => l !== undefined).sort((a, b) => a - b);
  const brl = [];
  x.b.forEach((arr, i) => { if (arr.some((v) => v === 0) && meta.bLines[i] !== undefined) brl.push(meta.bLines[i]); });
  const lcov = {
    fns: x.f.map((c, i) => ({ line: meta.fLines ? meta.fLines[i] : 0, name: meta.fNames ? meta.fNames[i] : '(anonymous_' + i + ')', count: c })),
    lines: [...byLine.entries()].filter(([l]) => l !== undefined).sort((a, b) => a[0] - b[0]),
    brs: [],
  };
  x.b.forEach((arr, k) => { if (meta.bLens[k] > 0) arr.forEach((c, i) => lcov.brs.push({ line: meta.bLines[k], key: k, i, count: c })); });
  return { fc: meta.sMap ? istFileCoverage(path, meta, x) : null, statements: x.s, branches: x.b.flat(), functions: x.f, lines, lcov, uncovered: unc.length ? unc : [...new Set(brl)].sort((a, b) => a - b) };
}
// istanbul-lib-report 3's default 'pkg' summarizer: files grouped by directory under their common parent,
// children sorted by path string. Returns the visit as a list of {kind: 'summary'|'detail'|'end', node}.
function pkgTree(paths) {
  const els = (p) => p.split('/').filter(Boolean);
  const parents = paths.map((p) => els(p).slice(0, -1));
  let common = parents[0] || [];
  for (const q of parents) { let i = 0; while (i < common.length && i < q.length && common[i] === q[i]) i++; common = common.slice(0, i); }
  const items = paths.map((p) => ({ file: p, path: els(p).slice(common.length) }));
  const dirs = new Map();
  for (const it of items) { const k = it.path.slice(0, -1).join('/'); if (!dirs.has(k)) dirs.set(k, { path: it.path.slice(0, -1), files: [] }); dirs.get(k).files.push(it); }
  const dirList = [...dirs.values()];
  let prefix = null;
  if (dirList.length > 1 && dirList.some((d) => d.path.length === 0)) prefix = common.length === 0 ? 'root' : common[common.length - 1];
  const str = (a) => a.join('/');
  const withPfx = (a) => (prefix ? [prefix, ...a] : a);
  const byPath = (x, y) => { const a = str(x.p), b = str(y.p); return a < b ? -1 : a > b ? 1 : 0; };
  const seq = [];
  const visitDir = (d, isRoot) => {
    const fileNodes = d.files.map((it) => ({ p: isRoot && dirList.length === 1 ? it.path : withPfx(it.path), it })).sort(byPath);
    seq.push({ kind: 'summary', root: isRoot, name: isRoot ? '' : str(withPfx(d.path)).replace(/\//g, '.').replace(/\.$/, ''), files: d.files.map((x) => x.file) });
    for (const fnode of fileNodes) seq.push({ kind: 'detail', file: fnode.it.file, name: fnode.it.path[fnode.it.path.length - 1] });
    seq.push({ kind: 'end', root: isRoot });
  };
  if (dirList.length === 1) visitDir(dirList[0], true);
  else {
    seq.push({ kind: 'summary', root: true, name: '', files: [] });
    for (const d of dirList.map((d) => ({ d, p: withPfx(d.path) })).sort(byPath)) visitDir(d.d, false);
    seq.push({ kind: 'end', root: true });
  }
  return seq;
}
const treeFiles = (files) => pkgTree(Object.keys(files)).filter((x) => x.kind === 'detail').map((x) => x.file);
function jsonText(files) {
  let out = '{', first = true;
  for (const p of treeFiles(files)) { if (!files[p].fc) continue; out += (first ? '' : ',') + JSON.stringify(p) + ': ' + JSON.stringify(files[p].fc) + '\n'; first = false; }
  return out + '}\n';
}
// clover.xml as istanbul-reports 3.1 writes it (the two timestamps aside)
function cloverText(files, sums, total, zeroEmpty) {
  const out = ['<?xml version="1.0" encoding="UTF-8"?>'];
  const stack = [];
  const ind = (s) => '  '.repeat(stack.length) + s;
  const attrs = (o) => Object.entries(o).map(([k, v]) => ` ${k}="${v}"`).join('');
  const open = (n, o) => { out.push(ind(`<${n}${attrs(o)}>`)); stack.push(n); };
  const close = () => { const n = stack.pop(); out.push(ind(`</${n}>`)); };
  const inline = (n, o) => out.push(ind(`<${n}${attrs(o)}/>`));
  const metrics = (m) => inline('metrics', { statements: m.lines.total, coveredstatements: m.lines.covered, conditionals: m.branches.total, coveredconditionals: m.branches.covered, methods: m.functions.total, coveredmethods: m.functions.covered });
  const seq = pkgTree(Object.keys(files));
  const sumOf = (list) => { const z = zeroSum(); for (const f of list) addSum(z, sums[f]); return z; };
  const packages = seq.filter((x) => x.kind === 'summary' && x.files.length).length;
  const nfiles = seq.filter((x) => x.kind === 'detail').length;
  const now = Date.now().toString();
  open('coverage', { generated: now, clover: '3.2.0' });
  open('project', { timestamp: now, name: 'All files' });
  inline('metrics', { statements: total.lines.total, coveredstatements: total.lines.covered, conditionals: total.branches.total, coveredconditionals: total.branches.covered, methods: total.functions.total, coveredmethods: total.functions.covered, elements: total.lines.total + total.branches.total + total.functions.total, coveredelements: total.lines.covered + total.branches.covered + total.functions.covered, complexity: 0, loc: total.lines.total, ncloc: total.lines.total, packages, files: nfiles, classes: nfiles });
  for (const x of seq) {
    if (x.kind === 'summary' && !x.root && x.files.length) { open('package', { name: x.name }); metrics(sumOf(x.files)); }
    else if (x.kind === 'end' && !x.root && stack[stack.length - 1] === 'package') close();
    else if (x.kind === 'detail') {
      const fc = files[x.file].fc;
      open('file', { name: x.name, path: x.file });
      metrics(sums[x.file]);
      const byLine = {};
      if (fc) Object.entries(fc.branchMap).forEach(([k, m]) => { const l = m.line || m.loc.start.line; (byLine[l] = byLine[l] || []).push(...fc.b[k]); });
      for (const [l, c] of (files[x.file].lcov ? files[x.file].lcov.lines : [])) {
        const a = { num: l, count: c, type: 'stmt' };
        const bd = byLine[l];
        if (bd) { a.type = 'cond'; a.truecount = bd.filter((v) => v > 0).length; a.falsecount = bd.length - a.truecount; }
        inline('line', a);
      }
      close();
    }
  }
  while (stack.length) close();
  return out.join('\n') + '\n';
}
// cobertura-coverage.xml as istanbul-reports 3.1 writes it (its timestamp aside)
function coberturaText(files, sums, total, projectRoot, zeroEmpty) {
  const esc = (s) => String(s).replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[c]);
  const out = ['<?xml version="1.0" ?>', '<!DOCTYPE coverage SYSTEM "http://cobertura.sourceforge.net/xml/coverage-04.dtd">'];
  const stack = [];
  const ind = (s) => '  '.repeat(stack.length) + s;
  const attrs = (o) => Object.entries(o || {}).map(([k, v]) => ` ${k}="${v}"`).join('');
  const open = (n, o) => { out.push(ind(`<${n}${attrs(o)}>`)); stack.push(n); };
  const close = () => { const n = stack.pop(); out.push(ind(`</${n}>`)); };
  const inline = (n, o, content) => out.push(ind(`<${n}${attrs(o)}${content ? `>${content}</${n}>` : '/>'}`));
  const sumOf = (list) => { const z = zeroSum(); for (const f of list) addSum(z, sums[f]); return z; };
  open('coverage', { 'lines-valid': total.lines.total, 'lines-covered': total.lines.covered, 'line-rate': total.lines.pct / 100.0, 'branches-valid': total.branches.total, 'branches-covered': total.branches.covered, 'branch-rate': total.branches.pct / 100.0, timestamp: Date.now().toString(), complexity: '0', version: '0.1' });
  open('sources'); inline('source', null, projectRoot); close();
  open('packages');
  const pkgOpen = [];
  for (const x of pkgTree(Object.keys(files))) {
    if (x.kind === 'summary') { const has = x.files.length > 0; pkgOpen.push(has); if (has) { const m = sumOf(x.files); if (zeroEmpty && !x.root && m.lines.total === 0) for (const k of ['statements', 'branches', 'functions', 'lines']) m[k].pct = 0; open('package', { name: x.root ? 'main' : esc(x.name), 'line-rate': m.lines.pct / 100.0, 'branch-rate': m.branches.pct / 100.0 }); open('classes'); } }
    else if (x.kind === 'end') { if (pkgOpen.pop()) { close(); close(); } }
    else {
      const fc = files[x.file].fc, m = sums[x.file];
      open('class', { name: esc(x.name), filename: relative(projectRoot, x.file), 'line-rate': m.lines.pct / 100.0, 'branch-rate': m.branches.pct / 100.0 });
      open('methods');
      if (fc) for (const [k, { name, decl }] of Object.entries(fc.fnMap)) { const hits = fc.f[k]; open('method', { name: esc(name), hits, signature: '()V' }); open('lines'); inline('line', { number: decl.start.line, hits }); close(); close(); }
      close();
      open('lines');
      const byLine = {};
      if (fc) Object.entries(fc.branchMap).forEach(([k, bm]) => { const l = bm.line || bm.loc.start.line; (byLine[l] = byLine[l] || []).push(...fc.b[k]); });
      for (const [l, hits] of (files[x.file].lcov ? files[x.file].lcov.lines : [])) {
        const a = { number: l, hits, branch: 'false' };
        const bd = byLine[l];
        if (bd) { const cov = bd.filter((v) => v > 0).length; a.branch = true; a['condition-coverage'] = (cov / bd.length) * 100 + '% (' + cov + '/' + bd.length + ')'; }
        inline('line', a);
      }
      close(); close();
    }
  }
  while (stack.length) close();
  return out.join('\n') + '\n';
}
// lcov.info exactly as istanbul-reports 3.1 lcovonly writes it (SF relative to the project root)
function lcovText(files, sums, root) {
  const out = [];
  for (const p of treeFiles(files)) {
    const d = files[p].lcov, s = sums[p];
    if (!d) continue;
    out.push('TN:', 'SF:' + relative(root, p));
    for (const f of d.fns) out.push('FN:' + f.line + ',' + f.name);
    out.push('FNF:' + s.functions.total, 'FNH:' + s.functions.covered);
    for (const f of d.fns) out.push('FNDA:' + f.count + ',' + f.name);
    for (const [l, c] of d.lines) out.push('DA:' + l + ',' + c);
    out.push('LF:' + s.lines.total, 'LH:' + s.lines.covered);
    for (const b of d.brs) out.push('BRDA:' + b.line + ',' + b.key + ',' + b.i + ',' + b.count);
    out.push('BRF:' + s.branches.total, 'BRH:' + s.branches.covered, 'end_of_record');
  }
  return out.join('\n') + '\n';
}
// html: an index table and one page per file with each line's hit count (matest's own layout)
function writeHtml(dir, files, sums, total, root, writeFileSync, mkdirSync) {
  const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const cls = (v) => (v >= 80 ? 'hi' : v >= 50 ? 'mid' : 'lo');
  const css = 'body{font:14px system-ui,sans-serif;margin:24px;color:#0f172a}table{border-collapse:collapse}td,th{padding:4px 10px;border-bottom:1px solid #e2e8f0;text-align:right}td:first-child,th:first-child{text-align:left}.hi{background:#d1fae5}.mid{background:#fef3c7}.lo{background:#fee2e2}pre{margin:0}.src td{padding:0 8px;border:0;font:12.5px ui-monospace,monospace;text-align:left;white-space:pre}.src .n{color:#94a3b8;text-align:right}.src .c{color:#64748b;text-align:right}.miss{background:#fee2e2}.hit{background:#f0fdf4}a{color:#047857}';
  const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${css}</style></head><body>${body}<p style="color:#64748b">matest coverage report</p></body></html>`;
  const row = (name, s, link) => `<tr><td>${link ? `<a href="${link}">${esc(name)}</a>` : esc(name)}</td>${['statements', 'branches', 'functions', 'lines'].map((k) => `<td class="${cls(s[k].pct)}">${s[k].pct}% <small>(${s[k].covered}/${s[k].total})</small></td>`).join('')}</tr>`;
  mkdirSync(dir, { recursive: true });
  const rows = [];
  for (const p of Object.keys(sums).sort()) {
    const rel = relative(root, p);
    const fname = rel.replace(/[\/\\]/g, '__') + '.html';
    rows.push(row(rel, sums[p], fname));
    let src = ''; try { src = readFileSync(p, 'utf8'); } catch {}
    const hits = new Map((files[p].lcov ? files[p].lcov.lines : []));
    const body = src.split('\n').map((t, i) => { const h = hits.get(i + 1); return `<tr class="${h === undefined ? '' : h > 0 ? 'hit' : 'miss'}"><td class="n">${i + 1}</td><td class="c">${h === undefined ? '' : h + '×'}</td><td>${esc(t)}</td></tr>`; }).join('');
    writeFileSync(join(dir, fname), page(rel, `<p><a href="index.html">All files</a> / ${esc(rel)}</p><table>${row(rel, sums[p])}</table><br><table class="src">${body}</table>`));
  }
  writeFileSync(join(dir, 'index.html'), page('Coverage', `<h1>Coverage</h1><table><tr><th>File</th><th>Statements</th><th>Branches</th><th>Functions</th><th>Lines</th></tr>${row('All files', total)}${rows.join('')}</table>`));
}
const pct = (c, t) => (t === 0 ? 100 : Math.floor((1000 * 100 * c) / t / 10) / 100);
function summarize(d) {
  const m = (arr) => ({ total: arr.length, covered: arr.filter((x) => x > 0).length });
  const s = m(d.statements), b = m(d.branches), f = m(d.functions);
  const o = { lines: d.lines ? m(d.lines) : { ...s }, statements: { ...s }, branches: b, functions: f };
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
  const ist = new Map(), metas = {}, full = new Map();
  let mode = 'v8';
  for (const n of readdirSync(dir)) {
    if (!/^cov-w\d+\.json$/.test(n)) continue;
    let d; try { d = JSON.parse(readFileSync(join(dir, n), 'utf8')); } catch { continue; }
    if (d.run !== run) continue;
    if (d.mode === 'istanbul') {
      mode = 'istanbul';
      Object.assign(metas, d.metas || {});
      for (const w of d.procs) for (const x of w) {
        if (x.full) {
          const a = full.get(x.path);
          if (!a) { full.set(x.path, x.full); continue; }
          for (const k of Object.keys(x.full.s)) a.s[k] += x.full.s[k];
          for (const k of Object.keys(x.full.f)) a.f[k] += x.full.f[k];
          for (const k of Object.keys(x.full.b)) x.full.b[k].forEach((v, j) => { a.b[k][j] += v; });
          continue;
        }
        const a = ist.get(x.path);
        if (!a) { ist.set(x.path, x); continue; }
        x.s.forEach((v, i) => { a.s[i] += v; }); x.f.forEach((v, i) => { a.f[i] += v; }); x.b.forEach((arr, i) => arr.forEach((v, j) => { a.b[i][j] += v; }));
      }
      continue;
    }
    for (const proc of d.procs) for (const sc of proc) { if (!per.has(sc.path)) per.set(sc.path, []); per.get(sc.path).push({ ...sc, code: d.codes[sc.path] }); }
  }
  const files = {};
  for (const [p, list] of per) {
    // (v8) fc.path is filled below
    // each window is one "process" to mergeProcessCovs, exactly as jest passes one per test file
    const merged = V8COV.mergeProcessCovs(list.map((sc) => ({ result: [{ scriptId: '0', url: p, functions: JSON.parse(JSON.stringify(sc.functions)) }] })));
    const sc = merged.result[0];
    files[p] = toIstanbul(list[0].code, list[0].wrap, sc.functions, false);
  }
  for (const [p, x] of ist) files[p] = istSummary(metas[p], x, p);
  for (const [p, d] of full) files[p] = fromIstanbulData(d);
  if (cfg && cfg.collectCoverageFrom) for (const p of walkFiles(root, covFilter(cfg))) {
    if (files[p]) continue;
    if (mode === 'istanbul' && jtWants(p)) {
      // jest's generateEmptyCoverage: instrument through the transformer, then readInitialCoverage
      try {
        const r = JT.transformer.transformSource ? JT.transformer.transformSource(p, readFileSync(p, 'utf8'), { instrument: true, supportsDynamicImport: false, supportsExportNamespaceFrom: false, supportsStaticESM: false, supportsTopLevelAwait: false }) : JT.transformer.transform(p, { instrument: true }, readFileSync(p, 'utf8'));
        const ili = projectModule('istanbul-lib-instrument', ['@jest/reporters', 'babel-plugin-istanbul']);
        const ic = ili && ili.readInitialCoverage((r && r.code) || r);
        if (ic && ic.coverageData) { const cd = ic.coverageData; delete cd._coverageSchema; delete cd.hash; files[p] = fromIstanbulData(cd); }
      } catch (e) { process.stderr.write(`matest: coverage: ${relative(root, p)}: ${e.message}\n`); }
      continue;
    }
    if (mode === 'istanbul') {
      let meta; try { meta = istPlan(readFileSync(p, 'utf8'), 'x').meta; } catch { continue; }
      files[p] = istSummary(meta, { s: meta.sLines.map(() => 0), f: new Array(meta.fCount).fill(0), b: meta.bLens.map((n) => new Array(n).fill(0)) }, p);
      if (files[p].fc) { delete files[p].fc._coverageSchema; delete files[p].fc.hash; }   // jest: readInitialCoverage drops both
    } else files[p] = toIstanbul(readFileSync(p, 'utf8'), 0, [], true);
  }
  for (const p of Object.keys(files)) if (files[p].fc && files[p].fc.path === null) files[p].fc.path = p;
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
  if (false) process.stderr.write("matest: coverage is measured like jest's coverageProvider 'v8'; this jest config uses '" + cfg.coverageProvider + "' (istanbul), whose percentages differ (usually lower), so thresholds tuned for it may not carry over\n");
  const outDir = process.env.MATEST_COVERAGE_OUT || (cfg ? cfg.coverageDirectory : join(process.cwd(), 'coverage'));
  const { writeFileSync, mkdirSync } = await import('node:fs');
  mkdirSync(outDir, { recursive: true });
  const summary = { total };
  for (const p of Object.keys(sums)) summary[p] = sums[p];
  // coverageReporters: jest's default is clover, json, lcov, text. matest writes json-summary always,
  // lcov (lcov.info + lcov-report/ html), lcovonly, html and text; others are reported as skipped.
  const reporters = process.env.MATEST_COVERAGE_REPORTERS ? process.env.MATEST_COVERAGE_REPORTERS.split(',') : (cfg && cfg.coverageReporters) || ['clover', 'json', 'lcov', 'text'];
  const rnames = reporters.map((r) => (Array.isArray(r) ? r[0] : r));
  const explicit = !!(process.env.MATEST_COVERAGE_REPORTERS || (cfg && cfg.coverageReporters));
  writeFileSync(join(outDir, 'coverage-summary.json'), JSON.stringify(summary));
  // reporters run in the configured order, like jest: istanbul's html reporter (also inside 'lcov') sets pct
  // to 0 on every empty non-root node's cached summary, which the reporters after it then print
  let zeroEmpty = false;
  for (const r of rnames) {
    if (r === 'lcov' || r === 'lcovonly') writeFileSync(join(outDir, 'lcov.info'), lcovText(files, sums, root));
    if (r === 'lcov' || r === 'html') writeHtml(r === 'html' ? outDir : join(outDir, 'lcov-report'), files, sums, total, root, writeFileSync, mkdirSync);
    if (r === 'json') writeFileSync(join(outDir, 'coverage-final.json'), jsonText(files));
    if (r === 'clover') writeFileSync(join(outDir, 'clover.xml'), cloverText(files, sums, total, zeroEmpty));
    if (r === 'teamcity') {
      // istanbul-reports teamcity: printed (stdout under jest; stderr here, stdout carries matest's JSON)
      const kv = (v, k) => `##teamcity[buildStatisticValue key='${k}' value='${v}']`;
      process.stderr.write(['', "##teamcity[blockOpened name='Code Coverage Summary']", kv(total.statements.covered, 'CodeCoverageAbsBCovered'), kv(total.statements.total, 'CodeCoverageAbsBTotal'), kv(total.branches.covered, 'CodeCoverageAbsRCovered'), kv(total.branches.total, 'CodeCoverageAbsRTotal'), kv(total.functions.covered, 'CodeCoverageAbsMCovered'), kv(total.functions.total, 'CodeCoverageAbsMTotal'), kv(total.lines.covered, 'CodeCoverageAbsLCovered'), kv(total.lines.total, 'CodeCoverageAbsLTotal'), "##teamcity[blockClosed name='Code Coverage Summary']", ''].join('\n'));
    }
    if (r === 'cobertura') writeFileSync(join(outDir, 'cobertura-coverage.xml'), coberturaText(files, sums, total, process.cwd(), zeroEmpty));
    if ((r === 'lcov' || r === 'html') && !zeroEmpty) {
      zeroEmpty = true;
      for (const p of Object.keys(sums)) if (sums[p].lines.total === 0) for (const k of ['statements', 'branches', 'functions', 'lines']) sums[p][k].pct = 0;
    }
  }
  const unsupported = rnames.filter((r) => !['lcov', 'lcovonly', 'html', 'text', 'text-summary', 'json-summary', 'json', 'clover', 'cobertura', 'teamcity'].includes(r));
  for (const r of unsupported) process.stderr.write(`matest: coverage reporter '${r}' is not supported yet, skipped\n`);
  process.stdout.write(JSON.stringify({ provider: mode === 'istanbul' ? 'babel' : 'v8', files: Object.keys(sums).length, total: { lines: total.lines.pct, statements: total.statements.pct, branches: total.branches.pct, functions: total.functions.pct }, thresholds_ok: fails.length === 0, threshold_failures: fails, summary_json: relative(process.cwd(), join(outDir, 'coverage-summary.json')) }) + '\n');
}

// ================================ vitest mode ========================================================
// The project's own vite does all transforming and resolving (plugins such as plugin-vue, aliases, TS,
// import.meta.env) with vitest's own hoistMocksPlugin; matest runs the SSR-transformed modules itself, a fresh
// module registry per test file, node_modules externalized to native import() as vitest does by default.
let VT = null;
const VT_CONFIGS = ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vitest.config.mjs', 'vitest.config.cts', 'vitest.config.cjs', 'vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs', 'vite.config.cts', 'vite.config.cjs'];
async function vitestLoad(root) {
  const req = createRequire(join(root, 'package.json'));
  const vite = await import(pathToFileURL(req.resolve('vite')).href);
  let file = process.env.MATEST_VITEST_CONFIG ? resolve(root, process.env.MATEST_VITEST_CONFIG) : null;   // empty = auto
  if (!file) for (const n of VT_CONFIGS) if (existsSync(join(root, n))) { file = join(root, n); break; }
  const loaded = file ? await vite.loadConfigFromFile({ command: 'serve', mode: 'test' }, file, root, 'silent') : null;
  let defaults = { include: ['**/*.{test,spec}.?(c|m)[jt]s?(x)'], exclude: ['**/node_modules/**', '**/.git/**'] };
  try { const vc = await import(pathToFileURL(createRequire(req.resolve('vitest/package.json')).resolve('./dist/config.js')).href); if (vc.configDefaults) defaults = vc.configDefaults; } catch {}
  return { vite, file, test: (loaded && loaded.config && loaded.config.test) || {}, req, defaults };
}
function vitestDiscover(root, test, defaults) {
  const dir = test.dir ? resolve(root, test.dir) : root;
  const inc = (test.include || defaults.include).map((g) => globRe(g, true));
  const exc = [...(test.exclude || defaults.exclude)].map((g) => globRe(g, true));
  const found = [];
  const walk = (d) => { let es; try { es = readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = join(d, e.name); const rel = relative(dir, p); if (e.isDirectory()) { if (e.name === 'node_modules' || e.name === '.git') continue; walk(p); continue; } if (inc.some((r) => r.test(rel)) && !exc.some((r) => r.test(rel) || r.test(rel + '/'))) found.push(p); } };
  walk(dir);
  return found.sort().map((p) => relative(process.cwd(), p));
}
async function vitestInit() {
  const root = resolve(process.env.MATEST_VITEST);
  const L = await vitestLoad(root);
  const { hoistMocksPlugin } = await import(pathToFileURL(L.req.resolve('@vitest/mocker/node')).href);
  // vitest's own plugin set, the parts that change module code: import.meta.env read at run time
  // (MetaEnvReplacerPlugin, so vi.stubEnv works), CSS not processed unless test.css says so, mock hoisting
  const strip = (code) => { try { return createRequire(L.req.resolve('vitest/package.json'))('strip-literal').stripLiteral(code); } catch { return code; } };
  const metaEnv = { name: 'matest:meta-env-replacer', enforce: 'pre', transform(code) {
    if (!/\bimport\.meta\.env\b/.test(code)) return null;
    const stripped = strip(code); let outc = '', last = 0;
    for (const m of stripped.matchAll(/\bimport\.meta\.env\b/g)) { outc += code.slice(last, m.index) + 'Object.assign(globalThis.__vitest_worker__?.metaEnv ?? import.meta.env)'; last = m.index + m[0].length; }
    return { code: outc + code.slice(last), map: null };
  } };
  const cssOn = L.test.css === true || (L.test.css && L.test.css.include);
  // as vitest's CSSEnablerPlugin: empty the CSS before the CSS pipeline (pre), stub the module after it (post)
  const isCSS = (id) => /\.(css|less|sass|scss|styl|stylus|pcss|postcss|sss)(?:$|\?)/.test(id);
  const cssPre = { name: 'matest:css-disable', enforce: 'pre', transform(code, id) { if (!cssOn && isCSS(id)) return { code: '' }; } };
  const cssPost = { name: 'matest:css-empty-post', enforce: 'post', transform(code, id) {
    if (cssOn || !isCSS(id)) return;
    if (/\.module\.(css|less|sass|scss|styl|stylus|pcss|postcss|sss)(?:$|\?)/.test(id) && !/[?&]inline\b/.test(id)) return { code: 'export default new Proxy(Object.create(null), { get(_, style) { return style; } })' };
    return { code: 'export default ""' };
  } };
  // preferred: vitest's own server (createVitest), so every transform is byte-identical to vitest's
  let server = null, vctx = null;
  if (!process.env.MATEST_VITEST_OWN_SERVER) {
    try {
      const vn = await import(pathToFileURL(L.req.resolve('vitest/node')).href);
      vctx = await vn.createVitest('test', { config: L.file || false, root, watch: false, reporters: [], coverage: { enabled: false } }, { logLevel: 'silent' }, { stdout: process.stderr, stderr: process.stderr });
      server = vctx.getRootProject().vite;
    } catch (e) { process.stderr.write('matest: vitest createVitest failed, using its plugins on a plain vite server: ' + ((e && e.message) || e) + '\n'); vctx = null; }
  }
  if (!server) server = await L.vite.createServer({ root, configFile: L.file || false, logLevel: 'silent', mode: 'test', clearScreen: false, server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom', optimizeDeps: { noDiscovery: true, include: [] }, plugins: [metaEnv, cssPre, cssPost, hoistMocksPlugin()] });
  const env = { BASE_URL: server.config.base || '/', MODE: 'test', DEV: true, PROD: false, SSR: true, ...L.vite.loadEnv('test', server.config.envDir || root, server.config.envPrefix || 'VITE_') };
  const t = L.test;
  const vitestEntries = new Set();
  for (const sp of ['vitest', 'vitest/index.js']) { try { vitestEntries.add(L.req.resolve(sp)); } catch {} }
  try { const vd = dirname(L.req.resolve('vitest/package.json')); vitestEntries.add(join(vd, 'dist/index.js')); } catch {}
  const vdir = dirname(L.req.resolve('vitest/package.json'));
  const vreq = createRequire(join(vdir, 'package.json'));
  let snapEntry = null, snapEnvEntry = null;
  try { snapEntry = vreq.resolve('@vitest/snapshot'); snapEnvEntry = vreq.resolve('@vitest/snapshot/environment'); } catch {}
  let traceMapping = null;
  for (const base of [vreq, L.req]) { try { traceMapping = await import(pathToFileURL(base.resolve('@jridgewell/trace-mapping')).href); break; } catch {} }
  if (!traceMapping) { try { traceMapping = await import(pathToFileURL(createRequire(L.req.resolve('vite/package.json')).resolve('@jridgewell/trace-mapping')).href); } catch {} }
  if (traceMapping && !traceMapping.TraceMap && traceMapping.default) traceMapping = traceMapping.default;   // CommonJS build
  VT = { loadEnv: L.vite.loadEnv, root, server, vctx, vitestEntries, snapEntry, snapEnvEntry, traceMapping, test: t, env, cfg: { testTimeout: t.testTimeout || 5000, hookTimeout: t.hookTimeout || 10000, clearMocks: !!t.clearMocks, resetMocks: !!t.mockReset, restoreMocks: !!t.restoreMocks, unstubGlobals: !!t.unstubGlobals, unstubEnvs: !!t.unstubEnvs } };
  try { VT.envs = (await import(pathToFileURL(createRequire(L.req.resolve('vitest/package.json')).resolve('./dist/environments.js')).href)).builtinEnvironments; } catch { VT.envs = null; }
  // workspaces (test.projects): vitest's own project list; each file runs with the server and config of the project that owns it
  VT.projectOf = null;
  if (vctx && vctx.projects && vctx.projects.length > 1) {
    const specs = await vctx.globTestSpecifications();
    VT.projectOf = new Map(specs.map((sp) => [resolve(sp.moduleId || sp.filepath), sp.project]));
    VT.base = { server: VT.server, test: VT.test, env: VT.env, cfg: VT.cfg, root: VT.root };
  }
  VITEST_MODE = true;
}
// switch VT to the project that owns file f (no-op without workspaces)
function vtUseProject(f) {
  if (!VT.projectOf) return;
  const pr = VT.projectOf.get(resolve(f));
  if (!pr) { Object.assign(VT, VT.base); return; }
  const t = pr.config || {};
  const root = pr.config && pr.config.root ? pr.config.root : VT.base.root;
  const L = VT.loadEnv;
  Object.assign(VT, { server: pr.vite, test: t, root, env: { BASE_URL: pr.vite.config.base || '/', MODE: 'test', DEV: true, PROD: false, SSR: true, ...(L ? L('test', pr.vite.config.envDir || root, pr.vite.config.envPrefix || 'VITE_') : {}) },
    cfg: { testTimeout: t.testTimeout || 5000, hookTimeout: t.hookTimeout || 10000, clearMocks: !!t.clearMocks, resetMocks: !!t.mockReset, restoreMocks: !!t.restoreMocks, unstubGlobals: !!t.unstubGlobals, unstubEnvs: !!t.unstubEnvs } });
}
// the file's environment: a `@vitest-environment` docblock or comment wins over the config, as in vitest
function vtEnvFor(f) {
  let src = ''; try { src = readFileSync(f, 'utf8'); } catch {}
  const m = src.match(/@vitest-environment\s+([\w-]+)/);
  return m ? m[1] : VT.test.environment || 'node';
}
const VT_INLINE_EXT = /\.(vue|ts|tsx|mts|cts|jsx|svelte|css|scss|less|svg|png|jpe?g|gif|webp)(\?|$)/;
function vtIsExternal(id) {
  if (Module.isBuiltin(id) || id.startsWith('node:')) return true;
  if (id.startsWith('\0') || id.startsWith('virtual:')) return false;
  if (!id.includes('/node_modules/')) return false;
  const inl = VT.test.server && VT.test.server.deps && VT.test.server.deps.inline;
  if (inl === true) return false;
  if (Array.isArray(inl) && inl.some((x) => (x instanceof RegExp ? x.test(id) : id.includes('/node_modules/' + x + '/')))) return false;
  return !VT_INLINE_EXT.test(id);
}
const vtScripts = new Map();
const VT_MAPS = new Map();   // file -> vite's source map of the code matest ran
// @vitest/snapshot finds an inline snapshot's call site two frames below a "__INLINE_SNAPSHOT__" frame, in
// original-source positions (vitest's runner source-maps stacks); matest builds that stack from the real one
function vtInlineError(testFile) {
  const raw = String(new Error('x').stack).split('\n');
  const fr = raw.find((l) => l.includes(testFile + ':'));
  const m = fr && fr.match(/:(\d+):(\d+)\)?\s*$/);
  let line = m ? +m[1] : 1, col = m ? +m[2] : 1;
  if (line === 1) col -= VT_PREFIX.length;
  const map = VT_MAPS.get(testFile);
  if (map && VT.traceMapping) {
    try {
      const tm = new VT.traceMapping.TraceMap(map);
      const o = VT.traceMapping.originalPositionFor(tm, { line, column: col - 1 });
      if (o && o.line != null) { line = o.line; col = o.column + 1; }
    } catch {}
  }
  const e = new Error('snapshot');
  e.stack = `Error: snapshot\n    at __INLINE_SNAPSHOT__ (${testFile}:1:1)\n    at matcher (${testFile}:1:1)\n    at ${testFile}:${line}:${col}`;
  return e;
}
const VT_HOT = () => ({ data: {}, accept() {}, acceptExports() {}, dispose() {}, prune() {}, invalidate() {}, decline() {}, on() {}, off() {}, send() {} });
const VT_CLIENT_STUB = Object.assign(Object.create(null), { createHotContext: VT_HOT, updateStyle() {}, removeStyle() {}, injectQuery: (u) => u, ErrorOverlay: class {} });
const VT_PREFIX = '(async function (__vite_ssr_exports__, __vite_ssr_import_meta__, __vite_ssr_import__, __vite_ssr_dynamic_import__, __vite_ssr_exportAll__, __vite_ssr_exportName__) {"use strict";';
async function runVitestFile(f, rel) {
  await covReset();
  vtUseProject(resolve(f));
  const F = { viteEnv: /^(jsdom|happy-dom)$/.test(vtEnvFor(f)) ? 'client' : 'ssr', registry: new Map(), mocks: new Map(), mockCache: new Map(), pending: [], stack: [], resolveCache: new Map(), stubbedGlobals: new Map(), stubbedEnv: new Map() };
  const globalsBefore = new Map(Object.getOwnPropertyNames(globalThis).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const envBefore = { ...process.env };
  const env = { ...VT.env };
  globalThis.__vitest_worker__ = { metaEnv: env };
  const api = makeApi(f, { ...VT.cfg }, globalThis);
  api.st.timeout = VT.cfg.testTimeout;
  const server = VT.server;
  const vtResolve = async (url, importer) => {
    const ck = url + '\0' + importer;
    if (F.resolveCache.has(ck)) return F.resolveCache.get(ck);
    let id;
    if (Module.isBuiltin(url)) id = url.startsWith('node:') ? url : 'node:' + url;
    else {
      const r = VT.vctx ? await server.environments[F.viteEnv].pluginContainer.resolveId(url, importer) : await server.pluginContainer.resolveId(url, importer, { ssr: true });
      id = r ? (typeof r === 'string' ? r : r.id) : url.startsWith('/') && existsSync(join(VT.root, url)) ? join(VT.root, url) : url;
    }
    F.resolveCache.set(ck, id);
    return id;
  };
  const caller = () => F.stack[F.stack.length - 1] || f;
  const flushMocks = async () => {
    while (F.pending.length) {
      const m = F.pending.shift();
      const id = await vtResolve(m.path, m.importer);
      if (m.unmock) { F.mocks.delete(id); F.mockCache.delete(id); continue; }
      F.mocks.set(id, m); F.mockCache.delete(id);
    }
  };
  const interop = (ns) => (ns && ns.default && ns.default.__esModule ? new Proxy(ns, { get: (t, k) => (k in t.default ? t.default[k] : t[k]) }) : ns);
  async function loadExternal(id) {
    if (F.registry.has(id)) return F.registry.get(id).exports;
    const ns = interop(await import(id.startsWith('node:') ? id : pathToFileURL(id.replace(/\?.*$/, '')).href));
    F.registry.set(id, { exports: ns });
    return ns;
  }
  async function getMock(id, url) {
    if (F.mockCache.has(id)) return F.mockCache.get(id);
    const m = F.mocks.get(id);
    let ns;
    if (typeof m.factory === 'function') {
      const importOriginal = () => loadActual(id);
      ns = await m.factory(importOriginal);
      if (ns == null || typeof ns !== 'object') throw new Error(`[vitest] vi.mock("${url}", factory?) is not returning an object. Did you mean to return an object with a "default" key?`);
    } else {
      const base = id.replace(/\?.*$/, '');
      const adj = join(dirname(base), '__mocks__', basename(base));
      const rootMock = !url.startsWith('.') && !url.startsWith('/') ? [join(VT.root, '__mocks__', url + '.js'), join(VT.root, '__mocks__', url + '.ts')].find((p) => existsSync(p)) : null;
      const mp = rootMock || (existsSync(adj) ? adj : null);
      if (mp) ns = await loadInline(mp, true);
      else { const actual = await loadActual(id); const o = {}; for (const k of Object.keys(actual)) o[k] = actual[k]; ns = api.automock(o); }
    }
    F.mockCache.set(id, ns);
    return ns;
  }
  // dependencies (node_modules) are evaluated fresh for every test file, as under vitest's process-per-file
  // isolation: ESM through vite's SSR transform, CommonJS through matest's CommonJS loader (main realm)
  const cjsRt = makeRuntime(null, null, api, f);
  const cjsNs = (exp) => {
    if (exp && exp.__esModule) { const ns = Object.create(null); for (const k of Object.keys(exp)) ns[k] = exp[k]; if (!('default' in ns)) ns.default = exp; return ns; }
    const ns = Object.create(null); ns.default = exp;
    if (exp && (typeof exp === 'object' || typeof exp === 'function')) for (const k of Object.keys(exp)) if (k !== 'default') ns[k] = exp[k];
    return ns;
  };
  const isCjsFile = (file) => {
    if (file.endsWith('.cjs')) return true;
    if (file.endsWith('.mjs')) return false;
    if (!/\.js$/.test(file)) return false;
    for (let d = dirname(file); d !== dirname(d); d = dirname(d)) { const pj = join(d, 'package.json'); if (existsSync(pj)) { try { return JSON.parse(readFileSync(pj, 'utf8')).type !== 'module'; } catch { return true; } } }
    return true;
  };
  async function loadActual(id) {
    if (id.startsWith('node:') || Module.isBuiltin(id)) return loadExternal(id);
    const file = id.replace(/\?.*$/, '');
    if (file.includes('/node_modules/') && isCjsFile(file)) {
      if (F.registry.has(id)) return F.registry.get(id).exports;
      const ns = cjsNs(cjsRt.loadModule(file, f));
      F.registry.set(id, { exports: ns });
      return ns;
    }
    return loadInline(id);
  }
  async function ssrImport(url, importer) {
    if (url === 'vitest' || url === '@vitest/runner') return F.vitestModule;
    // vite's URL form of ids: /@id/ prefix, __x00__ for the \0 of virtual modules
    if (url.startsWith('/@id/')) url = url.slice(5).replace(/^__x00__/, '\0');
    // vite's browser client (HMR) is never run in tests: stubbed, as vitest's module runner does
    if (url === '/@vite/client' || url === '@vite/client') return VT_CLIENT_STUB;
    url = url.replace(/([?&])import=?(?:&|$)/, '$1').replace(/[?&]$/, '');   // vite's removeImportQuery (client-env marker)
    if (url === '/@vite/env' || url === '@vite/env') return Object.create(null);
    await flushMocks();
    const id = await vtResolve(url, importer);
    if (VT.vitestEntries.has(id.replace(/\?.*$/, ''))) return F.vitestModule;   // `vitest` by its resolved path
    if (F.mocks.has(id)) return getMock(id, url);
    return loadActual(id);
  }
  async function loadInline(id, bypassMocks) {
    const e = F.registry.get(id);
    if (e) return e.evaluating ? e.exports : (await e.promise, e.exports);
    const exports = Object.create(null);
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module', enumerable: false });
    const entry = { exports, evaluating: true };
    F.registry.set(id, entry);
    entry.promise = (async () => {
      const r = VT.vctx ? await server.environments[F.viteEnv].transformRequest(id) : await server.transformRequest(id, { ssr: true });
      if (!r) throw new Error(`Failed to load url ${id}`);
      const file = id.startsWith('\0') ? id.slice(1) : id.replace(/\?.*$/, '');
      if (r.map) VT_MAPS.set(file, r.map);
      let sc = vtScripts.get(r.code);
      if (!sc) { sc = new vm.Script(VT_PREFIX + r.code + '\n})', { filename: file, importModuleDynamically: vm.constants && vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }); vtScripts.set(r.code, sc); }
      const fn = sc.runInThisContext();
      const meta = { url: pathToFileURL(file).href, filename: file, dirname: dirname(file), env, resolve: (s) => pathToFileURL(resolve(dirname(file), s)).href, glob: () => ({}) };
      const imp = (u) => ssrImport(u, id);
      const exportAll = (mod) => { for (const k in mod) if (k !== 'default' && !(k in exports)) Object.defineProperty(exports, k, { enumerable: true, configurable: true, get: () => mod[k] }); };
      F.stack.push(id);
      const exportName = (name, getter) => Object.defineProperty(exports, name, { enumerable: true, configurable: true, get: getter });
      try { await fn(exports, meta, imp, imp, exportAll, exportName); } finally { F.stack.pop(); }
      Object.seal(exports);
      entry.evaluating = false;
    })();
    try { await entry.promise; } catch (err) { F.registry.delete(id); throw err; }
    return exports;
  }
  // ---- the vi object ----
  const jb = api.jestBase;
  const queueMock = (path, factory, opts, extra) => F.pending.push({ path, factory: typeof factory === 'function' ? factory : null, opts: typeof factory === 'object' ? factory : opts, importer: caller(), ...extra });
  const vi = Object.create(jb);
  Object.assign(vi, {
    hoisted: (fn) => fn(),
    mock: (path, factory, opts) => { queueMock(typeof path === 'string' ? path : String(path), factory, opts); },
    doMock: (path, factory, opts) => { queueMock(String(path), factory, opts); },
    unmock: (path) => { F.pending.push({ path: String(path), unmock: true, importer: caller() }); },
    doUnmock: (path) => { F.pending.push({ path: String(path), unmock: true, importer: caller() }); },
    importActual: async (path) => { await flushMocks(); return loadActual(await vtResolve(path, caller())); },
    importMock: async (path) => { const id = await vtResolve(path, caller()); if (!F.mocks.has(id)) F.mocks.set(id, { factory: null }); return getMock(id, path); },
    mocked: (x) => x,
    resetModules: () => { for (const k of [...F.registry.keys()]) if (!F.mocks.has(k)) F.registry.delete(k); return vi; },
    stubGlobal: (name, value) => { if (!F.stubbedGlobals.has(name)) F.stubbedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name)); Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: true }); return vi; },
    unstubAllGlobals: () => { for (const [k, d] of F.stubbedGlobals) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; } F.stubbedGlobals.clear(); return vi; },
    stubEnv: (name, value) => { if (!F.stubbedEnv.has(name)) F.stubbedEnv.set(name, { had: name in env, v: env[name], hadP: name in process.env, p: process.env[name] }); env[name] = value; if (value === undefined) delete process.env[name]; else process.env[name] = String(value); return vi; },
    unstubAllEnvs: () => { for (const [k, o] of F.stubbedEnv) { if (o.had) env[k] = o.v; else delete env[k]; if (o.hadP) process.env[k] = o.p; else delete process.env[k]; } F.stubbedEnv.clear(); return vi; },
    useFakeTimers: (o = {}) => { const tf = o.toFake; const dnf = ['nextTick', 'queueMicrotask'].filter((k) => !(tf && tf.includes(k))); api.useFake({ ...o, doNotFake: [...(o.doNotFake || []), ...dnf] }); return vi; },
    isFakeTimers: () => api.st.fakeOn,
    getMockedSystemTime: () => (api.st.fakeOn ? new REAL.Date(api.st.clock.now) : null),
    waitFor: async (cb, o) => { const timeout = typeof o === 'number' ? o : (o && o.timeout) || 1000, interval = (o && o.interval) || 50; const t0 = REAL.Date.now(); for (;;) { try { return await cb(); } catch (e) { if (REAL.Date.now() - t0 > timeout) throw e; } await new Promise((r) => REAL.setTimeout(r, interval)); } },
    waitUntil: async (cb, o) => { const timeout = typeof o === 'number' ? o : (o && o.timeout) || 1000, interval = (o && o.interval) || 50; const t0 = REAL.Date.now(); for (;;) { const v = await cb(); if (v) return v; if (REAL.Date.now() - t0 > timeout) throw new Error('Timed out in waitUntil!'); await new Promise((r) => REAL.setTimeout(r, interval)); } },
    dynamicImportSettled: async () => { await new Promise((r) => REAL.setTimeout(r, 0)); },
    setConfig: () => vi, resetConfig: () => vi,
  });
  const G = api.G;
  const noop = () => {};
  F.vitestModule = { ...G, vi, vitest: vi, suite: G.describe, expect: G.expect, assert: (v, m) => { if (!v) throw new Error(m || 'assertion failed'); }, onTestFailed: noop, onTestFinished: noop, expectTypeOf: () => new Proxy(function () {}, { get: (t, k) => (k === 'then' ? undefined : t), apply: (t) => t }), assertType: noop, bench: noop, chai: undefined, default: undefined };
  F.vitestModule.default = F.vitestModule;
  if (VT.test.globals) Object.assign(globalThis, G, { vi, vitest: vi, suite: G.describe });
  // config-driven per-test resets, as vitest's runner
  const cfg = { ...VT.cfg };
  const origClear = jb.clearAllMocks;
  api.beforeEachTest = () => { if (cfg.unstubGlobals) vi.unstubAllGlobals(); if (cfg.unstubEnvs) vi.unstubAllEnvs(); };
  // coverage, as @vitest/coverage-v8's worker: precise coverage started per file, taken at its end
  let covSession = null;
  if (process.env.MATEST_COVERAGE_DIR) {
    const insp = await import('node:inspector/promises');
    covSession = new insp.Session(); covSession.connect();
    await covSession.post('Profiler.enable');
    await covSession.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  }
  try {
    const snapMod = await import(pathToFileURL(VT.snapEntry).href);
    const envMod = await import(pathToFileURL(VT.snapEnvEntry).href);
    const update = process.env.MATEST_SNAPSHOT_UPDATE === 'all' ? 'all' : (process.env.MATEST_CI !== undefined ? process.env.MATEST_CI === '1' : isCI()) ? 'none' : 'new';
    const client = new snapMod.SnapshotClient({ isEqual: (r, p) => api.subsetEquals(r, p) });
    const senv = new envMod.NodeSnapshotEnvironment();
    senv.getHeader = () => '// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html';   // vitest's own environment's header
    await client.setup(f, { updateSnapshot: update, snapshotEnvironment: senv, snapshotFormat: VT.test.snapshotFormat || {}, expand: !!VT.test.expandSnapshotDiff });
    api.st.vtSnap = { client, strip: snapMod.stripSnapshotIndentation };
    // expect.addSnapshotSerializer goes to @vitest/snapshot's serializer list, as in vitest
    api.G.expect.addSnapshotSerializer = (pl) => snapMod.addSerializer(pl);
  } catch (e) { process.stderr.write('matest: vitest snapshots unavailable: ' + ((e && e.message) || e) + '\n'); }
  let loadErr = null;
  let envTeardown = null;
  const envName = vtEnvFor(f);
  if (envName !== 'node') {
    const E = VT.envs && VT.envs[envName];
    if (!E) { out({ event: 'suite_error', status: 'errored', message: `Test suite failed to run: environment "${envName}" is not supported` }); out({ event: 'summary', passed: 0, failed: 0 }); return; }
    try { const r = await E.setup(globalThis, VT.test.environmentOptions || {}); envTeardown = r && r.teardown; }
    catch (e) { out({ event: 'suite_error', status: 'errored', message: 'Test suite failed to run: environment ' + envName + ': ' + String((e && e.message) || e) }); out({ event: 'summary', passed: 0, failed: 0 }); return; }
  }
  try {
    for (const s of [].concat(VT.test.setupFiles || [])) await loadInline(await vtResolve(resolve(VT.root, s), join(VT.root, 'index.html')));
    await loadInline(resolve(f));
  } catch (e) { loadErr = e; }
  const restore = async () => {
    api.useReal(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
    if (envTeardown) { try { await envTeardown(globalThis); } catch {} }
    for (const k of Object.getOwnPropertyNames(globalThis)) if (!globalsBefore.has(k)) { try { delete globalThis[k]; } catch {} }
    for (const [k, d] of globalsBefore) { const now = Object.getOwnPropertyDescriptor(globalThis, k); if (!now || ('value' in d && now.value !== d.value)) { try { Object.defineProperty(globalThis, k, d); } catch {} } }
    for (const k of Object.keys(process.env)) if (!(k in envBefore)) delete process.env[k];
    Object.assign(process.env, envBefore);
  };
  if (loadErr) {
    out({ event: 'suite_error', status: 'errored', message: 'Test suite failed to run: ' + String((loadErr && loadErr.stack) || loadErr).slice(0, 1500) });
    out({ event: 'summary', passed: 0, failed: 0 });
    await restore();
    return;
  }
  await runTree(api, cfg, f, rel || relative(process.cwd(), f));
  if (api.st.vtSnap) {
    try { const r = await api.st.vtSnap.client.finish(f); if (r.added || r.updated || r.unmatched || r.unchecked || r.matched || r.fileDeleted) { const upd = process.env.MATEST_SNAPSHOT_UPDATE === 'all'; out({ event: 'snapshot', file: relative(process.cwd(), f), added: r.added, updated: r.updated, matched: r.matched, unmatched: r.unmatched, removed: upd ? r.unchecked : 0, obsolete: upd ? 0 : r.unchecked }); } }
    catch (e) { out({ event: 'suite_error', status: 'errored', message: 'saving snapshots failed: ' + String((e && e.message) || e) }); }
  }
  if (covSession) await vtTakeCoverage(covSession, F, f);
  await restore();
  out({ event: 'summary', passed: 0, failed: 0 });
}
async function vtTakeCoverage(sess, F, testFile) {
  const { result } = await sess.post('Profiler.takePreciseCoverage');
  await sess.post('Profiler.stopPreciseCoverage'); await sess.post('Profiler.disable'); sess.disconnect();
  const inline = new Set([...F.registry.keys()].map((k) => k.replace(/\?.*$/, '')));
  const keep = [];
  for (const e of result) {
    const p = e.url.startsWith('file://') ? decodeURIComponent(e.url.slice(7)) : e.url;
    if (!p.startsWith('/') || p.includes('/node_modules/') || !inline.has(p)) continue;
    keep.push({ ...e, url: 'file://' + p, startOffset: VT_PREFIX.length });   // vitest builds file:// urls without encoding
  }
  const f = join(process.env.MATEST_COVERAGE_DIR, 'cov-w' + (process.env.MATEST_WORKER_ID || '1') + '.json');
  let prev = { run: '', procs: [] };
  try { prev = JSON.parse(readFileSync(f, 'utf8')); } catch {}
  const run = process.env.MATEST_COV_RUN || '';
  const procs = prev.run === run ? prev.procs : [];
  procs.push({ result: keep, environment: F.viteEnv, testFile });
  const { writeFileSync, mkdirSync } = await import('node:fs');
  mkdirSync(process.env.MATEST_COVERAGE_DIR, { recursive: true });
  writeFileSync(f, JSON.stringify({ run, mode: 'vitest', procs }));
}
// the report: vitest's own coverage provider (createVitest + initCoverageProvider), fed the per-file coverage
async function vitestCoverageReport() {
  const root = resolve(process.env.MATEST_VITEST);
  const L = await vitestLoad(root);
  const vn = await import(pathToFileURL(L.req.resolve('vitest/node')).href);
  const cov = { enabled: true };
  if (process.env.MATEST_COVERAGE_OUT) cov.reportsDirectory = resolve(process.env.MATEST_COVERAGE_OUT);
  if (process.env.MATEST_COVERAGE_REPORTERS) cov.reporter = process.env.MATEST_COVERAGE_REPORTERS.split(',');
  if (process.env.MATEST_COVERAGE_REPORT_ON_FAILURE) cov.reportOnFailure = true;
  const ctx = await vn.createVitest('test', { config: L.file || false, root, watch: false, reporters: [], coverage: cov }, { logLevel: 'silent' }, { stdout: process.stderr, stderr: process.stderr });
  await ctx.initCoverageProvider();
  const provider = ctx.coverageProvider;
  if (!provider) throw new Error('no vitest coverage provider (install @vitest/coverage-v8)');
  await provider.clean(provider.options.clean);
  // vitest's reportOnFailure (default false): no coverage report when tests failed
  if (process.env.MATEST_TESTS_FAILED === '1' && !provider.options.reportOnFailure) {
    process.stderr.write('matest: tests failed, so no coverage report (vitest coverage.reportOnFailure is false)\n');
    process.stdout.write(JSON.stringify({ provider: 'vitest-v8', skipped: 'tests failed and coverage.reportOnFailure is false', thresholds_ok: true, threshold_failures: [] }) + '\n');
    try { await ctx.close(); } catch {}
    return;
  }
  const dir = process.env.MATEST_COVERAGE_DIR, run = process.env.MATEST_COV_RUN || '';
  for (const n of readdirSync(dir)) {
    if (!/^cov-w\d+\.json$/.test(n)) continue;
    let d; try { d = JSON.parse(readFileSync(join(dir, n), 'utf8')); } catch { continue; }
    if (d.run !== run || d.mode !== 'vitest') continue;
    for (const w of d.procs) await provider.onAfterSuiteRun({ coverage: { result: w.result }, environment: w.environment, projectName: '', testFiles: [w.testFile] });
  }
  const before = process.exitCode;
  const map = await provider.generateCoverage({ allTestsRun: true });
  await provider.reportCoverage(map, { allTestsRun: true });
  const failed = process.exitCode !== before && process.exitCode;
  process.exitCode = before;
  const s = map.getCoverageSummary ? map.getCoverageSummary().data : null;
  process.stdout.write(JSON.stringify({ provider: 'vitest-v8', files: map.files().length, total: s ? { lines: s.lines.pct, statements: s.statements.pct, branches: s.branches.pct, functions: s.functions.pct } : null, thresholds_ok: !failed, threshold_failures: failed ? ['see vitest output above'] : [], reports_directory: relative(process.cwd(), provider.options.reportsDirectory) }) + '\n');
  try { await ctx.close(); } catch {}
}

// ================================ entry points ====================================================
const mode = process.argv[2];
if (mode === '--vitest-config') {
  try {
    const root = process.cwd();
    const L = await vitestLoad(root);
    let vfiles = null;
    if (Array.isArray(L.test.projects) && L.test.projects.length) {
      // workspaces: the files are what vitest's own project globbing finds
      const vn = await import(pathToFileURL(L.req.resolve('vitest/node')).href);
      const vc = await vn.createVitest('test', { config: L.file || false, root, watch: false, reporters: [], coverage: { enabled: false } }, { logLevel: 'silent' }, { stdout: process.stderr, stderr: process.stderr });
      vfiles = [...new Set((await vc.globTestSpecifications()).map((sp) => relative(process.cwd(), sp.moduleId || sp.filepath)))].sort();
      await vc.close();
    }
    process.stdout.write(JSON.stringify({ ok: true, from: L.file ? relative(root, L.file) : '', files: vfiles || vitestDiscover(root, L.test, L.defaults), jobs: 0, timeout_ms: L.test.testTimeout || 5000, collect_coverage: !!(L.test.coverage && L.test.coverage.enabled), unsupported: [L.test.environment && L.test.environment !== 'node' ? 'environment=' + L.test.environment : null, L.test.browser && L.test.browser.enabled ? 'browser mode' : null].filter(Boolean) }) + '\n');
  } catch (e) { process.stdout.write(JSON.stringify({ ok: false, error: 'vitest config failed to load: ' + String((e && e.message) || e) }) + '\n'); }
  process.exit(0);
}
if (process.env.MATEST_VITEST && mode === '--coverage-report') { await vitestCoverageReport(); process.exit(0); }
if (process.env.MATEST_VITEST) {
  await vitestInit();
  const files = mode === '--batch' ? (process.env.MATEST_FILES || '').split('\n').filter(Boolean) : [mode];
  let current = '';
  process.on('uncaughtException', (e) => out({ event: 'suite_error', status: 'errored', message: 'uncaught exception in ' + current + ': ' + String((e && e.stack) || e).slice(0, 800) }));
  process.on('unhandledRejection', (e) => out({ event: 'suite_error', status: 'errored', message: 'unhandled rejection in ' + current + ': ' + String((e && e.stack) || e).slice(0, 800) }));
  for (const f of files) {
    current = f;
    if (mode === '--batch') out({ event: 'file_begin', name: f });
    const t0 = Date.now();
    await runVitestFile(resolve(f), f);
    if (mode === '--batch') out({ event: 'file_end', name: f, ms: Date.now() - t0 });
  }
  try { await VT.server.close(); } catch {}
  process.exit(0);
}
if (mode === '--jest-config') {
  try {
    const c = await loadJestConfig(process.cwd());
    if (!c) { process.stdout.write(JSON.stringify({ ok: false, error: 'no jest config (jest.config.* or package.json "jest")' }) + '\n'); process.exit(0); }
    const projects = c.projectList ? c.projectList.map((pc, i) => ({ name: pc.displayName || relative(process.cwd(), pc.rootDir) || String(i), index: i, files: discover(pc) })) : [];
    const files = c.projectList ? [] : discover(c);
    let jobs = 0;
    if (typeof c.maxWorkers === 'number') jobs = c.maxWorkers;
    else if (typeof c.maxWorkers === 'string' && c.maxWorkers.endsWith('%')) jobs = Math.max(1, Math.floor((await import('node:os')).cpus().length * parseInt(c.maxWorkers, 10) / 100));
    const unsupported = [...c.unsupported, ...(c.projectList || []).flatMap((pc) => pc.unsupported)];
    process.stdout.write(JSON.stringify({ ok: true, from: relative(process.cwd(), c.from), files, projects, jobs, timeout_ms: c.testTimeout, collect_coverage: !!c.collectCoverage, unsupported }) + '\n');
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
