'use strict';

/** A place on this computer that answers like the releases of GitHub, for the tests of the updates. */
const { createHash } = require('node:crypto');
const http = require('node:http');
const https = require('node:https');

const { desktopVersion } = require('./desktop-version.cjs');
const { FEED_FILE, INSTALLER_NAME } = require('./product.cjs');

const REPOSITORY = '/AlKindy-OSS/nassaj';
const sha512 = (bytes) => createHash('sha512').update(bytes).digest('base64');

/** What the packager writes beside an installer with these bytes. */
const describe = (version, bytes) => ({
  version: desktopVersion(version), fourPartVersion: version, file: INSTALLER_NAME, size: bytes.length, sha512: sha512(bytes),
});

/**
 * Start it. `offer(version, bytes, changes)` publishes a release, `changes` spoil its file; `offer(null)`
 * publishes one without Windows. `answers` maps the last part of an address to an answer of its own.
 * With `windowsOnly`, latest remains vN but the two assets live only on windows-vN.
 * With `tls` it takes the names of GitHub and passes downloads on to the second name, as GitHub does.
 */
async function startReleases(t, { tls } = {}) {
  const state = { tag: null, filesTag: null, files: new Map(), answers: {}, asked: [] };
  const secondHost = tls ? 'https://release-assets.githubusercontent.com' : '';
  function answer(request, response) {
    const { pathname } = new URL(request.url, 'http://local');
    const name = pathname.split('/').at(-1);
    state.asked.push(`${request.headers.host} ${pathname}`);
    if (state.answers[name]) return state.answers[name](request, response);
    const redirect = (location) => response.writeHead(302, { location }).end();
    if (pathname === `${REPOSITORY}/releases/latest`) return state.tag ? redirect(`${REPOSITORY}/releases/tag/${state.tag}`) : response.writeHead(404).end();
    if (pathname === `${REPOSITORY}/releases/tag/${state.tag}`) return response.end(JSON.stringify({ id: 1, tag_name: state.tag }));
    if (pathname === `${REPOSITORY}/releases/download/${state.filesTag}/${name}` && state.files.has(name)) return redirect(`${secondHost}/stored/${name}`);
    if (pathname === `/stored/${name}` && state.files.has(name)) return response.end(state.files.get(name));
    return response.writeHead(404).end();
  }
  const server = tls ? https.createServer(tls, answer) : http.createServer(answer);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address();
  const close = () => { server.closeAllConnections(); server.close(); };
  t.after(close);
  return {
    address: `http://127.0.0.1:${port}${REPOSITORY}`, port, close, answers: state.answers,
    asked: () => state.asked.splice(0),
    offer(version, bytes = Buffer.from('MZ the new version'), changes = {}, { windowsOnly = false } = {}) {
      state.files.clear();
      state.tag = version ? `v${version}` : 'v9.9.0.0';
      state.filesTag = windowsOnly ? `windows-${state.tag}` : state.tag;
      if (!version) return;
      state.files.set(FEED_FILE, JSON.stringify({ ...describe(version, bytes), ...changes }));
      state.files.set(INSTALLER_NAME, bytes);
    },
  };
}

module.exports = { describe, REPOSITORY, sha512, startReleases };
