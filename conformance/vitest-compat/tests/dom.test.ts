// @vitest-environment happy-dom
import { it, expect } from 'vitest';
it('happy-dom via docblock', () => {
  document.body.innerHTML = '<p class="x">hi</p>';
  expect(document.querySelector('.x')?.textContent).toBe('hi');
  expect(window).toBe(globalThis);
});
