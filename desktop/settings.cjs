'use strict';

/**
 * `resources/desktop.json`: what one packaged copy is and which releases it follows (ADR-276 D8, A14).
 * The packager writes it and checks it again; the launcher refuses to work with one that does not fit.
 */
const fs = require('node:fs');
const path = require('node:path');

const { desktopVersion } = require('./desktop-version.cjs');
const { UPDATE_ADDRESS } = require('./product.cjs');

const SETTINGS_FILE = 'desktop.json';
/** Only a test build may follow a feed on this computer. */
const LOCAL_FEED = /^http:\/\/127\.0\.0\.1:\d{1,5}\/[\w./-]+$/;

/** What desktop.json holds for this four-part version; `publisher` stays empty until builds are signed. */
function describeCopy({ version, testBuild, feed = UPDATE_ADDRESS }) {
  return checkSettings({ version: desktopVersion(version), fourPartVersion: version, testBuild, feed, publisher: '' });
}

/** The same settings, or an error that names what does not fit. */
function checkSettings(settings) {
  const { version, fourPartVersion, testBuild, feed, publisher } = settings ?? {};
  const refuse = (reason) => { throw new Error(`${SETTINGS_FILE} ${reason}`); };
  if (typeof fourPartVersion !== 'string' || version !== desktopVersion(fourPartVersion)) refuse('names no usable version');
  if (typeof testBuild !== 'boolean') refuse('does not say whether this is a test build');
  if (feed !== UPDATE_ADDRESS && !(testBuild && LOCAL_FEED.test(feed))) refuse(`names the feed ${feed}; a user build follows ${UPDATE_ADDRESS}`);
  if (publisher !== '') refuse('names a publisher, which nothing checks yet');
  return settings;
}

/** Read and check the settings of the copy whose `resources` folder this is. */
function readSettings(resources) {
  const file = path.join(resources, SETTINGS_FILE);
  if (!fs.existsSync(file)) throw new Error(`${SETTINGS_FILE} is missing`);
  return checkSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
}

function writeSettings(resources, copy) {
  fs.writeFileSync(path.join(resources, SETTINGS_FILE), `${JSON.stringify(describeCopy(copy), null, 2)}\n`);
}

module.exports = { readSettings, writeSettings };
