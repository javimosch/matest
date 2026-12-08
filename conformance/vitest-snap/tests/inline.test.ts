import { describe, it, expect } from 'vitest';
interface P { a: number; b: string[] }
const make = (): P => ({ a: 1, b: ['x', 'y'] });
describe('inline', () => {
  it('object', () => {
    expect(make()).toMatchInlineSnapshot();
  });
  it('string', () => {
    expect('hello').toMatchInlineSnapshot();
  });
  it('throws', () => {
    expect(() => { throw new Error('nope'); }).toThrowErrorMatchingInlineSnapshot();
  });
});
