import { describe, it, expect, vi, afterEach } from 'vitest';
import { later, tick, mode, envValue } from '@/clock';
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
describe('timers', () => {
  it('fake setTimeout', () => {
    vi.useFakeTimers();
    const cb = vi.fn();
    later(cb);
    vi.advanceTimersByTime(999);
    expect(cb).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(cb).toHaveBeenCalledWith('done');
  });
  it('nextTick is not faked by default', async () => {
    vi.useFakeTimers();
    const cb = vi.fn();
    tick(cb);
    await new Promise((r) => process.nextTick(r));
    expect(cb).toHaveBeenCalled();
  });
  it('setSystemTime', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    expect(new Date().getFullYear()).toBe(2030);
  });
});
describe('env and globals', () => {
  it('import.meta.env.MODE is test', () => { expect(mode()).toBe('test'); });
  it('vi.stubEnv reaches import.meta.env', () => { vi.stubEnv('VITE_X', 'yes'); expect(envValue('VITE_X')).toBe('yes'); });
  it('vi.stubGlobal', () => { vi.stubGlobal('__answer', 42); expect((globalThis as any).__answer).toBe(42); });
  it('globals stubbed in an earlier test are gone', () => { expect((globalThis as any).__answer).toBeUndefined(); });
});
