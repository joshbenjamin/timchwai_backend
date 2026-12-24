// Small readers for a player's Wikipedia page. No database access in here.

const IMAGE_COLUMN = 512;   // players.image is varchar(512)

// An image link that fits its column, or null. Names in Cyrillic and the like take six characters per letter while
// percent-encoded, so a link that is too long is stored decoded and without its tracking query; it still loads.
function fitImageLink(src) {
  if (!src || src.length <= IMAGE_COLUMN) return src || null;
  let short = src.split('?')[0];
  try { short = decodeURI(short); } catch (e) { /* keep as is */ }
  return short.length <= IMAGE_COLUMN ? short : null;
}

const birthDate = ($) => $('span.bday').first().text().trim() || null;

// A page about one player has an infobox; a "may refer to" list has not.
const isPlayerPage = ($) => $('table.infobox').length > 0;

// Pages a list like "Curtis Jones may refer to" offers for a footballer, those naming the birth year first.
function footballersListed($, year) {
  const found = [];
  $('#mw-content-text li').each((_, li) => {
    const text = $(li).text();
    // "/wiki/Page" or "https://en.wikipedia.org/wiki/Page"; not "Help:Page", and not a page still to be written
    const [, link] = ($(li).find('a').first().attr('href') || '').match(/^(?:(?:https?:)?\/\/en\.wikipedia\.org)?\/wiki\/([^:?#]+)$/) || [];
    if (!link) return;
    if (!/football|soccer/i.test(text)) return;
    found.push({ link, named: text.includes(String(year)) });
  });
  const links = [...found.filter((f) => f.named), ...found.filter((f) => !f.named)].map((f) => f.link);
  return [...new Set(links)];
}

// The name to keep for one player stored under several: the one the page uses, else the fullest one. Squad tables
// leave marks behind ("Andy King*", "Diego Costa2", "Jack Grealish HG2 /"); such a name is only used as a last resort.
function bestName(title, names) {
  const page = (title || '').replace(/\s*\([^)]*\)$/, '');
  if (names.includes(page)) return page;
  const clean = names.filter((n) => !/[\d*/]| {2}| [A-Z]$/.test(n));
  return [...(clean.length ? clean : names)].sort((a, b) => b.length - a.length)[0];
}

// Squads ({ team_id, team, year }) a player cannot have been in according to the spells on the page. A squad list
// may be a season ahead of the spell, so a spell that starts the next year still counts.
const squadsNotOnPage = (spells, squads) => squads.filter((q) => !spells.some((s) =>
  (s.team_id === q.team_id || s.teamName === q.team) && s.from_year <= q.year + 1 && (s.to_year ?? Infinity) >= q.year));

module.exports = { bestName, squadsNotOnPage, fitImageLink, birthDate, isPlayerPage, footballersListed };
