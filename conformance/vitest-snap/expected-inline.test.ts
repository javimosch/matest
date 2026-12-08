import { describe, it, expect } from 'vitest';
interface P { a: number; b: string[] }
const make = (): P => ({ a: 1, b: ['x', 'y'] });
describe('inline', () => {
  it('object', () => {
    expect(make()).toMatchInlineSnapshot(`
      {
        "a": 1,
        "b": [
          "x",
          "y",
        ],
      }
    `);
  });
  it('string', () => {
    expect('hello').toMatchInlineSnapshot(`"hello"`);
  });
  it('throws', () => {
    expect(() => { throw new Error('nope'); }).toThrowErrorMatchingInlineSnapshot(`[Error: nope]`);
  });
});
