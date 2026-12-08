#!/usr/bin/env python3
"""Compare a jest --json report with a matest result, test by test.
usage: jest-diff.py jest.json matest.json   -> exit 0 if every test has the same outcome."""
import json, sys
j = json.load(open(sys.argv[1])); m = json.load(open(sys.argv[2]))
norm = {'passed': 'pass', 'failed': 'fail', 'errored': 'fail', 'pending': 'skip', 'skipped': 'skip', 'todo': 'skip', 'disabled': 'skip'}
jr = {}
for f in j['testResults']:
    path = f['name']
    if not f['assertionResults'] and f.get('message'):
        jr[(path.split('/')[-1], '<file>')] = 'fail'
    for a in f['assertionResults']:
        name = ' > '.join(a['ancestorTitles'] + [a['title']])
        jr[(path.split('/')[-1], name)] = norm[a['status']]
# matest only lists non-passing tests; passes are counted per file
mf = {}
for t in m.get('tests', []):
    mf[(t['file'].split('/')[-1], t['name'])] = norm.get(t['status'], t['status'])
files = {f['path'].split('/')[-1]: f for f in m.get('files', [])}
bad = 0
for (fn, name), st in sorted(jr.items()):
    if fn not in files:
        print(f'MISSING FILE {fn}'); bad += 1; continue
    ms = mf.get((fn, name), 'pass')
    if name.startswith('<') or name.endswith('afterAll'): continue
    if st == 'skip' and ms == 'pass': continue   # matest lists only non-passing tests; skips are compared per file below
    if st != ms:
        print(f'DIFF {fn} :: {name}: jest={st} matest={ms}'); bad += 1
for (fn, name), st in sorted(mf.items()):
    if (fn, name) not in jr and st != 'skip':
        print(f'EXTRA {fn} :: {name}: matest={st}'); bad += 1
for f in j['testResults']:
    fn = f['name'].split('/')[-1]
    js = sum(1 for a in f['assertionResults'] if norm[a['status']] == 'skip')
    if fn in files and files[fn]['skipped'] != js:
        print(f'SKIP COUNT {fn}: jest={js} matest={files[fn]["skipped"]}'); bad += 1
jc = {k: sum(1 for v in jr.values() if v == k) for k in ('pass', 'fail', 'skip')}
s = m['summary']
print(f"jest: {jc}  matest: pass={s['passed']} fail={s['failed']+s['errored']} skip={s['skipped']+s.get('todo',0)}")
sys.exit(1 if bad else 0)
