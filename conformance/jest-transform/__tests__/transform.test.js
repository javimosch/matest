test('a custom transformer handles .txt', () => { expect(require('../data/greeting.txt')).toBe('HELLO TRANSFORM'); });
test('moduleFileExtensions resolve an extensionless require', () => { expect(require('../data/greeting')).toBe('HELLO TRANSFORM'); });
test('transformIgnorePatterns leave a file untransformed', () => { expect(require('../data/ignored.txt')).toBe('raw'); });
test('fails on purpose', () => { expect(require('../data/greeting.txt')).toBe('nope'); });
