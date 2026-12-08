const a = require('./a');
exports.fromB = () => (a && typeof a.fromA === 'function' ? 'b sees a.fromA' : 'b sees no fromA');
