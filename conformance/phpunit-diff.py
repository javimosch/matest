#!/usr/bin/env python3
"""Compare PHPUnit's own TeamCity log (--log-teamcity) with a matest result.
usage: phpunit-diff.py teamcity.txt matest.json -> exit 0 if equal. Per file: passed/failed(incl. errors)/skipped
counts, and the set of non-passing test names (Class::test)."""
import json, sys, os, re, collections
esc = {"|'": "'", '|n': '\n', '|r': '\r', '|[': '[', '|]': ']', '||': '|'}
def unesc(s): return re.sub(r"\|.", lambda m: esc.get(m.group(0), m.group(0)), s)
def attrs(l): return {k: unesc(v) for k, v in re.findall(r"(\w+)='((?:[^'|]|\|.)*)'", l)}
jc = collections.defaultdict(lambda: [0, 0, 0]); jbad = set(); cur = None; sfile = ''
for line in open(sys.argv[1]):
    m = re.match(r'##teamcity\[(\w+)\s', line)
    if not m: continue
    ev, a = m.group(1), attrs(line)
    if ev == 'testSuiteStarted':
        h = re.match(r'php_qn://(.*?)::\\?([^:]+)$', a.get('locationHint', ''))
        if h: sfile = os.path.basename(h.group(1))
    elif ev == 'testStarted':
        h = re.match(r'php_qn://(.*?)::\\?([^:]+)::', a.get('locationHint', ''))
        cur = [os.path.basename(h.group(1)) if h else sfile, (h.group(2) + '::' if h else '') + a['name'], 'pass']
    elif ev == 'testFailed' and cur: cur[2] = 'fail'
    elif ev == 'testIgnored':
        if cur and cur[1].endswith(a.get('name', '')): cur[2] = 'skip'
        else:
            f = re.search(r'(/[^\s:]+\.php):', a.get('details', ''))
            jc[sfile or (os.path.basename(f.group(1)) if f else '')][2] += 1; cur = None
    elif ev == 'testFinished' and cur:
        i = {'pass': 0, 'fail': 1, 'skip': 2}[cur[2]]; jc[cur[0]][i] += 1
        if cur[2] == 'fail': jbad.add((cur[0], cur[1]))
        cur = None
m = json.load(open(sys.argv[2]))
mc = {os.path.basename(x['path']): [x['passed'], x['failed'] + x['errored'], x['skipped']] for x in m['files'] if x['tests'] > 0 or x['failed'] + x['errored'] > 0}
mbad = {(os.path.basename(t['file']), t['name']) for t in m['tests'] if t['status'] in ('failed', 'errored') and t['name'] != '<file>'}
bad = 0
for f in sorted(set(jc) | set(mc)):
    if jc.get(f) != mc.get(f): print('DIFF', f, 'phpunit', jc.get(f), 'matest', mc.get(f)); bad += 1
for x in sorted(jbad ^ mbad): print('NAME', x, 'only in', 'phpunit' if x in jbad else 'matest'); bad += 1
tj = [sum(v[i] for v in jc.values()) for i in range(3)]; tm = [sum(v[i] for v in mc.values()) for i in range(3)]
print('phpunit pass/fail/skip', tj, ' matest', tm, ' files', len(jc), len(mc))
sys.exit(1 if bad else 0)
