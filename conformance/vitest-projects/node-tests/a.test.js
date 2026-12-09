import { test, expect } from 'vitest'
import { twice } from '../src/m.js'
test('node project sees node env', () => { expect(typeof document).toBe('undefined'); expect(globalThis.__proj).toBe('node'); expect(twice(2)).toBe(4) })
test('node wrong on purpose', () => { expect(twice(2)).toBe(5) })
