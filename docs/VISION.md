# matest — vision

**One test runner for every language an agent touches.**

Jest and Vitest are fast *for JavaScript* and nothing else. A polyglot estate
(MFL, C, PHP, JS) ends up with four runners, four report formats, four ways to
find out "what broke and how do I re-run just that". An agent pays for every
one of them in tokens and in wrong guesses.

matest separates the two things that were never the same job:

- **Orchestration** is language-free: discover, schedule, isolate, collect,
  cache, report. matest owns it, once, in a native binary.
- **Execution** is language-bound: a ~200-line *adapter* per language speaks one
  small framed protocol ([PROTOCOL.md](../PROTOCOL.md)).

## What it is for

- **Agents first.** stdout is one JSON verdict. Every failure carries the exact
  command that re-runs just that test with the same seed. Exit `90` means "the
  code is wrong, read `tests[]`" — never a retry. An empty selection exits `92`,
  because a silent green is the failure mode the tool exists to prevent.
- **Hermetic by default, cheap enough to leave on.** One cell jail per test
  file (~4 ms) instead of a shared process with a module registry to reset.
- **Distributable.** The same jail command runs on a laptop or as a colony pod:
  sharding is placement, not a rewrite.

## What it is not

- Not a Jest clone. No module-mock hoisting, no jsdom, no fake-timer internals.
  The JS adapter targets a small Jest-compatible core (`describe/it/expect`,
  hooks, `.each`, snapshots, basic spies).
- Not a build system, and not a security boundary — cell is the boundary, and
  carries its own claims and limits.
- Not "Nx faster than Jest" as a slogan. Speed claims name the phase they cover
  (startup, discovery, per-file isolation, scheduling, cache) and come with a
  corpus and a command to reproduce them.

## Principles

1. The spec families win over taste: cli-output, cli-guide, cli-feedback,
   cli-update, cli-telemetry; daemon only where a server exists.
2. A wrong cache hit is worse than a miss. Be conservative until proven.
3. Dogfood drives scope: grange's suites first, then machin's own, then others.
4. Say what is not built yet. `help-json` lists only what works.
