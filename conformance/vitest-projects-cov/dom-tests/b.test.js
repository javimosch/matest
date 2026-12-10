import { twice } from '../src/shared.js'
import { setText } from '../src/domonly.js'
test('dom: shared + domonly', () => { expect(twice(3)).toBe(6); expect(setText('abc')).toBe(3) })
