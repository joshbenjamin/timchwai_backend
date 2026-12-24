const axios = require('axios');
const logger = require('../logger');
require('dotenv').config();

// Wikimedia returns 403 for the default axios User-Agent (and for requests with none), and its
// policy asks scrapers to identify themselves. Override with WIKI_USER_AGENT in .env, ideally
// adding a contact URL or email, e.g. "my-scraper/1.0 (you@example.com)".
const USER_AGENT = process.env.WIKI_USER_AGENT || 'career-history-scraper/1.0';
const wikiClient = axios.create({ headers: { 'User-Agent': USER_AGENT } });

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchWikiResponse(wikiLink, delay = 300) {
  const url = `https://en.wikipedia.org/wiki/${wikiLink}`;

  logger.info(`URL: ${url}`);
  try {
    const response = await wikiClient.get(url);
    if (response){
      let date = new Date();
      logger.info(`Response received for ${url} at ${date.toUTCString()}`);
      await sleep(delay); // Wait for the specified delay
      return response;
    } else {
      logger.info(`No response received for ${url}`);
      return null;
    }
  } catch (error) {
    logger.info(`Error while trying to get response from ${url}, trying again but replacing fullstops`);

    let modifiedUrl = url.replace(/(\/wiki\/.*)\./g, (match) => match.replace(/\./g, ''));

    try {
      const response = await wikiClient.get(modifiedUrl);
      if (response){
        let date = new Date();
        logger.info(`Response received for modified ${modifiedUrl} at ${date.toUTCString()}`);
        await sleep(delay); // Wait for the specified delay
        return response;
      } else {
        logger.info(`No response received for modified ${modifiedUrl}`);
        return null;
      }
    } catch (error) {
      logger.error(`Error fetching Wikipedia page at modified ${modifiedUrl}: ${error}`);
      return null;
    }
  }
}

async function fetchWikiImage(url, delay = 500) {
  logger.info(`URL: ${url}`);
  try {
    const response = await wikiClient.get(url);
    if (response){
      let date = new Date();
      logger.info(`Response received for ${url} at ${date.toUTCString()}`);
      await sleep(delay); // Wait for the specified delay
      return response;
    } else {
      logger.info(`No response received for ${url}`);
      logger.error(`Error while fetching image '${url}': ${error}`)
      return null;
    }
  } catch (error) {
    logger.error(`Error while fetching image again '${url}': ${error}`)
    return null
  }
}

// The HTML of exactly this page, or null when it does not exist. Waits and tries again when Wikipedia says we are
// too fast; throws when the page could not be read, so "no page" and "no answer" are never confused.
async function fetchWikiPage(wikiLink, { tries = 5, delay = 300 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const { data } = await wikiClient.get(`https://en.wikipedia.org/wiki/${wikiLink}`, { timeout: 30000 });
      await sleep(delay);
      return data;
    } catch (error) {
      const status = error.response && error.response.status;
      if (status === 404) return null;
      if (attempt >= tries || (status && status !== 429 && status < 500)) throw error;
      const wait = parseInt(error.response && error.response.headers['retry-after'], 10) || 5 * attempt;
      logger.info(`Wikipedia answered ${status || error.code} for ${wikiLink}; trying again in ${wait}s`);
      await sleep(wait * 1000);
    }
  }
}

module.exports = fetchWikiResponse;
module.exports.fetchWikiPage = fetchWikiPage;
