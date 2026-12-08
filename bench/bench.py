#!/usr/bin/env python3
"""bench.py CORPUS [--reps 3] [--tools DIR] [--only js] — wall-clock medians, one JSON doc on stdout.
Each scenario is capped at 60 s. Run on pve2 CT 203 only (see docs/BENCH.md)."""
import json, os, statistics, subprocess, sys, time
corpus = sys.argv[1]; reps = 3; tools = None
a = sys.argv[2:]
if "--reps" in a: reps = int(a[a.index("--reps") + 1])
only = a[a.index("--only") + 1] if "--only" in a else None
if "--tools" in a: tools = a[a.index("--tools") + 1]
M = os.environ.get("MATEST", "matest")
def run(cmd, cwd, env=None, cap=60):
    e = dict(os.environ); e.update(env or {})
    t = time.time()
    p = subprocess.run(cmd, cwd=cwd, shell=True, env=e, capture_output=True, timeout=cap)
    return (time.time() - t) * 1000, p.returncode
def scen(name, cmd, cwd, env=None, pre=None):
    ms = []; rc = 0
    for _ in range(reps):
        if pre: pre()
        t, rc = run(cmd, cwd, env); ms.append(t)
    return {"scenario": name, "cmd": cmd, "median_ms": round(statistics.median(ms)), "runs_ms": [round(x) for x in ms], "exit": rc}
out = []
c, n, j = corpus + "/c", corpus + "/noop", corpus + "/js"
if only != "js": out.append(scen("matest noop adapter, local (orchestrator overhead)", f"{M} run", n))
if only != "js": out.append(scen("matest C adapter, local (cc compile + run)", f"{M} run", c))
if only != "js": out.append(scen("matest C adapter, cell (one jail per file)", f"{M} run --executor cell", c))
if only != "js": run(f"{M} run --cache", c)
if only != "js": out.append(scen("matest C adapter, warm cache (--cache, nothing changed)", f"{M} run --cache", c))
if tools:
    env = {"PATH": f"{tools}/node/bin:{tools}/js/node_modules/.bin:" + os.environ["PATH"]}
    J = f"{tools}/js/node_modules/.bin/jest --silent --rootDir {j} --testEnvironment node --testMatch '**/*.test.js'"
    out.append(scen("matest JS warm (one node per job, worker_thread per file), 4 jobs", f"{M} run --jobs 4", j, env))
    out.append(scen("jest, --maxWorkers=4", J + " --maxWorkers=4", j, env))
    out.append(scen("matest JS cold (node per file), 4 jobs", f"{M} run --jobs 4 --no-warm", j, env))
    out.append(scen("matest JS warm, 8 jobs", f"{M} run --jobs 8", j, env))
    out.append(scen("jest, default workers", J, j, env))
    out.append(scen("vitest run (default)", f"{tools}/js/node_modules/.bin/vitest run --globals --root {j} --reporter=dot", j, env))
    out.append(scen("bare node startup (floor for any JS runner)", "node -e 0", j, env))
files = len([f for f in os.listdir(c + "/tests")])
print(json.dumps({"corpus": corpus, "files": files, "reps": reps, "results": out}, indent=1))
