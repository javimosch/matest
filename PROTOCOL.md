# matest protocol

Version 0.1 (draft). MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

matest is a language-agnostic test orchestrator. It discovers tests, runs each
test file through a per-language **adapter** (in a jail, locally or on a
cluster), merges the results and reports them. It is agent-first and CLI-first
and conforms to the `cli-*-spec` family (output, guide, feedback, update,
telemetry; daemon only for `watch`).

This document has two contracts:

- **Part A** — the CLI and result contract (what agents see).
- **Part B** — the adapter contract (what a language binding implements).

Non-goals: matching Jest's module mocking, jsdom, or fake-timer internals;
being a build system; being a security boundary (cell is the boundary, and cell
makes no claim beyond its own docs).

---

# Part A — CLI and result contract

## A1. Commands

```
matest run   [paths...] [--filter <glob|id>] [--shard i/n] [--seed N]
             [--executor local|cell|colony] [--jobs N] [--timeout-ms N]
             [--deadline-ms N] [--no-cache] [--stream] [--human] [--json]
matest list  [paths...] [--filter ...]        # discovery only, no execution
matest why   <test-id>                        # last result, cache decision, repro
matest snapshot update|diff|list [paths...]
matest init                                   # write a matest.json skeleton
matest guide | help-json | feedback | update [--check] | telemetry
matest serve | daemon start|stop|status       # only for watch mode (M-later)
```

- Non-interactive by default. No prompt, ever (cli-output §6).
- `--json` is the default when stdout is not a TTY; `--human` selects the
  readable reporter, which goes to **stderr** (see A2).
- `guide`, `help-json`, `feedback`, `update`, `telemetry` follow their specs
  verbatim; matest adds no variations.

## A2. Streams

- stdout = data only: the final result document (A3), or with `--stream` an
  NDJSON event stream (A4) whose last line is the result document.
- stderr = context: the human reporter, progress, executor logs, the telemetry
  disclosure.
- The captured stdout/stderr of a test is **data about that test**; it appears
  inside the result under `tests[].output`, never loose on matest's own stdout.

## A3. Result document

```json
{
  "ok": false,
  "version": "0.1",
  "tool": "matest",
  "run_id": "r_8f3a1c2d9e41",
  "seed": 1337,
  "executor": "cell",
  "summary": {"files": 6, "tests": 311, "passed": 309, "failed": 2,
              "errored": 0, "skipped": 0, "todo": 0, "cached": 0, "ms": 412},
  "files": [{"path": "tests/unit_query_test.src", "lang": "mfl",
             "status": "failed", "ms": 71, "cached": false}],
  "tests": [{
    "id": "t_5b0c7e1a",
    "file": "tests/unit_query_test.src",
    "name": "uq_pairs_ops > one clause parsed",
    "status": "failed",
    "ms": 0,
    "error": {"message": "expected 2, got 1", "expected": 2, "actual": 1,
              "diff": null, "location": "tests/unit_query_test.src:7"},
    "output": {"stdout": "", "stderr": ""},
    "repro": "matest run tests/unit_query_test.src --filter t_5b0c7e1a --seed 1337 --executor local"
  }]
}
```

Rules:

- `ok` is `true` iff no test has status `failed` or `errored`.
- `tests[]` MUST contain every failed/errored test. Passing tests are omitted
  unless `--all` is given; `summary` always counts them.
- `status` is one of `passed failed errored skipped todo`.
  `errored` = the test could not complete (crash, timeout, adapter violation);
  `failed` = an assertion did not hold.
- `id` is stable: `t_` + first 8 hex of sha256(`<file>\0<name path>`). Renaming
  a test changes its id; moving it between files changes its id.
- Every failed or errored test MUST carry a `repro` that re-runs exactly that
  test with the same seed, runnable verbatim.
- The document is a versioned API: fields are additive within `0.x`.

## A4. Event stream (`--stream`)

One JSON object per line on stdout, each with `"event"`:

| event | when | key fields |
|---|---|---|
| `run_start` | first | `run_id`, `seed`, `executor`, `files` |
| `file_start` | a file begins | `path`, `lang` |
| `test_end` | a test finishes | the same object as `tests[]`, plus passes |
| `file_end` | a file finishes | `path`, `status`, `ms`, `cached` |
| `result` | last | the A3 document |

Events from files running in parallel interleave; consumers key on `path`/`id`.

v0.2 granularity: events are emitted as each *file* finishes (failures as `test_end`, then `file_end`), not as each test finishes. `run_start` carries `files`, `executor`, `seed`.

## A5. Exit codes (cli-output §2)

| Code | Meaning | `error.type` (when an error body is emitted) |
|---|---|---|
| `0` | every selected test passed, was skipped, or is todo | — |
| `90` | **one or more tests failed or errored** | `tests_failed` |
| `80` | invalid arguments / config | `invalid_arguments`, `invalid_config` |
| `92` | no test matched the paths or filter, or a path does not exist | `no_tests` |
| `100` | executor unreachable (cell missing, colony server down) | `executor_unavailable` |
| `105` | `--deadline-ms` exceeded for the whole run | `deadline_exceeded` |
| `110` | matest bug or adapter protocol violation | `internal`, `adapter_protocol` |

- A failed run is a *valid result*, not a tool error: stdout carries the A3
  document (`ok:false`) **and** exit is `90`. For exit codes other than `0` and
  `90`, stdout carries the cli-output typed error body instead:
  `{"ok":false,"error":{"code":92,"type":"no_tests","message":"…","recoverable":false,"suggestions":["matest list"]}}`.
- Exit `1` MUST NOT be used.
- `90` means "the code under test is wrong, read `tests[]`". It is not
  recoverable by retrying; a flaky test is the test's problem, and matest MUST
  NOT retry internally (cli-output §3).
- A run where `--filter` selects zero tests exits `92`, never `0`: a silent
  empty green is the failure mode this tool exists to prevent.

## A6. Configuration

`matest.json` at the repo root. Everything is also available as flags; flags win.

```json
{
  "version": "0.1",
  "suites": [{
    "name": "grange-unit",
    "lang": "mfl",
    "tests": ["tests/unit_*_test.src"],
    "srcs":  ["src/*.src", "framework/machweb.src"],
    "env":   {"GRANGE_TEST": "1"}
  }],
  "timeout_ms": 5000,
  "jobs": "auto"
}
```

`srcs` is per-suite adapter input (for MFL: the sources concatenated with each
test file, as the existing `machin test <srcs...> <test>` invocation does).
Adapters MAY define further suite keys: the C adapter reads `cflags` and `ldflags` (and `srcs` are the `.c` files linked with the test file). `adapter` overrides the built-in adapter command.

## A7. Cache (conservative v0)

- A file's result is cached under `.matest/cache/` keyed by
  sha256 of: the test file, all files matched by the suite's `srcs`, `env`, the
  adapter id+version, the matest protocol version, and the seed.
- Any change in any key input is a miss. matest MUST NOT infer finer-grained
  dependencies in v0: a wrong hit is a false green, which is worse than a miss.
- Only `passed`/`skipped` files are cached; failures are always re-run.
- `--no-cache` bypasses it. `matest why <id>` states hit or miss and which
  input changed.

## A8. Snapshots

- Stored under `.matest/snapshots/<file>.json`, one store for all languages.
- Modes: default fail on mismatch or missing; `--update-snapshots` writes.
  A missing snapshot in CI (`CI` set) is a failure, not an implicit write.
- `matest snapshot diff` prints the structural diff as JSON.

## A9. Determinism

- `--seed` (default random, always echoed in the result) drives test ordering
  within a file and is passed to adapters via `MATEST_SEED`.
- Order across files is by sorted path unless `--shard` or `--jobs` interleave
  them; results are reported sorted by path regardless of finish order.
- `--shard i/n` takes files whose index `(sha256(path) mod n) == i-1`, so the
  split is stable under file additions.

---

# Part B — Adapter contract

An adapter is an executable (or `<lang runner> <script>` command) that knows
how to enumerate and run tests for one language. It is the only language-specific
code. A minimal adapter is meant to be under ~200 lines.

## B1. Invocation

```
<adapter> list <file>   # → one JSON document on stdout
<adapter> run  <file>   # → framed events on stdout (B3)
```

The matching `suites[]` entry (A6) is passed as JSON in `MATEST_SUITE`
(an env var, not an argument, to avoid shell-quoting). The environment also
contains `MATEST_PROTOCOL=0.1`, `MATEST_SEED`, `MATEST_TIMEOUT_MS`,
`MATEST_FILTER` (a test id or glob, may be empty; a hint — adapters MAY ignore it, the runner always applies the filter to results), `MATEST_SNAPSHOT_DIR`,
`MATEST_UPDATE_SNAPSHOTS` (`0|1`) and `CI` if set.

## B2. `list`

```json
{"protocol":"0.1","adapter":"matest-mfl","adapter_version":"a1b2c3d4e5f6",
 "lang":"mfl","tests":[{"name":"uq_pairs_ops","location":"tests/unit_query_test.src:5","skip":false}]}
```

An adapter whose tests are only known by running them (the MFL adapter: one
test per assertion) returns `"dynamic": true` and `"tests": []`; `matest list`
then lists files only. It MAY also report `"granularity"` (`"assertion"` or
`"test"`).

Exit `0`. If the file cannot be parsed, exit `80` with a cli-output error body.

## B3. `run` and the framed stream

The adapter MUST write its events to the original stdout, one per line, each
prefixed by the literal sentinel `@@matest ` followed by a JSON object. A frame SHOULD be preceded by a newline, so test output without a trailing newline cannot swallow it:

```
@@matest {"event":"hello","protocol":"0.1","adapter":"matest-mfl","adapter_version":"a1b2c3d4e5f6"}
@@matest {"event":"test_start","name":"uq_pairs_ops"}
@@matest {"event":"test_end","name":"uq_pairs_ops","status":"passed","ms":0}
@@matest {"event":"done"}
```

Why a sentinel on stdout and not a side channel: cell closes every inherited fd
except 0/1/2 (`close_range`), so a pre-opened pipe or socket cannot survive the
jail; and a cell jail has only loopback. stdout/stdin is the one transport that
works in every executor.

- Any stdout line not starting with `@@matest ` is the test's own output. An
  adapter that can attribute it to a test does (`output.stdout`); one that cannot
  (granularity `assertion`) leaves it at file level (`files[].stdout`, kept only
  for files that did not pass, last 2 KB). stderr likewise.
- If the language runtime makes it hard to separate, the adapter SHOULD `dup`
  the original stdout at startup and write events only to the duplicate.
- Duplicate test names within a file are made unique by the runner (`name #2`).
- A `summary` event (`passed`, `failed`) MAY be emitted by in-program frameworks;
  the runner ignores it, and treats its absence as a `suite_error` only via the
  adapter (the MFL adapter emits `suite_error` when a program ends without one).
- Event kinds the adapter emits: `hello` (first, mandatory), `test_start`,
  `test_end`, `suite_error` (file-level failure before/between tests, e.g. a
  syntax error — counts as `errored`), `done` (last, mandatory).
- `test_end` fields: `name` (full path, `" > "`-joined for nesting), `status`
  (`passed|failed|skipped|todo|errored`), `ms`, and for `failed`/`errored` an
  `error` object `{message, expected?, actual?, diff?, location?}`. `expected`
  and `actual` are arbitrary JSON when the language can represent them, else
  strings.
- Snapshots: the adapter sends `@@matest {"event":"snapshot","name":…,"value":…}`
  and reads one reply line on **stdin**:
  `@@matest {"event":"snapshot_result","match":true|false,"written":bool,"diff":…}`.
  Adapters MAY instead read/write `MATEST_SNAPSHOT_DIR` directly if they follow
  A8's file format.
- Exit status of `run`: `0` if the adapter completed and emitted `done`,
  regardless of test outcomes. Non-zero, or EOF/timeout before `done`, makes the
  runner mark all not-yet-ended tests of that file `errored` with
  `error.type = "adapter_crash"` and the exit status; the run exits `90`
  (the adapter-protocol case, a bad `hello` or malformed frame, is `110`).

## B3b. Batch mode (optional)

An adapter MAY accept `run-batch` (file argument `-`): the files come newline-separated
in `MATEST_FILES`. It writes, for each file in order, a complete single-file stream
(`hello` … `done`, exactly as `run` would) bracketed by
`@@matest {"event":"file_begin","name":"<file>"}` and
`@@matest {"event":"file_end","name":"<file>","ms":N}`. The runner splits on the
brackets and parses each segment as if it came from `run`. A file the batch never
reached MUST still appear, with a `suite_error`. The built-in JS adapter uses this for
`warm` mode (local executor, default on; `--no-warm` or suite `"warm": "off"` disables):
one node process per job, a fresh `vm` context per file, ESM files in a `worker_thread`.

## B4. Timeouts and cancellation

- Per-test timeouts are the adapter's job (`MATEST_TIMEOUT_MS`); a timed-out
  test is `errored` with `error.type = "timeout"`.
- The runner enforces a per-file wall limit of `timeout_ms * tests + 10 s`
  (configurable), then SIGTERM, grace 2 s, SIGKILL.
- Adapters MUST NOT retry a test. Retries hide flakiness.

## B5. Executors

| Executor | How a file runs |
|---|---|
| `local` | direct child process |
| `cell` | `cell run [--net none] [--bind-ro <repo>] [--bind-rw <scratch>] -- <adapter> run <file>`, one jail per file; the repo is mounted read-only, scratch is a fresh tmpfs, env is scrubbed to the baseline plus the `MATEST_*` variables and the suite's `env` |
| `colony` | **one colony job per shard, not per file** (a job costs ~3 s of heartbeat latency, measured; a pod per file would be slower than the work). `--shards N` (default 2) applies N `kind: job` pods, each a cell jail on some node running `matest run --shard i/N --executor local` with the repo bound at `/work` and matest/machin at `/mt`; matest polls `colony get`, reads each job's result document from `colony logs`, merges them (summing counts, concatenating `files`/`tests`) and deletes the jobs. A shard that yields no document becomes an `errored` test `<shard>` (`shard_lost`). Needs `COLONY_SERVER` (+`COLONY_TOKEN`) and the **repo at the same path on every node** (shared mount). Isolation is per shard (the jail is the pod; nested cell is not used). `--deadline-ms` exceeded → exit 105 |

An executor failure to start (cell not on PATH, colony unreachable) is exit
`100`, not a test failure.

## B6. Reference adapters (planned)

| Adapter | Notes |
|---|---|
| `mfl` (M0) | bridges the existing assertion helpers (`assert_eq_int`, `assert_eq_str`, …) and `machin test`. Whether the bridge wraps `machin test` output or ships a native MFL framework module is an M0 decision, to be settled by reading how `machin test` reports today. |
| `c` (M1) | macro registry via constructor attribute |
| `js` (M4) | ESM, Jest-compatible core: `describe/it/test`, `expect`, hooks, `.each`, snapshots, basic spies |
| `php` (later) | PHPUnit-free, plain assertions |

---

# Conformance

A matest build conforms to this protocol iff:

1. `cli-spec-conformance` passes against it for output, guide, feedback, update
   and telemetry;
2. the golden adapter suite (`conformance/`, to be written in M0) passes for
   each reference adapter: every status, a crash, a timeout, a syntax error,
   output attribution, a snapshot round trip, and the seed repro;
3. a failing run exits `90` with `ok:false` and a runnable `repro` per failure;
   an empty selection exits `92`.

# Open items

- The MFL adapter bridge form (B6).
- Whether `hello` should negotiate protocol versions or fail on mismatch
  (v0.1: fail, exit `110`).
- Telemetry event fields beyond the cli-telemetry allow-list: none; `verb` is
  the matest subcommand only.
