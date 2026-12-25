/**
 * T-2255 S7b1: updates as the launcher runs them, with the real packaged server and the launcher's
 * own code (ADR-276 D8: A4 to A7, A9 to A11, A13), its download included. Only GitHub, the installer
 * program and the windows are stand-ins. The server runs in the sandbox of its fixture.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import Database from 'better-sqlite3';

import {
  buildPackagedLayout, createProfile, sandboxUnavailable, sandboxedServer, signIn,
} from '../server/platform/__tests__/packaged-desktop.fixture.mjs';

import { desktopVersion } from './desktop-version.cjs';
import { createFeed } from './feed.cjs';
import { startReleases } from './feed.fixture.cjs';
import host from './host.cjs';
import launcherModule from './launcher.cjs';
import { FEED_FILE, INSTALLER_NAME } from './product.cjs';
import updaterModule from './updater.cjs';

const skip = sandboxUnavailable() || false;
const NEXT = '2.4.0.9';
/** Stands in for the installer: it notes that it ran, and how. */
const INSTALLER = Buffer.from('#!/bin/sh\necho "$*" >> "$0.ran"\n');
let layout;

before(() => { if (!skip) layout = buildPackagedLayout(); });
after(() => layout?.remove());

function installVersion(version) {
  const file = path.join(layout.app, 'package.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), version }));
}

/** A file that runs before the server; `source` sees `Database`, the class every connection uses. */
function preload(name, source) {
  const file = path.join(layout.scratch, `${name}.mjs`);
  fs.writeFileSync(file, `import { createRequire } from 'node:module';
const Database = createRequire(${JSON.stringify(path.join(layout.app, 'package.json'))})('better-sqlite3');
const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const onCopy = (action) => {
  const { prepare } = Database.prototype;
  Database.prototype.prepare = function (sql) { if (sql.startsWith('VACUUM INTO')) action(); return prepare.call(this, sql); };
};
${source}
`);
  return ['--import', file];
}

/** One user with a data folder; `open` is one launch of the application on it. */
async function createUser(t, name) {
  const releases = await startReleases(t);
  const profile = createProfile(layout.scratch, name);
  const userData = path.join(profile.home, 'app data');
  const events = [];
  const folder = path.join(profile.home, 'updates');
  const installer = path.join(folder, `Nassaj-Setup-x64-${NEXT}.exe`);
  /** The launcher's own feed, before which `offers` are published one by one; an offer may also spoil the place itself. */
  function followReleases(offers) {
    const { version } = JSON.parse(fs.readFileSync(path.join(layout.app, 'package.json'), 'utf8'));
    let feed = null;
    return { async check() {
      feed ??= createFeed({ address: releases.address, testBuild: true, version: desktopVersion(version), folder, log: () => {} });
      const next = offers.length > 1 ? offers.shift() : offers[0];
      releases.offer(typeof next === 'string' ? next : version, INSTALLER);
      for (const name of Object.keys(releases.answers)) delete releases.answers[name];
      if (typeof next === 'function') next(releases);
      return feed.check();
    } };
  }
  const startInstallerHere = (file, { reopen }) => {
    fs.chmodSync(file, 0o755);
    return updaterModule.startDetached(file, [reopen ? 'reopen' : 'close']);
  };

  function open({ nodeOptions = [], offers = [NEXT], owner, timeouts = {}, onStop = () => {}, startInstaller = startInstallerHere } = {}) {
    const servers = [];
    const launcher = launcherModule.createLauncher({
      startHost: async (options) => {
        const server = await host.startHost({
          ...options, ...timeouts, userData, runtime: sandboxedServer(layout, { nodeOptions }),
          source: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', HOME: profile.home, TMPDIR: profile.home, WORKSPACES_ROOT: path.dirname(profile.project) },
        });
        servers.push(server);
        void server.exited.then(({ code }) => { events.push(`server ended ${code}`); onStop(); });
        return server;
      },
      componentMissing: () => false,
      showScreen: ({ name, code }) => events.push(code ? `${name}:${code}` : name),
      openApp: () => events.push('application'),
    });
    let answer = 'restart';
    const updater = updaterModule.createUpdater({
      launcher, log: () => {}, quit: () => events.push('quit'),
      feed: followReleases(offers),
      ui: {
        onOffer: () => {}, openDownloads: () => events.push('downloads'),
        notify: (kind, version) => events.push(`notify ${kind} ${version}`),
        ask: async () => answer, tell: async (problem) => { events.push(`tell ${problem}`); },
      },
      startInstaller: async (file, options) => {
        events.push(`installer ${options.reopen ? 'reopen' : 'close'}`);
        await startInstaller(file, options);
      },
      places: { programs: path.join(profile.home, 'projects'), database: path.join(userData, 'data', 'auth.db'), attempts: path.join(userData, 'update-attempts.json') },
    });
    t.after(() => launcher.stop());
    return {
      launcher, updater, servers, choose: (value) => { answer = value; },
      start: () => (owner ? launcher.start({ owner: { username: profile.username, password: profile.password } }) : launcher.start()),
    };
  }
  const databasePath = path.join(userData, 'data', 'auth.db');
  /** What the installer noted; it runs apart from its starter, so it may take a moment. */
  async function ran() {
    const note = `${installer}.ran`;
    for (const deadline = Date.now() + 5000; !(fs.existsSync(note) && fs.statSync(note).size) && Date.now() < deadline;) {
      await new Promise((resolve) => { setTimeout(resolve, 20); });
    }
    return fs.readFileSync(note, 'utf8');
  }
  return { ran, profile, userData, databasePath, installer, open, events, seen: () => events.splice(0) };
}

const healthy = async (server) => (await fetch(`${server.origin}/health`)).status === 200;
const backups = ({ databasePath }) => {
  const folder = path.join(path.dirname(databasePath), 'database-backups');
  return fs.existsSync(folder) ? fs.readdirSync(folder).filter((name) => name.endsWith('.sqlite')) : [];
};

/** A first launch, ended again: the owner exists and the database carries `version`. */
async function used(t, name, version = '2.4.0.8') {
  installVersion(version);
  const user = await createUser(t, name);
  const first = user.open({ owner: true });
  await first.start();
  assert.deepEqual(user.seen(), ['starting', 'application']);
  await first.launcher.stop();
  user.seen();
  return user;
}

test('A9: the server ended, once and cleanly, before the installer started; the data opens again', { skip }, async (t) => {
  const user = await used(t, 'order');
  let walAtStart = null;
  const app = user.open({ onStop: () => { walAtStart = fs.existsSync(`${user.databasePath}-wal`); } });
  await app.start();
  await app.updater.check();
  await app.updater.open();
  assert.deepEqual(user.seen(), ['starting', 'application', `notify ready ${NEXT}`, 'server ended 0', 'installer reopen', 'quit']);
  assert.equal(walAtStart, false, 'the server left unfinished writes behind');
  assert.equal(app.servers.length, 1);
  await app.launcher.stop(() => app.updater.installOnClose());
  assert.equal(await user.ran(), 'reopen\n');

  installVersion(NEXT);
  const updated = user.open({ offers: [null] });
  await updated.start();
  assert.deepEqual(user.seen(), ['starting', 'preparing', 'application']);
  await signIn({ port: new URL(updated.servers[0].origin).port }, user.profile);
  assert.equal(backups(user).length, 1);
  await updated.launcher.stop(() => updated.updater.installOnClose());
  assert.deepEqual(user.seen(), ['server ended 0']);
});

test('closing the application installs and starts nothing again', { skip }, async (t) => {
  const user = await used(t, 'close');
  const app = user.open();
  await app.start();
  await app.updater.check();
  user.seen();
  await app.launcher.stop(() => app.updater.installOnClose());
  assert.deepEqual(user.seen(), ['server ended 0', 'installer close']);
  assert.equal(await user.ran(), 'close\n');
});

test('A4: a download with one other byte is no offer, and the next check gets the right file', { skip }, async (t) => {
  const user = await used(t, 'other-byte');
  const wrong = Buffer.from(INSTALLER);
  wrong[wrong.length - 1] ^= 1;
  const app = user.open({ offers: [(releases) => { releases.offer(NEXT, INSTALLER); releases.answers[INSTALLER_NAME] = (_, response) => response.end(wrong); }, NEXT] });
  await app.start();
  user.seen();
  await app.updater.check();
  await app.updater.open();
  assert.deepEqual(user.seen(), []);
  assert.equal(fs.existsSync(user.installer), false);
  await app.updater.check();
  await app.launcher.stop(() => app.updater.installOnClose());
  assert.deepEqual(user.seen(), [`notify ready ${NEXT}`, 'server ended 0', 'installer close']);
  assert.equal(await user.ran(), 'close\n');
});

test('A4: a file changed after the download, or between the stop and the installer, never starts', { skip }, async (t) => {
  const user = await used(t, 'changed');
  let spoil = () => {};
  const app = user.open({ onStop: () => spoil() });
  await app.start();
  await app.updater.check();
  user.seen();
  fs.appendFileSync(user.installer, '\n');
  await app.updater.open();
  assert.deepEqual(user.seen(), ['tell damaged']);
  assert.ok(await healthy(app.servers[0]));

  await app.updater.check();
  spoil = () => fs.appendFileSync(user.installer, '\n');
  await app.updater.open();
  assert.deepEqual(user.seen(), ['server ended 0', 'application', 'tell damaged']);
  assert.ok(await healthy(app.servers[1]));
  assert.equal(fs.existsSync(`${user.installer}.ran`), false);
});

test('A5: a feed that breaks off, lacks a file, has no newer version or sends the user elsewhere changes nothing', { skip }, async (t) => {
  const user = await used(t, 'offline');
  const spoiled = (name, answer) => (releases) => { releases.offer(NEXT, INSTALLER); releases.answers[name] = answer; };
  const offers = [
    spoiled('latest', (request) => request.socket.destroy()), spoiled(FEED_FILE, (_, response) => response.writeHead(404).end()), null, '2.4.0.7',
    spoiled(INSTALLER_NAME, (_, response) => response.writeHead(302, { location: 'http://example.invalid/x.exe' }).end()),
    spoiled(INSTALLER_NAME, (_, response) => response.end(Buffer.concat([INSTALLER, INSTALLER]))),
  ];
  const app = user.open({ offers: [...offers] });
  await app.start();
  user.seen();
  for (let check = 0; check < offers.length; check += 1) await app.updater.check();
  await app.updater.open();
  await app.launcher.stop(() => app.updater.installOnClose());
  assert.deepEqual(user.seen(), ['server ended 0']);
});

test('A6: the older application refuses the newer database and puts back the copy from before the update', { skip }, async (t) => {
  const user = await used(t, 'older', '2.4.0.8');
  installVersion(NEXT);
  const newer = user.open();
  await newer.start();
  await newer.launcher.stop();
  user.seen();
  installVersion('2.4.0.8');
  const older = user.open();
  await older.start();
  assert.deepEqual(user.seen(), ['starting', 'rollback']);
  await older.launcher.restoreDatabase();
  assert.deepEqual(user.seen(), ['starting', 'preparing', 'application']);
});

test('A7: a server that does not answer, or cannot count, keeps running, and closing asks', { skip }, async (t) => {
  const user = await used(t, 'silent');
  const silent = `const on = process.on.bind(process);
process.on = (event, listener) => on(event, event !== 'message' ? listener
  : (message) => { if (!['activity', 'stop-if-idle'].includes(message?.type)) listener(message); });`;
  // The gate counts through this Map method; nothing else in the first seconds of a server does with these kinds.
  const throwing = `const values = Map.prototype.values;
const on = process.on.bind(process);
process.on = (event, listener) => on(event, event !== 'message' ? listener : (message) => {
  if (['activity', 'stop-if-idle'].includes(message?.type)) Map.prototype.values = () => { throw new Error('count failed'); };
  try { listener(message); } finally { Map.prototype.values = values; }
});`;
  for (const [name, source] of Object.entries({ silent, throwing })) {
    const app = user.open({ nodeOptions: preload(name, source), timeouts: { answerTimeoutMs: 1000 } });
    await app.start();
    await app.updater.check();
    user.seen();
    await app.updater.open();
    assert.deepEqual(user.seen(), ['tell busy'], name);
    assert.ok(await healthy(app.servers[0]), name);
    let asked = 0;
    assert.equal(await app.launcher.mayClose(async () => { asked += 1; return false; }), false);
    assert.equal(asked, 1);
    await app.launcher.stop(() => app.updater.installOnClose());
    assert.deepEqual(user.seen(), ['server ended 0'], name);
  }
  assert.equal(fs.existsSync(`${user.installer}.ran`), false);
});

test('A10: a version whose server cannot start still gets the next one, from its error page', { skip }, async (t) => {
  const user = await used(t, 'broken');
  const app = user.open({ nodeOptions: preload('broken', "process.exit(9);") });
  await app.start();
  assert.deepEqual(user.seen(), ['starting', 'error:desktop_start_failed']);
  await app.updater.check();
  assert.deepEqual(app.updater.offered(), { version: NEXT, manual: false });
  await app.updater.open();
  assert.deepEqual(user.seen(), [`notify ready ${NEXT}`, 'installer reopen', 'quit']);
});

test('A11: no space is found before the stop; an installer that fails leaves the application running, twice at most', { skip }, async (t) => {
  const user = await used(t, 'limits');
  const app = user.open({ startInstaller: async () => { throw new Error('spawn EACCES'); } });
  await app.start();
  await app.updater.check();
  user.seen();
  const other = path.join(user.userData, 'data', 'auth.db');
  const { size } = fs.statSync(`${other}-wal`);
  fs.truncateSync(`${other}-wal`, 2 ** 43);
  await app.updater.open();
  fs.truncateSync(`${other}-wal`, size);
  assert.deepEqual(user.seen(), ['tell space']);
  assert.ok(await healthy(app.servers[0]));

  await app.updater.open();
  assert.deepEqual(user.seen(), ['server ended 0', 'installer reopen', 'application', 'tell failed']);
  assert.ok(await healthy(app.servers[1]));
  await app.updater.open();
  user.seen();
  await app.updater.open();
  assert.deepEqual(user.seen(), ['downloads'], 'a third attempt was made');
  await app.launcher.stop(() => app.updater.installOnClose());
  assert.deepEqual(user.seen(), ['server ended 0']);
});

test('A13: a copy that outlasts the start limit finishes once, also when the window closes meanwhile', { skip }, async (t) => {
  const user = await used(t, 'slow');
  installVersion(NEXT);
  const slow = { nodeOptions: preload('slow', 'onCopy(() => block(8000));'), timeouts: { startTimeoutMs: 6000, stopTimeoutMs: 6000 } };
  const closed = user.open(slow);
  const starting = closed.start();
  while (!user.events.includes('preparing')) await new Promise((resolve) => { setTimeout(resolve, 50); });
  await closed.launcher.stop(() => closed.updater.installOnClose());
  await starting;
  assert.deepEqual(user.seen(), ['starting', 'preparing']);
  assert.equal(backups(user).length, 1);
  assert.equal(fs.existsSync(path.join(path.dirname(user.databasePath), 'desktop-preparing')), false, 'the preparation was cut');
  const database = new Database(user.databasePath, { readonly: true });
  assert.equal(database.pragma('integrity_check', { simple: true }), 'ok');
  database.close();

  installVersion('2.4.0.10');
  const waited = user.open(slow);
  await waited.start();
  assert.deepEqual(user.seen(), ['starting', 'preparing', 'application']);
  assert.equal(backups(user).length, 2);
});

test('A13: a server that dies while preparing is the error page, and the next start prepares again', { skip }, async (t) => {
  const user = await used(t, 'dying');
  installVersion(NEXT);
  const app = user.open({ nodeOptions: preload('dying', "onCopy(() => process.kill(process.pid, 'SIGKILL'));") });
  await app.start();
  assert.deepEqual(user.seen(), ['starting', 'preparing', 'error:desktop_start_failed']);
  const again = user.open();
  await again.start();
  assert.deepEqual(user.seen(), ['starting', 'preparing', 'application']);
});
