# matest — north star

**An agent can ask "is this repo green, and if not, exactly what do I run to
see why?" in any language, in one command, and trust the answer.**

How we know we are getting there — each is a measurable gate, not a feeling:

| Gate | Measure | Status |
|---|---|---|
| Honest verdict | failing run → exit 90 + `ok:false` + a runnable `repro` per failure; empty selection → 92; adapter crash → errored, never green | **met in v0.1.0** (MFL) |
| Real consumer | grange's six suites run unchanged, same assertion counts as `machin test` (915 here) | **met in v0.1.0** |
| Spec conformance | `cli-spec-conformance` passes output + guide MUSTs | **met** (19/19; daemon n/a until `watch`) |
| Isolation is cheap | `--executor cell`: per-file jail overhead < 15 ms over a plain fork, measured on pve2 203 | **met in v0.3.0**: ≈ 3 ms per file on CT 203 (shared host; see BENCH.md) |
| Speed, stated precisely | on a fixed corpus, per-phase numbers vs Jest/Vitest published with the command to reproduce | **met in v0.7.0**: JS warm mode 85 ms vs jest 1385 ms at equal parallelism on 200 trivial files (BENCH.md, with caveats) |
| Distribution | one run sharded across colony nodes, results identical to local | **met in v0.4.1** on one node, locally and on pve2 CT 203 (`conformance/colony.sh`); multi-node needs a shared repo path, not yet exercised on a real second node |
| Drop-in for jest | a real jest project runs with `matest jest` and every test has the same outcome as under jest | **met in v0.8.0** on a private 408-file, 9,412-test Node codebase ; coverage identical to jest for both providers since v0.10.0; lcov and snapshots byte-identical in v0.11.0; jsdom + projects in v0.13.0; transforms in v0.14.0, verified on a second (Vue/TS, jest 27) codebase |
| Drop-in for vitest | a real vitest project runs with `matest vitest`, same outcome per test | **met in v0.15.0** on a private Vue 3 + TS app (69 files, 1,122 tests) |
| Faster on project-shaped code | jest/vitest-shaped corpora, same test counts | **met in v0.15.0**: 1.9–3.6× vs jest 29.7, 7.4× vs vitest 4.1, 2.1× vs phpunit 10.5 and 2.4× vs paratest (v0.17.0; rbm4, `bench/bench-real.py`) |
| Language-agnostic for real | the same protocol passes the golden adapter suite for MFL, C, JS, PHP | **met in v0.6.0**: MFL, C, JS and PHP pass the same golden suite (81 checks) under local and cell executors |

Anti-goals we will refuse even if asked: a dependency-graph cache that guesses,
retries that hide flakiness, output that only a human can parse.
