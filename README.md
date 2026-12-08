# matest

A language-agnostic, agent-first test orchestrator, written in [machin](https://github.com/javimosch/machin) (MFL).
It runs each test file through a per-language adapter and returns **one JSON verdict** on stdout, with a
runnable `repro` for every failure.

**Status: v0.7.0 — MFL, C, JS and PHP adapters; JS warm mode (~16× faster than jest at equal parallelism on trivial tests, see BENCH.md); `watch`; local, cell and colony executors; `--shard`; opt-in cache.** Numbers: [docs/BENCH.md](docs/BENCH.md). See [docs/ROADMAP.md](docs/ROADMAP.md).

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
