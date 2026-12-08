test('project rootDir mapper', () => { expect(require('#lib/ping').ping()).toBe('pong'); });
test('no inline setup here', () => { expect(global.fromInlineSetup).toBeUndefined(); });
