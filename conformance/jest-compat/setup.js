jest.mock('virtual-sdk', () => ({ hello: jest.fn(() => 'mocked-hello') }), { virtual: true });
jest.setTimeout(7000);
global.fromSetup = 42;
expect.extend({ toBeEven(r) { return { pass: r % 2 === 0, message: () => `expected ${r} to be even` }; } });
