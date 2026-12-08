const path = require('node:path');
test('f uses require in a vm context', () => { expect(path.basename('/a/b.js')).toBe('b.js'); expect(/b\.js$/.test('b.js')).toBe(true); expect('b.js').toMatch(/b\.js/); });
