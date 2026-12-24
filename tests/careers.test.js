const cheerio = require('cheerio');
const { readCareerSpells, planCareerSync, findCareerCopies } = require('../scraper/careers');

const spell = (from_year, to_year, apps = 0, goals = 0, extra = {}) =>
  ({ from_year, to_year, apps, goals, type: 'SENIOR', team_id: 4, loan: false, ...extra });
const row = (id, ...args) => ({ id, player_id: 1, ...spell(...args) });
const page = (...spells) => ({ spells, unreadRows: 0, careersFound: true });

// What the careers table holds after a plan is carried out
const save = (stored, spells, options) => {
  const { updates, creates } = planCareerSync(stored, spells, options);
  const changed = new Map(updates.map((u) => [u.id, u.values]));
  return [
    ...stored.map((c) => ({ ...c, ...changed.get(c.id) })),
    ...creates.map((values, i) => ({ id: 1000 + i, player_id: 1, ...values })),
  ];
};

describe('readCareerSpells', () => {
  const line = (years, team, apps, goals) =>
    `<tr><th class="infobox-label">${years}</th><td class="infobox-data-a">${team}</td>` +
    `<td class="infobox-data-b">${apps}</td><td class="infobox-data-c">(${goals})</td></tr>`;
  const read = (...lines) => readCareerSpells(cheerio.load(
    `<table class="infobox vcard"><tbody><tr><th class="infobox-header">Senior career*</th></tr>${lines.join('')}</tbody></table>`));

  test('reads years, club, loan and figures', () => {
    const { spells, unreadRows } = read(
      line('Years', 'Team', 'Apps', 'Gls'),
      line('1989–1998', '<a href="/wiki/Aston_Villa_F.C.">Aston Villa</a><sup class="reference">[1]</sup>', 231, 73),
      line('2010', '→ <a href="/wiki/FC_Lorient">Lorient</a> (loan)', 9, 0),
      line('2020–', '<a href="/wiki/Angers_SCO">Angers</a>', 57, 4));
    expect(unreadRows).toBe(0);
    expect(spells).toEqual([
      { from_year: 1989, to_year: 1998, type: 'SENIOR', loan: false, teamName: 'Aston Villa', teamUrl: 'Aston_Villa_F.C.', apps: 231, goals: 73 },
      { from_year: 2010, to_year: 2010, type: 'SENIOR', loan: true, teamName: 'Lorient', teamUrl: 'FC_Lorient', apps: 9, goals: 0 },
      { from_year: 2020, to_year: null, type: 'SENIOR', loan: false, teamName: 'Angers', teamUrl: 'Angers_SCO', apps: 57, goals: 4 },
    ]);
  });

  test('counts rows whose years cannot be read', () => {
    expect(read(line('?–?', 'Somewhere', 1, 0))).toMatchObject({ spells: [], unreadRows: 1 });
  });
});

describe('planCareerSync', () => {
  test('a corrected start year updates the stored row (Dwight Yorke)', () => {
    expect(save([row(1, 1990, 1998, 231, 73)], [spell(1989, 1998, 231, 73)])).toEqual([row(1, 1989, 1998, 231, 73)]);
  });

  test('an open spell that ended updates the stored row', () => {
    expect(save([row(1, 2023, null, 17)], [spell(2023, 2026, 82, 2)])).toEqual([row(1, 2023, 2026, 82, 2)]);
  });

  test('start year and figures both changed: still one row', () => {
    expect(save([row(1, 2022, null, 10)], [spell(2021, 2026, 90, 5)])).toEqual([row(1, 2021, 2026, 90, 5)]);
  });

  test('saving the same page twice changes nothing', () => {
    const spells = [spell(2010, 2011, 9, 0, { loan: true }), spell(2011, 2015, 67, 6), spell(2012, 2014, 10, 3)];
    const once = save([], spells);
    expect(once).toHaveLength(3);
    expect(save(once, spells)).toEqual(once);
  });

  test('a loan and the permanent move that follows are two rows', () => {
    const loan = row(1, 2026, 2026, 13, 2, { loan: true });
    expect(save([loan], [spell(2026, 2026, 13, 2, { loan: true }), spell(2026, null, 9)])).toHaveLength(2);
  });

  test('a second spell is a new row', () => {
    expect(save([row(1, 2010, 2012, 40)], [spell(2010, 2012, 40), spell(2018, 2020, 12)])).toHaveLength(2);
  });

  test('a later spell does not take over an earlier one the page dropped', () => {
    expect(save([row(1, 2010, 2012, 40)], [spell(2018, 2020, 12)])).toHaveLength(2);
  });

  test('a club that is linked differently now is corrected, not added (FC Mantois)', () => {
    const now = spell(2019, 2020, 11, 1, { team_id: 10022 });
    expect(save([row(1, 2019, 2020, 11, 1)], [now])).toEqual([row(1, 2019, 2020, 11, 1, { team_id: 10022 })]);
  });

  test('another club in the same years is a new row', () => {
    const youth = { type: 'YOUTH', team: 'Pau' };
    expect(save([row(1, 2009, 2010, 0, 0, youth)], [spell(2009, 2010, 0, 0, { ...youth, team_id: 5, team: 'Castelmaurou' })])).toHaveLength(2);
  });

  test('two possible matches, or an unreadable page, are not guessed', () => {
    expect(save([row(1, 2010, 2013, 40), row(2, 2012, 2014, 3)], [spell(2011, 2015, 50)])).toHaveLength(3);
    expect(save([row(1, 2022, null, 10)], [spell(2021, 2026, 90)], { unreadRows: 1 })).toHaveLength(2);
  });
});

describe('findCareerCopies', () => {
  test('finds a copy the page no longer lists', () => {
    const rows = [row(50804, 1990, 1998, 231, 73), row(106028, 1989, 1998, 231, 73)];
    const found = findCareerCopies(rows, page(spell(1989, 1998, 231, 73)));
    expect(found.sure.map((c) => c.remove.id)).toEqual([50804]);
  });

  test('finds an open spell that has since ended (Samuele Di Benedetto)', () => {
    const rows = [row(20867, 2023, null, 17), row(99913, 2023, 2026, 82, 2)];
    expect(findCareerCopies(rows, page(spell(2023, 2026, 82, 2))).sure.map((c) => c.remove.id)).toEqual([20867]);
  });

  test('finds a copy under another team id, but is not sure when only the years agree', () => {
    const other = (args, team) => ({ ...args, type: 'YOUTH', team });
    const mantois = [row(1, 2019, 2020, 11, 1), row(900, 2019, 2020, 11, 1, { team_id: 10022 })];
    expect(findCareerCopies(mantois, page(mantois[1])).sure.map((c) => c.remove.id)).toEqual([1]);
    const pau = [other(row(1, 2009, 2010), 'Pau'), other(row(900, 2009, 2010, 0, 0, { team_id: 5 }), 'Castelmaurou')];
    expect(findCareerCopies(pau, page(pau[1]))).toMatchObject({ sure: [], uncertain: [{ reason: 'other club, same years' }] });
  });

  test('removes the newer row when the page lists only the older one (Mason Mount at Vitesse)', () => {
    const rows = [row(2887, 2017, 2018, 29, 9), row(100765, 2017, 2018, 29, 9, { team_id: 7 })];
    const [copy] = findCareerCopies(rows, page(rows[0])).sure;
    expect([copy.remove.id, copy.keep.id]).toEqual([100765, 2887]);
  });

  test('finds a copy whose start and end years were both corrected', () => {
    const rows = [row(20868, 2024, null, 1), row(99914, 2023, 2024, 1)];
    expect(findCareerCopies(rows, page(rows[1])).sure.map((c) => c.remove.id)).toEqual([20868]);
  });

  test('is never sure without the page', () => {
    const found = findCareerCopies([row(1, 1990, 1998, 231, 73), row(900, 1989, 1998, 231, 73)]);
    expect(found.sure).toEqual([]);
    expect(found.uncertain).toHaveLength(1);
  });

  test('is not sure when the page lists neither row, or years and figures both differ', () => {
    const rows = [row(1, 1990, 1998, 231, 73), row(900, 1989, 1998, 231, 73)];
    expect(findCareerCopies(rows, page(spell(1991, 1998, 231, 73)))).toMatchObject({ sure: [], uncertain: [{}] });
    const other = [row(1, 2010, 2013, 40), row(900, 2011, 2015, 12)];
    expect(findCareerCopies(other, page(spell(2011, 2015, 12)))).toMatchObject({ sure: [], uncertain: [{ reason: 'overlapping' }] });
  });

  test('keeps genuine rows: loan then permanent, second spell, overlapping reserve spell', () => {
    const lorient = [row(45713, 2010, 2011, 9, 0, { loan: true }), row(45714, 2011, 2011, 4, 0, { loan: true }),
      row(45715, 2011, 2015, 67, 6), row(45716, 2012, 2014, 10, 3)];
    const wimbledon = [row(16057, 2023, 2025, 80, 11), row(102536, 2026, 2026, 13, 2, { loan: true }), row(102537, 2026, null, 9)];
    const angers = [row(127127, 2020, null, 57, 4), row(127128, 2023, null, 63, 3)];
    for (const rows of [lorient, wimbledon, angers]) {
      expect(findCareerCopies(rows, page(...rows))).toMatchObject({ sure: [], uncertain: [] });
    }
  });
});
