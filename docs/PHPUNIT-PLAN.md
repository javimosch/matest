# phpunit drop-in — plan

Status: P0 shipped (`matest phpunit`, per-test identical to PHPUnit 5.7 and 10.5); P1 measured 2.1x vs phpunit on a 1,800-test corpus (docs/BENCH.md); P2 coverage shipped after v0.17.0 (PHPUnit 10.5 + pcov verified; 5.7 to 9 reports untested).

## Approach: the project's own PHPUnit runs the tests

The jest and vitest drop-ins became exact by delegating the language-specific machinery to the project's own
tooling (jest-config/@jest/transform, vitest's server/provider/snapshot) and keeping orchestration in matest.
phpunit gets the same treatment: matest never re-implements PHPUnit's TestCase, assertions, data providers,
annotations or mocks. It runs the project's `vendor/bin/phpunit` (or a `phpunit.phar`) and owns what PHPUnit lacks:

- **Parallelism.** PHPUnit runs one process. matest splits test files across `--jobs` workers (what paratest does),
  each worker a phpunit process over its share of files.
- **Agent-first output.** One JSON verdict, exit 90/92, a runnable repro per failure (`matest run FILE --filter ID`).
- **Executors, sharding, cache.** `--executor cell|colony`, `--shard i/n`, the opt-in content-hash cache.

## Milestones

1. **P0 — `matest phpunit [phpunit args]`.** Read `phpunit.xml`/`phpunit.xml.dist` (testsuites with `<directory
   suffix>`/`<file>`/`<exclude>`, `bootstrap`, `<php>` ini/env) to list test files; per worker, a generated config
   with that worker's `<file>` entries and the project's bootstrap/settings; run phpunit with `--log-junit` (and
   `--teamcity` where available) and map each `<testcase>` to matest results (failures, errors, skipped,
   incomplete, risky). Map common flags (`--filter`, `--testsuite`, `--group`, `--exclude-group`, `--stop-on-failure`).
   Oracle: the same files under plain `phpunit`, compared per test (name, status).
2. **P1 — speed.** Measure against single-process phpunit (and paratest when present) on rbm4 with a public corpus,
   like `bench/gen-real.py`: test classes with data providers, mocks, setUp/tearDown, filesystem fixtures.
3. **P2 — coverage.** Per-worker `--coverage-php` merged with phpcov semantics into clover/html/text, compared
   with a single-process phpunit coverage run.

## Version spread to handle

PHPUnit 5.7 (PHP 5.6, `PHPUnit_Framework_TestCase`), 8/9 (`.phpunit.result.cache`, `--do-not-cache-result`),
10/11 (new event system, `--log-junit` stable). JUnit XML is common to all of them, so it is the primary channel.

## Before P0: a real project to compare against

Each drop-in so far was verified test by test against a real codebase. phpunit needs the same: a project whose
suite runs on the machine doing the comparison, plus a public fixture recorded from real PHPUnit for
`conformance/`. Until one is chosen, only this plan exists.
