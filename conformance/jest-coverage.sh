#!/bin/sh
# coverage conformance: `matest jest --coverage` on the fixture must give the same per-file
# coverage-summary.json counts and the same coverageThreshold messages as jest 29.7 with
# --coverageProvider=v8 (expected-*.json/txt, recorded with real jest). Usage: conformance/jest-coverage.sh ./matest
set -u
M=$(readlink -f "$1"); HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE/jest-compat"; mkdir -p .matest
"$M" jest --coverage --coverageDirectory .matest/coverage > .matest/c.json 2> .matest/c.err; rc=$?
[ $rc = 90 ] || { echo "FAIL exit $rc, want 90"; exit 1; }
python3 - <<'PY' || exit 1
import json, os, sys
a = json.load(open('expected-coverage-summary.json'))
b = {('total' if k == 'total' else os.path.relpath(k)): v for k, v in json.load(open('.matest/coverage/coverage-summary.json')).items()}
bad = [(k, m) for k in a for m in ('lines', 'statements', 'branches', 'functions') if k not in b or (a[k][m]['covered'], a[k][m]['total']) != (b[k][m]['covered'], b[k][m]['total'])]
if sorted(a) != sorted(b) or bad: print('FAIL coverage differs:', sorted(set(a) ^ set(b)), bad); sys.exit(1)
print('coverage: %d files identical to jest --coverageProvider=v8' % (len(a) - 1))
PY
grep -o 'Jest: .*' .matest/c.err | sort > .matest/th.txt
if diff expected-coverage-thresholds.txt .matest/th.txt >/dev/null; then echo "thresholds: $(wc -l < .matest/th.txt) messages identical"; else echo "FAIL threshold messages differ"; diff expected-coverage-thresholds.txt .matest/th.txt; exit 1; fi
