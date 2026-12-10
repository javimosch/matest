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

## M5 — PHP adapter, watch mode — **v0.6.0**
PHP adapter (`lang: php`, PHP 5.6+, plain test files with `describe/test/expect(...)->toBe()...`,
own JSON encoder so it needs no extension and works in a jail). `matest watch`: foreground,
polls mtimes of tests/srcs/inputs/config, reruns `run --cache` on change, one result per
run on stdout. **Decision:** no `daemon start|stop|status` — a conformant lifecycle needs
fcntl-lock PID verification and child-process termination that MFL does not give natively,
so `watch` is foreground and an agent runs it under its own supervisor. Revisit on demand.

## M6 — beat jest — **v0.7.0**
JS warm mode: one node process per job, a fresh `vm` context per file (jest's own
isolation model), `require` cache cleared per file, ESM files in a worker_thread.
On CT 203, 200 files × 10 trivial tests at 4 workers: **matest 85 ms vs jest 1385 ms
(~16×)**, all 2000 tests verified to run; see [BENCH.md](BENCH.md) for the caveats
(trivial tests, fewer features, required modules evaluated in the main realm).

## M7 — jest drop-in — **v0.8.0**
`matest jest [jest flags]` runs a jest project unchanged. It reads the jest config (jest.config.* or
package.json `"jest"`: roots, testMatch/testRegex, testPathIgnorePatterns, setupFiles(AfterEnv),
moduleNameMapper, moduleDirectories, modulePaths, clear/reset/restoreMocks, testTimeout, maxWorkers,
fakeTimers, globals) and maps common jest flags (`-i`, `-t`, `-w`, `-c`, `--testPathPattern`,
`--testTimeout`, `--passWithNoTests`). The JS runtime now does what jest-runtime does: its own
CommonJS module registry per test file, so `jest.mock` (factories, `__mocks__`, automocks, virtual
mocks), `doMock`/`unmock`/`requireActual`/`resetModules`/`isolateModules` work; `jest.mock` calls are
hoisted unless the project turned babel-jest off. Also: the full `jest.fn` API, modern fake timers
(incl. the async variants and `setSystemTime`), the full matcher set with asymmetric matchers,
`expect.extend`, `expect.assertions`, `.only`, `.each` tables, `done` callbacks, `test.failing`.
jest's environment details are reproduced where code depends on them: `JEST_WORKER_ID`, a per-file
`process.env`, node's own `Buffer`/`Uint8Array`, an inert `require.cache`, and `import()` rejecting
without `--experimental-vm-modules`.
**Verified differentially:** a private production Node codebase, 408 test files and 9,412 tests,
run file by file under jest 29.7 and matest: every test has the same outcome (pass, fail or skip).
`conformance/jest-compat.sh` replays a fixture against outcomes recorded from real jest.
Not yet: coverage (`--coverage`, thresholds), snapshots, jsdom, `projects`, transforms (TS is
type-stripped by node, nothing else), ESM `jest.mock`.

## M8 — coverage — **v0.9.0**
`matest jest --coverage` (or `run --coverage`): V8 precise coverage, collected and converted exactly as
jest's `coverageProvider: 'v8'` does it: one coverage window per test file, started and stopped per file
like collect-v8-coverage and keyed by the files that test file loaded; windows merged with
@bcoe/v8-coverage's `mergeProcessCovs` (vendored, MIT); converted with v8-to-istanbul 9's rules;
`collectCoverageFrom` (empty reports for files never loaded), `coveragePathIgnorePatterns`,
`coverageThreshold` (global, file, directory and glob keys, negative = max uncovered) with jest's exact
messages, a text table on stderr, `coverage-summary.json`, and a `coverage` object in the JSON result.
Exit 93: tests passed but a threshold was not met.
**Verified:** on a private codebase's 12 coverage-gated files, 24 test files in two runs: every
file's covered/total counts for statements, branches, functions and lines are identical to
`jest --coverageProvider=v8`, and the 30 threshold messages are identical. `conformance/jest-coverage.sh`.
**Not the same as jest's default:** jest's default provider is babel/istanbul, which counts statements
rather than lines; its percentages differ (lower, on that codebase). matest says so when the config
does not set `coverageProvider: 'v8'`.

## M9 — istanbul coverage — **v0.10.0**
jest's default `coverageProvider: 'babel'`: a port of istanbul-lib-instrument 5.2.1's visitor (what
babel-plugin-istanbul runs under jest 29) onto acorn's ESTree (acorn 8.15.0 vendored, MIT): the same
statements, functions, branch paths and `istanbul ignore` hints; counters are spliced into the source
text, so no code generator is needed and lines do not move. Counters live per test file, as jest's
`__coverage__` does. Lines = statements grouped by start line, as istanbul's FileCoverage.
**Verified:** on a private codebase, both batches of the coverage-gated test files: identical counts and
threshold messages to jest's babel provider. Stress: all 718 source files instrument to valid code, and
all 408 test files keep jest's outcomes with every source module instrumented. One instrumentation bug
found that way (an arrow body on the next line after `return` hit ASI) and fixed.
Also fixed: a v0.8.0 regression where `{ ...console }` was empty inside test files.

## M10 — lcov/html reports, snapshots — **v0.11.0**
Coverage reporters: `lcov.info` exactly as istanbul-reports 3.1's lcovonly (verified byte-identical to jest's,
both providers, on the fixture and a real codebase's coverage-gated files), an html report (`lcov-report/`,
matest's own layout), `coverageReporters` honoured (lcov, lcovonly, html, text, json-summary). To get the
counts identical, two more jest details were reproduced: an automock loads the real module in a throwaway
registry (so a later `requireActual` runs it again), and v8-to-istanbul's `sliceRange` boundary rule.
Snapshots: jest-snapshot 29's State.match rules (write when new unless `--ci`, `-u` updates and removes
obsolete keys, a failed or skipped test's snapshots are not obsolete, the file is rewritten re-sorted when
keys go unchecked), serialized with jest's own pretty-format 29.7 vendored (MIT, with ansi-styles, react-is,
natural-compare and jest's mock serializer), so `.snap` files are byte-identical to jest's; property
matchers, hints, `toThrowErrorMatchingSnapshot`, inline snapshots (written without prettier; jest accepts them).
`conformance/jest-snapshot.sh`; counts in the result (`summary.snapshots`) and on stderr.

## M11 — json/clover reporters, snapshot serializers — **v0.12.0**
`coverage-final.json` and `clover.xml` as istanbul-reports 3.1 writes them, so jest's default reporter set
(clover, json, lcov, text) is complete: exact FileCoverage data for both providers (istanbul's maps and its
sha1 `hash` over the zero-count data with `inputSourceMap: null`; v8-to-istanbul's per-line maps, which
`trimEnd()` the source and clamp ranges to it), istanbul-lib-report's `pkg` tree for file order and clover
packages, and never-loaded files without `hash`/`_coverageSchema` as readInitialCoverage leaves them.
Byte-identical to jest on the fixture and a real codebase's coverage-gated files, both providers.
`snapshotSerializers` (loaded in the test file's registry, first listed wins) and `expect.addSnapshotSerializer`:
byte-identical `.snap` output.

## M12 — jsdom, projects — **v0.13.0** (also ships M11, which was committed as v0.12.0 but not released)
`testEnvironment: 'jsdom'` and `@jest-environment` docblocks: the file runs in the JSDOM window's own vm
context with jest-environment-jsdom's options (pretendToBeVisual, runScripts 'dangerously', url,
testEnvironmentOptions), `Buffer` and jest's process object, window `error` events reported as uncaught,
the window closed after the file; jsdom is taken from the project (or via jest-environment-jsdom); package
`exports` resolved with the `browser` condition (customExportConditions), as jest 28+. Same outcomes as
jest-environment-jsdom 27.5 (jsdom 16.7) on the fixture. `projects`: directory globs, config files and
inline objects, each a suite with its own config; coverage options from the root. Same outcomes as jest 29.7.

## M13 — custom transforms — **v0.14.0**
`transform` and `preset` via the project's own jest: jest-config's `readConfig` and @jest/transform's
ScriptTransformer (jest 27 and 29 both work), so babel-jest/ts-jest/vue-jest, transformIgnorePatterns,
transformer caching and babel-jest's `jest.mock` hoisting are jest's own; `@jest/globals` answered by the
runtime; `moduleFileExtensions` resolution (`.vue`, `.ts`); coverage of transformed code instrumented by jest's
transformer (source-mapped, as jest); `collectCoverage: true` honoured; cobertura reporter.
**Verified** on a private Vue 3 + TypeScript frontend (jest 27, jsdom, ts-jest preset, babel-jest, vue3-jest):
all 433 test files give jest's per-test outcomes; with coverage, lcov.info and cobertura-coverage.xml are
byte-identical to jest's on three subsets. The reference Node codebase (408 files) still matches jest.
jest behaviour that had to be reproduced to get there, each found by a differing test:
`NODE_ENV=test`/`JEST_WORKER_ID` in the real process (babel configs read them); the microtask turns
jest-circus gives before hooks and tests (a router's first navigation finishing before tests);
`isolateModules` falling back to already-built mocks; a fresh fake clock per `useFakeTimers()`;
automocks seeded with empty metadata so require cycles terminate; istanbul's html reporter zeroing
empty files' percentages for the reporters after it. Also fixed: `last.json` now goes to MATEST_SCRATCH.

## v0.14.1
teamcity coverage reporter (printed on stderr; identical to jest's block for both providers) and
`--coverageReporters` on the command line (repeatable), so every istanbul reporter jest documents is covered.

## M14 — vitest drop-in, project-shaped benchmark — **v0.15.0**
`matest vitest`: config through the project's vite (`loadConfigFromFile`, vitest's configDefaults for include/exclude),
one vite server per worker with vitest's hoistMocksPlugin plus equivalents of its MetaEnvReplacer and CSS plugins; an
async SSR module runner (vite 8 helpers incl. `__vite_ssr_exportName__`, virtual `\0` ids); dependencies evaluated
fresh per test file (ESM via vite, CommonJS via matest's loader in the main realm), standing in for vitest's
process-per-file isolation; globals and env restored after each file; vitest's own environments (happy-dom, jsdom)
and `@vitest-environment` comments; the `vi` API and vitest's extra matchers; vitest 3+ `mockReset` semantics.
**Verified** on a private Vue 3 + TS app (vitest 4.1.4, 69 files, 1,122 tests): identical per-test outcomes.
**Benchmark** (`bench/gen-real.py`, `bench/bench-real.py`, rbm4): 3.3–3.6× faster than jest 29.7 on a
`jest.mock`-heavy Node corpus, 1.9× on babel-jest + jsdom, 8.4× faster than vitest 4.1, same test counts.

## M15 — vitest coverage and snapshots — **v0.16.0**
vitest mode now runs on vitest's own server (`vitest/node` createVitest: all of vitest's plugins, per-environment
transforms: `client` for happy-dom/jsdom files, `ssr` otherwise), stubbing `/@vite/client` and dropping vite's
`?import` marker as vitest's runner does. Coverage: V8 precise coverage per test file in vitest's worker format,
handed to vitest's own coverage provider (onAfterSuiteRun, generateCoverage, reportCoverage), so reports, untested
files and thresholds are vitest's; `reportOnFailure` honoured. Snapshots: @vitest/snapshot's SnapshotClient (vitest's
header, ` > ` keys, thrown values snapshotted as `[Error: …]`, `stripSnapshotIndentation`), inline snapshots located
through a source-mapped stack. Verified: byte-identical reports and .snap/inline files against vitest 4.1.4 on
fixtures; editour-style app still identical per test (69 files). Benchmark re-measured: 7.4× faster than vitest 4.1.

## M16 — phpunit drop-in, vitest workspaces — **v0.17.0**, phpunit coverage — **v0.18.0**, coverage matrix and report flags — **v0.19.0**
`matest phpunit`: the project's own PHPUnit (5.7 to 10.x checked) runs the files in parallel workers; per-test outcomes
equal plain PHPUnit (psr7 on 5.7, a 1,800-test corpus on 10.5); 2.1x vs phpunit and 2.4x vs paratest (docs/BENCH.md).
Coverage merged from per-worker `.cov` files with the project's own sebastian/code-coverage: clover identical to PHPUnit's
(10.5, pcov). vitest `test.projects`. `matest guide` lists jest/vitest/phpunit.

## Still open
- vitest: **browser mode, parked** (docs/VITEST-BROWSER-DESIGN.md): needs a Rust/MFL engine; Obscura (render build) matches
  Chromium's layout but does not expose iframes to CDP (9/22 on the provider fixture) and vitest's provider only attaches
  via Playwright's server protocol, so a custom provider is needed too. Issue for Obscura drafted, not filed.
- vitest: workspace coverage verified (v8 provider, `conformance/vitest-projects-cov.sh`); istanbul provider with workspaces untested.
- phpunit: coverage matrix done (9.6/10.5/11.5 x pcov/xdebug, clover/cobertura/crap4j/xml identical to plain PHPUnit). Untested: phpdbg
  (PHPUnit itself crashes under phpdbg 8.3.6), PHPUnit 5.7 to 8 coverage reports, `--coverage-html` file-by-file. (PHPUnit has no coverage
  threshold option, so there is nothing to map.) Options such as `--testdox`, `--colors` are ignored with a note.
- jest drop-in: `jest.mock` in native ESM test files (jest's own support is experimental:
  `jest.unstable_mockModule` under --experimental-vm-modules). Deliberately not chased until a project needs it.
- `update` (cli-update-spec): needs a public `/version` endpoint serving `{version, download, sha256}`;
  GitHub releases alone do not provide that shape. `telemetry`: needs a collector URL. Both need a hosting decision.
- Plain JS adapter (no jest/vitest config): snapshots, `.only`, module mocks. Plain PHP adapter: mocks, per-test timeouts.
- colony: repo sync to nodes (today: shared path), multi-node run on real hardware.
- Benchmarks are synthetic corpora on shared hosts; a run on a real project suite per flavour would make the claims firmer.

## Later
spore runtime class for kernel-level tests; dependency-aware cache (needs
per-language dependency providers and proof it never hits wrongly).
