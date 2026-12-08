test('b does not see a\'s global', () => { expect(globalThis.leaked).toBeUndefined(); });
