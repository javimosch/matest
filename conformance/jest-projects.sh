#!/bin/sh
# jest `projects` conformance: a directory glob (one package.json project, one jest.config.js project) and
# an inline project must give jest 29.7's per-test outcomes (expected-jest.json).
# Usage: conformance/jest-projects.sh ./matest
set -u
M=$(readlink -f "$1"); HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE/jest-projects"; mkdir -p .matest
"$M" jest > .matest/o.json 2>/dev/null; rc=$?
[ $rc = 90 ] || { echo "FAIL exit $rc, want 90 (one test fails on purpose)"; exit 1; }
python3 ../jest-diff.py expected-jest.json .matest/o.json
