const f = jest.fn();
test('clearMocks per project (1)', () => { f(); expect(f).toHaveBeenCalledTimes(1); });
test('clearMocks per project (2)', () => { f(); expect(f).toHaveBeenCalledTimes(1); });
