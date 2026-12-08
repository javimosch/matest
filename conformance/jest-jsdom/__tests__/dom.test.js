const w = require('../src/widget');
describe('jsdom', () => {
  test('globals', () => {
    expect(typeof window).toBe('object');
    expect(global).toBe(window);
    expect(globalThis).toBe(window);
    expect(window.location.href).toBe('http://localhost/');
    expect(navigator.userAgent).toMatch(/jsdom/);
    expect(typeof Buffer).toBe('function');
    expect(typeof process.env).toBe('object');
  });
  test('module touching document at load', () => {
    expect(document.getElementById('widget')).not.toBeNull();
    expect(w.render(['a', 'b', 'c'])).toBe(3);
    expect(document.querySelector('#widget .item').textContent).toBe('a');
    expect(document.body.innerHTML).toContain('class="item"');
  });
  test('events and classList', () => {
    const b = document.createElement('button');
    const onClick = jest.fn();
    b.addEventListener('click', onClick);
    b.classList.add('x', 'y');
    document.body.appendChild(b);
    b.click();
    b.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onClick).toHaveBeenCalledTimes(2);
    expect(b.className).toBe('x y');
    expect(b).toBeInstanceOf(HTMLElement);
    expect(b instanceof window.HTMLButtonElement).toBe(true);
  });
  test('storage', () => {
    localStorage.setItem('k', 'v');
    expect(localStorage.getItem('k')).toBe('v');
    sessionStorage.setItem('s', '1');
    expect(sessionStorage.length).toBe(1);
  });
  test('fake timers drive DOM code', () => {
    jest.useFakeTimers();
    const cb = jest.fn();
    w.later(cb);
    jest.advanceTimersByTime(499);
    expect(cb).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(cb).toHaveBeenCalled();
    expect(document.getElementById('widget').dataset.done).toBe('yes');
    jest.useRealTimers();
  });
  test('mutation observer', async () => {
    const seen = [];
    const mo = new MutationObserver((recs) => seen.push(recs.length));
    mo.observe(document.body, { childList: true });
    document.body.appendChild(document.createElement('p'));
    await Promise.resolve();
    expect(seen.length).toBe(1);
    mo.disconnect();
  });
  test('fails on purpose', () => { expect(document.title).toBe('nope'); });
});
