#!/bin/sh
# vitest coverage conformance: `matest vitest --coverage` (v8 provider) on a scratch copy of conformance/vitest-compat
# must write the same coverage-final.json, lcov.info and coverage-summary.json as vitest 4.1.4 with
# @vitest/coverage-v8 4.1.4 (expected-*, paths normalized). Needs both installed:
# NODE_PATH=/path/to/node_modules conformance/vitest-coverage.sh ./matest
set -u
M=$(readlink -f "$1"); HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE/vitest-compat"; mkdir -p .matest
node -e "require.resolve('vitest/package.json'); require.resolve('@vitest/coverage-v8/package.json')" 2>/dev/null || { echo "skip: vitest/@vitest/coverage-v8 not resolvable (set NODE_PATH)"; exit 0; }
rm -rf .matest/covwork; mkdir -p .matest/covwork
cp -r package.json vitest.config.mjs src tests .matest/covwork/
cd .matest/covwork
MATEST_SCRATCH=../ "$M" vitest --coverage --coverage.reportOnFailure --coverage.reporter=json --coverage.reporter=lcovonly --coverage.reporter=json-summary --coverage.reportsDirectory=out > o.json 2>/dev/null
for f in coverage-final.json lcov.info coverage-summary.json; do
  sed "s#$PWD#@ROOT@#g" out/$f > out/n-$f
  cmp -s ../../expected-$f out/n-$f && echo "ok   $f identical to vitest's" || { echo "FAIL $f differs"; exit 1; }
done
