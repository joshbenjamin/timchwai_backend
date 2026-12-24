const cheerio = require('cheerio');
const { fitImageLink, isPlayerPage, footballersListed } = require('../scraper/playerPage');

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

test('footballersListed: only footballers, the right birth year first', () => {
  const $ = cheerio.load(`<div id="mw-content-text"><ul>
    <li><a href="/wiki/Curtis_Jones_(actor)">Curtis Jones</a>, actor (born 2001)</li>
    <li><a href="/wiki/Curtis_Jones_(footballer,_born_1993)">Curtis Jones</a>, English footballer</li>
    <li><a href="/w/index.php?title=Curtis_Jones_(footballer,_born_2007)&amp;redlink=1">Curtis Jones</a>, footballer</li>
    <li><a href="https://en.wikipedia.org/wiki/Curtis_Jones_(footballer,_born_2001)">Curtis Jones (footballer, born 2001)</a></li></ul></div>`);
  expect(isPlayerPage($)).toBe(false);
  expect(footballersListed($, 2001)).toEqual(['Curtis_Jones_(footballer,_born_2001)', 'Curtis_Jones_(footballer,_born_1993)']);
});
