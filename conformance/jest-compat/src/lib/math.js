let calls = 0;
exports.add = (a, b) => { calls++; return a + b; };
exports.calls = () => calls;
class Counter { constructor(n) { this.n = n; } inc() { return ++this.n; } static make() { return new Counter(0); } }
exports.Counter = Counter;
exports.PI = 3.14;
