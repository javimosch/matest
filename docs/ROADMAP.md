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

## M2 — measured speed on pve2 203 — v0.3.0 (in progress)
Shipped in source: `--shard i/n`, opt-in conservative cache (`--cache`), bench
harness (`bench/`), concurrency regression check.
**No numbers are published yet.** The first run on CT 203 was taken while the
shared host sat at load average 10-15 (not only ours), the jest scenario failed
on a missing `package.json` (fixed in `bench/gen.py`), and one local C scenario
exited 90 under `--jobs 8` and load — a shared-header race in the C adapter is
the likely cause (fixed: per-run include dir), though a quiet-host rerun has not
confirmed it. A clean rerun needs a quiet host and your go-ahead for more load on 203.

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
