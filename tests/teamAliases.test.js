const aliases = require('../scraper/teamAliases.json');

test('every old club link leads straight to a current one', () => {
  for (const [old, current] of Object.entries(aliases)) {
    expect(old).toMatch(/^[a-z0-9]+$/);
    expect(aliases[current]).toBeUndefined();
  }
  expect(aliases.deportivodelacoruna).toBe('deportivodeacoruna');
});
