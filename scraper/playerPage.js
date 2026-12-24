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

module.exports = { fitImageLink, birthDate, isPlayerPage, footballersListed };
