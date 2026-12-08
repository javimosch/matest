#!/bin/sh
# snapshot conformance: on a scratch copy of conformance/jest-snap, `matest jest` must write the same
# .snap file as jest 29.7 (expected-values.test.js.snap, recorded with jest), write inline snapshots
# (expected-inline.test.js: written by matest, accepted by jest 29.7), pass on rerun under --ci, and
# fail under --ci when snapshots are missing. Usage: conformance/jest-snapshot.sh ./matest
set -u
M=$(readlink -f "$1"); HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE/jest-snap"; mkdir -p .matest
rm -rf .matest/snapwork; mkdir -p .matest/snapwork/__tests__
cp package.json money-serializer.js .matest/snapwork/ && cp __tests__/values.test.js __tests__/inline.test.js __tests__/serializers.test.js .matest/snapwork/__tests__/
cd .matest/snapwork
fail() { echo "FAIL $1"; exit 1; }
MATEST_SCRATCH=../ "$M" jest --ci > ci.json 2>/dev/null; [ $? = 90 ] || fail "--ci with no snapshots must fail (exit 90)"
[ -e __tests__/__snapshots__ ] && fail "--ci must not write snapshots"
echo "ok   --ci refuses to write new snapshots"
MATEST_SCRATCH=../ "$M" jest --ci=false > w.json 2>/dev/null || fail "first run must write and pass"
cmp -s __tests__/__snapshots__/values.test.js.snap ../../expected-values.test.js.snap || fail ".snap differs from jest's"
echo "ok   .snap byte-identical to jest 29.7's"
cmp -s __tests__/__snapshots__/serializers.test.js.snap ../../expected-serializers.test.js.snap || fail "custom serializer .snap differs from jest's"
echo "ok   snapshotSerializers + expect.addSnapshotSerializer byte-identical to jest's"
cmp -s __tests__/inline.test.js ../../expected-inline.test.js || fail "inline snapshots differ from the expected file"
echo "ok   inline snapshots written as expected"
MATEST_SCRATCH=../ "$M" jest --ci > r.json 2>/dev/null || fail "rerun under --ci must pass"
echo "ok   rerun under --ci passes"
