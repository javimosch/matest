#!/bin/sh
# vitest snapshot conformance: on a scratch copy of conformance/vitest-snap, `matest vitest` must write the same
# .snap (expected-values.test.ts.snap) and inline snapshots (expected-inline.test.ts) as vitest 4.1.4, pass on rerun
# under CI, and fail under CI when snapshots are missing. Needs vitest: NODE_PATH=/path/to/node_modules conformance/vitest-snapshot.sh ./matest
set -u
M=$(readlink -f "$1"); HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE/vitest-snap"; mkdir -p .matest
node -e "require.resolve('vite'); require.resolve('vitest/package.json')" 2>/dev/null || { echo "skip: vite/vitest not resolvable (set NODE_PATH)"; exit 0; }
rm -rf .matest/snapwork; mkdir -p .matest/snapwork/tests
cp package.json vitest.config.mjs .matest/snapwork/ && cp tests/values.test.ts tests/inline.test.ts .matest/snapwork/tests/
cd .matest/snapwork
fail() { echo "FAIL $1"; exit 1; }
CI=true MATEST_SCRATCH=../ "$M" vitest > ci.json 2>/dev/null; [ $? = 90 ] || fail "CI with no snapshots must fail (exit 90)"
[ -e tests/__snapshots__ ] && fail "CI must not write snapshots"
echo "ok   CI refuses to write new snapshots"
CI= MATEST_SCRATCH=../ "$M" vitest > w.json 2>/dev/null || fail "first run must write and pass"
cmp -s tests/__snapshots__/values.test.ts.snap ../../expected-values.test.ts.snap || fail ".snap differs from vitest's"
echo "ok   .snap byte-identical to vitest 4.1.4's"
cmp -s tests/inline.test.ts ../../expected-inline.test.ts || fail "inline snapshots differ from vitest's"
echo "ok   inline snapshots byte-identical to vitest's"
CI=true MATEST_SCRATCH=../ "$M" vitest > r.json 2>/dev/null || fail "rerun under CI must pass"
echo "ok   rerun under CI passes"
