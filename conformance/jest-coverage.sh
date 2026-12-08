#!/bin/sh
# coverage conformance: `matest jest --coverage` on the fixture, for both of jest's coverage providers,
# must give the same per-file coverage-summary.json counts and the same coverageThreshold messages as
# jest 29.7 (expected-*-<provider>.*, recorded with real jest). Usage: conformance/jest-coverage.sh ./matest
set -u
M=$(readlink -f "$1"); HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE/jest-compat"; mkdir -p .matest
for P in v8 babel; do
  "$M" jest --coverage --coverageProvider $P --coverageDirectory .matest/coverage-$P > .matest/c.json 2> .matest/c.err; rc=$?
  [ $rc = 90 ] || { echo "FAIL $P: exit $rc, want 90"; exit 1; }
  P=$P python3 - <<'PY' || exit 1
import json, os, sys
p = os.environ['P']
a = json.load(open('expected-coverage-summary-%s.json' % p))
b = {('total' if k == 'total' else os.path.relpath(k)): v for k, v in json.load(open('.matest/coverage-%s/coverage-summary.json' % p)).items()}
bad = [(k, m) for k in a for m in ('lines', 'statements', 'branches', 'functions') if k not in b or (a[k][m]['covered'], a[k][m]['total']) != (b[k][m]['covered'], b[k][m]['total'])]
if sorted(a) != sorted(b) or bad: print('FAIL %s coverage differs:' % p, sorted(set(a) ^ set(b)), bad); sys.exit(1)
print('%s: %d files identical to jest --coverageProvider=%s' % (p, len(a) - 1, p))
PY
  if diff expected-lcov-$P.info .matest/coverage-$P/lcov.info >/dev/null; then echo "$P: lcov.info byte-identical"; else echo "FAIL $P lcov.info differs"; diff expected-lcov-$P.info .matest/coverage-$P/lcov.info | head; exit 1; fi
  [ -s .matest/coverage-$P/lcov-report/index.html ] || { echo "FAIL $P: no html report"; exit 1; }
  # paths, and the babel hash (it covers the absolute path), normalized so any checkout location works
  sed -E "s#$PWD#@ROOT@#g; s/\"hash\":\"[0-9a-f]+\"/\"hash\":\"H\"/g" .matest/coverage-$P/coverage-final.json > .matest/cf.json
  cmp -s expected-coverage-final-$P.json .matest/cf.json && echo "$P: coverage-final.json byte-identical (paths normalized)" || { echo "FAIL $P coverage-final.json differs"; exit 1; }
  sed -E "s#$PWD#@ROOT@#g; s/(generated|timestamp)=\"[0-9]+\"/\1=\"T\"/" .matest/coverage-$P/clover.xml > .matest/cl.xml
  cmp -s expected-clover-$P.xml .matest/cl.xml && echo "$P: clover.xml identical (paths and timestamps normalized)" || { echo "FAIL $P clover.xml differs"; exit 1; }
  "$M" jest --coverage --coverageProvider $P --coverageReporters teamcity --coverageDirectory .matest/tc-$P 2>&1 >/dev/null | grep "##teamcity" > .matest/tc.txt
  cmp -s expected-teamcity-$P.txt .matest/tc.txt && echo "$P: teamcity block identical" || { echo "FAIL $P teamcity differs"; exit 1; }
  grep -o 'Jest: .*' .matest/c.err | sort > .matest/th.txt
  if diff expected-coverage-thresholds-$P.txt .matest/th.txt >/dev/null; then echo "$P: $(wc -l < .matest/th.txt | tr -d ' ') threshold messages identical"; else echo "FAIL $P threshold messages differ"; diff expected-coverage-thresholds-$P.txt .matest/th.txt; exit 1; fi
done
