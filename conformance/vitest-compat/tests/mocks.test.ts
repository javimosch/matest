import { describe, it, expect, vi, beforeEach } from 'vitest';
import { both } from '@/uses-math';
const { spyAdd } = vi.hoisted(() => ({ spyAdd: vi.fn((a: number, b: number) => a + b + 100) }));
vi.mock('@/math', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/math')>();
  return { ...orig, add: spyAdd };
});
describe('vi.mock', () => {
  beforeEach(() => { spyAdd.mockClear(); });
  it('factory with importOriginal replaces one export, keeps the rest', () => {
    expect(both(2, 3)).toEqual([105, 6]);
    expect(spyAdd).toHaveBeenCalledOnce();
    expect(spyAdd).toHaveBeenCalledExactlyOnceWith(2, 3);
  });
  it('vi.importActual gives the real module', async () => {
    const real = await vi.importActual<typeof import('@/math')>('@/math');
    expect(real.add(2, 3)).toBe(5);
  });
  it('fails on purpose', () => { expect(both(1, 1)).toEqual([2, 1]); });
});
describe('vi.fn', () => {
  it('mockReset returns to the vi.fn(impl) implementation (vitest 3+)', () => {
    const f = vi.fn(() => 'orig');
    f.mockReturnValue('changed');
    expect(f()).toBe('changed');
    f.mockReset();
    expect(f()).toBe('orig');
  });
  it('spyOn + restoreAllMocks', () => {
    const o = { hi: () => 'hi' };
    const s = vi.spyOn(o, 'hi').mockReturnValue('mocked');
    expect(o.hi()).toBe('mocked');
    vi.restoreAllMocks();
    expect(o.hi()).toBe('hi');
    expect(s).toBeTypeOf('function');
  });
  it.each([[1, 2], [3, 4]])('each %i %i', (a, b) => { expect(b - a).toBe(1); });
});
