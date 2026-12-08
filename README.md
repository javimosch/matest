<p align="center"><img src="docs/icon.svg" width="112" alt="matest: three test results, two passing, one failing"></p>

# matest

A language-agnostic, agent-first test orchestrator, written in [machin](https://github.com/javimosch/machin) (MFL).
It runs each test file through a per-language adapter and returns **one JSON verdict** on stdout, with a
runnable `repro` for every failure. Site: [javimosch.github.io/matest](https://javimosch.github.io/matest/).

## ~16× faster than jest at equal parallelism

200 JavaScript test files × 10 trivial tests, 4 workers, median of 3 runs on a shared 8-core Linux container (2026-12-08):

| Runner | Workers | Median |
|---|---|---|
| **matest** (JS warm mode) | 4 | **85 ms** |
| jest 30.5.2 | 4 | 1,385 ms |
| jest 30.5.2, babel transform off | 4 | 1,539 ms |
| matest, one node process per file | 4 | 1,646 ms |
| jest 30.5.2 | default | 1,284 ms |
| vitest 5.1.2 | default | 3,927 ms |

How: in warm mode, each job keeps one node process alive and runs each test file in a fresh `vm` context, which is jest's own isolation model. The `require` cache is cleared between files, and ESM files run in a worker thread. All 2,000 tests were verified to run, and a test broken on purpose was caught with its location.

**Caveats.** These are trivial tests, so the win comes from removing per-file startup; on tests that do real work the ratio shrinks. The JS core has fewer features than jest: no transforms, module mocks, fake timers, jsdom, snapshots or `.only`. Modules loaded with `require` run in the main context, which is slightly weaker isolation than jest's. This is one run on a shared host. Details and a reproduction recipe are in [docs/BENCH.md](docs/BENCH.md).

**Status: v0.7.0, experimental.** It has MFL, C, JS and PHP adapters; local, cell and colony executors; `--shard`; an opt-in cache; and `watch`. See [docs/ROADMAP.md](docs/ROADMAP.md).

```sh
./build.sh                       # needs machin + a C compiler -> ./matest
matest init                      # writes matest.json
matest list
matest run --executor cell      # one jail per file (needs cell on PATH)
matest run --executor colony --shards 4   # one colony job per shard (COLONY_SERVER set)
matest watch                      # foreground; reruns changed files, one JSON result per change
matest run --human               # JSON on stdout, progress + failures on stderr
matest guide                     # the embedded manual (JSON)
```

Exit codes: `0` green · `90` tests failed/errored · `92` nothing matched · `80` bad args/config · `110` internal.

- Protocol (CLI contract + adapter contract): [PROTOCOL.md](PROTOCOL.md)
- [Vision](docs/VISION.md) · [North star](docs/NORTH-STAR.md) · [Roadmap](docs/ROADMAP.md)
- Example config for a real project: [examples/grange.matest.json](examples/grange.matest.json)

C tests: `#include "matest.h"` (printed by the adapter into the scratch dir), `MT_TEST(name) { MT_EXPECT_EQ_INT(a, b); }`; suite keys `srcs`, `cflags`, `ldflags`.
Verify a build: `conformance/run.sh ./matest`.

JS tests: `lang: js` runs plain `*.test.js` with a Jest-compatible core (no module mocks, fake timers, jsdom, snapshots or `.only`).

PHP tests: `describe/test/test_skip/test_todo/test_each/expect(...)->toBe(...)` (PHP 5.6+).

Not yet built (and not advertised by `help-json`): update, telemetry, snapshots, repo sync for colony nodes, daemon lifecycle for watch.
