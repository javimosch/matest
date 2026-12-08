describe('math', () => {
  test('adds', () => { expect(1 + 1).toBe(2); });
  test('wrong', () => { expect(1 + 1).toBe(3); });
  test.each([[1, 2], [2, 4]])('double %d', (a, b) => { expect(a * 2).toBe(b); });
  test.skip('skipped', () => {});
  test.todo('later');
  test('async', async () => { await new Promise((r) => setTimeout(r, 5)); expect({ a: [1] }).toEqual({ a: [1] }); });
  test('crash', () => { null.x; });
});
console.log('noise without newline');
process.stdout.write('glued');
test('after glued output', () => { expect([1, 2]).toHaveLength(2); });
