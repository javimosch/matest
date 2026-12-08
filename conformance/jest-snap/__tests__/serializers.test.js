expect.addSnapshotSerializer({
  test: (v) => v instanceof Date,
  print: (v) => `Day(${v.toISOString().slice(0, 10)})`,
});
test('config serializer', () => {
  expect({ total: { __cents: 1250, currency: 'EUR' }, items: [{ __cents: 5, currency: 'USD' }] }).toMatchSnapshot();
});
test('added serializer (old print API) wins over the built-in Date printing', () => {
  expect({ at: new Date('2021-03-04T05:06:07Z') }).toMatchSnapshot();
});
