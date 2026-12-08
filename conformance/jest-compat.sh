#!/bin/sh
# jest drop-in conformance: run the fixture project (a package.json "jest" config) through
# `matest jest` and compare every test's outcome with what jest 29.7 reported for the same
# files (expected-jest.json, recorded with real jest). Usage: conformance/jest-compat.sh ./matest
set -u
M=$(readlink -f "$1"); HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE/jest-compat"
mkdir -p .matest
"$M" jest > .matest/o.json 2>/dev/null; rc=$?
[ $rc = 90 ] || { echo "FAIL exit $rc, want 90 (the fixture fails 3 tests on purpose)"; exit 1; }
python3 ../jest-diff.py expected-jest.json .matest/o.json
