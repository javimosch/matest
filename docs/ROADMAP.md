# matest — roadmap

Each milestone is a tagged release. Status is what is true, not what is hoped.

## M0 — runner + MFL adapter, local executor — **v0.1.0**
`run` / `list` / `init` / `guide` / `help-json`; `matest.json` suites; globbing;
parallel `--jobs`; per-assertion results with stable ids and runnable repros;
exit 0/80/90/92; MFL adapter via a drop-in `framework/test.src` replacement (test
files unchanged); matest's own unit suite runs under matest; grange's six suites
(915 assertions) pass.
Not in M0: `--stream`, cache, shards, cell/colony executors, feedback/update/telemetry.

## M1 — isolation + the other contract commands — v0.2.0
- `--executor cell` (one jail per file; repo read-only, scratch tmpfs).
- `feedback`, `update`, `telemetry` per their specs; static (musl) release builds.
- C adapter (constructor-attribute registry) as the second language, proving the protocol is not MFL-shaped.
- Golden adapter conformance suite (`conformance/`).
- `--stream` NDJSON events; `why`.

## M2 — measured speed on pve2 203 — v0.3.0
- Benchmark corpus generator + harness; runs on 203 only, ≤1 min per bench.
- Conservative result cache (A7), `--shard i/n`, `snapshot` store.
- First published numbers, per phase.

## M3 — colony executor — v0.4.0
Verify a run-to-completion pod kind in colony; shard one run across nodes;
local vs cluster results must be identical.

## M4 — JS adapter — v0.5.0
ESM, Jest-compatible core, warm worker mode; benchmarked against Vitest on the M2 corpus.

## M5 — PHP adapter, watch mode — v0.6.0
PHP adapter; `watch` via the daemon spec (`serve`/`daemon`/`/_health`).

## Later
spore runtime class for kernel-level tests; dependency-aware cache (needs
per-language dependency providers and proof it never hits wrongly).
