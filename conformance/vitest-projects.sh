#!/bin/sh
# vitest workspaces (test.projects): two projects (node / happy-dom, own setupFiles + globals); every test must
# have vitest's outcome (2 pass, 1 deliberate fail). Needs vitest + happy-dom: NODE_PATH=/path/to/node_modules conformance/vitest-projects.sh ./matest
set -u
M=$(readlink -f "$1"); HERE=$(cd "$(dirname "$0")" && pwd)
NM=$(node -e "console.log(require('path').dirname(require('path').dirname(require.resolve('vitest/package.json'))))" 2>/dev/null) || { echo "skip: vitest not resolvable (set NODE_PATH)"; exit 0; }
rm -rf /tmp/matest-vitest-projects; mkdir -p /tmp/matest-vitest-projects
cp -r "$HERE/vitest-projects/." /tmp/matest-vitest-projects/; ln -s "$NM" /tmp/matest-vitest-projects/node_modules
cd /tmp/matest-vitest-projects
MATEST_SCRATCH=/tmp/matest-vitest-projects/.m "$M" vitest > out.json 2> out.err
n=$(tail -1 out.err); rm -r /tmp/matest-vitest-projects
case "$n" in *"2 passed, 1 failed, 0 errored"*) echo "ok   workspaces: $n";; *) echo "FAIL workspaces: $n"; exit 1;; esac
