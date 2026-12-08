import { describe, test, expect, vi } from 'vitest';
class Point { constructor(x, y) { this.x = x; this.y = y; } }
const circ = { name: 'c' }; circ.self = circ;
describe('values', () => {
  test('primitives', () => {
    expect('a "quoted" `tick` ${x} \\ back').toMatchSnapshot();
    expect(42).toMatchSnapshot();
    expect(-0).toMatchSnapshot();
    expect(NaN).toMatchSnapshot();
    expect(10n).toMatchSnapshot();
    expect(undefined).toMatchSnapshot();
    expect(null).toMatchSnapshot();
    expect(true).toMatchSnapshot();
    expect(Symbol('s')).toMatchSnapshot();
    expect('line1\nline2').toMatchSnapshot();
  });
  test('structures', () => {
    expect({ b: 2, a: [1, { c: 'x' }], z: {}, e: [], u: undefined }).toMatchSnapshot();
    expect(new Map([['k', { v: 1 }], [{ o: 1 }, 'obj']])).toMatchSnapshot();
    expect(new Set([1, 'two', [3]])).toMatchSnapshot();
    expect(new Date('2020-01-02T03:04:05Z')).toMatchSnapshot();
    expect(/a\.b+/gi).toMatchSnapshot();
    expect(new TypeError('boom')).toMatchSnapshot();
    expect(function named() {}).toMatchSnapshot();
    expect(() => 1).toMatchSnapshot();
    expect(new Point(1, 2)).toMatchSnapshot();
    expect(Object.create(null)).toMatchSnapshot();
    expect(new Uint8Array([1, 2])).toMatchSnapshot();
    expect(circ).toMatchSnapshot();
    expect({ [Symbol('k')]: 1, s: 'v' }).toMatchSnapshot();
    expect([undefined, null, , 3]).toMatchSnapshot();
  });
  test('matchers and mocks', () => {
    expect({ id: expect.any(Number), at: expect.anything(), tags: expect.arrayContaining(['a']), o: expect.objectContaining({ k: 1 }), s: expect.stringContaining('x'), m: expect.stringMatching(/y+/), n: expect.closeTo(1.5, 1) }).toMatchSnapshot();
    const f = vi.fn((x) => x * 2);
    expect(f).toMatchSnapshot();
    f(3);
    expect(f).toMatchSnapshot();
    expect(vi.fn().mockName('named')).toMatchSnapshot();
  });
  test('property matchers', () => {
    expect({ id: 123, createdAt: new Date(), name: 'n' }).toMatchSnapshot({ id: expect.any(Number), createdAt: expect.any(Date) });
  });
  test('hints and repeats', () => {
    expect(1).toMatchSnapshot('first');
    expect(2).toMatchSnapshot('first');
    expect(3).toMatchSnapshot();
    expect(4).toMatchSnapshot();
  });
  test('throws', () => {
    expect(() => { throw new Error('kaboom'); }).toThrowErrorMatchingSnapshot();
  });
});
test.each([1, 2, 10])('each %i', (n) => { expect({ n }).toMatchSnapshot(); });
test.skip('skipped keeps its snapshot', () => { expect(1).toMatchSnapshot(); });
