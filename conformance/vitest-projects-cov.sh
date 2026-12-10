#!/bin/sh
# vitest workspaces + coverage: per-file coverage-summary.json from `matest vitest --coverage` must equal plain
# `vitest run --coverage` (two projects, shared / project-only / untested sources). Needs vitest, happy-dom and
# @vitest/coverage-v8: NODE_PATH=/path/to/node_modules conformance/vitest-projects-cov.sh ./matest
set -u
M=$(readlink -f "$1"); HERE=$(cd "$(dirname "$0")" && pwd)
NM=$(node -e "console.log(require('path').dirname(require('path').dirname(require.resolve('vitest/package.json'))))" 2>/dev/null) || { echo "skip: vitest not resolvable (set NODE_PATH)"; exit 0; }
[ -d "$NM/@vitest/coverage-v8" ] || { echo "skip: @vitest/coverage-v8 missing"; exit 0; }
rm -rf /tmp/matest-vitest-cov; mkdir -p /tmp/matest-vitest-cov
cp -r "$HERE/vitest-projects-cov/." /tmp/matest-vitest-cov/; ln -s "$NM" /tmp/matest-vitest-cov/node_modules
cd /tmp/matest-vitest-cov
"$NM/.bin/vitest" run --coverage >/dev/null 2>&1; cp coverage/coverage-summary.json want.json; rm -r coverage
MATEST_SCRATCH=/tmp/matest-vitest-cov/.m "$M" vitest --coverage > out.json 2> out.err
python3 - <<'P'
import json,os,sys
n=lambda d:{('total' if k=='total' else os.path.relpath(k)):v for k,v in json.load(open(d)).items()}
a=n('want.json'); b=n('coverage/coverage-summary.json')
bad=[k for k in a if k in b and a[k]!=b[k]]
if sorted(a)!=sorted(b) or bad: print('FAIL workspace coverage differs:',sorted(set(a)^set(b)),bad); sys.exit(1)
print('ok   workspace coverage: %d files identical to vitest'%(len(a)-1))
P
rc=$?; cd /; rm -r /tmp/matest-vitest-cov; exit $rc
