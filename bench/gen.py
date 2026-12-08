#!/usr/bin/env python3
"""gen.py N M OUT — fixed corpus: N files x M trivial tests, in three flavours.
  OUT/noop : matest with an external no-op adapter (orchestrator overhead only)
  OUT/c    : matest C adapter (cc compile + run per file)
  OUT/js   : the same shape for jest / vitest (globals, no imports, no deps)"""
import os, sys
N, M, OUT = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
here = os.path.dirname(os.path.abspath(__file__))
def w(p, s):
    os.makedirs(os.path.dirname(p), exist_ok=True); open(p, "w").write(s)
for i in range(N):
    n = "%04d" % i
    w(f"{OUT}/noop/tests/t_{n}.noop", "")
    w(f"{OUT}/c/tests/t_{n}_test.c", '#include "matest.h"\nint add(int, int);\n' +
      "".join(f"MT_TEST(t{j}) {{ MT_EXPECT_EQ_INT(add({j}, {j}), {2*j}); }}\n" for j in range(M)))
    w(f"{OUT}/js/tests/t_{n}.test.js", "const add = (a, b) => a + b;\n" +
      "".join(f"test('t{j}', () => {{ expect(add({j}, {j})).toBe({2*j}); }});\n" for j in range(M)))
w(f"{OUT}/js/matest.json", '{"version":"0.1","suites":[{"name":"js","lang":"js","tests":["tests/*.test.js"],"srcs":[]}],"jobs":4}\n')
w(f"{OUT}/js/package.json", '{"name":"bench","version":"0.0.0"}\n')
w(f"{OUT}/c/src/add.c", "int add(int a, int b) { return a + b; }\n")
w(f"{OUT}/c/matest.json", '{"version":"0.1","suites":[{"name":"c","lang":"c","tests":["tests/*_test.c"],"srcs":["src/add.c"]}],"jobs":4}\n')
w(f"{OUT}/noop/matest.json", '{"version":"0.1","suites":[{"name":"noop","lang":"noop","tests":["tests/*.noop"],"srcs":[],"adapter":"' + here + '/noop-adapter.sh"}],"jobs":4}\n')
print(f"corpus: {N} files x {M} tests -> {OUT}")
