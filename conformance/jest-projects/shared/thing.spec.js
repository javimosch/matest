test('inline project setupFiles ran', () => { expect(global.fromInlineSetup).toBe('yes'); });
test('fails on purpose', () => { expect(1).toBe(2); });
