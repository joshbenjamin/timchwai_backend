// Career spells: reading them from a Wikipedia page, saving them without leaving a second copy of a spell
// whose details were corrected, and recognising copies that are already stored. No database access in here.

const parseCount = (text) => parseInt(text.replace('(', '').replace(')', '').trim(), 10) || 0;

const typeFromHeader = (header) =>
  ['YOUTH', 'COLLEGE', 'SENIOR', 'INTERNATIONAL'].find((type) => header.includes(type)) ||
  (header.includes('MANAGER') ? 'MANAGER' : null);

// "2012–2014", "2012–" (still there: to = null), "–2014" and "2012" (one year). null when there is no start year.
function parseYears(text) {
  const parts = text.replace('–', '-').split('-');
  const first = parseInt(parts[0], 10);
  if (isNaN(first)) return null;
  const to = parts.length > 1 ? parseInt(parts[1], 10) || null : first;
  const from = first || to;
  return from ? { from_year: from, to_year: to } : null;
}

// Every spell in the infobox's career tables, and how many rows with years could not be read.
function readCareerSpells($) {
  const spells = [];
  let unreadRows = 0;
  let careersFound = false;
  let type = '';

  $('table.infobox tbody tr:not(:has(table.infobox-subbox))').each((_, el) => {
    const row = $(el);
    const header = row.find('.infobox-header').text().trim().toUpperCase();
    if (header.includes('CAREER')) careersFound = true;
    if (!careersFound) return;

    const headerType = typeFromHeader(header);
    if (headerType) { type = headerType; return; }
    if (!row.find('.infobox-label').length) return;

    const years = row.find('.infobox-label').text().trim();
    if (!years || /year|total/i.test(years)) return;
    const parsed = parseYears(years);
    if (!parsed) { unreadRows++; return; }

    const teamCell = row.find('td.infobox-data, td.infobox-data-a').first();
    teamCell.find('sup.reference').remove();
    const anchor = teamCell.find('a');
    const href = anchor.attr('href');
    spells.push({
      ...parsed,
      type,
      loan: teamCell.text().toLowerCase().includes('loan'),
      teamName: (anchor.length ? anchor.text() : teamCell.text()).replace(/(→|loan|\(|\))/g, '').trim(),
      teamUrl: href ? href.split('/').pop() : null,
      apps: parseCount(row.find('.infobox-data-b').text()),
      goals: parseCount(row.find('.infobox-data-c').text()),
    });
  });

  return { spells, unreadRows, careersFound };
}

const spellKey = (c) => `${c.from_year}|${c.type}|${c.team_id}|${!!c.loan}`;
const sameClub = (a, b) => a.type === b.type && a.team_id === b.team_id;
const sameFigures = (a, b) => a.apps === b.apps && a.goals === b.goals;
const end = (c) => c.to_year ?? Infinity;
const overlaps = (a, b) => a.from_year <= end(b) && b.from_year <= end(a);

// Do two club names share a telling word ("Champigny FC 94" / "Champigny 94")? False when a name is missing.
function similarNames(a, b) {
  const words = (name) => (name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3);
  const other = new Set(words(b));
  return words(a).some((w) => other.has(w));
}

// Decide how a page's spells are saved over the stored ones. A spell is recognised by start year, type, club and
// loan. When Wikipedia corrects the start year that key changes, so a spell without a match is compared with the
// stored rows the page no longer lists, and such a row is corrected in place instead of a second one being added.
//   stored: careers rows; spells: { from_year, to_year, type, team_id, loan, apps, goals }; both with `team`, a name
//   returns { updates: [{ id, values }], creates: [values] }. Never asks for anything to be deleted.
function planCareerSync(stored, spells, { unreadRows = 0 } = {}) {
  const byKey = new Map(spells.map((s) => [spellKey(s), s]));   // the last row wins when a page repeats a key
  const updates = [];
  const unmatched = [];
  for (const [key, spell] of byKey) {
    // newest row first: an older copy with the same key is a leftover and must not be brought back to life
    const [row] = stored.filter((c) => spellKey(c) === key).sort((a, b) => b.id - a.id);
    if (row) updates.push({ id: row.id, values: spell });
    else unmatched.push(spell);
  }

  let free = stored.filter((c) => !byKey.has(spellKey(c)));
  const claim = (spell, row) => {
    updates.push({ id: row.id, values: spell });
    free = free.filter((c) => c !== row);
    unmatched.splice(unmatched.indexOf(spell), 1);
  };
  const sameSpell = (a, b) => sameClub(a, b) && !!a.loan === !!b.loan;

  // Same club, same end, same figures: only the start year was corrected.
  for (const spell of [...unmatched]) {
    const row = free.find((c) => sameSpell(c, spell) && end(c) === end(spell) && sameFigures(c, spell) && c.apps > 0);
    if (row) claim(spell, row);
  }
  // More than the start year changed: accept it only when there is exactly one candidate on each side, the years
  // overlap, and the whole page could be read (otherwise the stored row may belong to a row we missed).
  if (!unreadRows) {
    for (const spell of [...unmatched]) {
      const rows = free.filter((c) => sameSpell(c, spell));
      const rivals = unmatched.filter((s) => sameSpell(s, spell));
      if (rows.length === 1 && rivals.length === 1 && overlaps(rows[0], spell)) claim(spell, rows[0]);
    }
    // Same years, but the page now links the club differently, which gives it another team id.
    for (const spell of [...unmatched]) {
      const sameYears = (c) => c.type === spell.type && !!c.loan === !!spell.loan &&
        c.from_year === spell.from_year && end(c) === end(spell);
      const rows = free.filter(sameYears);
      const [row] = rows;
      if (rows.length === 1 && unmatched.filter(sameYears).length === 1 &&
        ((sameFigures(row, spell) && row.apps > 0) || similarNames(row.team, spell.team))) claim(spell, row);
    }
  }
  return { updates, creates: unmatched };
}

// Is `older` an out-of-date copy of `newer`? Returns why, or null. Both rows belong to one player.
function staleReason(older, newer) {
  if (older.type !== newer.type || older.id >= newer.id) return null;
  const sameLoan = !!older.loan === !!newer.loan;
  const sameStart = older.from_year === newer.from_year;
  const sameEnd = older.to_year === newer.to_year;
  if (!sameClub(older, newer)) {
    if (!sameLoan || !sameStart || !sameEnd || !sameFigures(older, newer)) return null;
    return older.apps > 0 || similarNames(older.team, newer.team) ? 'club link corrected' : 'other club, same years';
  }
  const grew = newer.apps >= older.apps && newer.goals >= older.goals;
  if (sameLoan && sameStart && sameEnd && sameFigures(older, newer)) return 'exact copy';
  if (sameLoan && sameEnd && sameFigures(older, newer) && overlaps(older, newer)) return 'start year corrected';
  if (sameLoan && sameStart && !older.to_year && newer.to_year && grew) return 'open spell has since ended';
  if (sameLoan && sameStart && sameFigures(older, newer)) return 'end year corrected';
  if (!sameLoan && sameStart && sameEnd && sameFigures(older, newer)) return 'loan flag corrected';
  if (sameLoan && older.apps > 0 && sameFigures(older, newer) && overlaps(older, newer)) return 'years corrected';
  if (overlaps(older, newer)) return 'overlapping';
  return null;
}

// Rows saved by one scrape of a page have neighbouring ids, and a page that lists two rows means two spells.
// Ids this close are therefore treated as one scrape.
const SAME_SCRAPE_GAP = 60;
const WEAK_REASONS = ['overlapping', 'other club, same years'];

// Look for copies among one player's rows. `page` is readCareerSpells() with team_id filled in (null = unknown).
//   sure:      `remove` is a clear copy of `keep` from another scrape, and the page lists only `keep`
//   uncertain: looks like a copy, but the evidence is incomplete
//   genuine:   the pair only looks alike: the page lists both
function findCareerCopies(rows, page = null) {
  const out = { sure: [], uncertain: [], genuine: [] };
  const spells = page && page.careersFound && page.spells.length ? page.spells : null;
  const onPage = (c) => !!spells && spells.some((s) => spellKey(s) === spellKey(c));
  const agrees = (c) => !!spells && spells.some((s) => spellKey(s) === spellKey(c) && s.to_year === c.to_year);

  for (const older of rows) {
    const matches = rows
      .map((newer) => ({ older, newer, reason: staleReason(older, newer) }))
      .filter((m) => m.reason && m.newer.id - older.id > SAME_SCRAPE_GAP)
      .sort((a, b) => WEAK_REASONS.includes(a.reason) - WEAK_REASONS.includes(b.reason) || b.newer.id - a.newer.id);
    if (!matches.length) continue;
    const best = matches[0];
    const { newer, reason } = best;
    const add = (list, why, remove = older) =>
      out[list].push({ remove, keep: remove === older ? newer : older, reason, why });

    if (!spells) { add('uncertain', 'page could not be checked'); continue; }
    if (page.unreadRows) { add('uncertain', 'part of the page could not be read'); continue; }
    const weak = WEAK_REASONS.includes(reason);
    if (spellKey(older) === spellKey(newer)) {
      // the page's row counts for whichever stored row has its end year
      const listed = spells.filter((s) => spellKey(s) === spellKey(older));
      if (listed.length > 1) add('genuine', 'page lists both rows');
      else if (!listed.length) add('uncertain', 'page lists neither row');
      else if (weak) add('uncertain', 'page lists one row, but the rows differ too much');
      else if (reason !== 'exact copy' && !agrees(newer)) add('uncertain', 'page does not have the newer end year');
      else add('sure', 'page lists only the newer row');
    } else if (onPage(older) && onPage(newer)) add('genuine', 'page lists both rows');
    else if (!onPage(older) && !onPage(newer)) add('uncertain', 'page lists neither row');
    else {
      const remove = onPage(older) ? newer : older;
      const which = remove === older ? 'newer' : 'older';
      if (weak) add('uncertain', `page lists only the ${which} row, but the rows differ too much`, remove);
      else add('sure', `page lists only the ${which} row`, remove);
    }
  }
  const seen = new Set();   // a row can be a copy of two others: list it once
  out.sure = out.sure.filter((c) => !seen.has(c.remove.id) && seen.add(c.remove.id));
  return out;
}

module.exports = { readCareerSpells, planCareerSync, staleReason, findCareerCopies, spellKey };
