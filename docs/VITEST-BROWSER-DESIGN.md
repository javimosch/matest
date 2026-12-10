# vitest browser mode — scoping (design only, nothing built)

Status: 2026-12-10. **Parked by the owner**: no browser mode until a Rust or machin (MFL) browser can run it at an
acceptable speed (Playwright/Chromium is too slow for matest's speed claim). Not started.

First thing to evaluate when resumed: Obscura (Rust, V8, CDP, Playwright-compatible per its README; claims ~30 MB and
~85 ms page load, unverified). Needs glibc >= 2.38, so try it in a throwaway pve2 box. Open question: does it do real
layout and CSS? If not, it only replaces happy-dom and is not browser mode. Also seen: OxiBrowser (pure Rust, boa JS).

## What it is
`test.browser.enabled` (or a project with `browser: { enabled, provider, instances }`) runs test files inside a real
browser page driven by Playwright or WebdriverIO, through `@vitest/browser`. The test code runs in the browser; Node
only serves modules and relays results. matest's JS adapter runs tests in a Node `vm` context, so it cannot host these.

## Options
1. **Delegate (recommended first step).** For files that belong to a browser project, matest starts vitest's own
   runner (`createVitest` + `start` with a collecting reporter) in a worker, and maps vitest's task results onto matest
   events (names, status, duration, error, location). Node-environment projects keep matest's fast path, so a mixed
   workspace works. Per-test outcomes are vitest's by construction; **there is no speed gain on browser files**, and the
   docs must say so.
2. **Drive the browser ourselves** (serve the vite module graph, inject a matest runner page, talk CDP). Large, and
   it re-implements what `@vitest/browser` already does. Only worth it if browser files turn out to dominate suite time.

## Plan for option 1
- Detect: project config `browser.enabled`, or `--browser` on the command line.
- Run browser files in one vitest instance per browser project (the browser session is the expensive part), jobs = 1
  per instance; results framed back through the existing worker protocol.
- Coverage: browser coverage is vitest's (istanbul or v8 provider inside vitest), so it is only merged if the project
  uses vitest's own provider for those files; otherwise reported as unsupported.
- Verification: a fixture with one browser project (Playwright chromium) next to a node project; per-test comparison
  against plain `vitest run`, as for the other flavours.

## Cost and risks
- Needs a browser binary (Playwright chromium is ~150-300 MB plus system libraries): test it in a throwaway pve2 box
  (`pve2-temp-testbox`), never on the laptop, rbm4 or CT 203, all of which are tight on disk.
- Providers and `instances` configuration change between vitest majors; pin to the vitest 4.x the project already
  checks against and say so.
- Headless-only; no UI (`--browser.headless` is the default in CI anyway).

## Decision needed
Go ahead with option 1? It is a few days' work (detection, one-instance-per-project runner, result mapping, fixture
and conformance check) and the benchmark claim stays unchanged, since browser files are not faster.
