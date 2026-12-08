describe('matchers', () => {
  test('equality', () => {
    expect({ a: 1, b: undefined }).toEqual({ a: 1 });
    expect({ a: 1, b: undefined }).not.toStrictEqual({ a: 1 });
    expect([1, [2, { c: new Date(5) }]]).toEqual([1, [2, { c: new Date(5) }]]);
    expect(new Map([[1, { x: 1 }]])).toEqual(new Map([[1, { x: 1 }]]));
    expect(new Set([1, 2])).toEqual(new Set([2, 1]));
    expect({ a: 1, b: { c: 2, d: 3 } }).toMatchObject({ b: { c: 2 } });
    expect([{ a: 1, b: 2 }]).toMatchObject([{ a: 1 }]);
    expect({ a: { b: [1, 2] } }).toHaveProperty('a.b.1', 2);
    expect({ a: { b: [1, 2] } }).toHaveProperty(['a', 'b'], [1, 2]);
    expect(0.1 + 0.2).toBeCloseTo(0.3);
    expect('hello world').toMatch(/wor/);
    expect([1, 2, 3]).toContain(2);
    expect([{ a: 1 }]).toContainEqual({ a: 1 });
    expect('abc').toHaveLength(3);
    expect(4).toBeEven();
    expect(3).not.toBeEven();
  });
  test('asymmetric', () => {
    expect({ id: 7, name: 'x', at: new Date() }).toEqual({ id: expect.any(Number), name: expect.stringContaining('x'), at: expect.anything() });
    expect([1, 2, 3]).toEqual(expect.arrayContaining([3, 1]));
    expect({ a: 1, b: 2 }).toEqual(expect.objectContaining({ a: 1 }));
    expect('abc').toEqual(expect.stringMatching(/^a/));
    expect({ a: 1 }).toEqual(expect.not.objectContaining({ a: 2 }));
    expect(() => {}).toEqual(expect.any(Function));
    expect(new Error('x')).toEqual(expect.any(Error));
  });
  test('throws', async () => {
    expect(() => { throw new TypeError('bad thing'); }).toThrow('bad');
    expect(() => { throw new TypeError('bad thing'); }).toThrow(TypeError);
    expect(() => { throw new TypeError('bad thing'); }).toThrow(/thing$/);
    expect(() => { throw new TypeError('bad thing'); }).toThrowError(new Error('bad thing'));
    expect(() => 1).not.toThrow();
    await expect(Promise.reject(new Error('nope'))).rejects.toThrow('nope');
    await expect(Promise.resolve(5)).resolves.toBe(5);
    await expect(Promise.resolve(undefined)).resolves.not.toThrow();
    await expect(Promise.reject(new Error('e'))).rejects.toThrow(Error);
    await expect(Promise.resolve({ a: 1 })).resolves.not.toEqual({ a: 2 });
  });
  test('assertions count', async () => {
    expect.assertions(2);
    await Promise.resolve();
    expect(1).toBe(1);
    expect(2).toBe(2);
  });
  test('fails on purpose', () => { expect({ a: 1 }).toEqual({ a: 2 }); });
  test('setup ran', () => { expect(global.fromSetup).toBe(42); expect(fromSetup).toBe(42); });
});
test.each([[1, 1, 2], [2, 3, 5]])('add(%i, %i) = %i', (a, b, c) => { expect(a + b).toBe(c); });
test.each`
  a    | b    | sum
  ${1} | ${2} | ${3}
  ${4} | ${5} | ${9}
`('table $a + $b', ({ a, b, sum }) => { expect(a + b).toBe(sum); });
describe.each([['x'], ['y']])('each describe %s', (v) => { test('has value', () => { expect(typeof v).toBe('string'); }); });
test.skip('skipped', () => { throw new Error('no'); });
test.todo('later');
test('done callback', (done) => { setTimeout(() => { expect(1).toBe(1); done(); }, 5); });
test.failing('known failure', () => { expect(1).toBe(2); });
test('spread console keeps its methods', () => { const c = { ...console }; expect(typeof c.info).toBe('function'); });
