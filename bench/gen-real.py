#!/usr/bin/env python3
"""gen-real.py FILES TOOLS_JS_DIR — a corpus shaped like real projects, written into the tools' node project
(TOOLS_JS_DIR, which has node_modules), in three flavours:
  node/ : jest, CommonJS: each test file requires a chain of ~15 modules out of a 300-module graph, jest.mock()s
          3 of them with factories, 20 async tests with jest.fn/spyOn/expect.objectContaining
  web/  : jest + babel-jest + jsdom: ESM test files (babel-transformed), DOM building + events, jest.mock
  vite/ : vitest 4: TypeScript, vi.mock + vi.hoisted, 1 file in 4 under happy-dom
Deterministic (fixed seed) so runs are comparable."""
import os, random, sys, json
N, OUT = int(sys.argv[1]), sys.argv[2]
rnd = random.Random(42)
M = 300
def w(p, s):
    os.makedirs(os.path.dirname(p), exist_ok=True); open(p, 'w').write(s)
def deps(i):
    return sorted({rnd.randrange(i + 1, M) for _ in range(3)}) if i < M - 4 else []
graph = {i: deps(i) for i in range(M)}
# ---- node flavour (CommonJS)
for i in range(M):
    reqs = ''.join(f"const d{j} = require('./m{j}');\n" for j in graph[i])
    body = ' + '.join([f'd{j}.calc(x)' for j in graph[i]] or ['x'])
    w(f'{OUT}/node/src/m{i}.js', reqs + f"""const cache = new Map();
function calc(x) {{ if (cache.has(x)) return cache.get(x); const v = ({body}) % 1000003; cache.set(x, v); return v; }}
async function fetchThing(id) {{ await Promise.resolve(); return {{ id, value: calc(id), tags: ['a', 'b'] }}; }}
class Service{i} {{ constructor(dep) {{ this.dep = dep; }} async run(n) {{ const r = []; for (let k = 0; k < n; k++) r.push(await fetchThing(k)); return r; }} }}
module.exports = {{ calc, fetchThing, Service{i} }};
""")
w(f'{OUT}/node/jest.config.js', "module.exports = { testEnvironment: 'node', transform: {}, roots: ['<rootDir>/tests'], clearMocks: true };\n")
for f in range(N):
    entry = rnd.randrange(0, 60)
    mocked = sorted(rnd.sample(range(60, M), 3))
    mocks = ''.join(f"jest.mock('../src/m{m}', () => ({{ calc: jest.fn(() => {m}), fetchThing: jest.fn(async (id) => ({{ id, mocked: true }})), Service{m}: jest.fn() }}));\n" for m in mocked)
    tests = ''.join(f"""  test('case {t}', async () => {{
    const spy = jest.spyOn(mod, 'calc');
    const out = await mod.fetchThing({t});
    expect(out).toEqual(expect.objectContaining({{ id: {t}, tags: ['a', 'b'] }}));
    expect(typeof out.value).toBe('number');
    const s = new mod.Service{entry}(jest.fn());
    expect(await s.run(3)).toHaveLength(3);
    expect(spy).not.toHaveBeenCalled();
  }});
""" for t in range(20))
    w(f'{OUT}/node/tests/t{f}.test.js', mocks + f"const mod = require('../src/m{entry}');\ndescribe('file {f}', () => {{\n{tests}}});\n")
# ---- web flavour (babel + jsdom)
for i in range(60):
    w(f'{OUT}/web/src/w{i}.js', f"""export function render{i}(items) {{
  const ul = document.createElement('ul');
  for (const it of items) {{ const li = document.createElement('li'); li.textContent = it; li.className = 'item'; ul.appendChild(li); }}
  document.body.appendChild(ul);
  return ul;
}}
export const label{i} = (n) => `item ${{n}}`;
""")
w(f'{OUT}/web/jest.config.js', "module.exports = { testEnvironment: 'jsdom', roots: ['<rootDir>/tests'], transform: { '\\\\.js$': 'babel-jest' } };\n")
w(f'{OUT}/web/babel.config.js', "module.exports = { presets: [['@babel/preset-env', { targets: { node: 'current' } }]] };\n")
for f in range(N):
    i = rnd.randrange(0, 60)
    tests = ''.join(f"""  test('dom {t}', () => {{
    document.body.innerHTML = '';
    const ul = render{i}(Array.from({{ length: {5 + t} }}, (_, k) => label{i}(k)));
    const onClick = jest.fn();
    ul.addEventListener('click', onClick);
    ul.querySelector('li').click();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('.item')).toHaveLength({5 + t});
  }});
""" for t in range(10))
    w(f'{OUT}/web/tests/w{f}.test.js', f"import {{ render{i}, label{i} }} from '../src/w{i}';\ndescribe('web {f}', () => {{\n{tests}}});\n")
# ---- vite flavour (vitest)
for i in range(60):
    w(f'{OUT}/vite/src/v{i}.ts', f"""import {{ helper }} from './helper';
export interface Item {{ id: number; name: string }}
export function make{i}(n: number): Item[] {{ return Array.from({{ length: n }}, (_, k) => ({{ id: k, name: helper(k) }})); }}
export async function load{i}(n: number): Promise<number> {{ await Promise.resolve(); return make{i}(n).length; }}
""")
w(f'{OUT}/vite/src/helper.ts', "export const helper = (k: number): string => `n${k}`;\n")
w(f'{OUT}/vite/vitest.config.mjs', "export default { test: { include: ['tests/**/*.test.ts'] } };\n")
w(f'{OUT}/vite/package.json', json.dumps({'name': 'bench-vite', 'private': True, 'type': 'module'}))
for f in range(N):
    i = rnd.randrange(0, 60)
    env = '// @vitest-environment happy-dom\n' if f % 4 == 0 else ''
    tests = ''.join(f"""  it('v {t}', async () => {{
    expect(make{i}({t + 1})).toHaveLength({t + 1});
    expect(await load{i}(2)).toBe(2);
    expect(spyHelper).toHaveBeenCalled();
  }});
""" for t in range(10))
    w(f'{OUT}/vite/tests/v{f}.test.ts', env + f"""import {{ describe, it, expect, vi }} from 'vitest';
import {{ make{i}, load{i} }} from '../src/v{i}';
const {{ spyHelper }} = vi.hoisted(() => ({{ spyHelper: vi.fn((k: number) => 'm' + k) }}));
vi.mock('../src/helper', () => ({{ helper: spyHelper }}));
describe('vite {f}', () => {{
{tests}}});
""")
print(f'corpus: {N} files per flavour -> {OUT}/{{node,web,vite}}')
