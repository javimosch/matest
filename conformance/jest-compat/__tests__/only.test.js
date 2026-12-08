test.only('the only one', () => { expect(1).toBe(1); });
test('not run', () => { throw new Error('should be skipped'); });
