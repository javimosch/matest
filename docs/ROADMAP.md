# matest — roadmap

Each milestone is a tagged release. Status is what is true, not what is hoped.

## M0 — runner + MFL adapter, local executor — **v0.1.0**
`run` / `list` / `init` / `guide` / `help-json`; `matest.json` suites; globbing;
parallel `--jobs`; per-assertion results with stable ids and runnable repros;
exit 0/80/90/92; MFL adapter via a drop-in `framework/test.src` replacement (test
files unchanged); matest's own unit suite runs under matest; grange's six suites
(915 assertions) pass.
Not in M0: `--stream`, cache, shards, cell/colony executors, feedback/update/telemetry.

## M1 — isolation, second language, conformance — **v0.2.0**
Shipped: `--executor cell` (one jail per file; repo read-only, scratch bind,
no network); C adapter (`matest.h`, constructor registry, EXPECT/ASSERT, crash
detection); `--stream`; `why`; `feedback` (relay-only variant of cli-feedback-spec);
golden adapter conformance suite (`conformance/run.sh`, 34 checks over both
adapters × both executors); grange's six suites also pass under cell.
**Deferred to a decision, not forgotten:** `update` (cli-update-spec needs a
public `/version` + artifact endpoint; the repo and releases are private today)
and `telemetry` (needs a collector URL). Both are listed in `help-json` only once they exist.

## M2 — measured speed on pve2 203 — **v0.3.0**
Shipped: `--shard i/n`; opt-in conservative cache (`--cache`); bench harness
(`bench/`); first published numbers in [BENCH.md](BENCH.md): orchestration
0.3 ms/file, cell isolation ≈ 3 ms/file, warm cache 158 ms vs 3 s.
Honest limit: no like-for-like win over jest/vitest is claimed; that needs the JS adapter (M4).

## M3 — colony executor — **v0.4.1** (v0.4.0 was tagged in source only)
`--executor colony --shards N`: one colony job per shard (a job's ~3 s scheduling
latency, measured in a spike, rules out a pod per file); results merged from job
logs; `conformance/colony.sh` proves a colony run reports the same tests as a local run.
Precondition: the repo at the same path on every node (shared mount); no repo sync yet.

## M4 — JS adapter — **v0.5.0**
`lang: js`: a self-contained Jest-compatible core (describe/it/test + skip/todo/each,
hooks, `expect` with `.not`/`.resolves`/`.rejects`, `jest.fn`/`spyOn`), embedded in the
binary, run with node per file (works under local, cell and colony — node's directory is
bound read-only into jails). Not implemented: module mocks, fake timers, jsdom,
snapshots, `.only`. Benchmarked like-for-like in [BENCH.md](BENCH.md): ≈25% slower
than jest, ≈2.4× faster than vitest on 200 trivial files; **no speed win over jest is claimed**.
Idea, not scheduled: opt-in warm node worker (trades per-file isolation for startup).

## M5 — PHP adapter, watch mode — v0.6.0
PHP adapter; `watch` via the daemon spec (`serve`/`daemon`/`/_health`).

## Later
spore runtime class for kernel-level tests; dependency-aware cache (needs
per-language dependency providers and proof it never hits wrongly).
