#!/bin/sh
# jsdom environment conformance: the fixture (testEnvironment jsdom, plus a @jest-environment node docblock
# file) must give the same per-test outcomes as jest-environment-jsdom (expected-jest.json, recorded with
# jest 27.5 + jsdom 16.7). Needs a jsdom install: run with NODE_PATH pointing at a node_modules that has it.
# Usage: NODE_PATH=/path/to/node_modules conformance/jest-jsdom.sh ./matest
set -u
M=$(readlink -f "$1"); HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE/jest-jsdom"; mkdir -p .matest
node -e "require.resolve('jsdom')" 2>/dev/null || { echo "skip: no jsdom resolvable (set NODE_PATH)"; exit 0; }
"$M" jest > .matest/o.json 2>/dev/null; rc=$?
[ $rc = 90 ] || { echo "FAIL exit $rc, want 90 (one test fails on purpose)"; exit 1; }
python3 ../jest-diff.py expected-jest.json .matest/o.json
