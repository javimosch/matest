const math = require('@lib/math');
jest.mock('lib/db');
const svc = require('lib/svc');
const db = require('lib/db');
const sdk = require('virtual-sdk');
jest.mock('fs', () => ({ ...jest.requireActual('fs'), readFileSync: jest.fn(() => 'fake-content') }));
const fs = require('fs');

test('manual __mocks__ mock', async () => {
  expect(await svc.getUser(3)).toEqual({ id: 3, from: 'manual-mock', ok: true });
  expect(db.find).toHaveBeenCalledWith(3);
  expect(db.find).toHaveBeenCalledTimes(1);
});
test('clearMocks between tests', () => { expect(db.find).not.toHaveBeenCalled(); });
test('virtual mock from setup', () => { expect(sdk.hello()).toBe('mocked-hello'); });
test('builtin mock with factory', () => { expect(fs.readFileSync('/nope')).toBe('fake-content'); expect(typeof fs.existsSync).toBe('function'); });
test('mock fn api', async () => {
  const f = jest.fn().mockReturnValueOnce(1).mockReturnValue(9);
  expect([f(), f(), f()]).toEqual([1, 9, 9]);
  const g = jest.fn().mockResolvedValueOnce('a').mockRejectedValueOnce(new Error('b'));
  await expect(g()).resolves.toBe('a');
  await expect(g()).rejects.toThrow('b');
  const h = jest.fn((x) => x * 2).mockName('dbl');
  h(2); h(3);
  expect(h.mock.calls).toEqual([[2], [3]]);
  expect(h.mock.results[1]).toEqual({ type: 'return', value: 6 });
  expect(h).toHaveBeenLastCalledWith(3);
  expect(h).toHaveBeenNthCalledWith(1, 2);
  expect(h).toHaveReturnedWith(4);
  expect(h.getMockName()).toBe('dbl');
  expect(h.mock.lastCall).toEqual([3]);
  h.mockReset();
  expect(h(2)).toBeUndefined();
  const C = jest.fn().mockImplementation(function (n) { this.n = n; });
  const c = new C(5);
  expect(c.n).toBe(5);
  expect(C.mock.instances[0]).toBe(c);
  const chain = { a: jest.fn().mockReturnThis(), b: jest.fn(() => 'end') };
  expect(chain.a().a().b()).toBe('end');
});
test('spyOn + restore', () => {
  const s = jest.spyOn(math, 'add');
  expect(math.add(1, 2)).toBe(3);
  expect(s).toHaveBeenCalledWith(1, 2);
  s.mockImplementation(() => 100);
  expect(math.add(1, 2)).toBe(100);
  const g = jest.spyOn(console, 'warn').mockImplementation(() => {});
  console.warn('hidden');
  expect(g).toHaveBeenCalledWith('hidden');
});
test('restoreMocks restored the spy', () => { expect(math.add(1, 2)).toBe(3); expect(jest.isMockFunction(math.add)).toBe(false); });
test('automock + requireActual', () => {
  jest.doMock('@lib/math');
  jest.resetModules();
  const m = require('@lib/math');
  expect(jest.isMockFunction(m.add)).toBe(true);
  expect(m.add(1, 2)).toBeUndefined();
  expect(m.PI).toBe(3.14);
  const c = new m.Counter(1);
  expect(jest.isMockFunction(c.inc)).toBe(true);
  expect(jest.requireActual('@lib/math').add(1, 2)).toBe(3);
  jest.dontMock('@lib/math');
});
test('isolateModules gives fresh instances', () => {
  let a, b;
  jest.isolateModules(() => { a = require('lib/plain'); });
  jest.isolateModules(() => { b = require('lib/plain'); });
  expect(a).not.toBe(b);
  expect(require('lib/plain')).toBe(require('lib/plain'));
});
test("require.cache is inert, like jest", () => {
  const p1 = require('lib/plain');
  delete require.cache[require.resolve('lib/plain')];
  expect(require("lib/plain")).toBe(p1);
});
test('process.env is per file', () => { process.env.MATEST_LEAK_CHECK = 'set-in-mocks'; expect(process.env.MATEST_LEAK_CHECK).toBe('set-in-mocks'); });
jest.mock('../src/lib/missing/thing', () => ({ v: 'virtual-relative' }), { virtual: true });
test('relative virtual mock is shared by absolute path', () => {
  expect(require('../src/lib/missing/thing').v).toBe('virtual-relative');
  expect(require('../src/lib/uses-missing').v).toBe('virtual-relative');
});
jest.mock('../src/lib/missing/iso', () => ({ id: Math.random() }), { virtual: true });
test('isolateModules reuses a mock built outside the isolation (jest falls back to the main mock registry)', () => {
  const outer = require('../src/lib/missing/iso');
  let inner;
  jest.isolateModules(() => { inner = require('../src/lib/missing/iso'); });
  expect(inner).toBe(outer);
});
jest.mock('../src/lib/cyc/a');
test('automock of a module in a require cycle (jest seeds empty metadata)', () => {
  const a = require('../src/lib/cyc/a');
  expect(jest.isMockFunction(a.fromA)).toBe(true);
  expect(a.fromA()).toBeUndefined();
  expect(typeof a.b.fromB).toBe('function');
});
