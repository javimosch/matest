#!/bin/sh
# colony executor conformance: a 2-shard colony run must report the same tests,
# statuses and exit code as a local run. Starts a throwaway colony serve+node
# (loopback, port 47480) and stops them by PID.  Usage: conformance/colony.sh ./matest
# usage: conformance/colony.sh ./matest [c|js|mfl]
# needs: colony, cell on PATH (or COLONY_BIN / CELL_DIR), python3, cc
set -u
M=$(readlink -f "$1"); HERE=$(cd "$(dirname "$0")" && pwd)
command -v colony >/dev/null || { echo "skip: colony not on PATH"; exit 0; }
FX=${2:-c}
cd "$HERE/fixtures/$FX" || exit 1
mkdir -p .matest/colony-home
export COLONY_HOME="$PWD/.matest/colony-home" COLONY_TOKEN=conformance-token-0123456789 COLONY_SERVER=http://127.0.0.1:47480
colony serve --port 47480 > .matest/serve.log 2>&1 & SP=$!
sleep 1
colony node --name n1 > .matest/node.log 2>&1 & NP=$!
sleep 2
"$M" run --executor local > .matest/local.json 2>/dev/null; L=$?
"$M" run --executor colony --shards 2 > .matest/colony.json 2>/dev/null; K=$?
kill $SP $NP 2>/dev/null
sig() { python3 -c "import json;d=json.load(open('$1'));print(sorted((t['file'],t['name'],t['status']) for t in d['tests']), d['summary']['passed'], d['summary']['failed'], d['summary']['errored'])"; }
FAIL=0
[ "$L" = 90 ] && [ "$K" = 90 ] && echo "  ok   both exit 90" || { echo "  FAIL exit local=$L colony=$K"; FAIL=1; }
[ "$(sig .matest/local.json)" = "$(sig .matest/colony.json)" ] && echo "  ok   colony result == local result" || { echo "  FAIL results differ"; echo "   local : $(sig .matest/local.json)"; echo "   colony: $(sig .matest/colony.json)"; python3 -c "import json;d=json.load(open('.matest/colony.json'));[print('   colony error:',t['file'],t['error']['type'],t['error']['message'][:400]) for t in d['tests'] if t['status']=='errored']"; FAIL=1; }
[ $FAIL -eq 0 ] && rm -rf .matest
[ $FAIL -eq 0 ]
