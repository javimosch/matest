module.exports = {
  test: (v) => v && typeof v === 'object' && '__cents' in v,
  serialize: (v, config, indentation, depth, refs, printer) => `Money<${(v.__cents / 100).toFixed(2)} ${printer(v.currency, config, indentation, depth, refs)}>`,
};
