// jest transformer (works with jest 27's and 28+'s process() signatures): a .txt file exports its text
module.exports = {
  process(src) { return { code: 'module.exports = ' + JSON.stringify(src.trim().toUpperCase()) + ';' }; },
  getCacheKey(src, filename) { return require('crypto').createHash('md5').update(src + filename + 'v1').digest('hex'); },
};
