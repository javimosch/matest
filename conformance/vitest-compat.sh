#!/bin/sh
# vitest conformance: the fixture (vi.mock with importOriginal, vi.hoisted, vitest's mockReset, spyOn, fake timers,
# import.meta.env + vi.stubEnv, vi.stubGlobal, a happy-dom docblock file) must give vitest 4.1's per-test
# outcomes (expected-vitest.json). Needs vitest + vite installed: NODE_PATH=/path/to/node_modules conformance/vitest-compat.sh ./matest
set -u
M=$(readlink -f "$1"); HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE/vitest-compat"; mkdir -p .matest
node -e "require.resolve('vite'); require.resolve('vitest/package.json')" 2>/dev/null || { echo "skip: vite/vitest not resolvable (set NODE_PATH)"; exit 0; }
MATEST_SCRATCH=.matest "$M" vitest > .matest/o.json 2>/dev/null; rc=$?
[ $rc = 90 ] || { echo "FAIL exit $rc, want 90 (one test fails on purpose)"; exit 1; }
python3 ../jest-diff.py expected-vitest.json .matest/o.json
