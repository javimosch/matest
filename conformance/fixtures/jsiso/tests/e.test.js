import { strictEqual } from 'node:assert';
test('e is ESM (worker fallback)', () => { strictEqual(1, 1); expect(globalThis.leaked).toBeUndefined(); });
