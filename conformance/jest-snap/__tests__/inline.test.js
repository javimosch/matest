describe('inline', () => {
  test('object', () => {
    expect({ b: [1, 2], a: 'x' }).toMatchInlineSnapshot();
  });
  test('string', () => {
    expect('hello').toMatchInlineSnapshot();
  });
  test('throws', () => {
    expect(() => { throw new Error('nope'); }).toThrowErrorMatchingInlineSnapshot();
  });
  test('props', () => {
    expect({ id: 7, n: 'a' }).toMatchInlineSnapshot({ id: expect.any(Number) });
  });
});
