test('c runs then exits the process', () => { expect(1).toBe(1); });
setTimeout(() => process.exit(3), 0);
