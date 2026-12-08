describe('inline', () => {
  test('object', () => {
    expect({ b: [1, 2], a: 'x' }).toMatchInlineSnapshot(`
      {
        "a": "x",
        "b": [
          1,
          2,
        ],
      }
    `);
  });
  test('string', () => {
    expect('hello').toMatchInlineSnapshot(`"hello"`);
  });
  test('throws', () => {
    expect(() => { throw new Error('nope'); }).toThrowErrorMatchingInlineSnapshot(`"nope"`);
  });
  test('props', () => {
    expect({ id: 7, n: 'a' }).toMatchInlineSnapshot({ id: expect.any(Number) }, `
      {
        "id": Any<Number>,
        "n": "a",
      }
    `);
  });
});
