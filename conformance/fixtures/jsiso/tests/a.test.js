globalThis.leaked = 'from a';
test('a sets a global', () => { expect(globalThis.leaked).toBe('from a'); });
