/**
 * @jest-environment node
 */
test('docblock switches this file to node', () => {
  expect(typeof window).toBe('undefined');
  expect(typeof document).toBe('undefined');
  expect(typeof setImmediate).toBe('function');
});
