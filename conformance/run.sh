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
  LANGS="mfl c js"; command -v php >/dev/null && LANGS="$LANGS php"
  for lang in $LANGS; do
    echo "== $lang / $ex"
    cd "$HERE/fixtures/$lang"; mkdir -p .matest; O=.matest/o.json
    "$M" run --executor $ex > "$O" 2>/dev/null; rc=$?
    chk "failing run exits 90" $rc 90
    chk "ok is false" "$(val $O "d['ok']")" False
    chk "every failure has a repro" "$(val $O "all(t['repro'] for t in d['tests'])")" True
    if [ $lang = mfl ]; then
      chk "assertion failures counted" "$(val $O "d['summary']['failed']")" 2
      chk "syntax error is errored, not green" "$(val $O "[t['error']['type'] for t in d['tests'] if t['file'].endswith('bad_test.src')][0]")" suite_error
      chk "missing summary is errored" "$(val $O "[t['status'] for t in d['tests'] if t['file'].endswith('nosum_test.src')][0]")" errored
      chk "glued frame parsed" "$(val $O "[f['passed'] for f in d['files'] if f['path'].endswith('pass_test.src')][0]")" 2
    elif [ $lang = php ]; then
      chk "one assertion failure" "$(val $O "d['summary']['failed']")" 1
      chk "notice + parse error are errored" "$(val $O "d['summary']['errored']")" 2
      chk "skip+todo counted as skipped" "$(val $O "d['summary']['skipped']")" 2
      chk "output before a frame still parsed" "$(val $O "[f['passed'] for f in d['files'] if f['path'].endswith('a_test.php')][0]")" 5
      chk "failure location is the test file" "$(val $O "[t['error']['location'] for t in d['tests'] if t['name'].endswith('wrong')][0]")" a_test.php:4
    elif [ $lang = js ]; then
      chk "one assertion failure" "$(val $O "d['summary']['failed']")" 1
      chk "crash + syntax error are errored" "$(val $O "d['summary']['errored']")" 2
      chk "skip+todo counted as skipped" "$(val $O "d['summary']['skipped']")" 2
      chk "output glued before a frame still parsed" "$(val $O "[f['passed'] for f in d['files'] if f['path'].endswith('a.test.js')][0]")" 5
      chk "failure carries a location" "$(val $O "[t['error']['location'] for t in d['tests'] if t['name'].endswith('wrong')][0]")" a.test.js:3
    else
      chk "expect/assert failures counted" "$(val $O "d['summary']['failed']")" 2
      chk "segfault is errored with prior tests kept" "$(val $O "[(f['passed'],f['errored']) for f in d['files'] if f['path'].endswith('crash_test.c')][0]")" "(1, 1)"
      chk "failure carries a location" "$(val $O "[t['error']['location'] for t in d['tests'] if t['name']=='adds_wrong'][0].split(':')[-1]")" 4
    fi
    R=$(val $O "d['tests'][0]['repro']" | sed 's#^matest#'"$M"'#'); id=$(val $O "d['tests'][0]['id']")
    eval "$R" > "$O.2" 2>/dev/null; chk "repro re-runs and fails the same test" "$(val $O.2 "d['tests'][0]['id']")" "$id"
    "$M" run --executor $ex --filter nomatch_zzz tests/$(ls tests | head -1) > /dev/null 2>&1; rc=$?
    chk "filter matching nothing exits 92" $rc 92
    rm -rf .matest
  done
done
echo "== concurrency (c, 24 files, 8 jobs: shared-header race regression)"
cd "$HERE/fixtures/c"; mkdir -p .matest; python3 "$HERE/../bench/gen.py" 24 3 .matest/corpus > /dev/null
cd .matest/corpus/c; "$M" run --jobs 8 > /dev/null 2>&1; chk "24 concurrent C files all pass" $? 0
cd "$HERE/fixtures/c"; rm -rf .matest
echo "== js warm mode: isolation (one node, vm context per file, ESM via worker)"
cd "$HERE/fixtures/jsiso"; mkdir -p .matest
"$M" run --jobs 1 > .matest/w.json 2>/dev/null; chk "warm: globals do not leak between files, exit() does not kill the batch" $? 0
chk "warm: all 6 files reported (incl. ESM fallback, require)" "$(val .matest/w.json "d['summary']['passed']")" 6
rm -rf .matest
echo "== watch (mfl, one pass)"
cd "$HERE/fixtures/mfl"; mkdir -p .matest
"$M" watch tests/pass_test.src --max-runs 1 --interval-ms 100 > .matest/w.json 2>/dev/null; chk "watch --max-runs 1 exits with the run's status" $? 0
chk "watch prints one result document per run" "$(wc -l < .matest/w.json | tr -d ' ')" 1
rm -rf .matest
echo "== cache + shard (mfl)"
cd "$HERE/fixtures/mfl"; rm -rf .matest/cache; mkdir -p .matest; O=.matest/o.json
"$M" run tests/pass_test.src --cache > /dev/null 2>&1
"$M" run tests/pass_test.src --cache > "$O" 2>/dev/null
chk "second run is a cache hit" "$(val $O "d['summary']['cached']")" 2
"$M" run tests/pass_test.src --cache --no-cache > "$O" 2>/dev/null
chk "--no-cache bypasses" "$(val $O "d['summary']['cached']")" 0
"$M" run --cache > /dev/null 2>&1; "$M" run --cache > "$O" 2>/dev/null
chk "failing files are never cached" "$(val $O "[f['cached'] for f in d['files'] if f['path'].endswith('a_test.src')][0]")" False
TOT=0; for i in 1 2 3; do "$M" run --shard $i/3 > "$O" 2>/dev/null; TOT=$((TOT + $(val $O "d['summary']['files']"))); done
chk "3 shards partition the 4 files" $TOT 4
rm -rf .matest
echo "$N checks, $FAIL failed"; [ $FAIL -eq 0 ]
