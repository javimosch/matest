<p align="center"><img src="docs/icon.svg" width="112" alt="matest: three test results, two passing, one failing"></p>

# matest

A language-agnostic, agent-first test orchestrator, written in [machin](https://github.com/javimosch/machin) (MFL).
It runs each test file through a per-language adapter and returns **one JSON verdict** on stdout, with a
runnable `repro` for every failure. Site: [javimosch.github.io/matest](https://javimosch.github.io/matest/).

## A drop-in for jest

In a jest project, replace `jest` with `matest jest` in package.json. Nothing else changes: matest reads the
jest config and the common jest flags, and your test files run as they are.

```json
"scripts": { "test": "matest jest", "test:one": "matest jest -i -t 'parses dates'" }
```

**Checked, not hoped:** a private production Node codebase (408 test files, 9,412 tests; 280 files
use `jest.mock`, 188 `jest.spyOn`, 42 supertest, 10 an in-memory MongoDB, 8 fake timers) was run file by file under
jest 29.7 and under matest. Every test had the same outcome under both. `conformance/jest-compat.sh`
replays a feature fixture against outcomes recorded from real jest.

What is covered: `jest.mock` with factories, `__mocks__`, automocks and virtual mocks; `doMock`, `unmock`,
`requireActual`, `resetModules`, `isolateModules`; the full `jest.fn` API; modern fake timers; every common
matcher, asymmetric matchers, `expect.extend` and `expect.assertions`; `.only`, `.each` tables, `done`
callbacks; config keys `roots`, `testMatch`, `setupFilesAfterEnv`, `moduleNameMapper`, `clearMocks`,
`restoreMocks`, `maxWorkers`, `testTimeout` and more.

**Time on that codebase** (one worker, as its jest config sets; one run each on a busy laptop, so rough):

| Files | Tests | jest 29.7 | `matest jest` |
|---|---|---|---|
| its pre-push subset, 10 files | 512 | 15.8 s | 6.5 s |
| one slow route-test file | 30 | 31.7 s | 31.4 s |

matest saves jest's per-file startup and reuses compiled modules across files; a file whose time goes into
the tests themselves runs no faster. Every file there also waits 1 s in a shared `afterAll`, under both runners.

**Coverage:** `matest jest --coverage` reports what `jest --coverage` reports, with either of jest's providers:
the default babel/istanbul numbers, or `coverageProvider: 'v8'`. On the same codebase every file's covered/total
counts and every `coverageThreshold` message were identical to jest's, for both providers
(`conformance/jest-coverage.sh` replays a fixture). For istanbul numbers matest ports istanbul's instrumenter
(the version jest 29 runs) onto a vendored acorn parser and splices counters into the source without moving
lines; all 408 test files of that codebase still gave jest's outcomes with every module instrumented.
It writes jest's default reporters, `coverage-final.json`, `lcov.info` and `clover.xml`, byte-identical to
jest's for both providers on that codebase (clover's two timestamps aside), plus `coverage-summary.json`, an
html report in `coverage/lcov-report/` (matest's own layout) and a text table; it exits 93 when tests pass but
a threshold fails.

**Snapshots:** `toMatchSnapshot` (with property matchers and hints), `toThrowErrorMatchingSnapshot`, inline
snapshots, `-u`, `--ci` and obsolete-snapshot handling follow jest 29's rules, and the `.snap` files are
byte-identical to jest's: matest serializes with jest's own pretty-format, vendored, and honours `snapshotSerializers` and
`expect.addSnapshotSerializer` (`conformance/jest-snapshot.sh`).
Inline snapshots are written without prettier, indented two spaces past the calling line.

**Environments and projects:** `testEnvironment: 'jsdom'` (and `@jest-environment` docblocks) runs a file in a
jsdom window the way jest-environment-jsdom does, with the project's own jsdom and `browser` export conditions;
jest's `projects` (directory globs, config files, inline objects) run each project with its own config. Both were
checked test by test against jest (`conformance/jest-jsdom.sh`, `conformance/jest-projects.sh`).

**Transforms:** `transform`, `preset` (e.g. ts-jest), babel-jest, ts-jest, @vue/vue3-jest and any other transformer
run through the project's own jest (its `jest-config` and `@jest/transform`), so they behave exactly as under
jest, `jest.mock` hoisting included. Checked on a second private codebase, a Vue 3 + TypeScript frontend on jest 27
with jsdom (433 test files): every test had the same outcome as under jest, and with coverage on, `lcov.info` and
`cobertura-coverage.xml` were byte-identical to jest's (`conformance/jest-transform.sh`).

**Not yet:** `jest.mock` in native ESM test files (experimental in jest itself). A project that relies on it keeps jest for it.

## A drop-in for vitest

`matest vitest` runs a vitest project on vitest's own vite server (created through `vitest/node`, so every
transform is byte-identical to vitest's: plugins such as plugin-vue, aliases, TypeScript, `import.meta.env`, mock
hoisting), and matest runs the modules. `vi.mock` (factories, `importOriginal`, `__mocks__`, automocks), `vi.hoisted`, `vi.importActual`,
`vi.stubGlobal`/`vi.stubEnv`, fake timers (vitest's defaults), `vi.waitFor`, vitest's `mockReset` semantics,
`toHaveBeenCalledOnce`/`toBeTypeOf` and friends, happy-dom/jsdom through vitest's own environments, and a fresh
module graph per test file. Checked on a private Vue 3 + TypeScript app (vitest 4.1, happy-dom, 69 test files,
1,122 tests): every test had the same outcome as under vitest (`conformance/vitest-compat.sh`).
Coverage goes through vitest's own provider (`@vitest/coverage-v8`): coverage-final.json, lcov.info and the summary
are byte-identical to vitest's (`conformance/vitest-coverage.sh`), including `reportOnFailure`. Snapshots go
through `@vitest/snapshot`: `.snap` files and inline snapshots byte-identical to vitest's
(`conformance/vitest-snapshot.sh`). Workspaces (`test.projects`) run each file with its own project's environment, setup files and server (`conformance/vitest-projects.sh`). Not yet: browser mode.

## A drop-in for phpunit

In a PHPUnit project (5.7 to 10.x checked), run `matest phpunit` where you ran `vendor/bin/phpunit`. matest reads
`phpunit.xml(.dist)`, splits the test files across parallel workers, and the project's own PHPUnit runs each worker's
share with the project's own bootstrap and settings (matest never re-implements assertions, data providers or mocks).
`--filter`, `--group`, `--exclude-group`, `--testsuite`, `-c` and `--stop-on-failure` pass through. Results are
PHPUnit's: on guzzle/psr7 (PHPUnit 5.7, 936 tests) and on a 1,800-test PHPUnit 10.5 corpus every test had the same
outcome as under plain PHPUnit (`conformance/phpunit-compat.sh`, `conformance/phpunit-diff.py`).
Coverage: `--coverage-clover FILE`, `--coverage-xml DIR`, `--coverage-cobertura FILE`, `--coverage-crap4j FILE`, `--coverage-html DIR`, `--coverage-php FILE`, `--coverage-text`. Each worker writes its
own `.cov` through the project's PHPUnit (pcov, xdebug or phpdbg, whichever the project has), and matest merges them with
the project's own `sebastian/code-coverage` and writes the reports. On PHPUnit 9.6, 10.5 and 11.5, each with pcov and xdebug,
the clover, cobertura, crap4j and xml reports are identical to plain PHPUnit's apart from timestamps (6 combinations,
`conformance/phpunit-coverage-matrix.sh`), including partially covered classes and an untested file; the text summary matches
(`conformance/phpunit-coverage.sh`). Not verified: phpdbg (PHPUnit itself crashes under phpdbg 8.3.6 here) and PHPUnit 5.7 to 8
coverage reports; `--coverage-html` was not compared file by file.

## Faster than jest, vitest and phpunit on project-shaped code

`bench/gen-real.py` generates three corpora shaped like the private codebases above (200 test files each): **node**
(CommonJS, each file requires a chain of modules from a 300-module graph and mocks 3 with `jest.mock` factories, 20
async tests), **web** (babel-jest transform + jsdom, DOM building and events), **vite** (vitest: TypeScript, `vi.mock`
+ `vi.hoisted`, a quarter of the files under happy-dom). Every run of every scenario passed the same number of tests
under both runners (4,000 / 2,000 / 2,000). rbm4 (a shared 10-core VM), node 22.23, 2026-12-08, median of 3:

| Corpus | Workers | jest 29.7 / vitest 4.1 | `matest` | Speed-up |
|---|---|---|---|---|
| node (`jest.mock`, module chains) | 4 | 2,088 ms | **642 ms** | 3.3× |
| node | in band | 4,847 ms | **1,355 ms** | 3.6× |
| web (babel-jest + jsdom) | 4 | 2,578 ms | **1,332 ms** | 1.9× |
| vite (vitest: TS, `vi.mock`, happy-dom) | 4 | 8,412 ms | **1,130 ms** | 7.4× |
| **a real project** (private Vue 3 + TS app, 69 files, 1,122 tests, vitest 4.1) | default | 9,519 ms | **3,606 ms** | 2.6× |

The real-project row is one private suite on a quiet throwaway container (median of 3, 2026-12-10): both runners report 1,120 passed and the same 2 failing tests; real tests do real work, so the ratio is lower than on the synthetic corpora. Details in [docs/BENCH.md](docs/BENCH.md).

Reproduce: `bench/setup-real.sh DIR` (pinned tools), `bench/gen-real.py 200 DIR/js`, `MATEST=./matest bench/bench-real.py DIR`.
The vite row is v0.16.0, which starts vitest's own server (re-measured the same way; v0.15.0 was 998 ms). One run on a
shared machine (its load went from 1.4 to 3.6 during the minute of runs); the corpora are synthetic, so
real suites whose time goes into the tests themselves gain less. The jest-flavoured and vitest-flavoured corpora both
keep each runner's transform cache warm across the 3 runs.

**phpunit** (a pve2 throwaway container, 4 cores, PHP 8.3.6, PHPUnit 10.5, paratest 7; 2026-12-09, median of 3,
`bench/gen-php.py`: 200 test classes, 1,800 tests with setUp/tearDown, data providers, expected exceptions, fixtures):

| Runner | Workers | Median | `matest phpunit` |
|---|---|---|---|
| phpunit | 1 | 1,789 ms | **850 ms** (2.1×) |
| paratest | 4 | 2,003 ms | **850 ms** (2.4×) |

With coverage on (clover report, pcov): phpunit 2,557 / 2,480 / 2,530 ms, matest **1,282 / 1,262 / 1,302 ms** (about 2.0×), same
corpus plus an uncovered method per class. matest ran with `--jobs 4`. The host carried other containers' load (load average ~4.7); the tests are tiny, so process
startup dominates and paratest's worker bootstrap costs more than it saves at this size. Same per-test outcomes in all three.

## ~10× faster than jest on trivial tests

v0.8.0 (jest drop-in runtime), 200 JavaScript test files × 10 trivial tests, median of 3 runs on a shared 10-core Linux VM (rbm4, 2026-12-08, one run; node startup alone 160 ms there):

| Runner | Workers | Median |
|---|---|---|
| **matest** `run` (JS warm mode) | 4 | **352 ms** |
| jest 30.5.2 | 4 | 3,521 ms |
| jest 30.5.2 | default | 5,843 ms |
| vitest 5.1.2 | default | 18,681 ms |

Earlier, v0.7.0 (before the jest-compatible runtime) on a different shared 8-core container (CT 203):

| Runner | Workers | Median |
|---|---|---|
| **matest** (JS warm mode) | 4 | **85 ms** |
| jest 30.5.2 | 4 | 1,385 ms |
| jest 30.5.2, babel transform off | 4 | 1,539 ms |
| matest, one node process per file | 4 | 1,646 ms |
| jest 30.5.2 | default | 1,284 ms |
| vitest 5.1.2 | default | 3,927 ms |

How: in warm mode, each job keeps one node process alive and runs each test file in a fresh `vm` context, which is jest's own isolation model. The `require` cache is cleared between files, and ESM files run in a worker thread. All 2,000 tests were verified to run, and a test broken on purpose was caught with its location.

**Caveats.** These are trivial tests, so the win comes from removing per-file startup; on tests that do real work the ratio shrinks. The v0.8.0 runtime builds jest's full environment for every file, about 1.3–1.5× the v0.7.0 cost per trivial file; the two tables come from different machines and are not comparable with each other. This is one run on a shared host. Details and a reproduction recipe are in [docs/BENCH.md](docs/BENCH.md).

**Status: v0.8.0, experimental.** It has MFL, C, JS (jest drop-in) and PHP adapters; local, cell and colony executors; `--shard`; an opt-in cache; and `watch`. See [docs/ROADMAP.md](docs/ROADMAP.md).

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

Exit codes: `0` green · `90` tests failed/errored · `92` nothing matched · `93` coverage threshold not met · `80` bad args/config · `110` internal.

- Protocol (CLI contract + adapter contract): [PROTOCOL.md](PROTOCOL.md)
- [Vision](docs/VISION.md) · [North star](docs/NORTH-STAR.md) · [Roadmap](docs/ROADMAP.md)
- Example config for a real project: [examples/grange.matest.json](examples/grange.matest.json)

C tests: `#include "matest.h"` (printed by the adapter into the scratch dir), `MT_TEST(name) { MT_EXPECT_EQ_INT(a, b); }`; suite keys `srcs`, `cflags`, `ldflags`.
Verify a build: `conformance/run.sh ./matest`.

JS tests: `lang: js` suites, or no matest.json at all in a jest project (see above). Check the drop-in with `conformance/jest-compat.sh ./matest`.

PHP tests: `describe/test/test_skip/test_todo/test_each/expect(...)->toBe(...)` (PHP 5.6+).

Not yet built (and not advertised by `help-json`): update, telemetry, snapshots, repo sync for colony nodes, daemon lifecycle for watch.
