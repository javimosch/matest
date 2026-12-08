#!/usr/bin/env python3
"""bench-real.py TOOLS_DIR [--reps 3] — runs the gen-real.py corpus (in TOOLS_DIR/js/{node,web,vite}) under
jest 29.7 / vitest 4.1 and under matest, at equal parallelism. Wall clock of the whole command, median of
REPS; each run capped at 60 s. Every run's passed-test count is recorded, so a fast wrong run shows up."""
import json, os, statistics, subprocess, sys, time
T = sys.argv[1]; reps = int(sys.argv[sys.argv.index('--reps') + 1]) if '--reps' in sys.argv else 3
M = os.environ.get('MATEST', 'matest'); J = f'{T}/js'
env = dict(os.environ, PATH=f'{T}/node/bin:{J}/node_modules/.bin:' + os.environ['PATH'], MATEST_SCRATCH=f'{T}/scratch', CI='true')
def run(cmd, cwd, out_json=None):
    t = time.time()
    p = subprocess.run(cmd, cwd=cwd, shell=True, env=env, capture_output=True, text=True, timeout=60)
    ms = (time.time() - t) * 1000
    passed = None
    try:
        if out_json and os.path.exists(out_json): passed = json.load(open(out_json))['numPassedTests']
        else: passed = json.loads(p.stdout.strip().splitlines()[-1])['summary']['passed']
    except Exception: pass
    return ms, p.returncode, passed
def scen(name, cmd, cwd, out_json=None):
    rs = [run(cmd, cwd, out_json) for _ in range(reps)]
    return {'scenario': name, 'median_ms': round(statistics.median(r[0] for r in rs)), 'runs_ms': [round(r[0]) for r in rs], 'exit': [r[1] for r in rs], 'passed': [r[2] for r in rs]}
R = []
for w in ('4',):
    R.append(scen(f'node: jest 29.7 --maxWorkers={w}', f'jest --maxWorkers={w} --json --outputFile=/tmp/bj.json', f'{J}/node', '/tmp/bj.json'))
    R.append(scen(f'node: matest jest --maxWorkers={w}', f'{M} jest --maxWorkers={w}', f'{J}/node'))
R.append(scen('node: jest 29.7 --runInBand', 'jest -i --json --outputFile=/tmp/bj.json', f'{J}/node', '/tmp/bj.json'))
R.append(scen('node: matest jest --runInBand', f'{M} jest -i', f'{J}/node'))
R.append(scen('web (babel-jest + jsdom): jest 29.7 --maxWorkers=4', 'jest --maxWorkers=4 --json --outputFile=/tmp/bj.json', f'{J}/web', '/tmp/bj.json'))
R.append(scen('web (babel-jest + jsdom): matest jest --maxWorkers=4', f'{M} jest --maxWorkers=4', f'{J}/web'))
R.append(scen('vite (TS, vi.mock, happy-dom): vitest 4.1 run --maxWorkers=4', 'vitest run --maxWorkers=4 --reporter=json --outputFile=/tmp/bv.json', f'{J}/vite', '/tmp/bv.json'))
R.append(scen('vite (TS, vi.mock, happy-dom): matest vitest --maxWorkers=4', f'{M} vitest --maxWorkers=4', f'{J}/vite'))
print(json.dumps({'reps': reps, 'results': R}, indent=1))
