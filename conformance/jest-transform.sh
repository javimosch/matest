#!/bin/sh
# custom transform conformance: a project transformer (.txt), moduleFileExtensions and transformIgnorePatterns,
# run through the project's own jest (jest-config + @jest/transform), must give jest's per-test outcomes.
# Needs jest installed where node can find it: NODE_PATH=/path/to/node_modules conformance/jest-transform.sh ./matest
set -u
M=$(readlink -f "$1"); HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE/jest-transform"; mkdir -p .matest
node -e "require.resolve('@jest/transform'); require.resolve('jest-config')" 2>/dev/null || { echo "skip: jest-config/@jest/transform not resolvable (set NODE_PATH)"; exit 0; }
"$M" jest > .matest/o.json 2>/dev/null; rc=$?
[ $rc = 90 ] || { echo "FAIL exit $rc, want 90 (one test fails on purpose)"; exit 1; }
python3 ../jest-diff.py expected-jest.json .matest/o.json
