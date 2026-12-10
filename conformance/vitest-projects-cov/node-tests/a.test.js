import { test, expect } from 'vitest'
import { twice, unusedHere } from '../src/shared.js'
import { pick } from '../src/nodeonly.js'
test('node: shared + nodeonly', () => { expect(twice(2)).toBe(4); expect(pick(3)).toBe('odd'); expect(unusedHere(1)).toBe('pos') })
