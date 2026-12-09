import { twice } from '../src/m.js'
test('dom project has document + globals', () => { document.body.innerHTML = '<p>x</p>'; expect(document.querySelector('p').textContent).toBe('x'); expect(globalThis.__proj).toBe('dom'); expect(twice(3)).toBe(6) })
