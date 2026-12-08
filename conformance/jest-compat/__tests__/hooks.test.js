const log = [];
beforeAll(() => log.push('ba'));
afterAll(() => { log.push('aa'); });
beforeEach(() => log.push('be'));
afterEach(() => log.push('ae'));
describe('outer', () => {
  beforeEach(() => log.push('be2'));
  test('one', () => { expect(log).toEqual(['ba', 'be', 'be2']); });
  describe('inner', () => {
    beforeAll(async () => { await new Promise((r) => setTimeout(r, 1)); log.push('iba'); });
    test('two', () => { expect(log.slice(-4)).toEqual(['ae', 'iba', 'be', 'be2']); });
  });
});
describe('broken beforeAll', () => {
  beforeAll(() => { throw new Error('setup exploded'); });
  test('is reported failed', () => { expect(1).toBe(1); });
});
describe('only applies', () => {
  test('third', () => { expect(true).toBe(true); });
});
test('timeout', async () => { await new Promise((r) => setTimeout(r, 300)); }, 50);
