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
| Speed, stated precisely | on a fixed corpus, per-phase numbers vs Jest/Vitest (cold start, 1000 trivial files, warm re-run) published with the command to reproduce | numbers published in v0.3.0 (BENCH.md): orchestration, isolation, cache; the like-for-like JS comparison waits for M4 |
| Distribution | one run sharded across colony nodes, results identical to local | **met in v0.4.1** on one node, locally and on pve2 CT 203 (`conformance/colony.sh`); multi-node needs a shared repo path, not yet exercised on a real second node |
| Language-agnostic for real | the same protocol passes the golden adapter suite for MFL, C, JS, PHP | **met in v0.6.0**: MFL, C, JS and PHP pass the same golden suite (81 checks) under local and cell executors |

Anti-goals we will refuse even if asked: a dependency-graph cache that guesses,
retries that hide flakiness, output that only a human can parse.
