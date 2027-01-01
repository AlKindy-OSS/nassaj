'use strict';

/** T-2255 S13 (ADR-276 D8, R1 and R9): what is taken from the feed, and everything that is not. Real HTTP and TLS on this computer. */
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createFeed, isTrusted } = require('./feed.cjs');
const { REPOSITORY, sha512, startReleases } = require('./feed.fixture.cjs');
const { FEED_FILE, INSTALLER_NAME, UPDATE_ADDRESS } = require('./product.cjs');

const BYTES = Buffer.from('MZ the new version');
const KEPT = 'Nassaj-Setup-x64-2.4.0.9.exe';

/** An installed copy of 2.4.0.8 whose test build looks at a place on this computer. */
async function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj تنزيل '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, 'updates');
  const releases = await startReleases(t);
  const lines = [];
  const create = (options) => createFeed({ address: releases.address, testBuild: true, version: '2.4.8', folder, log: (line) => lines.push(line), ...options });
  const kept = () => (fs.existsSync(folder) ? fs.readdirSync(folder).sort() : []);
  return { releases, folder, create, kept, lines };
}

/** The check offers nothing, whether it says so or fails, and leaves nothing that could be taken for good. */
async function assertNothing({ create, kept }, why, options) {
  const found = await create(options).check().catch((error) => { assert.match(error.message, why); return 'refused'; });
  assert.equal(found, why ? 'refused' : null);
  assert.deepEqual(kept(), []);
}

test('a higher version is downloaded, checked and named after itself', async (t) => {
  const { releases, folder, create, kept } = await workspace(t);
  releases.offer('2.4.0.9', BYTES);
  const found = await create().check();
  assert.deepEqual(found, { version: '2.4.0.9', tag: 'v2.4.0.9', file: path.join(folder, KEPT), sha512: sha512(BYTES) });
  assert.deepEqual(fs.readFileSync(found.file), BYTES);
  assert.deepEqual(kept(), [KEPT]);
});

function downloads(releases) {
  const prefix = `${REPOSITORY}/releases/download/`;
  return releases.asked().filter((line) => line.includes(prefix)).map((line) => line.split(prefix)[1]);
}

test('only a missing description allows windows-v for exactly the latest version', async (t) => {
  const { releases, create, lines } = await workspace(t);
  const feed = create();
  releases.offer(null);
  assert.equal(await feed.check(), null);
  assert.deepEqual(downloads(releases), [`v9.9.0.0/${FEED_FILE}`, `windows-v9.9.0.0/${FEED_FILE}`]);
  assert.deepEqual(lines, ['release 9.9.0.0 has no version for Windows']);

  const version = '9.9.0.0';
  const tag = `windows-v${version}`;
  releases.offer(version, BYTES, { tag: 'fake', url: 'https://example.invalid/' }, { windowsOnly: true });
  const update = await feed.check();
  assert.equal(update?.tag, tag);
  assert.equal(update.version, version);
  assert.deepEqual(fs.readFileSync(update.file), BYTES);
  assert.deepEqual(downloads(releases), [`v${version}/${FEED_FILE}`, `${tag}/${FEED_FILE}`, `${tag}/${INSTALLER_NAME}`]);
  assert.equal((await feed.check()).tag, tag);
  assert.deepEqual(downloads(releases), [`v${version}/${FEED_FILE}`, `${tag}/${FEED_FILE}`]);
});

test('a bad description or failed request cannot select a different release', async (t) => {
  const place = await workspace(t);
  const { releases } = place;
  releases.offer('2.4.0.9', BYTES, { fourPartVersion: '2.4.0.10' });
  await assertNothing(place, /not valid/);
  assert.deepEqual(downloads(releases), [`v2.4.0.9/${FEED_FILE}`]);
  for (const code of [403, 429, 503]) {
    releases.answers[FEED_FILE] = (_, response) => response.writeHead(code).end();
    await assertNothing(place, new RegExp(String(code)));
    assert.deepEqual(downloads(releases), [`v2.4.0.9/${FEED_FILE}`]);
  }
  delete releases.answers[FEED_FILE];
  releases.offer('2.4.0.9', BYTES, { fourPartVersion: '2.4.0.10' }, { windowsOnly: true });
  await assertNothing(place, /not valid/);
  assert.deepEqual(downloads(releases), [`v2.4.0.9/${FEED_FILE}`, `windows-v2.4.0.9/${FEED_FILE}`]);
});

test('a missing or damaged installer never switches tags and leaves no files', async (t) => {
  const place = await workspace(t);
  const { releases } = place;
  for (const windowsOnly of [false, true]) {
    const tag = windowsOnly ? 'windows-v2.4.0.9' : 'v2.4.0.9';
    releases.offer('2.4.0.9', BYTES, {}, { windowsOnly });
    const requests = [`${tag}/${FEED_FILE}`, `${tag}/${INSTALLER_NAME}`];
    if (windowsOnly) requests.unshift(`v2.4.0.9/${FEED_FILE}`);
    releases.answers[INSTALLER_NAME] = (_, response) => response.writeHead(404).end();
    await assertNothing(place, /has no/);
    assert.deepEqual(downloads(releases), requests);
    releases.answers[INSTALLER_NAME] = (_, response) => response.end(Buffer.alloc(BYTES.length));
    await assertNothing(place, /not the published file/);
    assert.deepEqual(downloads(releases), requests);
  }
});

test('a checked file is used again; a changed one is downloaded again', async (t) => {
  const { releases, create, kept } = await workspace(t);
  const downloads = () => releases.asked().filter((line) => line.endsWith(`/stored/${INSTALLER_NAME}`)).length;
  releases.offer('2.4.0.9', BYTES);
  const { file } = await create().check();
  assert.equal(downloads(), 1);
  const feed = create();
  await feed.check();
  await feed.check();
  assert.equal(downloads(), 0);
  fs.writeFileSync(file, 'MZ the new versioN');
  assert.ok(await feed.check());
  assert.equal(downloads(), 1);
  assert.deepEqual(fs.readFileSync(file), BYTES);
  assert.deepEqual(kept(), [KEPT]);
});

test('files of earlier versions and broken downloads go away, nothing else does', async (t) => {
  const { releases, folder, create, kept } = await workspace(t);
  fs.mkdirSync(folder);
  for (const name of ['Nassaj-Setup-x64-2.4.0.8.exe', 'Nassaj-Setup-x64-2.4.0.7.exe.part', 'other.exe']) fs.writeFileSync(path.join(folder, name), 'x');
  releases.offer('2.4.0.8');
  const feed = create();
  assert.equal(await feed.check(), null);
  assert.deepEqual(kept(), ['other.exe'], 'the installer of the running version is done');
  releases.offer('2.4.0.9', BYTES);
  await feed.check();
  releases.offer('2.4.0.10', BYTES);
  await feed.check();
  assert.deepEqual(kept(), ['Nassaj-Setup-x64-2.4.0.10.exe', KEPT, 'other.exe'], 'a version that may be installing right now stays until the next start');
});

test('A5: an equal or lower version, a release without Windows and no release are no update', async (t) => {
  const place = await workspace(t);
  await assertNothing(place);
  for (const version of ['2.4.0.8', '2.4.0.7', '2.3.60.999', null]) {
    place.releases.offer(version);
    await assertNothing(place);
  }
  assert.ok(place.lines.some((line) => line.includes('no version for Windows')));
  place.releases.offer('2.4.0.10', BYTES);
  assert.equal((await place.create().check()).version, '2.4.0.10', '10 is higher than 9');
});

test('A5: a feed that cannot be reached fails', async (t) => {
  const place = await workspace(t);
  place.releases.offer('2.4.0.9', BYTES);
  place.releases.answers[FEED_FILE] = (_, response) => response.writeHead(503).end();
  await assertNothing(place, /503/);
  place.releases.close();
  await assertNothing(place, /ECONNREFUSED/);
});

test('A5: a description that is not ours to the letter is refused, before any download', async (t) => {
  const place = await workspace(t);
  const refused = [{ file: '..\\Nassaj-Setup-x64.exe' }, { file: 'C:\\Windows\\x.exe' }, { file: 'other.exe' }, { file: undefined },
    { size: 200_000_001 }, { size: 0 }, { size: -1 }, { size: '18' }, { size: 1.5 }, { sha512: 'x' }, { sha512: sha512(BYTES).slice(1) }, { sha512: [sha512(BYTES)] },
    { version: '2.4.10' }, { version: '9.0.0' }, { fourPartVersion: '2.4.0.10' }, { fourPartVersion: '2.4.0.9/..' }];
  for (const changes of refused) {
    place.releases.offer('2.4.0.9', BYTES, changes);
    await assertNothing(place, /nassaj-windows\.json/);
  }
  assert.ok(!place.releases.asked().some((line) => line.endsWith(INSTALLER_NAME)));
  for (const text of ['', 'null', '[]', '{', '"text"']) {
    place.releases.answers[FEED_FILE] = (_, response) => response.end(text);
    await assertNothing(place, /nassaj-windows\.json/);
  }
  place.releases.answers[FEED_FILE] = (_, response) => response.end(' '.repeat(64 * 1024 + 1));
  await assertNothing(place, /too large/);
  delete place.releases.answers[FEED_FILE];
  for (const tag of ['v2.4.0.9/../../x', '2.4.0.9', 'latest', 7]) {
    place.releases.answers.latest = (_, response) => response.end(JSON.stringify({ tag_name: tag }));
    await assertNothing(place, /release/);
  }
});

test('A4: a download of another size or with one other byte is not kept, and the next check gets the right one', async (t) => {
  const place = await workspace(t);
  place.releases.offer('2.4.0.9', BYTES);
  const send = (body, headers = {}) => { place.releases.answers[INSTALLER_NAME] = (_, response) => { response.writeHead(200, headers); response.end(body); }; };
  send(Buffer.from('MZ the new versioN'));
  await assertNothing(place, /not the published file/);
  send(Buffer.concat([BYTES, BYTES]));
  await assertNothing(place, /larger|not the published/);
  send(Buffer.concat([BYTES, BYTES]), { 'transfer-encoding': 'chunked' });
  await assertNothing(place, /larger/);
  send(BYTES.subarray(1));
  await assertNothing(place, /not the published file/);
  // The connection breaks in the middle.
  place.releases.answers[INSTALLER_NAME] = (_, response) => { response.writeHead(200, { 'content-length': BYTES.length }); response.write(BYTES.subarray(0, 4), () => response.destroy()); };
  await assertNothing(place, /aborted|premature|reset|socket/i);
  delete place.releases.answers[INSTALLER_NAME];
  assert.ok(await place.create().check());
});

test('R9: a download that stands still, or that never ends, is given up', { timeout: 10_000 }, async (t) => {
  const place = await workspace(t);
  place.releases.offer('2.4.0.9', BYTES);
  place.releases.answers[INSTALLER_NAME] = (_, response) => response.write('M');
  await assertNothing(place, /stood still/, { limits: { stallMs: 200, totalMs: 60_000 } });
  place.releases.answers[INSTALLER_NAME] = () => {};
  await assertNothing(place, /stood still/, { limits: { stallMs: 200, totalMs: 60_000 } });
  const timers = [];
  t.after(() => timers.forEach(clearInterval));
  place.releases.answers[INSTALLER_NAME] = (_, response) => timers.push(setInterval(() => response.write('M'), 50));
  await assertNothing(place, /took too long/, { limits: { stallMs: 5_000, totalMs: 400 } });
});

test('A5: only https to GitHub is followed; a test build stays on this computer', async (t) => {
  for (const good of ['https://github.com/a', 'https://release-assets.githubusercontent.com/a', 'https://objects.githubusercontent.com/a']) assert.ok(isTrusted(new URL(good)), good);
  for (const bad of ['http://github.com/a', 'https://github.com.evil.example/a', 'https://evilgithub.com/a', 'https://githubusercontent.com.evil.example/', 'https://xgithubusercontent.com/',
    'https://evil.example/github.com', 'https://github.com:8443/a', 'https://user@github.com/a', 'https://gist.github.com/a', 'http://127.0.0.1/a', 'file:///c:/x', 'data:text/plain,x']) assert.ok(!isTrusted(new URL(bad)), bad);

  const place = await workspace(t);
  place.releases.offer('2.4.0.9', BYTES);
  const other = await startReleases(t);
  for (const location of ['http://example.invalid/x', `http://127.0.0.1:${other.port}/stored/x`, 'file:///etc/passwd', 'https://github.com/x']) {
    place.releases.answers[INSTALLER_NAME] = (_, response) => response.writeHead(302, { location }).end();
    await assertNothing(place, /address .* is refused/);
  }
  assert.deepEqual(other.asked(), []);
  place.releases.answers[INSTALLER_NAME] = (_, response) => response.writeHead(302, { location: INSTALLER_NAME }).end();
  place.releases.asked();
  await assertNothing(place, /too many redirects/);
  assert.equal(place.releases.asked().filter((line) => line.endsWith(INSTALLER_NAME)).length, 6);
});

test('a user build knows one address only, a test build this computer besides', () => {
  const create = (address, testBuild) => createFeed({ address, testBuild, version: '2.4.8', folder: os.tmpdir(), log() {} });
  assert.equal(UPDATE_ADDRESS, 'https://github.com/AlKindy-OSS/nassaj');
  for (const testBuild of [true, false]) create(UPDATE_ADDRESS, testBuild);
  create('http://127.0.0.1:9000/AlKindy-OSS/nassaj', true);
  for (const [address, testBuild] of [['http://127.0.0.1:9000/x', false], ['https://github.com/other/nassaj', false], ['https://github.com/other/nassaj', true],
    ['http://192.168.1.5/x', true], ['http://localhost.evil.example/x', true]]) assert.throws(() => create(address, testBuild), /address/);
});

/** A server with a certificate that nobody vouches for, which claims the names of GitHub. */
async function pretendGitHub(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-tls-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const [key, cert] = ['key.pem', 'cert.pem'].map((name) => path.join(folder, name));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=github.com',
    '-addext', 'subjectAltName=DNS:github.com,DNS:*.githubusercontent.com', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const certificate = fs.readFileSync(cert);
  const releases = await startReleases(t, { tls: { key: fs.readFileSync(key), cert: certificate } });
  /** Leads every connection to this server; names and certificate checks stay as they are. */
  class Detour extends https.Agent {
    createConnection(options, done) { return super.createConnection({ ...options, host: '127.0.0.1', port: releases.port }, done); }
  }
  return { releases, certificate, detour: (options) => new Detour(options) };
}

test('R1: a server with a certificate of its own delivers nothing, also with NODE_TLS_REJECT_UNAUTHORIZED=0', { skip: process.platform === 'win32' && 'needs openssl' }, async (t) => {
  const { releases, certificate, detour } = await pretendGitHub(t);
  releases.offer('2.4.0.9', BYTES);
  const place = { ...await workspace(t) };
  const user = (agent) => ({ address: UPDATE_ADDRESS, testBuild: false, agent });
  const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  t.after(() => { if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before; });
  for (const value of ['1', '0']) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = value;
    await assertNothing(place, /self-signed certificate/, user(detour()));
  }
  assert.deepEqual(releases.asked(), []);
  // The controls: with that variable an ordinary request does get through, and with a trusted certificate the whole way works.
  const status = await new Promise((resolve, reject) => { https.get(`${UPDATE_ADDRESS}/releases/latest`, { agent: detour() }, (response) => { response.resume(); resolve(response.statusCode); }).on('error', reject); });
  assert.equal(status, 302);
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1';
  releases.asked();
  assert.equal((await place.create(user(detour({ ca: certificate }))).check()).version, '2.4.0.9');
  assert.deepEqual(releases.asked().at(-1), `release-assets.githubusercontent.com /stored/${INSTALLER_NAME}`);
});
