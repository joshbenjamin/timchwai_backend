const cheerio = require('cheerio');
const { bestName, squadsNotOnPage, fitImageLink, isPlayerPage, footballersListed } = require('../scraper/playerPage');

describe('fitImageLink', () => {
  test('leaves a link that fits alone', () => {
    expect(fitImageLink('//x.org/a%20b.jpg?utm_source=1')).toBe('//x.org/a%20b.jpg?utm_source=1');
    expect(fitImageLink(undefined)).toBeNull();
  });

  test('shortens a long encoded link to one that loads the same image', () => {
    const name = 'Лига_чемпионов_'.repeat(8);
    const long = `//x.org/${encodeURI(name)}.jpg?utm_source=en.wikipedia.org`;
    expect(long.length).toBeGreaterThan(512);
    const short = fitImageLink(long);
    expect(short.length).toBeLessThanOrEqual(512);
    expect(encodeURI(short)).toBe(long.split('?')[0]);
  });

  test('gives up on a link that stays too long', () => {
    expect(fitImageLink(`//x.org/${'a'.repeat(600)}.jpg`)).toBeNull();
  });
});

test('bestName: the page\'s name, else the fullest one without squad table marks', () => {
  expect(bestName('Andy King (footballer, born 1988)', ['Andy King*', 'Andy King'])).toBe('Andy King');
  expect(bestName('Gerard Fernández', ['Peque', 'Peque Fernández'])).toBe('Peque Fernández');
  expect(bestName('Somebody Else', ['Costa', 'Diego Costa2', 'Jack Grealish HG2 /', 'Calum Chambers L'])).toBe('Costa');
});

test('squadsNotOnPage: finds a namesake\'s seasons (Óscar at Chelsea)', () => {
  const spells = [{ team_id: 1, teamName: 'Getafe', from_year: 2020, to_year: 2023 }, { team_id: 2, teamName: 'Leganés', from_year: 2023, to_year: null }];
  const squad = (team_id, team, year) => ({ team_id, team, year });
  const fits = [squad(1, 'Getafe', 2019), squad(1, 'Getafe', 2023), squad(9, 'Leganés', 2025)];
  const other = [squad(3, 'Chelsea', 2012), squad(1, 'Getafe', 2012)];
  expect(squadsNotOnPage(spells, [...fits, ...other])).toEqual(other);
});

test('footballersListed: only footballers, the right birth year first', () => {
  const $ = cheerio.load(`<div id="mw-content-text"><ul>
    <li><a href="/wiki/Curtis_Jones_(actor)">Curtis Jones</a>, actor (born 2001)</li>
    <li><a href="/wiki/Curtis_Jones_(footballer,_born_1993)">Curtis Jones</a>, English footballer</li>
    <li><a href="/w/index.php?title=Curtis_Jones_(footballer,_born_2007)&amp;redlink=1">Curtis Jones</a>, footballer</li>
    <li><a href="https://en.wikipedia.org/wiki/Curtis_Jones_(footballer,_born_2001)">Curtis Jones (footballer, born 2001)</a></li></ul></div>`);
  expect(isPlayerPage($)).toBe(false);
  expect(footballersListed($, 2001)).toEqual(['Curtis_Jones_(footballer,_born_2001)', 'Curtis_Jones_(footballer,_born_1993)']);
});
