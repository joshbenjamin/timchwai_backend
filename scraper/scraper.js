const fs = require('fs');
const cheerio = require('cheerio');
const moment = require('moment');
const url = require('url');
const readline = require('readline');

const models = require('../models');
const {League, LeagueSeason, Team, TeamSeason, Player, PlayerTeamSeason, Career} = require('../models');

const fetchWikiResponse = require('./wikimedia');
const { fetchWikiPage } = fetchWikiResponse;
const teamAliases = require('./teamAliases.json');
const { readCareerSpells, planCareerSync, findCareerCopies, spellKey } = require('./careers');

const { bestName, squadsNotOnPage, fitImageLink, birthDate, isPlayerPage, footballersListed } = require('./playerPage');

const logger = require('../logger');
const { Sequelize, Op, QueryTypes } = require('sequelize');
const db = require('../database');

const ASK_Q = true;

// The season that is current right now, as its start year. Seasons start around July/August,
// so from July onwards the current season began this calendar year, otherwise last year.
function currentSeasonStartYear(now = new Date()) {
  return now.getMonth() >= 6 ? now.getFullYear() : now.getFullYear() - 1;
}

// Newest season (start year) of a league that already has teams loaded, or null.
// Wikipedia links reach us either percent-encoded ("Cesc_F%C3%A0bregas", "John_O%27Shea") or plain
// ("Cesc_Fàbregas", "John_O'Shea") depending on how the page was rendered at the time. Compare them decoded.
function normalizeWikiLink(link) {
  if (!link) return '';
  let l = String(link);
  try { l = decodeURIComponent(l); } catch (e) { /* keep as is */ }
  return l.replace(/ /g, '_');
}

// findOrCreate for a player that treats differently-encoded links as the same player.
async function findOrCreatePlayer(name, wiki_link) {
  const decoded = normalizeWikiLink(wiki_link);
  const variants = [...new Set([
    wiki_link, decoded,
    encodeURIComponent(decoded),
    encodeURIComponent(decoded).replace(/'/g, '%27'),
    encodeURI(decoded),
  ])];
  const candidates = await Player.findAll({
    where: { [Op.or]: [{ name }, { wiki_link: { [Op.in]: variants } }] },
    order: [['id', 'ASC']],
  });
  const existing = candidates.find(p => p.wiki_link && normalizeWikiLink(p.wiki_link) === decoded);
  if (existing) return [existing, false];
  return Player.findOrCreate({ where: { name, wiki_link } });
}

// Same idea for clubs: "Paris_Saint-Germain_F.C." / "Paris_Saint-Germain_FC", "Brighton_%26_Hove…" / "Brighton_&_Hove…",
// "1._FC_K%C3%B6ln" / "1._FC_Köln" are one club. Compare links ignoring encoding, accents, case and punctuation.
// teamAliases.json: links of clubs whose page was renamed, which other pages still use, to the current one (both normalized).
function normalizeTeamLink(link) {
  if (!link) return '';
  let l = String(link);
  try { l = decodeURIComponent(l); } catch (e) { /* keep as is */ }
  const key = l.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return teamAliases[key] || key;
}

// Index of every team by normalized link (a few thousand rows), built once per process and kept up to date.
let teamIndex = null;
async function getTeamIndex() {
  if (!teamIndex) {
    teamIndex = new Map();
    const rows = await Team.findAll({ attributes: ['id', 'wiki_link'], order: [['id', 'ASC']], raw: true });
    for (const r of rows) {
      const k = normalizeTeamLink(r.wiki_link);
      if (k && !teamIndex.has(k)) teamIndex.set(k, r.id);   // lowest id wins
    }
  }
  return teamIndex;
}

// Existing team for this page (spelling-insensitive), or null. Never creates.
async function findOrCreateTeamLookup(wiki_link) {
  const key = normalizeTeamLink(wiki_link);
  if (!key) return null;
  const id = (await getTeamIndex()).get(key);
  return id ? Team.findByPk(id) : null;
}

// Find the existing team for this page, or create it. Never creates a second row for the same page.
async function findOrCreateTeam(name, wiki_link) {
  const existing = await findOrCreateTeamLookup(wiki_link);
  if (existing) return [existing, false];
  const [team, created] = await Team.findOrCreate({ where: { name, wiki_link } });
  const k = normalizeTeamLink(wiki_link);
  if (k && !(await getTeamIndex()).has(k)) teamIndex.set(k, team.id);
  return [team, created];
}

// The team of a career row: by page, then by name (clubs without a page), else a new one.
async function findCareerTeam(name, wiki_link) {
  return (wiki_link && (await findOrCreateTeamLookup(wiki_link))) || Team.findOne({ where: { name } });
}

async function findOrCreateCareerTeam(name, wiki_link) {
  const existing = await findCareerTeam(name, wiki_link);
  if (existing) return existing;
  const [team, created] = await Team.findOrCreate({ where: { name, wiki_link } });
  if (created) logger.info(`Team created: ${team.name} with ${wiki_link}`);
  const key = normalizeTeamLink(wiki_link);   // later spells linking the same page must find this team
  if (key && !(await getTeamIndex()).has(key)) teamIndex.set(key, team.id);
  return team;
}

async function latestProcessedSeason(leagueName) {
  const [row] = await db.query(
    `SELECT MAX(ls.from_year) AS y
     FROM league_seasons ls
     JOIN leagues l ON l.id = ls.league_id
     JOIN team_seasons ts ON ts.league_season_id = ls.id
     WHERE l.name = :name`,
    { replacements: { name: leagueName }, type: QueryTypes.SELECT }
  );
  return row && row.y !== null ? Number(row.y) : null;
}

async function createLeague(leagueLink) {
  try {
    const response = await fetchWikiResponse(leagueLink);
    const $ = cheerio.load(response.data);

    const leagueName = $('caption.infobox-title').text();
    const leagueCountry = $('th.infobox-label:contains("Country")').next().find('td').first().text();
    const leagueNumTeams = parseInt($('th.infobox-label:contains("Number of teams")').next().find('a').first().text(), 10);
    const leagueLevel = parseInt($('th.infobox-label:contains("Level on pyramid")').next().find('a').first().text(), 10);
    const leagueImage = $('td.infobox-image img').attr('src');
    const leagueWikiLink = leagueLink;

    const [league, league_created] = await League.findOrCreate({
        where: {
          name: leagueName,
          country: leagueCountry,
          number_of_teams: leagueNumTeams,
          level: leagueLevel,
          image: leagueImage,
          wiki_link: leagueWikiLink
        }
    })

    if (league_created){
      logger.info(`League created: ${leagueName}`);
    }

    if (!league){
      throw new Error(`League not created: ${leagueName}`);
    }

  } catch (error) {
      logger.error(error.message);
  }
}

async function createInternationalLeague(leagueLink) {
  try {
    const response = await fetchWikiResponse(leagueLink);
    const $ = cheerio.load(response.data);

    let leagueName = $('caption.infobox-title').text();
    // const leagueCountry = $('th.infobox-label:contains("Country")').next().find('a').first().text();
    // const leagueNumTeams = parseInt($('th.infobox-label:contains("Number of teams")').next().find('a').first().text(), 10);
    // const leagueLevel = parseInt($('th.infobox-label:contains("Level on pyramid")').next().find('a').first().text(), 10);
    // if(leagueName == "UEFA European Championship"){
    //   leagueName = "Euros";
    // }

    const imgElement = $('td.infobox-image img');

    // Extract the src attribute
    const imgSrc = imgElement ? imgElement.attr('src') : "";
    const leagueWikiLink = leagueLink;

    const [league, league_created] = await League.findOrCreate({
        where: {
          name: leagueName,
          // country: leagueCountry,
          // number_of_teams: 24,  // This is just for now
          // number_of_teams: leagueNumTeams,
          // level: leagueLevel,
          // image: imgSrc,
          wiki_link: leagueWikiLink
        }
    })

    let updates = {};
    if(imgSrc)

    if (league_created){
      logger.info(`League created: ${leagueName}`);
    }

    if (!league){
      throw new Error(`League not created: ${leagueName}`);
    }

  } catch (error) {
      logger.error(error);
  }
}

async function createLeagueSeasons(leagueName) {
  try {
    const league = await League.findOne({ order: [['id', 'ASC']],
        where: {
            name: leagueName,
        },
    });

    if (!league){
        throw new Error(`League with name "${leagueName}" not found.`);
    }

    const response = await fetchWikiResponse(league.wiki_link);
    const $ = cheerio.load(response.data);

    // Default to 20 seasons

    // const table = $('table').filter((_, el) => $(el).attr('class').includes('navbox-inner'));
    // const seasonsRow = table.find("th:contains('Seasons')").parent();
    // const list = seasonsRow.find("ul");

    let seasons = [];

    // if(list.length > 0){
    if(1==0){
      // seasons = Array.from(
      //   list.find("li > span.nowrap > a[href^='/wiki/']"),
      //   (el) => {
      //     const yearRange = $(el).text().split('–');
      //     let from_year = parseInt(yearRange[0], 10); 
      //     return {
      //       from_year: from_year,
      //       to_year: from_year+1,
      //       wiki_link: el.attribs.href.split('/').pop(),
      //       league_id: league.id,
      //     };
      //   }
      // );
    } else {
      console.log('Seasons list not found, creating default seasons');
      let numberOfSeasons = 20;
      const latestStart = currentSeasonStartYear();
      for (let i = 0; i < numberOfSeasons; i++) {
        let startYear = latestStart-i;
        let endYear = startYear+1;
        let link = `${startYear}-${String(endYear%100).padStart(2, '0')}_${league.wiki_link}`
        seasons.push({
          from_year: startYear,
          to_year: endYear,
          wiki_link: link,
          league_id: league.id
        })
      }
    }

    logger.info(`${seasons.length} seasons found on Wiki`);

    let createdLeagueSeasons = 0;

    for (const season of seasons) {
      const [league_season, created_ls] = await LeagueSeason.findOrCreate({
        where: season
      });

      if (created_ls) {
        console.log(`League Season ${JSON.stringify(league_season)} created.`);
        createdLeagueSeasons++;
      }
    }

    logger.info(`Seasons created successfully: ${createdLeagueSeasons}`);
  } catch (error) {
    console.error('Error:', error.message);
  }
}

async function createInternationalLeagueSeasons(leagueName) {
  try {
    const league = await League.findOne({ order: [['id', 'ASC']],
        where: {
            name: leagueName,
        },
    });

    if (!league){
        throw new Error(`League with name "${leagueName}" not found.`);
    }

    const response = await fetchWikiResponse(league.wiki_link);
    const $ = cheerio.load(response.data);

    const competitionHeader = $('h2:contains("Format")');
    const table = competitionHeader.parent().nextAll('table.wikitable').first();
    
    const rows = table.find('tbody > tr');

    const seasons = [];

    rows.each((index, row) => {
      const cells = $(row).find('th, td');

      if (cells.length > 0) {
          const yearLink = $(cells[0]).find('a');

          // Check if yearLink exists
          if (yearLink.length > 0) {
              const year = parseInt(yearLink.text().trim(), 10);
              const yearHref = yearLink.attr('href') ? yearLink.attr('href').split('/').pop() : null;

              // const num_teams = $(cells[1]).text().trim();
              // const minMatches = $(cells[2]).text().trim();
              // const actualMatches = $(cells[3]).text().trim();
              // const format = $(cells[4]).text().trim();

              seasons.push({
                  from_year: year,
                  to_year: year,
                  wiki_link: yearHref,
                  league_id: league.id
              });
          }
      }
  });

    logger.info(`${seasons.length} seasons found on Wiki`);
    
    await LeagueSeason.bulkCreate(seasons)
      .then((createdLeagueSeasons) => {
        logger.info(`Seasons created successfully: ${createdLeagueSeasons.length}`);
      })
      .catch(error => {
        logger.error('Error while creating seasons:', error);
      });
  } catch (error) {
    console.error('Error:', error.message);
  }
}

async function createTeamsAndTeamSeasonsForLeague(leagueName, startYear) {
    let teamsAdded = 0, teamSeasonsAdded = 0

    try {
      // Find the league and leagueSeason
      const league = await League.findOne({ order: [['id', 'ASC']],
        where: { name: leagueName },
      });
  
      if (!league) {
        throw new Error(`League not found with name: ${leagueName}`);
        return;
      }
      else{
        logger.info(`League Found: ${league.name}`);
      }
  
      const leagueSeason = await LeagueSeason.findOne({
        where: { league_id: league.id, from_year: startYear },
      });
  
      if (!leagueSeason) {
        throw new Error(`LeagueSeason not found for league_id: ${league.id} and from_year: ${startYear}`);
      }
      else{
        logger.info(`League Season found: ${leagueSeason.from_year} to ${leagueSeason.to_year}`);
      }
  
      const response = await fetchWikiResponse(leagueSeason.wiki_link);
      const $ = cheerio.load(response.data);

      $('span.mw-editsection').remove();

      // Get the team data from the Wikipedia page
      const teamsData = [];

      // Find the h2 element that contains "League Table"
      const leagueTableHeader = $('h2:contains("League table")');

      if (leagueTableHeader.length) {
        logger.info('Found the League table header: %s', leagueTableHeader.text().trim());
      } else {
        logger.info('League table header not found');
        throw new Error('League table header not found');
      }

      // Try to find the table more flexibly, looking for a table within the parent element
      const leagueTable = leagueTableHeader.parent().nextAll('table.wikitable').first();

      if (leagueTable.length) {
        logger.info('Found leagueTable element!');
        // Process the table...
      } else {
        logger.info('leagueTable element not found. Attempting to find any table...');
        throw new Error('League table not found');
      }

        
      $('tr:not(:first-child)', leagueTable).each((index, element) => {
        const teamName = $('th a', element).text();
        const teamWiki = $('th a', element).attr('href') ? $('th a', element).attr('href').split('/').pop() : null;
        const tsPos = parseInt($('td:nth-child(1)', element).text().trim(), 10);
        const tsPlayed = parseInt($('td:nth-child(3)', element).text().trim(), 10);
        const tsWins = parseInt($('td:nth-child(4)', element).text().trim(), 10);
        const tsDraws = parseInt($('td:nth-child(5)', element).text().trim(), 10);
        const tsLosses = parseInt($('td:nth-child(6)', element).text().trim(), 10);
        const tsGF = parseInt($('td:nth-child(7)', element).text().trim(), 10);
        const tsGA = parseInt($('td:nth-child(8)', element).text().trim(), 10);
        const tsGD = parseInt($('td:nth-child(9)', element).text().replace(/[^0-9+-]/g, '').trim(), 10);
        const tsPoints = parseInt($('td:nth-child(10)', element).text().trim(), 10);
        teamsData.push({
            name: teamName, wiki_link: teamWiki, pos: tsPos, played: tsPlayed, wins: tsWins,
            draws: tsDraws, losses: tsLosses, gf: tsGF, ga: tsGA, gd: tsGD, points: tsPoints
        });

        logger.info(`TeamSeason info found for ${teamName}`);
        });
  
      // Create teams and teamSeasons
      for (const teamData of teamsData) {
        console.log(`Operating on ${teamData.name}`);
        // Find or create the team
        const [team, created_team] = await findOrCreateTeam(teamData.name, teamData.wiki_link);

        if (created_team){
            console.log(`Team ${teamData.name} created.`)
            teamsAdded++;
        }
  
        // If the team was created or already exists, create a TeamSeason
        if (team) {
          const wikiLink = `${leagueSeason.from_year}–${leagueSeason.to_year.toString().slice(-2)}_${team.wiki_link}_season`;

          // A club has one row per league season. Match on that alone: matching on the link spelling or
          // the table stats made a second row whenever either changed (a respelled link, a mid-season update).
          const stats = {
            league_position: teamData.pos,
            played: teamData.played,
            wins: teamData.wins,
            draws: teamData.draws,
            losses: teamData.losses,
            goals_for: teamData.gf,
            goals_against: teamData.ga,
            goal_difference: teamData.gd,
            points: teamData.points,
          };
          const [teamSeason, teamSeasonCreated] = await TeamSeason.findOrCreate({
            where: { team_id: team.id, league_season_id: leagueSeason.id },
            defaults: { ...stats, wiki_link: wikiLink },
          });
          if (!teamSeasonCreated) await teamSeason.update(stats);  // keep the existing row's link, refresh the table
          teamSeasonsAdded++;
        }
      }
  
      logger.info(`Teams (${teamsAdded}) and TeamSeasons (${teamSeasonsAdded}) created successfully`);
    } catch (error) {
      logger.error('Error:', error.message);
    }
  }

  async function createInternationalTeamsAndTeamSeasonsForLeague(leagueName, year) {
    let teamsAdded = 0, teamSeasonsAdded = 0

    try {
      // Find the league and leagueSeason
      const league = await League.findOne({ order: [['id', 'ASC']],
        where: { name: leagueName },
      });
  
      if (!league) {
        throw new Error(`League not found with name: ${leagueName}`);
        return;
      }
      else{
        logger.info(`League Found: ${league.name}`);
      }
  
      const leagueSeason = await LeagueSeason.findOne({
        where: { league_id: league.id, from_year: year, to_year: year },
      });
  
      if (!leagueSeason) {
        throw new Error(`LeagueSeason not found for league_id: ${league.id} and from_year: ${startYear}`);
      }
      else{
        logger.info(`League Season found: ${leagueSeason.from_year} to ${leagueSeason.to_year}`);
      }
  
      const response = await fetchWikiResponse(leagueSeason.wiki_link);
      const $ = cheerio.load(response.data);      
      
      const qualificationHeader = $('h2:contains("Qualification")');
      const table = qualificationHeader.parent().nextAll('table.wikitable').first();
      
      if (table.length === 0) {
          console.error('No qualification table found');
          return [];
      }
  
      const rows = table.find('tbody > tr');
  
      const teams = [];
  
      rows.each((index, row) => {
        const cells = $(row).find('td');

        if (cells.length > 0) {
            const teamCell = $(cells[0]);
            teamCell.find('sup').remove();  // Remove sup elements
            const teamLink = teamCell.find('a').attr('href');
            const teamName = teamCell.find('a').text().trim();

            teams.push({
                wiki_link: teamLink ? teamLink.split('/').pop() : null,
                name: teamName,
            });
        }
      });

      for (const t of teams) {
        console.log(`Operating on ${t}`);
        // Find or create the team
        const [team, created_team] = await findOrCreateTeam(t.name, t.wiki_link);

        if (created_team){
            console.log(`Team ${t.name} created.`)
            teamsAdded++;
        }
  
        // If the team was created or already exists, create a TeamSeason
        if (team) {
          await TeamSeason.findOrCreate({
            where: {
              wiki_link: "",
              team_id: team.id,
              league_season_id: leagueSeason.id,
            }
          });
          teamSeasonsAdded++;
        }
      }
  
      logger.info(`Teams (${teamsAdded}) and TeamSeasons (${teamSeasonsAdded}) created successfully`);
    } catch (error) {
      logger.error('Error:', error.message);
    }
  }

// ---- Squad extraction from a club's season page on Wikipedia ----
// Pages differ: the squad table may be a direct sibling of the heading or wrapped in a <section>,
// and some clubs lay the squad out as two tables side by side inside one outer table.
const SQUAD_HEADINGS = [
  "First team squad", "Appearances and goals", "First-team squad", "Squad information",
  "Squad statistics", "Players and staff", "Players", "Squad", "Appearances, goals and cards",
  "First team", "Premier League squad", "Player statistics", "Appearances and Goals",
  "Season squad", "Statistics", "Player details", "Current squad"
];

// Rows in squad/stats tables that are not people
const NOT_A_PLAYER = /^(own goals?|total|totals|opponents?|team total|others?)$/i;

// Footnote markers such as "[3]", "[42]", "[notes 2]" or "[a]"
const FOOTNOTE_RE = /\s*\[[^\]]*\]/g;
const HAS_FOOTNOTE = /\[[^\]]*\]/;   // stateless test (a /g regex keeps lastIndex between calls)

function cleanPlayerName(raw) {
  return raw
    .replace(FOOTNOTE_RE, '')                // remove footnote markers
    .replace(/\s*\([^)]*\)/g, '')            // remove brackets and their content
    .replace(/[†¤‡]/g, '')    // remove †, ¤, ‡
    .replace(/U\d+/g, '')                    // remove 'UX' pattern
    .replace(/HG\d*\s*$/, '')                // remove trailing 'HG' + optional number
    .replace('[L]', '').replace('[R]', '').replace('[S]', '').replace('*', '')
    .trim();
}

function playersFromSimpleTable($, table) {
  const rows = $('tr', table).get();
  const headerIdx = rows.findIndex(tr => $(tr).children('th').length >= 2);
  if (headerIdx === -1) return [];
  const nameCols = [];
  $(rows[headerIdx]).children('th').each((i, th) => {
    const t = $(th).text().trim().toLowerCase();
    if (t === 'name' || t === 'player') nameCols.push(i);
  });
  if (!nameCols.length) return [];

  const found = [];
  for (const row of rows.slice(headerIdx + 1)) {
    for (const col of nameCols) {
      const cell = $(row).children().eq(col);
      const link = $('a:not(span.flagicon a)', cell);
      if (!link.length) continue;

      const nameEl = cell.contents().not('span.flagicon').not('sup.reference');
      nameEl.find('small').remove();
      let name = cleanPlayerName(nameEl.text().trim());
      if (name === 'League Cup') continue;

      // Stats tables have summary rows ("Own goals", "Total") and footnote anchors ("#cite_note-...") that are not players
      if (NOT_A_PLAYER.test(name)) continue;
      const href = link.attr('href');
      if (!href || href.startsWith('#') || href.includes('cite_note') || href.includes('redlink=1')) continue;
      const wiki_link = href.split('/').pop();
      if (name && wiki_link) found.push({ name, wiki_link });
    }
  }
  return found;
}

function playersFromTable($, table) {
  const nested = $('table', table);
  const tables = nested.length ? nested.get() : [table.get(0)];
  return tables.flatMap(t => playersFromSimpleTable($, $(t)));
}

function extractSquadPlayers($) {
  for (const heading of SQUAD_HEADINGS) {
    const headings = $(`h2:contains("${heading}"), h3:contains("${heading}")`).get();
    for (const h of headings) {
      const level = h.tagName.toLowerCase() === 'h2' ? 2 : 3;
      const container = $(h).closest('.mw-heading').length ? $(h).closest('.mw-heading') : $(h);
      let sib = container.next();
      while (sib.length) {
        // stop at the next heading of the same or a higher level
        const isHeading = sib.hasClass('mw-heading') || /^h[1-6]$/i.test(sib[0].tagName);
        if (isHeading) {
          const m = (sib.attr('class') || '').match(/mw-heading(\d)/) || sib[0].tagName.match(/h(\d)/i);
          if (!m || Number(m[1]) <= level) break;
        }
        const tables = sib.is('table') ? sib : $('table', sib).filter((i, t) => $(t).parents('table').length === 0);
        for (const t of tables.get()) {
          if ($(t).hasClass('ambox')) continue;
          const players = playersFromTable($, $(t));
          if (players.length) {
            const seen = new Set();
            return players.filter(pl => !seen.has(pl.wiki_link) && seen.add(pl.wiki_link));
          }
        }
        sib = sib.next();
      }
    }
  }
  return [];
}

async function processTeamSeasons(leagueName, year){  
  try {
    const league = await League.findOne({ order: [['id', 'ASC']],
      where: {
        name: leagueName
      }
    });

    if (!league){
      throw new Error(`League not found with name: ${leagueName}`);  
    } else {
      logger.info(`League found with name: ${leagueName}`);
    }

    const leagueSeason = await LeagueSeason.findOne({
      where: {
        league_id: league.id,
        from_year: year
      }
    });

    if (!leagueSeason){
      throw new Error(`No League Season found for ${leagueName} in ${year}`);
    } else {
      logger.info(`League Season found for ${leagueName} in ${year}`);
    }

    LeagueSeason.associate(models);
    TeamSeason.associate(models);
    Team.associate(models);

    const teamSeasons = await TeamSeason.findAll({
      where: {
        league_season_id: leagueSeason.id
      },
      include: {
        model: Team
      },
    });

    if (!teamSeasons){
      throw new Error(`No Team Seasons found for ${leagueName} in ${year}`);
    } else {
      logger.info(`Found ${teamSeasons.length} team seasons`);
    }

    let playersAdded = 0;

    // One team at a time (not all in parallel) so memory stays low on a small server
    for (const teamSeason of teamSeasons) {
    try {

      if(teamSeason.wiki_link === "2008–09_Portsmouth_F.C._season" ||
        teamSeason.wiki_link === "2013–14_Parma_Calcio_1913_season" ||
        teamSeason.wiki_link === "2013–14_RC_Celta_de_Vigo_season" ||
        teamSeason.wiki_link === "2013–14_Hannover_96_season" ||
        teamSeason.wiki_link === "2013–14_FC_Nantes_season"){
        logger.info("Skipping teamSeason: %s", teamSeason.wiki_link);
        continue;
      }

      logger.info(`Fetching team season for: ${teamSeason.Team.name}`);

      let teamPlayers = [];

      const response = await fetchWikiResponse(teamSeason.wiki_link);

      if (response.status === 200) { // OK response
        const $ = cheerio.load(response.data);
        const playersData = extractSquadPlayers($);

        if (!playersData.length) {
          logger.error(`Can't find player table for, skipping: ${teamSeason.Team.name} in ${teamSeason.wiki_link}`);
          continue;
        }

        for (const playerData of playersData) {
          const [player, created_player] = await findOrCreatePlayer(playerData.name, playerData.wiki_link);

          if (created_player){
              logger.info(`Player: ${player.name} created`)
              playersAdded++;
          }

          teamPlayers.push(player.name);

          // Here is where we need to get the season stats for the player

          const [link, created_player_team_season] = await PlayerTeamSeason.findOrCreate({
            where: {
              player_id: player.id,
              team_season_id: teamSeason.id,
            }
          });

          if (created_player_team_season){
            logger.info(`Successfully made Player and Season link: ${player.name} to ${teamSeason.Team.name}`);
          }
        }

        logger.info(`Players added (${playersAdded}) successfully`);
      }

      logger.info(`Players added for: ${teamSeason.Team.name}\n${teamPlayers}`);
    } catch (teamError) {
      logger.error(`Failed processing ${teamSeason.Team ? teamSeason.Team.name : teamSeason.wiki_link}: ${teamError.message}`);
    }
    }

  } catch (error) {
    logger.error(error);
  }
}

const processInternationalTournaments = async (leagueName, year) => {
  try {
    const league = await League.findOne({ order: [['id', 'ASC']],
      where: { name: leagueName }
    });

    if (!league) {
      throw new Error(`League not found with name: ${leagueName}`);
    } else {
      logger.info(`League found with name: ${leagueName}`);
    }

    const leagueSeason = await LeagueSeason.findOne({
      where: { league_id: league.id, from_year: year, to_year: year }
    });

    if (!leagueSeason) {
      throw new Error(`No League Season found for ${leagueName} in ${year}`);
    } else {
      logger.info(`League Season found for ${leagueName} in ${year}`);
    }

    Team.associate(models);
    TeamSeason.associate(models);
    Player.associate(models);
    PlayerTeamSeason.associate(models);

    const response = await fetchWikiResponse(`${leagueSeason.wiki_link}_squads`);
    const $ = cheerio.load(response.data);
    const bulkPlayerTeamSeasons = [];

    const processPlayerRow = async (row, teamSeason) => {
      const playerCell = $(row).find('th[scope="row"] > a');
      if (playerCell.length === 0) return;

      const playerName = playerCell.text().trim();
      let modifiedName = playerName.replace(/[\u2020\u00A4\u2021]/g, '').replace(/U\d+/g, '').replace(/HG\d*\s*$/, '').replace('/', '').replace('[L]', '').replace('[R]', '').replace('[S]', '').replace('*', '').trim();
      const playerLink = playerCell.attr('href');
      if (!playerLink) return;

      const wiki = playerLink.toString().replace('/wiki/', '');
      const [player, created_player] = await findOrCreatePlayer(modifiedName, wiki);

      if (created_player) {
        logger.info(`Player: ${player.name} created`);
      }

      if (player) {
        const [pts, pts_created] = await PlayerTeamSeason.findOrCreate({
          where: {
            player_id: player.id, 
            team_season_id: teamSeason.id
          }
        })
      }
    };

    const processTeam = async (teamElem, leagueSeason) => {
      teamElem.find('mw-editsection').remove();
      const teamName = teamElem.text().replace('[edit]', '').trim();

      if (teamName === 'Age' || teamName === 'Caps') {
        logger.info(`Skipping ${teamName}`);
        return;
      }

      const table = teamElem.nextAll('table.wikitable').first();
      const team = await Team.findOne({ where: { name: teamName } });

      if (!team) {
        logger.error(`No team found with teamName: ${teamName}`);
        return;
      }

      const teamSeason = await TeamSeason.findOne({ where: { team_id: team.id, league_season_id: leagueSeason.id } });

      if (!teamSeason) {
        logger.error(`No team season found with teamName: ${teamName}`);
        return;
      }

      const rows = table.find('tbody > tr').get();
      for (const row of rows) {
        await processPlayerRow(row, teamSeason);
      }
    };

    const processGroups = async () => {
      const groupPromises = $('h2').get().map(async (h2) => {
        if ($(h2).text().includes('Group')) {
          const teamElems = $(h2).nextAll('h3').slice(0, 6).get();
          for (const teamElem of teamElems) {
            await processTeam($(teamElem), leagueSeason);
          }
        }
      });

      await Promise.all(groupPromises);
    };

    await processGroups();

    // if (bulkPlayerTeamSeasons.length > 0) {
    //   await PlayerTeamSeason.bulkCreate(bulkPlayerTeamSeasons);
    //   logger.info(`Player Team Seasons created successfully: ${bulkPlayerTeamSeasons.length}`);
    // } else {
    //   logger.info('No Player Team Seasons to create.');
    // }

    logger.info(`Finished processing ${leagueName} ${year}`);
  } catch (error) {
    logger.error(error);
  }
};


function askQuestion(query) {
  const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
  });

  return new Promise(resolve => rl.question(query, ans => {
      rl.close();
      resolve(ans);
  }))
}
  
async function processTeamData(){
  const teams = await Team.findAll({
    where: {
      full_name: null,
      wiki_link: {
        [Op.ne]: null
      },
      name: { 
        [Op.notRegexp]: 'U\\d',
      },
      [Op.and]: [
        { wiki_link: { [Op.notLike]: '%Youth%' } },
        { wiki_link: { [Op.notLike]: '%youth%' } },
        { wiki_link: { [Op.notLike]: '%Reserve%' } },
        { wiki_link: { [Op.notLike]: '%reserve%' } },
        { wiki_link: { [Op.notLike]: '%Academy%' } },
        { wiki_link: { [Op.notLike]: '%academy%' } },
      ],
    }
  });
  let length = teams.length;

  if (teams){
    const ans = await askQuestion(`Are you sure you want to scrape ${length} teams? `);
  }


  logger.info(`Found ${teams.length} incomplete teams in DB`);

  for (const teamIdx in teams){
    logger.info(`Processing team ${teamIdx} of ${length}`);
    let team = teams[teamIdx];
    let link = team.wiki_link;

    logger.info(`Processing team data for: ${team.name}`);
    const response = await fetchWikiResponse(link);
    if (response && response.status === 200) { // OK response
      let $ = cheerio.load(response.data);
      let infobox = $('table.infobox.vcard');
      if (infobox.length === 0) {
        infobox = $('table.infobox');
      }
      if (infobox.length === 0){
        // Still
        logger.error(`No data table found for ${team.name}`);
        continue;
      }

      const fullNameElement = infobox.find('th:contains("Full name")');
      let fullName = fullNameElement ? fullNameElement.next().text().trim() : null;
      if (!fullName){
        fullName = $('h1').first().text().trim();
      }

      if (fullName.length > 255){
        fullName = team.name;
      }

      // Need to fix this, goes through all rows
      const nicknamesList = [];
      $('tr').each((index, rowElement) => {
        const labelElement = $(rowElement).find('.infobox-label');
        const labelText = labelElement.text().trim().toLowerCase();
        
        if (labelText === 'nickname(s)') {
          const dataElement = $(rowElement).find('.infobox-data');
          const clonedElement = dataElement.clone();
          clonedElement.find('sup').remove();

          const listElements = clonedElement.find('li');

          if (listElements.length > 0) {
            listElements.each((_, li) => {
              nicknamesList.push($(li).text().trim());
            });
          } else if (clonedElement.html().includes('<br>')) {
            const splitNicknames = clonedElement.html().split('<br>');

            splitNicknames.forEach((nickname) => {
              nicknamesList.push(nickname.trim());
            });
          } else {
            nicknamesList.push(clonedElement.text().trim());
          }
        }
      });
      let nicknames = nicknamesList.join(',');
      while (nicknames.length > 512) {
        nicknamesList.pop();
        nicknames = nicknamesList.join(',');
      }
      
      const stadiumElement = infobox.find('th:contains("Home stadium"), th:contains("Stadium"), th:contains("Ground")');
      const stadium = stadiumElement.next().text().trim();;

      const capacityElement = infobox.find('th:contains("Capacity")');
      const capacityStr = capacityElement ? capacityElement.first().text().trim() : null;
      const capacity = parseInt(capacityStr.replace(/,/g, ''), 10);

      const imageLink = infobox.find('.infobox-image img').attr('src');
      const teamInfo = {
        full_name: fullName,
        nicknames: nicknames,
        stadium: stadium,
        capacity: isNaN(capacity) ? null : capacity,
        image: imageLink
      };

      Team.update(teamInfo, { where: { id: team.id } })
      .then((result) => {
        logger.info(`Team updated successfully: ${team.name}`);
      })
      .catch((error) => {
        logger.error(`Error updating team: ${team.name}\n${error}`);
      });

    } else {
      logger.info(`Response was not OK for: ${team.name}`);
    }
  };
}

function replaceNameCharacters(name) {
  // Called from processPlayers()
  return name
    .normalize('NFD') // Normalize the string using Unicode decomposition
    .replace(/[\u0300-\u036f]/g, '') // Remove combining diacritical marks
    .replace(/Ø/g, 'O') // Replace 'Ø' with 'O'
    .replace(/ø/g, 'o') // Replace 'ø' with 'o'
    .replace(/Å/g, 'A') // Replace 'Å' with 'A'
    .replace(/å/g, 'a') // Replace 'å' with 'a'
    .replace(/Ä/g, 'A') // Replace 'Ä' with 'A'
    .replace(/ä/g, 'a') // Replace 'ä' with 'a'
    .replace(/Ö/g, 'O') // Replace 'Ö' with 'O'
    .replace(/ö/g, 'o') // Replace 'ö' with 'o'
    .replace(/Ü/g, 'U') // Replace 'Ü' with 'U'
    .replace(/ü/g, 'u') // Replace 'ü' with 'u'
    .replace(/Ð/g, 'D') // Replace 'Ð' with 'D'
    .replace(/ð/g, 'd') // Replace 'ð' with 'd'
    .replace(/Þ/g, 'Th') // Replace 'Þ' with 'Th'
    .replace(/þ/g, 'th'); // Replace 'þ' with 'th'
}


async function processPlayers(){
  const players = await Player.findAll({
    where: {
      name_basic: null
      // name_basic: "Samuel Umtiti"
    }
  });
  let length = players.length;

  if (players){
    const ans = await askQuestion(`Are you sure you want to scrape ${length} players? `);
  }

  let failed = 0;
  for (const player in players) {
    try {
      await processPlayer(players[player]);
    } catch (error) {
      // one bad Wikipedia link must not stop the rest; the player stays unprocessed (name_basic null)
      failed++;
      logger.error(`Player failed, skipping: ${players[player].name} (${players[player].wiki_link}): ${error.message}`);
    }
    logger.info(`Processing player ${player} of ${length}`);
  }
  logger.info(`Players done: ${length - failed} processed, ${failed} failed`);

}

async function processEuro2024Players(){
  logger.info("ProcessEuro2024Players");
  Player.associate(models);
  PlayerTeamSeason.associate(models);
  TeamSeason.associate(models);
  LeagueSeason.associate(models);
  League.associate(models);

  const league = await League.findOne({ order: [['id', 'ASC']],
    where: { name: "UEFA European Championship" },
  });

  if (!league) {
    throw new Error(`League not found with name: ${leagueName}`);
    return;
  }
  else{
    logger.info(`League Found: ${league.name}`);
  }

  const leagueSeason = await LeagueSeason.findOne({
    where: { league_id: league.id, from_year: 2024, to_year: 2024 },
  });

  if (!leagueSeason) {
    throw new Error(`LeagueSeason not found for league_id: ${league.id} and ${2024}`);
  }
  else{
    logger.info(`League Season found: ${leagueSeason.from_year} to ${leagueSeason.to_year}`);
  }

  logger.info(`League Season id is ${leagueSeason.id}`);
  const leagueSeasonId = leagueSeason.id;

  const query = `
    SELECT players.*
    FROM players
    JOIN player_team_seasons ps ON players.id = ps.player_id
    JOIN team_seasons ts ON ps.team_season_id = ts.id
    JOIN league_seasons ls ON ts.league_season_id = ls.id
    JOIN leagues lg ON ls.league_id = lg.id
    WHERE ls.id = :leagueSeasonId;
  `;

  const [players, metadata] = await db.query(query, {
    replacements: { leagueSeasonId },
  });

  console.info(`Metadata: ${metadata}`);

  let length = players.length;

  if (players){
    if(ASK_Q){
      const ans = await askQuestion(`Are you sure you want to scrape ${length} players? `);
    } else {
      logger.info(`Scraping ${length} players`);
    }
  }

  for (const player in players) {
    await processPlayer(players[player]);
    logger.info(`Processing player ${player} of ${length}`);
  }

}

// refresh=true: re-scrape an already-processed player. Existing values are kept when the
// page yields nothing (and the image is never replaced, it may already be on Cloudinary).
// Scrape one player's page. A newly processed player (not a refresh) is then merged into an older row
// for the same person, if one exists (same name_basic + birth date), so renamed Wikipedia pages
// ("Joe_Gomez" vs "Joe_Gomez_(footballer)") do not leave two rows behind.
async function processPlayer(player, opts = {}) {
  const result = await processPlayerPage(player, opts);
  if (!opts.refresh) await mergeIfDuplicate(player.id);
  return result;
}

// prune: null | 'report' | 'apply'. After the careers are read from the page, careers stored for this player
// that are NOT on the page any more (a wrong club from older data, a spell Wikipedia has since corrected) are
// listed ('report') or deleted ('apply'). Skipped for a player when any career row could not be read, or when it
// would remove more than half of their careers (a sign the page layout changed, not that the data is wrong).
async function processPlayerPage(player, { refresh = false, prune = null } = {}){
  if (player){
    logger.info(`Found ${player.name}`);
  } else {
    return;
  }

  if (player.name_basic != null){
    logger.info(`Name to name_basic already processed`);
  }

  if (!player.wiki_link){
    logger.info(`No wiki_link for: ${player.name}`);
    return;
  }

  logger.info(`Link: ${player.wiki_link}`);

  const response = await fetchWikiResponse(player.wiki_link);

  if (response && response.status === 200){
    let $ = cheerio.load(response.data);
    if (!isPlayerPage($)) {
      const moved = await findMovedPage($, player);
      if (moved) {
        logger.info(`Page of ${player.name} moved: ${player.wiki_link} -> ${moved.link}`);
        await Player.update({ wiki_link: moved.link }, { where: { id: player.id } });
        $ = moved.$;
      }
    }
    // Wikipedia gives the player infobox class "infobox vcard", or "infobox infobox-table vcard" on newer pages
    const vcardBox = $('table.infobox.vcard').first();
    const infobox = vcardBox.length ? vcardBox : $('table.infobox').first();

    if (!infobox.length){
      logger.error(`Not synced, no player page at ${player.wiki_link}: ${player.name} (${player.id})`);
      return { notSynced: true };
    }

    const positionCell = infobox.find('.infobox-label')
      .filter((_, el) => /^position/i.test($(el).text().trim()))
      .first()
      .next('.infobox-data')
      .clone();
    positionCell.find('sup, .reference, .mw-ref, style').remove();   // footnote markers
    let positions = positionCell.find('a').map((_, el) => $(el).text().trim()).get().filter(Boolean);
    if (!positions.length) {
      positions = positionCell.text().split(/[,/]|\band\b/i).map(t => t.trim()).filter(Boolean);
    }
    positions = [...new Set(positions)];
    logger.info(`Positions found for ${player.name} --- ${positions}`);

    // const height = infobox.find('.infobox-data:contains("ft")').text().trim();
    const nameBasic = replaceNameCharacters(player.name);
    const imageElement = $('.infobox-image img');
    const imageSource = imageElement.attr('src');

    const dateOfBirthElem = $('span.bday');
    let dateOfBirth = null;
    if (dateOfBirthElem.length == 0){
      logger.info(`Player ${nameBasic} does not have a bday elem`);;
    } else {
      const dateOfBirthText = dateOfBirthElem.text();
      logger.info(`DOB Text: ${dateOfBirthText}`);
      dateOfBirth = moment.utc(dateOfBirthText, 'YYYY-MM-DD').toISOString().split('T')[0];
      logger.info(`BDay for ${player.name} - ${dateOfBirth}`);
    }


    const fullNameElement = $('th:contains("Full name")').siblings('td');
    const heightElement = $('th:contains("Height")').siblings('td');
    const birthPlaceElement = $('th:contains("Place of birth")').siblings('td');

    // Remove any <sup> elements
    fullNameElement.find('sup').remove();
    heightElement.find('sup').remove();
    birthPlaceElement.find('sup').remove();

    // Get the text content
    const fullName = fullNameElement.text().trim();
    const birthPlace = birthPlaceElement.text().trim();

    // Get the height value
    const heightText = heightElement.text().trim();

    // Extract height in feet and inches
    const feetInchesRegex = /(\d+)\s*ft\s*(\d*)\s*in/;
    const metersRegex = /([\d.]+)\s*m/;

    
    let heightInMeters = null;
    if (feetInchesRegex.test(heightText)) {
      const [, feet, inches] = heightText.match(feetInchesRegex);
      const totalInches = parseInt(feet) * 12 + parseInt(inches);
      heightInMeters = totalInches * 0.0254;
    } else if (metersRegex.test(heightText)) {
      const [, meters] = heightText.match(metersRegex);
      heightInMeters = parseFloat(meters);
    }

    heightInMeters = heightInMeters !== null ? parseFloat(heightInMeters.toFixed(2)) : null;

    const playerInfo = {
      name_basic: nameBasic,
      full_name: fullName,
      positions: positions,
      image: fitImageLink(imageSource),
      birth_date: dateOfBirth,
      height: heightInMeters,
      birth_place: birthPlace,
    }

    if (refresh) {
      if (player.image) delete playerInfo.image; // keep existing (Cloudinary) image, but fill a missing one
      delete playerInfo.name_basic;
      for (const key of Object.keys(playerInfo)) {
        const v = playerInfo[key];
        const empty = v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
        if (empty) delete playerInfo[key];
      }
    }

    try {
      await Player.update(playerInfo, {
        where: {
          id: player.id
        }
      });
      logger.info(`Player updated: ${player.name}`);
    } catch (error) {
      logger.error(`Player not updated: ${player.name}\n${error}`);
    }

    const page = readCareerSpells($);
    const { careersFound, unreadRows } = page;
    logger.info(`Careers on the page for ${player.name}: ${page.spells.length} read, ${unreadRows} unreadable`);

    const spells = [];
    for (const spell of page.spells) {
      const team = await findOrCreateCareerTeam(spell.teamName, spell.teamUrl);
      const { teamName, teamUrl, ...values } = spell;
      spells.push({ ...values, team_id: team.id, team: team.name });
      logger.info(`  ${team.name} ${spell.from_year}-${spell.to_year ?? ''} ${spell.type}${spell.loan ? ' (loan)' : ''}: ${spell.apps} apps, ${spell.goals} goals`);
    }
    const seenCareers = new Set(spells.map(spellKey));

    await db.transaction(async (transaction) => {
      const stored = await db.query(
        'SELECT c.*, t.name AS team FROM careers c JOIN teams t ON t.id = c.team_id WHERE c.player_id = :id ORDER BY c.id',
        { replacements: { id: player.id }, transaction, type: QueryTypes.SELECT });
      const { updates, creates } = planCareerSync(stored, spells, { unreadRows });
      for (const { id, values } of updates) {
        await Career.update(values, { where: { id }, transaction });
      }
      for (const values of creates) {
        await Career.create({ ...values, player_id: player.id }, { transaction });
      }
      logger.info(`Careers saved for ${player.name}: ${updates.length} updated, ${creates.length} created`);
    });

    // Careers stored for this player that the page no longer lists
    if (prune && careersFound && seenCareers.size > 0) {
      const stored = await Career.findAll({ where: { player_id: player.id } });
      const stale = stored.filter(c => !seenCareers.has(spellKey(c)));
      if (stale.length) {
        const teamRows = await Team.findAll({ where: { id: stale.map(c => c.team_id) }, attributes: ['id', 'name'], raw: true });
        const teamName = new Map(teamRows.map(t => [t.id, t.name]));
        const describe = c => `${c.id} ${teamName.get(c.team_id) || c.team_id} ${c.from_year}-${c.to_year ?? ''} ${c.type}${c.loan ? ' (loan)' : ''}`;
        if (unreadRows > 0) {
          logger.info(`Prune skipped for ${player.name}: ${unreadRows} career row(s) could not be read`);
        } else if (stale.length > Math.ceil(stored.length / 2)) {
          logger.info(`Prune skipped for ${player.name}: would remove ${stale.length} of ${stored.length} careers`);
        } else {
          logger.info(`Stale careers for ${player.name} (${player.id}): ${stale.map(describe).join('; ')}`);
          if (prune === 'apply') {
            await Career.destroy({ where: { id: stale.map(c => c.id) } });
            logger.info(`Removed ${stale.length} stale career(s) for ${player.name}`);
          }
          return { stale: stale.length };
        }
      }
    }
    return { stale: 0 };
  } else {
    throw new Error(`Response didn't make it`);
  }


}

// Wikipedia renames "Curtis_Jones_(footballer)" to "Curtis_Jones_(footballer,_born_2001)" when another one appears,
// and the old link then opens a list of both. Returns the listed page with this player's exact birth date, or null.
const MOST_PAGES_TRIED = 8;
async function findMovedPage($, player) {
  if (!player.birth_date) return null;
  const born = new Date(player.birth_date).toISOString().slice(0, 10);
  for (const link of footballersListed($, born.slice(0, 4)).slice(0, MOST_PAGES_TRIED)) {
    const html = await fetchWikiPage(link);
    const page = html && cheerio.load(html);
    if (page && isPlayerPage(page) && birthDate(page) === born) return { link: normalizeWikiLink(link), $: page };
  }
  return null;
}

// Point a player stored with the wrong page ("Icardi") at the right one. When that page already belongs to another
// player the two are the same person, and this row is merged into that one. Dry run unless apply = true.
async function relinkPlayer({ id, link, apply = false }) {
  const player = await Player.findByPk(id);
  if (!player) throw new Error(`No player with id ${id}`);
  const target = normalizeWikiLink(link);
  const others = await Player.findAll({ attributes: ['id', 'name', 'wiki_link'], where: { id: { [Op.ne]: id } }, order: [['id', 'ASC']], raw: true });
  const keeper = others.find((p) => normalizeWikiLink(p.wiki_link) === target);
  logger.info(`${player.id} ${player.name} (${player.wiki_link}) -> ${target}: ${keeper ? `merge into ${keeper.id} ${keeper.name}` : 'change the link and read the page'}`);
  if (!apply) { logger.info('Dry run only. Re-run with --apply.'); return { applied: false }; }

  if (keeper) {
    const counters = newCounters();
    await db.transaction((t) => absorbPlayer(keeper.id, player.id, t, counters));
    logger.info(`Merged: ${JSON.stringify(counters)}`);
    return { applied: true, mergedInto: keeper.id };
  }
  const html = await fetchWikiPage(target);
  if (!html || !isPlayerPage(cheerio.load(html))) throw new Error(`${target} is not a player's page`);
  await player.update({ wiki_link: target });
  await processPlayer(player);
  return { applied: true };
}

// Players stored more than once under different names but with the same Wikipedia page ("Alisson" / "Alisson Becker").
// Writes a plan to `planFile`: `merge` (every squad of every row fits the page) and `held` (some squad does not, so a
// row may be, or be mixed up with, somebody else). With apply = true exactly the `merge` part of that reviewed plan is
// carried out, in one transaction, unless one of its rows changed since.
async function mergeSamePagePlayers({ planFile, apply = false }) {
  const [{ name: database }] = await db.query('SELECT current_database() AS name', { type: QueryTypes.SELECT });
  logger.info(`Database: ${database}`);
  if (apply) return applySamePagePlan(JSON.parse(fs.readFileSync(planFile, 'utf8')).merge);

  const plan = { database, merge: [], held: [] };
  const groups = groupBy(await playerSnapshots(), (p) => normalizeWikiLink(p.wiki_link));
  const cache = {};
  await getTeamIndex();
  const readGroup = async (rows) => {
    const page = await careerPage(encodeURI(normalizeWikiLink(rows[0].wiki_link)), cache);
    const entry = { page: rows[0].wiki_link, name: bestName(page && page.title, rows.map((r) => r.name)), keep: rows[0], merge: rows.slice(1) };
    const misfits = page ? rows.flatMap((r) => squadsNotOnPage(page.spells, r.squads).map((q) => `${r.id} ${r.name}: ${q.team} ${q.year}`)) : ['page could not be read'];
    if (new Set(rows.map((r) => r.birth_date)).size > 1) misfits.push('birth dates differ');
    if (misfits.length) plan.held.push({ ...entry, misfits });
    else plan.merge.push(entry);
  };
  await Promise.all(Array.from({ length: PAGES_AT_ONCE }, async () => {
    for (let rows = groups.shift(); rows; rows = groups.shift()) await readGroup(rows);
  }));
  for (const list of [plan.merge, plan.held]) list.sort((x, y) => x.keep.id - y.keep.id);
  fs.writeFileSync(planFile, JSON.stringify(plan, null, 1));
  logger.info(`Same page: ${plan.merge.length} players to merge (${plan.merge.reduce((n, e) => n + e.merge.length, 0)} extra rows), ${plan.held.length} held back. Plan written to ${planFile}. Nothing was changed.`);
  return plan;
}

// Players with a page, and the squads they are in; only `ids` when given
async function playerSnapshots(ids = null, transaction = null) {
  return db.query(`SELECT p.id, p.name, p.wiki_link, p.birth_date::date::text AS birth_date,
      COALESCE((SELECT json_agg(json_build_object('team_id', t.id, 'team', t.name, 'year', ls.from_year) ORDER BY s.id)
        FROM player_team_seasons s JOIN team_seasons ts ON ts.id = s.team_season_id JOIN teams t ON t.id = ts.team_id
        JOIN league_seasons ls ON ls.id = ts.league_season_id WHERE s.player_id = p.id), '[]') AS squads
    FROM players p WHERE ${ids ? 'p.id IN (:ids)' : 'p.wiki_link IS NOT NULL'} ORDER BY p.id`,
  { replacements: { ids }, transaction, type: QueryTypes.SELECT });
}

async function applySamePagePlan(entries) {
  const counters = newCounters();
  await db.transaction(async (transaction) => {
    const seen = entries.flatMap((e) => [e.keep, ...e.merge]);
    const now = new Map((await playerSnapshots(seen.map((r) => r.id), transaction)).map((r) => [r.id, JSON.stringify(r)]));
    const changed = seen.filter((r) => now.get(r.id) !== JSON.stringify(r));
    if (changed.length) throw new Error(`${changed.length} players changed since the plan (e.g. ${changed[0].id} ${changed[0].name}); make a new plan`);

    for (const { keep, merge, name } of entries) {
      for (const extra of merge) {
        // what only the extra row knows is kept
        await db.query(`UPDATE players k SET image = COALESCE(k.image, d.image), full_name = COALESCE(NULLIF(k.full_name, ''), d.full_name),
            height = COALESCE(k.height, d.height), birth_place = COALESCE(NULLIF(k.birth_place, ''), d.birth_place),
            positions = COALESCE(NULLIF(k.positions, '{}'), d.positions)
          FROM players d WHERE k.id = :keep AND d.id = :extra`, { replacements: { keep: keep.id, extra: extra.id }, transaction });
        await absorbPlayer(keep.id, extra.id, transaction, counters);
      }
      await Player.update({ name, name_basic: replaceNameCharacters(name) }, { where: { id: keep.id }, transaction });
    }
  });
  logger.info(`Merged ${entries.length} players: ${JSON.stringify(counters)}`);
  return counters;
}

async function correctPlayerNameWikiDuplicates(){
  try {
    const duplicateNames = await Player.findAll({
      attributes: ['name_basic'],
      group: 'name_basic',
      having: Sequelize.literal('COUNT(*) > 1'),
      raw: true,
    });

    // Extract the name_basic values from the result
    const duplicateNameValues = duplicateNames.map((item) => item.name_basic);
    // const duplicateNameIds = duplicateNames.map((item) => item.id);
    // logger.info(`duplicateNameIds: ${duplicateNameIds}`);

    // Fetch all players with the name_basic values that appear more than once
    const players = await Player.findAll({
      where: {
        name_basic: {
          [Op.in]: duplicateNameValues,
        },
      },
      attributes: ['id', 'name', 'name_basic', 'birth_date', 'wiki_link']
    });

    const ids = players.map((item) => item.id);
    logger.info(`PlayerIDS: ${ids}`);

    const length = players.length;

    logger.info(`Correcting possible duplicate links for ${length} players`);
    const ans = await askQuestion(`Are you sure you want to correct ${length} players? `);

    for (const playerIdx in players){
      let player = players[playerIdx];
      logger.info(`Checking for redirect for ${player.name}`);
      
      if (!player){
        logger.info(`Player already deleted`);
        continue;
      }

      // <span class="mw-redirectedfrom">(Redirected from 
      //   <a href="/w/index.php?title=Matt_Doherty_(footballer_born_1992)&amp;redirect=no" class="mw-redirect" 
      //   title="Matt Doherty (footballer born 1992)">
      //     Matt Doherty (footballer born 1992)
      //   </a>)
      // </span>

      if (!player.wiki_link){
        logger.info(`No Wiki Link for: ${player.name}`);
        continue;
      }

      const response = await fetchWikiResponse(player.wiki_link);

      if (response.status === 200){
        const $ = cheerio.load(response.data);
        const redirectElem = $('span.mw-redirectedfrom');
        if (redirectElem.length){
          // Has a redirect, remove the other player
          logger.info(`Found redirect element`);

          logger.info(`RD Name: ${player.name}`);
          logger.info(`RD DOB: ${player.birth_date}`);

          const redirectedPlayer = await Player.findOne({
            where: {
              name: player.name,
              name_basic: player.name_basic,
              birth_date: player.birth_date,
              id: {
                [Op.ne]: player.id
              }
            }
          });

          if (redirectedPlayer){
            logger.info(`There is a redirected player`);
            await PlayerTeamSeason.update({player_id: redirectedPlayer.id}, {
              where: {
                player_id: player.id
              }
            }).then((result) => {
              logger.info(`Updated PlayerTeamSeasons for ${player.name}`);
            }).catch((error) => {
              logger.info(`Error changing PlayerTeamSeasons for ${player.name}\n${error}`);
            });

            await Career.destroy({
              where: {
                player_id: player.id
              }
            });

            await player.destroy();

          } else {
            logger.info(`There is no redirected player, skipping`);
            continue;
          }
        } else {
          continue;
        }
      }
    }

  } catch (error) {
    logger.error(error);
  }
}

async function syncAltTeamImageToParentImage(){
  const teams = await Team.findAll({
    where: {
      [Op.or]: [
        { name: { [Op.regexp]: 'U[0-9]+$' } },
        { name: { [Op.regexp]: 'B$' } },
        { name: { [Op.regexp]: 'C$' } },
      ],
    },
  });

  if (teams){
    let length = teams.length;
    const ans = await askQuestion(`Do you want to correct ${length} team images?`);

    for (const teamIdx in teams){
      let team = teams[teamIdx];
      const newName = team.name.replace(/(U[0-9]+|B)$/, '').trim();

      const parentTeam = await Team.findOne({
        where: {
          name: newName
        }
      });

      if (parentTeam){
        logger.info(`Parent team found: ${parentTeam.name} for ${team.name}`);
        Team.update({image: parentTeam.image}, {
          where: {
            id: team.id
          }
        }).then((result) => {
          logger.info(`Updated team image for ${team.name}`);
        }).catch((error) => {
          logger.error(`Error updating team image for ${team.name}:\n${error}`);
        })
      } else {
        logger.info(`No parent team found for ${newName}, skipping`);
        continue;
      }
    }
  }
  
}

async function setNullTeamImages(){
  const teams = await Team.findAll({
    where: {
      image: null,
      wiki_link: {
        [Op.ne]: null
      }
    }
  });
  let length = teams.length;

  if (teams){
    const ans = await askQuestion(`Are you sure you want to scrape ${length} teams? `);
  }


  logger.info(`Found ${teams.length} incomplete teams in DB`);

  for (const teamIdx in teams){
    logger.info(`Processing team ${teamIdx} of ${length}`);
    let team = teams[teamIdx];
    let link = team.wiki_link;

    logger.info(`Processing team data for: ${team.name}`);
    const response = await fetchWikiResponse(link);
    if (response && response.status === 200) { // OK response
      let $ = cheerio.load(response.data);
      let infobox = $('table.infobox.vcard');
      if (infobox.length === 0) {
        infobox = $('table.infobox');
      }
      if (infobox.length === 0){
        // Still
        logger.error(`No data table found for ${team.name}`);
        continue;
      }

      const imageLink = infobox.find('.infobox-image img').attr('src');
      logger.info(`imageLink found for ${team.name}: ${imageLink}`);
      const teamInfo = {
        image: imageLink
      };

      Team.update(teamInfo, { where: { id: team.id } })
      .then((result) => {
        logger.info(`Team updated successfully: ${team.name}`);
      })
      .catch((error) => {
        logger.error(`Error updating team: ${team.name}\n${error}`);
      });

    } else {
      logger.info(`Response was not OK for: ${team.name}`);
    }
  };
}

async function deleteDuplicatePlayers(){
  // Deletes these players

  // const ids = [1762, 1728, 1704, 1690, 1748, 1776, 1807, 1737, 1792, 1820];
  // const ids = [1151, 1254, 1342];
  // const ids = [2207, 1822, 1692];
  // const ids = [417];
  // const ids = [1297, 795, 1442, 1544];
  // const ids = [27,37,42,78,181,1296,79,355,390,526,544,610,732,30,32,38,1854,1060,41,1273,1160,1395,842,182,1274,227,230,251,2136,944,946,1059,1608,356,391,470,524,533,611,627,1658,2009,843,718,2008,734];
  // const ids = [129,1381,442,1388,2,1392,194,1771,1281,339,1566,464,1488,1080];
  // const ids = [64,2136,1234,2978,2932,3018];
  // const ids = [2190,1707,2757,3203,2978,2014,3729,3597,3601,3485];
  const ids = [];

  logger.info(`Deleting players with these ids: ${ids}`);

  const players = await Player.findAll({
    where: {
      id: {
        [Op.in]: ids
      }
    }
    // where: {
    //   name_basic: {
    //     [Op.like]: '%Fabian Sc%'
    //   }
    // }
  });

  if (players){
    for (const player of players){
      const newName = player.name;
      logger.info(`newName is: ${newName}`);
      const realPlayer = await Player.findOne({
        where: {
          name_basic: player.name_basic,
          // name: player.name,
          // name: newName,
          id: {
            [Op.ne]: player.id
          }
        }
      });

      if (!realPlayer){
        logger.error(`No realPlayer for ${player.name}`);
        // let updateData = {
        //   name: newName,
        // }
        // if(player.name_basic != null){
        //   updateData.push({ name_basic: player.name_basic })
        // }
        // Player.update(updateData, {
        //   where: {
        //     id: player.id
        //   }
        // }).then((result) => {
        //   logger.info(`Name updated for ${player.name}`);
        // }).catch((error) => {
        //   logger.error(`Error for ${player.name}:\n${error}`)
        // });
        continue;
      }

      await PlayerTeamSeason.update({player_id: realPlayer.id}, {
        where: {
          player_id: player.id
        }
      }).then((result) => {
        logger.info(`Updated PlayerTeamSeasons for ${player.name}`);
      }).catch((error) => {
        logger.info(`Error changing PlayerTeamSeasons for ${player.name}\n${error}`);
      });

      await Career.destroy({
        where: {
          player_id: player.id
        }
      });

      await player.destroy();
    }
  }
}

// Re-scrape existing players (careers, apps, goals, bio), least recently updated first.
// Safe to re-run: careers are findOrCreate + update, and existing values/images are preserved.
async function refreshPlayers({ limit = 50, name = null, missingPositions = false, prune = null, ids = null } = {}) {
  const where = { name_basic: { [Op.ne]: null }, wiki_link: { [Op.ne]: null } };
  if (ids) {   // exactly these players, also ones never processed so far
    where.id = { [Op.in]: ids };
    delete where.name_basic;
    limit = ids.length;
  }
  if (missingPositions) {
    where[Op.and] = [Sequelize.literal("(positions IS NULL OR positions = '{}')")];
  }
  if (name) {
    where.name = { [Op.iLike]: `%${name}%` };
  }

  const players = await Player.findAll({ where, order: [['updatedAt', 'ASC']], limit });
  logger.info(`Refreshing ${players.length} players`);

  let ok = 0;
  let failed = 0;
  let staleTotal = 0;
  let stalePlayers = 0;
  const notSynced = [];
  for (let i = 0; i < players.length; i++) {
    try {
      const result = await processPlayer(players[i], { refresh: players[i].name_basic !== null, prune });
      if (result && result.notSynced) notSynced.push(`${players[i].id} ${players[i].name}`);
      if (result && result.stale) { staleTotal += result.stale; stalePlayers++; }
      ok++;
    } catch (error) {
      failed++;
      logger.error(`Refresh failed for ${players[i].name}: ${error.message}`);
    }
    logger.info(`Refreshed ${i + 1} of ${players.length} (${failed} failed)`);
  }
  logger.info(`Refresh done: ${ok - notSynced.length} processed, ${failed} failed, ${notSynced.length} without a player page${notSynced.length ? `: ${notSynced.join(', ')}` : ''}`);
  if (prune) logger.info(`Stale careers ${prune === 'apply' ? 'removed' : 'found (not removed, re-run with --apply)'}: ${staleTotal} across ${stalePlayers} players`);
}

async function addBaseWikiPlayer(link){
  const name = link.replace('_', ' ');
  const [player, created_player] = await findOrCreatePlayer(name, link);

  if (created_player){
      logger.info(`Player: ${player.name} created`)
  }
}

// Move everything from one player row onto another, then delete the extra row.
// Careers and squad links the keeper already has are dropped (they are the same data); the rest are moved.
async function absorbPlayer(keeperId, dupeId, t, c) {
  const keeperCareers = await Career.findAll({ where: { player_id: keeperId }, raw: true, transaction: t });
  const dupeCareers = await Career.findAll({ where: { player_id: dupeId }, transaction: t });
  for (const car of dupeCareers) {
    const has = keeperCareers.some(k => k.team_id === car.team_id && k.from_year === car.from_year &&
      k.to_year === car.to_year && k.type === car.type && !!k.loan === !!car.loan);
    if (has) { await car.destroy({ transaction: t }); c.droppedCareers++; }
    else { await car.update({ player_id: keeperId }, { transaction: t }); keeperCareers.push(car.get({ plain: true })); c.movedCareers++; }
  }

  const keeperLinks = new Set((await PlayerTeamSeason.findAll({ where: { player_id: keeperId }, raw: true, transaction: t })).map(l => l.team_season_id));
  const dupeLinks = await PlayerTeamSeason.findAll({ where: { player_id: dupeId }, transaction: t });
  for (const l of dupeLinks) {
    if (keeperLinks.has(l.team_season_id)) { await l.destroy({ transaction: t }); c.droppedLinks++; }
    else { await l.update({ player_id: keeperId }, { transaction: t }); keeperLinks.add(l.team_season_id); c.movedLinks++; }
  }

  await Player.destroy({ where: { id: dupeId }, transaction: t });
  c.deleted++;
}

const newCounters = () => ({ movedCareers: 0, droppedCareers: 0, movedLinks: 0, droppedLinks: 0, deleted: 0 });

// After scraping a new player: merge into an older row for the same person (same name_basic + birth date).
async function mergeIfDuplicate(playerId) {
  try {
    const p = await Player.findByPk(playerId, { raw: true });
    if (!p || !p.name_basic || !p.birth_date) return;
    const keeper = await Player.findOne({
      where: { name_basic: p.name_basic, birth_date: p.birth_date, id: { [Op.lt]: p.id } },
      order: [['id', 'ASC']],
      raw: true,
    });
    if (!keeper) return;
    await db.transaction(t => absorbPlayer(keeper.id, p.id, t, newCounters()));
    logger.info(`Merged duplicate ${p.name} (${p.wiki_link}, id ${p.id}) into existing player ${keeper.id} (${keeper.wiki_link})`);
  } catch (error) {
    logger.error(`Duplicate check failed for player ${playerId}: ${error.message}`);
  }
}

// Players saved with footnote markers in their name ("Steed Malbranque[notes 2]"): merge them into the clean row
// for the same Wikipedia page, or just strip the marker when there is no clean row. Dry run unless apply = true.
async function cleanFootnoteNames({ apply = false } = {}) {
  const rows = await Player.findAll({ attributes: ['id', 'name', 'name_basic', 'wiki_link'], order: [['id', 'ASC']], raw: true });
  const strip = (v) => (v == null ? v : v.replace(FOOTNOTE_RE, '').trim());

  const byLink = new Map();
  for (const r of rows) {
    if (!r.wiki_link) continue;
    const k = normalizeWikiLink(r.wiki_link);
    if (!byLink.has(k)) byLink.set(k, []);
    byLink.get(k).push(r);
  }

  const plan = [];   // { keeper, absorb: [rows], rename: bool }
  for (const members of byLink.values()) {
    const junk = members.filter(m => HAS_FOOTNOTE.test(m.name) || HAS_FOOTNOTE.test(m.name_basic || ''));
    if (!junk.length) continue;
    const cleanName = strip(junk[0].name);
    const sameName = members.filter(m => strip(m.name) === cleanName);   // same person once markers are ignored
    const clean = sameName.filter(m => !junk.includes(m));
    const keeper = clean.length ? clean[0] : sameName[0];
    plan.push({ keeper, rename: junk.includes(keeper), absorb: sameName.filter(m => m.id !== keeper.id) });
  }

  const absorbCount = plan.reduce((n, p) => n + p.absorb.length, 0);
  const renameCount = plan.filter(p => p.rename).length;
  logger.info(`Footnote names: ${plan.length} players affected; ${absorbCount} rows to merge into a clean row, ${renameCount} rows to just rename.`);
  for (const p of plan.slice(0, 10)) {
    logger.info(`  e.g. keep ${p.keeper.id} "${p.keeper.name}"${p.rename ? ' (rename)' : ''}; merge ${p.absorb.map(a => `${a.id} "${a.name}"`).join(', ') || 'nothing'}`);
  }
  if (!apply) { logger.info('Dry run only. Re-run with --apply.'); return { affected: plan.length, applied: false }; }

  const counters = newCounters();
  for (const p of plan) {
    await db.transaction(async (t) => {
      for (const a of p.absorb) await absorbPlayer(p.keeper.id, a.id, t, counters);
      if (p.rename) {
        await Player.update({ name: strip(p.keeper.name), name_basic: strip(p.keeper.name_basic) }, { where: { id: p.keeper.id }, transaction: t });
      }
    });
  }
  logger.info(`Footnote names cleaned: ${counters.deleted} rows merged away, ${plan.filter(p => p.rename).length} renamed; careers moved ${counters.movedCareers}, dropped ${counters.droppedCareers}; squad links moved ${counters.movedLinks}, dropped ${counters.droppedLinks}.`);
  return { affected: plan.length, applied: true };
}

// Merge duplicate teams (the same club stored under differently spelled links). Dry run unless apply = true.
// Keeper = the row with the most team seasons, then one with a logo, then the lowest id. Everything on the extra row
// (careers, team seasons and their squads) is moved to the keeper; careers that become exact copies are removed.
async function mergeDuplicateTeams({ apply = false, keep = null, merge = [] } = {}) {
  // Explicit pair: --keep <id> --merge <id> [<id> ...] for the same club stored under two different pages
  if (keep && merge.length) {
    const found = await db.query('SELECT id, name, wiki_link FROM teams WHERE id IN (:ids)',
      { replacements: { ids: [keep, ...merge] }, type: QueryTypes.SELECT });
    if (found.length !== 1 + merge.length) throw new Error(`Some of the team ids ${[keep, ...merge].join(', ')} do not exist`);
    logger.info(`Explicit merge: keep ${found.find(t => t.id === keep).name} (${keep}); merge ${found.filter(t => t.id !== keep).map(t => `${t.id} ${t.name} (${t.wiki_link})`).join(', ')}`);
    if (!apply) { logger.info('Dry run only. Re-run with --apply.'); return { applied: false }; }
    return applyTeamClusters([{ keeper: { id: keep }, dupes: merge.map(id => ({ id })) }]);
  }

  const teams = await db.query(
    `SELECT t.id, t.name, t.wiki_link, t.image, (SELECT COUNT(*) FROM team_seasons ts WHERE ts.team_id = t.id)::int AS seasons
       FROM teams t ORDER BY t.id`, { type: QueryTypes.SELECT });

  const groups = new Map();
  for (const t of teams) {
    const k = normalizeTeamLink(t.wiki_link);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  const clusters = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const ranked = [...members].sort((a, b) => (b.seasons - a.seasons) || ((b.image ? 1 : 0) - (a.image ? 1 : 0)) || (a.id - b.id));
    clusters.push({ keeper: ranked[0], dupes: ranked.slice(1) });
  }

  // Same name, different page: only reported (could be two different clubs)
  const byName = new Map();
  for (const t of teams) { const k = t.name.toLowerCase(); if (!byName.has(k)) byName.set(k, []); byName.get(k).push(t); }
  const inCluster = new Set(clusters.flatMap(c => [c.keeper.id, ...c.dupes.map(d => d.id)]));
  const sameNameOnly = [...byName.values()].filter(m => m.length > 1 && new Set(m.map(x => normalizeTeamLink(x.wiki_link))).size > 1 && m.some(x => !inCluster.has(x.id)));

  const dupeCount = clusters.reduce((n, c) => n + c.dupes.length, 0);
  logger.info(`Duplicate teams: ${clusters.length} clubs stored more than once, ${dupeCount} extra rows to merge. Same name but a different page (left alone): ${sameNameOnly.length} names.`);
  for (const c of clusters.slice(0, 10)) {
    logger.info(`  e.g. keep ${c.keeper.id} ${c.keeper.name} (${c.keeper.wiki_link}, ${c.keeper.seasons} seasons); merge ${c.dupes.map(d => `${d.id} ${d.name} (${d.wiki_link}, ${d.seasons} seasons)`).join(', ')}`);
  }
  for (const m of sameNameOnly.slice(0, 15)) {
    logger.info(`  same name, different page: ${m.map(x => `${x.id} ${x.name} (${x.wiki_link})`).join(' | ')}`);
  }
  if (!apply) { logger.info('Dry run only. Re-run with --apply.'); return { clusters: clusters.length, dupes: dupeCount, applied: false }; }
  return applyTeamClusters(clusters, dupeCount);
}

async function applyTeamClusters(clusters, dupeCount = null) {
  if (dupeCount === null) dupeCount = clusters.reduce((n, c) => n + c.dupes.length, 0);
  let careersMoved = 0, careersRemoved = 0, seasonsMoved = 0, seasonsMerged = 0, deleted = 0;
  for (const { keeper, dupes } of clusters) {
    await db.transaction(async (t) => {
      const q = (sql, replacements) => db.query(sql, { replacements, transaction: t, type: QueryTypes.RAW });
      for (const dupe of dupes) {
        const [, moved] = await q('UPDATE careers SET team_id = :k WHERE team_id = :d', { k: keeper.id, d: dupe.id });
        careersMoved += moved.rowCount || 0;

        const dupeSeasons = await db.query('SELECT id, league_season_id FROM team_seasons WHERE team_id = :d',
          { replacements: { d: dupe.id }, transaction: t, type: QueryTypes.SELECT });
        for (const ds of dupeSeasons) {
          const [ks] = await db.query('SELECT id FROM team_seasons WHERE team_id = :k AND league_season_id = :ls ORDER BY id LIMIT 1',
            { replacements: { k: keeper.id, ls: ds.league_season_id }, transaction: t, type: QueryTypes.SELECT });
          if (ks) {
            // the keeper already has this season: move squad links across, drop ones it already has
            await q(`UPDATE player_team_seasons SET team_season_id = :ks WHERE team_season_id = :ds
                      AND player_id NOT IN (SELECT player_id FROM player_team_seasons WHERE team_season_id = :ks)`, { ks: ks.id, ds: ds.id });
            await q('DELETE FROM player_team_seasons WHERE team_season_id = :ds', { ds: ds.id });
            await q('DELETE FROM team_seasons WHERE id = :ds', { ds: ds.id });
            seasonsMerged++;
          } else {
            await q('UPDATE team_seasons SET team_id = :k WHERE id = :ds', { k: keeper.id, ds: ds.id });
            seasonsMoved++;
          }
        }

        // fill gaps on the keeper from the extra row
        await q(`UPDATE teams k SET image = COALESCE(k.image, d.image), full_name = COALESCE(k.full_name, d.full_name),
                   nicknames = COALESCE(k.nicknames, d.nicknames), founded = COALESCE(k.founded, d.founded),
                   stadium = COALESCE(k.stadium, d.stadium), capacity = COALESCE(k.capacity, d.capacity),
                   head_coach = COALESCE(k.head_coach, d.head_coach)
                 FROM teams d WHERE k.id = :k AND d.id = :d`, { k: keeper.id, d: dupe.id });
        await q('DELETE FROM teams WHERE id = :d', { d: dupe.id });
        deleted++;
      }
      // a player now has the same spell at the keeper twice: keep the row with the most apps and goals (the newer figures)
      const [, removed] = await q(`DELETE FROM careers c USING careers d
                 WHERE c.team_id = :k AND d.team_id = :k AND c.player_id = d.player_id AND c.from_year = d.from_year
                   AND c.to_year IS NOT DISTINCT FROM d.to_year AND c.type = d.type
                   AND c.loan IS NOT DISTINCT FROM d.loan AND (c.apps, c.goals, -c.id) < (d.apps, d.goals, -d.id)`, { k: keeper.id });
      careersRemoved += removed.rowCount || 0;
      // ... or once as it was when still open (an earlier scrape) and once ended: keep the ended one
      const [, reopened] = await q(`DELETE FROM careers c USING careers d
                 WHERE c.team_id = :k AND d.team_id = :k AND c.player_id = d.player_id AND c.from_year = d.from_year
                   AND c.type = d.type AND c.loan IS NOT DISTINCT FROM d.loan
                   AND c.to_year IS NULL AND d.to_year IS NOT NULL
                   AND d.apps >= c.apps AND d.goals >= c.goals AND c.id < d.id`, { k: keeper.id });
      careersRemoved += reopened.rowCount || 0;
    });
  }
  logger.info(`Teams merged: ${deleted} extra teams deleted; careers moved ${careersMoved}, copies removed ${careersRemoved}; team seasons moved ${seasonsMoved}, merged into existing ${seasonsMerged}.`);
  return { clusters: clusters.length, dupes: dupeCount, applied: true };
}

// A club should have one team_seasons row per league season. Where there are several (the same club, the same
// league season), keep the one with the biggest squad (lowest id on a tie), add the players only the others had,
// fill any empty stats from them, and delete the extras. Dry run unless apply = true.
async function mergeDuplicateTeamSeasons({ apply = false } = {}) {
  const groups = await db.query(
    `SELECT ts.team_id, ts.league_season_id, t.name, l.name AS league, ls.from_year,
            array_agg(ts.id ORDER BY (SELECT COUNT(*) FROM player_team_seasons p WHERE p.team_season_id = ts.id) DESC, ts.id) AS ids
       FROM team_seasons ts
       JOIN teams t ON t.id = ts.team_id
       JOIN league_seasons ls ON ls.id = ts.league_season_id
       JOIN leagues l ON l.id = ls.league_id
      GROUP BY ts.team_id, ts.league_season_id, t.name, l.name, ls.from_year
     HAVING COUNT(*) > 1
      ORDER BY l.name, ls.from_year, t.name`, { type: QueryTypes.SELECT });

  const extra = groups.reduce((n, g) => n + g.ids.length - 1, 0);
  logger.info(`Duplicate team seasons: ${groups.length} club-seasons stored more than once, ${extra} extra rows to merge.`);
  for (const g of groups.slice(0, 10)) logger.info(`  e.g. ${g.league} ${g.from_year} ${g.name}: keep ${g.ids[0]}, merge ${g.ids.slice(1).join(', ')}`);
  if (!apply) { logger.info('Dry run only. Re-run with --apply.'); return { groups: groups.length, extra, applied: false }; }

  let linksMoved = 0, linksDropped = 0, deleted = 0;
  for (const g of groups) {
    await db.transaction(async (t) => {
      const q = (sql, replacements) => db.query(sql, { replacements, transaction: t, type: QueryTypes.RAW });
      const [keeper, ...dupes] = g.ids;
      for (const d of dupes) {
        const [, moved] = await q(`UPDATE player_team_seasons SET team_season_id = :k WHERE team_season_id = :d
                  AND player_id NOT IN (SELECT player_id FROM player_team_seasons WHERE team_season_id = :k)`, { k: keeper, d });
        linksMoved += moved.rowCount || 0;
        const [, dropped] = await q('DELETE FROM player_team_seasons WHERE team_season_id = :d', { d });
        linksDropped += dropped.rowCount || 0;
        await q(`UPDATE team_seasons k SET league_position = COALESCE(k.league_position, d.league_position), played = COALESCE(k.played, d.played),
                   wins = COALESCE(k.wins, d.wins), draws = COALESCE(k.draws, d.draws), losses = COALESCE(k.losses, d.losses),
                   goals_for = COALESCE(k.goals_for, d.goals_for), goals_against = COALESCE(k.goals_against, d.goals_against),
                   goal_difference = COALESCE(k.goal_difference, d.goal_difference), points = COALESCE(k.points, d.points),
                   accolades = COALESCE(k.accolades, d.accolades)
                 FROM team_seasons d WHERE k.id = :k AND d.id = :d`, { k: keeper, d });
        await q('DELETE FROM team_seasons WHERE id = :d', { d });
        deleted++;
      }
    });
  }
  logger.info(`Team seasons merged: ${deleted} extra rows deleted; squad links moved ${linksMoved}, duplicates dropped ${linksDropped}.`);
  return { groups: groups.length, extra, applied: true };
}

// Merge duplicate players that are already in the database.
//   default: same name_basic + birth date AND the same Wikipedia page (links compared decoded)
//   loose:   same name_basic + birth date even if the page differs (renamed pages, redirects)
// The lowest id (the original row) is kept. Dry run unless apply = true.
async function mergeDuplicatePlayers({ apply = false, loose = false } = {}) {
  const rows = await Player.findAll({
    where: { name_basic: { [Op.ne]: null }, birth_date: { [Op.ne]: null } },
    attributes: ['id', 'name', 'name_basic', 'birth_date', 'wiki_link'],
    order: [['id', 'ASC']],
    raw: true,
  });

  const groups = new Map();
  for (const r of rows) {
    const key = `${r.name_basic}|${new Date(r.birth_date).toISOString()}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  const clusters = [];   // [{ keeper, dupes: [..] }]
  const ambiguous = [];  // same name + dob, different page (only when not loose)
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    if (loose) {
      clusters.push({ keeper: members[0], dupes: members.slice(1) });
      continue;
    }
    const byLink = new Map();
    for (const m of members) {
      const k = m.wiki_link ? normalizeWikiLink(m.wiki_link) : `__null_${m.id}`;
      if (!byLink.has(k)) byLink.set(k, []);
      byLink.get(k).push(m);
    }
    for (const same of byLink.values()) {
      if (same.length > 1) clusters.push({ keeper: same[0], dupes: same.slice(1) });
    }
    if (byLink.size > 1) ambiguous.push(members);
  }

  const dupeCount = clusters.reduce((n, c) => n + c.dupes.length, 0);
  logger.info(`Duplicate players (${loose ? 'loose' : 'same page'}): ${clusters.length} people with extra rows, ${dupeCount} rows to merge away. Same name + birth date but different page (left alone): ${ambiguous.length} groups.`);
  for (const c of clusters.slice(0, 10)) {
    logger.info(`  e.g. keep ${c.keeper.id} ${c.keeper.name} (${c.keeper.wiki_link}); merge ${c.dupes.map(d => `${d.id} (${d.wiki_link})`).join(', ')}`);
  }
  for (const g of ambiguous.slice(0, 10)) {
    logger.info(`  ambiguous: ${g.map(m => `${m.id} ${m.name} (${m.wiki_link})`).join(' | ')}`);
  }
  if (!apply) {
    logger.info('Dry run only. Re-run with --apply to merge.');
    return { clusters: clusters.length, dupes: dupeCount, ambiguous: ambiguous.length, applied: false };
  }

  const counters = newCounters();
  for (const { keeper, dupes } of clusters) {
    await db.transaction(async (t) => {
      for (const dupe of dupes) await absorbPlayer(keeper.id, dupe.id, t, counters);
    });
  }
  logger.info(`Merged: ${counters.deleted} duplicate players deleted; careers moved ${counters.movedCareers}, dropped ${counters.droppedCareers}; squad links moved ${counters.movedLinks}, dropped ${counters.droppedLinks}.`);
  return { clusters: clusters.length, dupes: dupeCount, ambiguous: ambiguous.length, applied: true };
}

// Go through every player and list career rows that are out-of-date copies of a newer row, checking each
// suspected player's Wikipedia page. Also counts duplicate players, teams, team seasons and squad links.
// Read-only unless `remove` (a reviewed report) is given; then exactly its `sure` careers and
// `squadLinks` copies are deleted, in one transaction, and first written to `backupFile`.
const PAGES_AT_ONCE = 2;   // more gets us refused by Wikipedia (429)
const PAGE_CACHE_HOURS = 24;
async function dedupeCareers({ reportFile, remove = null, backupFile = null } = {}) {
  const [{ name: database, host }] = await db.query(
    "SELECT current_database() AS name, COALESCE(host(inet_server_addr()), 'local socket') AS host", { type: QueryTypes.SELECT });
  logger.info(`Database: ${database} on ${host}`);
  if (remove) return removeCopies(remove, backupFile);

  const rows = await db.query(
    `SELECT c.*, t.name AS team, p.name AS player, p.wiki_link FROM careers c
       JOIN teams t ON t.id = c.team_id JOIN players p ON p.id = c.player_id ORDER BY c.player_id, c.id`,
    { type: QueryTypes.SELECT });
  const byPlayer = new Map();
  for (const r of rows) {
    if (!byPlayer.has(r.player_id)) byPlayer.set(r.player_id, []);
    byPlayer.get(r.player_id).push(r);
  }

  const report = { database, checkedAt: new Date().toISOString(), players: byPlayer.size, careers: rows.length, sure: [], uncertain: [], genuine: [] };
  const suspects = [...byPlayer.values()].filter((own) => findCareerCopies(own).uncertain.length);
  logger.info(`${rows.length} careers of ${byPlayer.size} players read; checking the pages of ${suspects.length} players`);
  await getTeamIndex();
  const cacheFile = reportFile && `${reportFile}.pages`;   // pages read for this report, reused for a day
  const fresh = cacheFile && fs.existsSync(cacheFile) && Date.now() - fs.statSync(cacheFile).mtimeMs < PAGE_CACHE_HOURS * 3600e3;
  const cache = fresh ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : {};
  const queue = [...suspects];
  await Promise.all(Array.from({ length: PAGES_AT_ONCE }, async () => {
    for (let own = queue.shift(); own; own = queue.shift()) {
      const found = findCareerCopies(own, await careerPage(own[0].wiki_link, cache));
      for (const list of ['sure', 'uncertain', 'genuine']) report[list].push(...found[list]);
      if (queue.length % 50 === 0) {
        logger.info(`${queue.length} players left to check`);
        if (cacheFile) fs.writeFileSync(cacheFile, JSON.stringify(cache));
      }
    }
  }));
  if (cacheFile) fs.writeFileSync(cacheFile, JSON.stringify(cache));
  for (const list of ['sure', 'uncertain', 'genuine']) report[list].sort((a, b) => a.remove.id - b.remove.id);

  const one = async (sql) => db.query(sql, { type: QueryTypes.SELECT });
  // each: a player's second link to the same squad, with the first one
  report.squadLinks = await one(`WITH doubled AS (
      SELECT player_id, team_season_id, MIN(id) AS first FROM player_team_seasons GROUP BY 1, 2 HAVING COUNT(*) > 1)
    SELECT row_to_json(k) AS keep, row_to_json(d) AS remove FROM doubled g
    JOIN player_team_seasons k ON k.id = g.first
    JOIN player_team_seasons d ON d.player_id = g.player_id AND d.team_season_id = g.team_season_id AND d.id > g.first
    WHERE (d.appearances, d.goals) IS NOT DISTINCT FROM (k.appearances, k.goals) ORDER BY d.id`);
  report.teamSeasons = await one(`SELECT team_id, league_season_id, array_agg(id ORDER BY id) AS ids FROM team_seasons
    GROUP BY team_id, league_season_id HAVING COUNT(*) > 1`);
  report.playersSamePerson = await one(`SELECT name_basic, birth_date, array_agg(id ORDER BY id) AS ids FROM players
    WHERE name_basic IS NOT NULL AND birth_date IS NOT NULL GROUP BY name_basic, birth_date HAVING COUNT(*) > 1`);
  report.playersSamePage = groupBy(await one('SELECT id, name, wiki_link FROM players ORDER BY id'), (p) => normalizeWikiLink(p.wiki_link));
  const teams = await one('SELECT id, name, wiki_link FROM teams ORDER BY id');
  report.teamsSamePage = groupBy(teams, (t) => normalizeTeamLink(t.wiki_link));
  report.teamsSameName = groupBy(teams, (t) => t.name.toLowerCase());

  const counts = Object.fromEntries(Object.entries(report).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, v.length]));
  logger.info(`Duplicates found: ${JSON.stringify(counts)}`);
  if (reportFile) {
    fs.writeFileSync(reportFile, JSON.stringify(report, null, 1));
    logger.info(`Full lists written to ${reportFile}. Nothing was changed.`);
  }
  return report;
}

function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const r of rows) {
    const k = keyOf(r);
    if (k) groups.set(k, [...(groups.get(k) || []), r]);
  }
  return [...groups.values()].filter((g) => g.length > 1);
}

// A player's page as findCareerCopies() needs it, or null when there is none. Creates no teams. Pages already in
// `cache` are not read again.
async function careerPage(wikiLink, cache) {
  if (!wikiLink) return null;
  if (!(wikiLink in cache)) {
    try {
      const html = await fetchWikiPage(wikiLink);
      const $ = html && cheerio.load(html);
      cache[wikiLink] = html && { ...readCareerSpells($), title: $('h1').first().text() };
    } catch (error) {
      logger.error(`Page not read: ${wikiLink}: ${error.message}`);
      return null;
    }
  }
  const page = cache[wikiLink];
  if (!page) return null;
  const spells = [];
  for (const spell of page.spells) {
    const team = await findCareerTeam(spell.teamName, spell.teamUrl);
    spells.push({ ...spell, team_id: team ? team.id : null });
  }
  return { ...page, spells };
}

const COPIED_TABLES = {
  careers: ['id', 'from_year', 'to_year', 'type', 'loan', 'player_id', 'team_id', 'apps', 'goals'],
  player_team_seasons: ['id', 'player_id', 'team_season_id', 'appearances', 'goals'],
};

// Remove the reviewed copies of a report: { sure, squadLinks }. All or nothing.
async function removeCopies(report, backupFile) {
  if (!backupFile) throw new Error('A backup file is needed before anything is removed');
  const work = {
    careers: report.sure,
    player_team_seasons: report.squadLinks,
  };
  await db.transaction(async (transaction) => {
    const backup = [];
    for (const [table, copies] of Object.entries(work)) {
      if (!copies.length) continue;
      const columns = COPIED_TABLES[table];
      const ids = copies.flatMap((c) => [c.remove.id, c.keep.id]);
      const going = new Set(copies.map((c) => c.remove.id));
      if (going.size !== copies.length || copies.some((c) => going.has(c.keep.id))) throw new Error(`${table}: a row is listed twice, or both kept and removed`);
      const now = new Map((await db.query(`SELECT * FROM ${table} WHERE id IN (:ids) FOR UPDATE`,
        { replacements: { ids }, transaction, type: QueryTypes.SELECT })).map((r) => [r.id, r]));
      const changed = (seen) => !now.has(seen.id) || columns.some((k) => now.get(seen.id)[k] !== seen[k]);
      const moved = copies.filter((c) => changed(c.remove) || changed(c.keep));
      if (moved.length) throw new Error(`${moved.length} ${table} rows changed since the report (e.g. ${moved[0].remove.id}); make a new report`);

      const names = columns.map((c) => `"${c}"`).join(', ');
      for (const { remove } of copies) {
        backup.push(`INSERT INTO ${table} (${names}) VALUES (${columns.map((c) => db.escape(now.get(remove.id)[c])).join(', ')});`);
      }
      const [, result] = await db.query(`DELETE FROM ${table} WHERE id IN (:ids)`,
        { replacements: { ids: copies.map((c) => c.remove.id) }, transaction });
      if (result.rowCount !== copies.length) throw new Error(`Expected to remove ${copies.length} ${table}, got ${result.rowCount}; rolled back`);
    }
    // written before the commit: if this fails, nothing is removed
    fs.writeFileSync(backupFile, `BEGIN;\n${backup.join('\n')}\nCOMMIT;\n`, { flag: 'wx' });
    logger.info(`Backup of ${backup.length} rows written to ${backupFile} (restore with psql -f)`);
  });
  const removed = Object.fromEntries(Object.entries(work).map(([table, copies]) => [table, copies.length]));
  logger.info(`Removed: ${JSON.stringify(removed)}`);
  return removed;
}

module.exports = {
  dedupeCareers,
  relinkPlayer,
  mergeSamePagePlayers,
  normalizeTeamLink,
  mergeDuplicateTeams,
  mergeDuplicateTeamSeasons,
  findOrCreateTeam,
  findOrCreatePlayer,
  cleanFootnoteNames,
  mergeDuplicatePlayers,
  mergeIfDuplicate,
  normalizeWikiLink,
  extractSquadPlayers,
  currentSeasonStartYear,
  latestProcessedSeason,
  createLeague, 
  createInternationalLeague, 
  createLeagueSeasons, 
  createInternationalLeagueSeasons, 
  createTeamsAndTeamSeasonsForLeague, 
  createInternationalTeamsAndTeamSeasonsForLeague, 
  processTeamSeasons, 
  processInternationalTournaments,
  processTeamData, 
  processPlayers, 
  processEuro2024Players,
  processPlayer, 
  refreshPlayers,
  correctPlayerNameWikiDuplicates, 
  syncAltTeamImageToParentImage, 
  deleteDuplicatePlayers,
  setNullTeamImages,
  addBaseWikiPlayer
};