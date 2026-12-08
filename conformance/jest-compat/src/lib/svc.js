const db = require('./db');
exports.getUser = async (id) => { const u = await db.find(id); return u ? { ...u, ok: true } : null; };
exports.later = (cb) => setTimeout(() => cb('done'), 1000);
exports.stamp = () => new Date().toISOString();
exports.multiline = (xs, tags) => xs.filter((w) =>
  tags.every((t) => w.includes(t))
);
