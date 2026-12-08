const svc = require('lib/svc');
describe('fake timers', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });
  test('advanceTimersByTime', () => {
    const cb = jest.fn();
    svc.later(cb);
    expect(cb).not.toHaveBeenCalled();
    jest.advanceTimersByTime(999);
    expect(cb).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(cb).toHaveBeenCalledWith('done');
  });
  test('intervals and runOnlyPendingTimers', () => {
    const cb = jest.fn();
    const id = setInterval(cb, 100);
    jest.advanceTimersByTime(350);
    expect(cb).toHaveBeenCalledTimes(3);
    clearInterval(id);
    setTimeout(cb, 10);
    jest.runOnlyPendingTimers();
    expect(cb).toHaveBeenCalledTimes(4);
    expect(jest.getTimerCount()).toBe(0);
  });
  test('setSystemTime and Date', () => {
    jest.setSystemTime(new Date('2020-01-01T00:00:00Z'));
    expect(svc.stamp()).toBe('2020-01-01T00:00:00.000Z');
    expect(Date.now()).toBe(1577836800000);
    jest.advanceTimersByTime(1000);
    expect(new Date().toISOString()).toBe('2020-01-01T00:00:01.000Z');
  });
  test('async timers', async () => {
    const seen = [];
    (async () => { await new Promise((r) => setTimeout(r, 50)); seen.push('a'); await new Promise((r) => setTimeout(r, 50)); seen.push('b'); })();
    await jest.advanceTimersByTimeAsync(100);
    expect(seen).toEqual(['a', 'b']);
  });
  test('runAllTimers', () => { const cb = jest.fn(); setTimeout(() => setTimeout(cb, 10), 10); jest.runAllTimers(); expect(cb).toHaveBeenCalled(); });
});
test('real timers again', async () => { await new Promise((r) => setTimeout(r, 5)); expect(process.env.MATEST_LEAK_CHECK).toBeUndefined(); });
test('arrow body on the next line survives instrumentation', () => {
  expect(svc.multiline([['a', 'b'], ['a']], ['a', 'b'])).toEqual([['a', 'b']]);
});
describe('a fresh clock per useFakeTimers()', () => {
  afterEach(() => jest.useRealTimers());
  test('leaves a timer behind', () => { jest.useFakeTimers(); setInterval(() => {}, 1000); expect(jest.getTimerCount()).toBe(1); });
  test('starts with no timers', () => { jest.useFakeTimers(); expect(jest.getTimerCount()).toBe(0); });
});
