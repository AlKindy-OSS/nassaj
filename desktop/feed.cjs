'use strict';

/**
 * Finds a newer version among the public releases and downloads it (ADR-276 D8 and R9). It fills the
 * `feed` that updater.cjs expects. Trust rests on https to GitHub and on the SHA-512 that is published
 * beside the installer; what does not fit exactly is an error, and nothing of it stays on the disk.
 */
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

const { desktopVersion } = require('./desktop-version.cjs');
const { hasHash } = require('./file-hash.cjs');
const { DOWNLOAD_LIMIT, FEED_FILE, INSTALLER_NAME, UPDATE_ADDRESS } = require('./product.cjs');

const TEXT_LIMIT = 64 * 1024;
const MAX_REDIRECTS = 5;
/** `stallMs` without a byte, or `totalMs` for one file, end a request. An hour is enough for 100 kbit/s. */
const LIMITS = Object.freeze({ stallMs: 60_000, totalMs: 60 * 60_000 });
const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d+\//;
const FOUR_PARTS = /^\d+(\.\d+){3}$/;
const SHA512 = /^[A-Za-z0-9+/]{86}==$/;
const { name: INSTALLER, ext: PROGRAM } = path.parse(INSTALLER_NAME);

/** True for the places of a public release: https to github.com or to where it stores the files. */
function isTrusted(url) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password
    && (url.hostname === 'github.com' || url.hostname.endsWith('.githubusercontent.com'));
}

const isHigher = (one, other) => {
  const [left, right] = [one, other].map((version) => version.split('.').map(Number));
  const first = left.findIndex((part, index) => part !== right[index]);
  return first >= 0 && left[first] > right[first];
};

/** One request; resolves to the response as soon as its headers are here. */
function send(url, { agent, limits, headers }) {
  return new Promise((resolve, reject) => {
    let response = null;
    const giveUp = (reason) => (response ?? request).destroy(new Error(reason));
    const request = (url.protocol === 'https:' ? https : http).get(url, {
      agent, timeout: limits.stallMs, headers: { 'User-Agent': 'Nassaj', 'Accept-Encoding': 'identity', ...headers },
      // Said here, it holds against NODE_TLS_REJECT_UNAUTHORIZED=0 in the environment (R1).
      rejectUnauthorized: true,
    }, (answer) => {
      response = answer;
      response.once('close', () => clearTimeout(deadline));
      resolve(response);
    });
    const deadline = setTimeout(giveUp, limits.totalMs, 'the request took too long');
    request.once('timeout', () => giveUp('the connection stood still'));
    request.once('error', (error) => { clearTimeout(deadline); reject(error); });
  });
}

/** The published description of an installer, or an error when anything in it is not exactly as we write it. */
function readDescription(text, fourPartVersion, tag) {
  let found = null;
  try { found = JSON.parse(text); } catch { /* refused below */ }
  const fits = found && found.fourPartVersion === fourPartVersion && found.version === desktopVersion(fourPartVersion)
    && found.file === INSTALLER_NAME && Number.isInteger(found.size) && found.size > 0 && found.size <= DOWNLOAD_LIMIT
    && typeof found.sha512 === 'string' && SHA512.test(found.sha512);
  if (!fits) throw new Error(`${FEED_FILE} of ${fourPartVersion} is not valid`);
  return { tag, version: found.version, size: found.size, sha512: found.sha512 };
}

/** Write the body of `response` to `file`; rejects unless it is exactly what was stated. The file is closed either way. */
async function store(response, { size, sha512 }, file) {
  const hash = createHash('sha512');
  let received = 0;
  let target = null;
  try {
    target = await fs.promises.open(file, 'w');
    await pipeline(response, async function* measure(source) {
      for await (const chunk of source) {
        received += chunk.length;
        if (received > size) throw new Error('the download is larger than stated');
        hash.update(chunk);
        yield chunk;
      }
    }, target.createWriteStream());
  } finally {
    response.destroy();
    await target?.close();
  }
  if (received !== size || hash.digest('base64') !== sha512) throw new Error('the download is not the published file');
}

/** The public releases, as one installed copy sees them; see createFeed. */
class Feed {
  #options;
  #isAllowed;
  #isCleaned = false;

  constructor(options) {
    const { address, testBuild } = options;
    const isLocal = testBuild && LOOPBACK.test(address);
    if (!isLocal && address !== UPDATE_ADDRESS) throw new Error(`Updates never come from the address ${address}`);
    const { origin } = new URL(address);
    this.#isAllowed = isLocal ? (url) => url.origin === origin : isTrusted;
    this.#options = { limits: LIMITS, ...options };
  }

  /** `{version, tag, file, sha512}` of a higher version whose installer is on the disk and checked, else null. */
  async check() {
    const { folder, version } = this.#options;
    const fourPart = await this.#latestVersion();
    const found = fourPart && await this.#describe(fourPart);
    const wanted = found && isHigher(found.version, version) ? found : null;
    const file = path.join(folder, `${INSTALLER}-${fourPart}${PROGRAM}`);
    this.#clean(wanted && file);
    if (!wanted) return null;
    if (!await hasHash(file, wanted.sha512)) await this.#download(wanted, file);
    return { version: fourPart, tag: wanted.tag, file, sha512: wanted.sha512 };
  }

  /** The four-part version of the latest release, or null when there is no release. */
  async #latestVersion() {
    const text = await this.#read('releases/latest', { Accept: 'application/json' });
    if (text === null) return null;
    let tag;
    try { tag = JSON.parse(text).tag_name; } catch { /* refused below */ }
    const version = typeof tag === 'string' && tag.startsWith('v') ? tag.slice(1) : '';
    if (!FOUR_PARTS.test(version)) throw new Error('the latest release has no usable version');
    return version;
  }

  async #describe(fourPart) {
    // Only a 404 advances to the separate Windows release. Both tags come from the validated latest version.
    for (const tag of [`v${fourPart}`, `windows-v${fourPart}`]) {
      const text = await this.#read(`releases/download/${tag}/${FEED_FILE}`);
      if (text !== null) return readDescription(text, fourPart, tag);
    }
    this.#options.log(`release ${fourPart} has no version for Windows`);
    return null;
  }

  /** The response after its redirects, each to an allowed place; null when there is no such file. */
  async #open(place, headers) {
    let url = new URL(`${this.#options.address}/${place}`);
    for (let step = 0; step <= MAX_REDIRECTS; step += 1) {
      if (!this.#isAllowed(url)) throw new Error(`the address ${url.origin} is refused`);
      const response = await send(url, { ...this.#options, headers });
      const { statusCode, headers: { location } } = response;
      if (statusCode === 200) return response;
      response.destroy();
      if (statusCode === 404) return null;
      if (statusCode < 300 || statusCode > 399 || !location) throw new Error(`${url.host} answered ${statusCode}`);
      url = new URL(location, url);
    }
    throw new Error('too many redirects');
  }

  async #read(place, headers) {
    const response = await this.#open(place, headers);
    if (!response) return null;
    let text = '';
    for await (const chunk of response.setEncoding('utf8')) {
      text += chunk;
      if (text.length > TEXT_LIMIT) throw new Error(`${place} is too large`);
    }
    return text;
  }

  /** Written under another name until every byte is checked; an interrupted download starts again. */
  async #download(stated, file) {
    const part = `${file}.part`;
    fs.rmSync(file, { force: true });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      const response = await this.#open(`releases/download/${stated.tag}/${INSTALLER_NAME}`);
      if (!response) throw new Error(`release ${stated.tag} has no ${INSTALLER_NAME}`);
      await store(response, stated, part);
      fs.renameSync(part, file);
    } catch (error) {
      fs.rmSync(part, { force: true });
      throw error;
    }
  }

  /** Once per start, before anything is offered: remove what earlier starts left, except `file`. */
  #clean(file) {
    if (this.#isCleaned) return;
    this.#isCleaned = true;
    const { folder, log } = this.#options;
    if (!fs.existsSync(folder)) return;
    const old = fs.readdirSync(folder).filter((name) => name.startsWith(`${INSTALLER}-`) && path.join(folder, name) !== file);
    for (const name of old) {
      try { fs.rmSync(path.join(folder, name)); } catch (error) { log(`${name} stays: ${error.message}`); }
    }
  }
}

/**
 * The releases that one installed copy follows:
 * - `address`: UPDATE_ADDRESS; only a `testBuild` may name `http://127.0.0.1:<port>/...` instead.
 * - `version`: the three-part version of this copy; `folder`: where installers are kept; `log(line)`.
 * - `limits` and `agent` (of node:https) are for tests.
 *
 * `check()` is what updater.cjs calls. It rejects when it cannot tell, and logs a release without Windows.
 */
const createFeed = (options) => new Feed(options);

module.exports = { createFeed, isTrusted };
