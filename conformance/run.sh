#!/bin/sh
# Golden adapter conformance: every status, a crash, a syntax error, a missing
# summary, output glued to a frame, the seed repro, empty selection, under both
# executors. Usage: conformance/run.sh ./matest   (needs python3, machin, cc; cell for --executor cell)
set -u
M=$(readlink -f "$1"); HERE=$(cd "$(dirname "$0")" && pwd); FAIL=0; N=0
chk() { N=$((N+1)); if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1: got '$2' want '$3'"; FAIL=$((FAIL+1)); fi; }
val() { python3 -c "import json,sys;d=json.load(open('$1'));print($2)"; }
EXECS="local"; command -v cell >/dev/null && EXECS="local cell"
for ex in $EXECS; do
  for lang in mfl c; do
    echo "== $lang / $ex"
    cd "$HERE/fixtures/$lang"; O=$(mktemp)
    "$M" run --executor $ex > "$O" 2>/dev/null; rc=$?
    chk "failing run exits 90" $rc 90
    chk "ok is false" "$(val $O "d['ok']")" False
    chk "every failure has a repro" "$(val $O "all(t['repro'] for t in d['tests'])")" True
    if [ $lang = mfl ]; then
      chk "assertion failures counted" "$(val $O "d['summary']['failed']")" 2
      chk "syntax error is errored, not green" "$(val $O "[t['error']['type'] for t in d['tests'] if t['file'].endswith('bad_test.src')][0]")" suite_error
      chk "missing summary is errored" "$(val $O "[t['status'] for t in d['tests'] if t['file'].endswith('nosum_test.src')][0]")" errored
      chk "glued frame parsed" "$(val $O "[f['passed'] for f in d['files'] if f['path'].endswith('pass_test.src')][0]")" 2
    else
      chk "expect/assert failures counted" "$(val $O "d['summary']['failed']")" 2
      chk "segfault is errored with prior tests kept" "$(val $O "[(f['passed'],f['errored']) for f in d['files'] if f['path'].endswith('crash_test.c')][0]")" "(1, 1)"
      chk "failure carries a location" "$(val $O "[t['error']['location'] for t in d['tests'] if t['name']=='adds_wrong'][0].split(':')[-1]")" 4
    fi
    R=$(val $O "d['tests'][0]['repro']" | sed 's#^matest#'"$M"'#'); id=$(val $O "d['tests'][0]['id']")
    eval "$R" > "$O.2" 2>/dev/null; chk "repro re-runs and fails the same test" "$(val $O.2 "d['tests'][0]['id']")" "$id"
    "$M" run --executor $ex --filter nomatch_zzz tests/$(ls tests | head -1) > /dev/null 2>&1; rc=$?
    chk "filter matching nothing exits 92" $rc 92
    rm -f "$O" "$O.2"
  done
done
echo "== cache + shard (mfl)"
cd "$HERE/fixtures/mfl"; rm -rf .matest/cache; O=$(mktemp)
"$M" run tests/pass_test.src --cache > /dev/null 2>&1
"$M" run tests/pass_test.src --cache > "$O" 2>/dev/null
chk "second run is a cache hit" "$(val $O "d['summary']['cached']")" 2
"$M" run tests/pass_test.src --cache --no-cache > "$O" 2>/dev/null
chk "--no-cache bypasses" "$(val $O "d['summary']['cached']")" 0
"$M" run --cache > /dev/null 2>&1; "$M" run --cache > "$O" 2>/dev/null
chk "failing files are never cached" "$(val $O "[f['cached'] for f in d['files'] if f['path'].endswith('a_test.src')][0]")" False
TOT=0; for i in 1 2 3; do "$M" run --shard $i/3 > "$O" 2>/dev/null; TOT=$((TOT + $(val $O "d['summary']['files']"))); done
chk "3 shards partition the 4 files" $TOT 4
rm -rf .matest "$O"
echo "$N checks, $FAIL failed"; [ $FAIL -eq 0 ]
