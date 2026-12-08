exports.find = jest.fn(async (id) => ({ id, from: 'manual-mock' }));
exports.save = jest.fn();
