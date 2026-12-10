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

## Spike: which browser engine? (pve2 throwaway box, 4 cores, glibc 2.39, 2026-12-10)
`bench/browser-spike/` (harness + a 31-probe layout/CSS fixture). Every engine driven through Playwright over CDP; Chromium =
Playwright's headless shell as the baseline and the oracle for the probes. Median of 3 runs, one small page on loopback.

| Engine | Cold start | Page load | DOM workload* | RSS | Probes equal to Chromium |
|---|---|---|---|---|---|
| Chromium headless shell | 66 ms | 33 ms | **24 ms** | 276 MB | 31/31 |
| Obscura 0.2.8 (Rust, render build) | **14 ms** | 18 ms | 287 ms | 135 MB | **31/31** |
| Obscura 0.2.8 (no-render build) | 25 ms | 18 ms | 271 ms | 127 MB | 14/31 |
| Moli 1.1.31 (Rust) | 22 ms | 23 ms | 936 ms | 172 MB | 18/31 |
| Lightpanda 1.0.7 (Zig, AGPL-3.0) | 22 ms | **6 ms** | 47 ms | **86 MB** | 18/31 |

*3,000 iterations of: create a component subtree, attach a listener, click, assert, remove (in-page JS).

Reading it:
- Only **Obscura's render build** matched Chromium on every probe (flexbox and grid geometry, computed styles incl. `var()` and `rem`,
  media queries, focus, scrollIntoView, pseudo-element content, transforms). Moli, the no-render build and Lightpanda do not
  compute layout/CSS faithfully (flex items collapse to 100x20, `getComputedStyle` ignores author CSS), so they are
  happy-dom-class, not browser mode.
- Speed is mixed: Obscura starts 4.7x faster than Chromium with half the memory, but its in-page DOM workload is ~12x
  slower than Chromium's V8+Blink, and DOM-heavy component tests are what a vitest browser project runs. Whether the
  start-up saving wins depends on how many files share one browser (one instance serves many pages).
- Obscura refuses loopback by default (SSRF guard); vitest's server is on localhost, so it must run with `--allow-private-network`.
- Moli was clearly the slowest on the workload (936 ms).

Caveats: one fixture, my own probes (31 checks, not a conformance suite); tiny page, 4 cores shared with other
containers; Obscura 0.2.x and Moli 1.1.x are young. **Not tested: running `@vitest/browser` itself** against Obscura. The
Playwright provider normally launches its own Chromium, so whether it can attach to an external CDP endpoint is the
next question (read the provider's `connectOptions`/launch handling before building anything).
Not covered: Servo/Browserr (a Python wrapper with its own MCP interface, not a CDP server), Kitesurf (closed source).

### Ladybird (2026-12-10): parked
Alpha released 2026-11-23 (BSD-2-Clause; GitHub now reports the repo as mostly Rust). Automation is W3C WebDriver plus the
Firefox DevTools protocol, not CDP, so it cannot be driven by Playwright. No Linux binary was fetchable (download page lists
none; GitHub releases carry no assets) and a source build is too heavy for the shared pve2 host. Revisit when a Linux
binary is published; it would need a WebDriver path (vitest's webdriverio provider) rather than the CDP harness.

## Can vitest's Playwright provider use an external engine? (read from @vitest/browser-playwright 4.1.4, 2026-12-10)
- Attaching is supported only as `connectOptions.wsEndpoint`, which calls `playwright[browser].connect(wsEndpoint)`: Playwright's
  own server protocol. The provider never calls `connectOverCDP`. Obscura/Moli/Lightpanda speak CDP, so none of them can be
  plugged in through config. (Otherwise it launches `chromium.launch(...)` itself.)
- It also needs more than page loading from the engine: vitest runs each test file inside an iframe on its own page
  (`page.frame("vitest-iframe")`, `frameLocator('[data-vitest="true"]')`), plus locators, `keyboard`/`mouse`, and
  `context.newCDPSession(page)` for CDP commands.
- So an engine swap means a **custom provider** (vitest exposes a `BrowserProvider` interface in `vitest/node`) that does
  `chromium.connectOverCDP(url)` instead of `launch`, and an engine that gets iframes, frame locators, input events and
  CDP sessions right through Playwright. Not verified for any engine yet.
- Next spike step (half a day): extend `bench/browser-spike/` with an iframe + frameLocator + keyboard/mouse + newCDPSession
  fixture and run it against Obscura (render build) in a throwaway box. If that passes, write the thin custom provider and
  run a real vitest browser project against Obscura; if it fails, browser mode stays on Chromium or parked.

## Iframe/provider fixture on Obscura (pve2 throwaway box, 2026-12-10): **fails the central requirement**
`bench/browser-spike/iframe-probe.mjs`: the test page in an iframe, driven as vitest's Playwright provider does it
(`page.frame`, `frameLocator`, locators, keyboard, mouse, `newCDPSession`, `postMessage`, screenshot, reload, second page).
Chromium 22/22 (two apparent failures were an off-by-one in my fixture's click count, not engine behaviour).
**Obscura 0.2.8 render build: 9/22; no-render build: 8/22.**
- `page.frame("vitest-iframe")` returns null and `page.frames()` lists only the main frame. Diagnosis
  (`iframe-diag.mjs`): the iframe's document does load (`contentDocument` has the content, `contentWindow` exists, the
  element is laid out) but Obscura does not report it as a child frame to CDP clients (no frame-tree entry / execution
  context for it), so Playwright cannot address it. Everything that goes through `frameLocator` then fails: click, fill,
  check, hover, dblclick, keyboard input into the frame, and `postMessage` inner->parent.
- Passed: main-frame evaluate, getByText/getByPlaceholder, selectOption, `newCDPSession` + `Runtime.evaluate`, reload,
  second page. The no-render build also fails `page.screenshot`.
- Conclusion: vitest's browser provider cannot run on Obscura as it is, whatever custom provider we write, because tests run
  inside that iframe. Unblocking it means Obscura exposing iframes as CDP frames (upstream issue/PR), then re-running this probe.
