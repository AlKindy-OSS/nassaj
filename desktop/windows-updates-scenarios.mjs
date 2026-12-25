/**
 * What a user goes through with updates (ADR-276 D8), as independent parts. Each part brings the computer
 * into the state that it needs, so it can run alone or after any other. `world` is the computer (or its
 * stand-in on Linux), the feed, the patient model, the user and the list of results.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { signedIn, prepareAccount } from './window/test/account.mjs';
import { chooseModel, closeNotices, composer, isSignedIn, signIn } from './window/test/pages.mjs';
import { until } from './window/test/session.mjs';
import { EXIT_CODES } from './windows-installer-running.mjs';
import { createOwner } from './windows-smoke.mjs';
import { assertOrder, laterVersion } from './windows-updates-computer.mjs';
import { startConnection } from './windows-updates-network.mjs';
import { Unproven } from './windows-updates-results.mjs';
import { send } from './windows-updates-send.mjs';

/** The words of dialogs.cjs in English, which every start of the tests asks for. */
const SAYS = { restart: 'Restart now', later: 'Later', ok: 'OK', stay: 'Stay open', stop: 'Close and stop the task', busy: 'Nassaj is running a task', damaged: 'The downloaded file has changed' };
const DATABASE_PROBLEM = /SQLITE_|malformed|disk image/i;
const TURN_MS = 120_000;
const SETTLE_MS = 15_000;
/** Longer than two idle checks of updater.cjs. */
const REMINDER_MS = 12_000;
/** The launcher tries a component again every 15 seconds. */
const COMPONENT_MS = 90_000;
/** The server's own limit for its end, and a moment to see it. */
const SERVER_END_S = 22;

// --- The user

const text = (page) => page.evaluate(() => document.body.innerText);
const shows = (page, words) => until(`"${words}" on the page`, async () => (await text(page)).includes(words), TURN_MS);

/** Begin a turn that runs until `finish`; returns once the answer grows. */
async function startTurn(page, model) {
  const name = randomBytes(4).toString('hex');
  await send(page, `run-${name}`);
  await shows(page, `part-${name}-1`).catch(async (error) => {
    const [waiting, shown] = [await composer(page).inputValue(), await text(page)];
    throw new Error(`${error.message}; the message is ${shown.includes(`run-${name}`) ? '' : 'NOT '}on the page; in the box: "${waiting}"; the page ends: ${shown.slice(-600)}`, { cause: error });
  });
  return {
    name,
    /** The turn must end like any other: its last word arrives. */
    async finish(on = page) {
      model.release(name);
      await shows(on, `end-${name}`);
    },
  };
}

/**
 * Close the window with nothing running. A turn that has just shown its last word can count as running for a
 * moment longer; then the user is asked, stays, and closes again.
 */
async function leave(nassaj) {
  await nassaj.disconnect();
  for (const deadline = Date.now() + SETTLE_MS; ; await delay(1000)) {
    await nassaj.pressX();
    if (await until('the answer to the X', async () => (await nassaj.asks(SAYS.stay) ? 'asked' : nassaj.notes('quit').length && 'left')) === 'left') return;
    assert.ok(Date.now() < deadline, 'Something still runs long after the turn ended');
    await nassaj.press(SAYS.stay);
  }
}

async function close(nassaj) {
  await leave(nassaj);
  await nassaj.ended();
}

/** The first use of the older version: the component, the owner, a project and a chat. Its data is kept for the other parts. */
async function useForTheFirstTime({ computer, model, user }) {
  await computer.assertUntouched();
  await computer.installOlder();
  const nassaj = await computer.open();
  await createOwner(nassaj, user.credentials);
  const page = await nassaj.application();
  const { origin } = new URL(page.url());
  fs.mkdirSync(computer.project, { recursive: true });
  await prepareAccount({ origin, credentials: user.credentials, project: computer.project, model });
  await page.reload();
  await signIn(page, user.credentials);
  await chooseModel(page);
  const turn = await startTurn(page, model);
  await turn.finish();
  await close(nassaj);
  Object.assign(user, { port: new URL(origin).port, turn: turn.name });
  computer.keepData();
  fs.writeFileSync(`${computer.saved}.json`, JSON.stringify(user));
}

/** An installed, used and closed Nassaj; `older`: exactly the older version with its own data. */
async function begin(world, { older = false } = {}) {
  const { computer, feed, user } = world;
  feed.offer(null);
  feed.mend();
  await computer.endEverything();
  const isClean = computer.beginPart();
  if (!fs.existsSync(`${computer.saved}.json`)) return useForTheFirstTime(world);
  Object.assign(user, JSON.parse(fs.readFileSync(`${computer.saved}.json`, 'utf8')));
  world.secrets.push(user.credentials.password);
  if (computer.isInstalled() && isClean && (!older || computer.isOlder())) return undefined;
  await computer.installOlder();
  return computer.restoreData();
}

/** The page of the application with the same address and sign-in, and the chat of the first use. */
async function assertSameUser({ user }, nassaj) {
  const page = await nassaj.application();
  assert.ok(await isSignedIn(page), 'It asks for the password again');
  const { origin, port } = new URL(page.url());
  assert.equal(port, user.port, 'Another port');
  const call = await signedIn(origin, user.credentials);
  const projects = await call('GET', '/api/projects');
  const sessions = projects.flatMap((project) => project.sessions ?? []);
  const histories = await Promise.all(sessions.map(({ id }) => call('GET', `/api/providers/sessions/${id}/messages`)));
  assert.ok(histories.some((history) => JSON.stringify(history).includes(`end-${user.turn}`)), 'The chat of the first use is gone');
  await closeNotices(page);
  return page;
}

async function open(world, options) {
  const nassaj = await world.computer.open(options);
  return { nassaj, page: await assertSameUser(world, nassaj) };
}


/** Offer the newer installer as `count` versions later, so that every part has a version that was never tried. */
function offer({ computer, feed }, count = 0) {
  const version = laterVersion(computer.newer.version, count);
  feed.offer(version, computer.newer.file);
  return version;
}

/** Run `work` and prove that no installer was started or counted, and that the server is still the same. */
async function withoutUpdate({ computer }, work) {
  const before = { attempts: computer.attempts(), server: await computer.server() };
  await work();
  assert.equal(await computer.installersRunning(), 0, 'An installer runs');
  assert.deepEqual({ attempts: computer.attempts(), server: await computer.server() }, before, 'An installation was begun');
}

/** After the installer: the published version, listed once, complete, and the same user. */
async function assertUpdated(world, nassaj) {
  const { computer } = world;
  const page = await assertSameUser(world, nassaj);
  assert.equal(computer.serverVersion(), computer.newer.version);
  await computer.assertOneCopy(computer.newer.version);
  assert.equal(await computer.runningCount(), 1);
  return page;
}

async function assertCleanOrder({ computer }, watch) {
  const seen = await watch.result;
  assert.equal(await computer.checkDatabase(), 'ok');
  assert.doesNotMatch(computer.serverLog(), DATABASE_PROBLEM);
  return `${assertOrder(seen)}; the database is whole`;
}

// --- The parts

async function installerByHand({ computer }, turn, page) {
  const assertSameFiles = computer.rememberFiles();
  const server = await computer.server();
  assert.equal(await computer.cancelInstaller(), EXIT_CODES.cancelled, 'Another exit code than that of Cancel');
  assertSameFiles();
  assert.equal(await computer.server(), server, 'The server was ended');
  assert.ok(!(await text(page)).includes(`end-${turn.name}`), 'The turn had ended before Cancel');
  await turn.finish();
  return 'the installer waited, asked, and left after Cancel with code 1; no file changed; the turn went on and ended normally';
}

async function windowLostWhileStopping({ computer, model }, nassaj, page) {
  await startTurn(page, model);
  const assertSameFiles = computer.rememberFiles();
  await nassaj.disconnect();
  await nassaj.pressX();
  await nassaj.question(SAYS.stop);
  await nassaj.press(SAYS.stop);
  await until('the windows leave', () => nassaj.notes('quit').length > 0);
  if (!await computer.server()) throw new Unproven('the server had ended before Nassaj.exe could be killed');
  const seconds = await computer.loseWindow(nassaj);
  assert.ok(seconds <= SERVER_END_S, `The server needed ${seconds} s`);
  assertSameFiles();
  assert.equal(await computer.checkDatabase(), 'ok');
  return `launcher and server ended by themselves ${seconds} s after Nassaj.exe was killed; no file changed, the database is whole`;
}

/** A8 */
async function running(world, check) {
  await begin(world);
  const { nassaj, page } = await open(world);
  const turn = await startTurn(page, world.model);
  if (!await check('A8 installer by hand during a turn', () => installerByHand(world, turn, page))) await turn.finish();
  await check('A8 Nassaj.exe killed while its server stops', () => windowLostWhileStopping(world, nassaj, page));
}

async function byteChangedOnTheWay({ computer, feed }, nassaj, version) {
  await withoutUpdate({ computer }, async () => {
    await until('the download', () => feed.downloads() > 0, TURN_MS);
    await until('its refusal', () => nassaj.updateLog().some((line) => line.includes('the check failed')));
  });
  assert.equal(fs.existsSync(computer.download(version)), false, 'The wrong file stayed');
  assert.deepEqual(nassaj.notes('notification-sent'), [], 'It was announced');
  return `refused: ${nassaj.updateLog().at(-1)}; not kept, not announced`;
}

/** Change the file after the first look at it, which takes about as long as here, and before the look after the server's end. */
async function changeDuringStop({ computer }, nassaj, version) {
  const from = Date.now();
  await computer.isIntact(version);
  const lookMs = Date.now() - from;
  const lines = nassaj.updateLog().length;
  await nassaj.press(SAYS.restart);
  await until('the start of the installation', () => nassaj.updateLog().slice(lines).some((line) => line.includes(`installing ${version}`)));
  await delay(2 * lookMs);
  fs.appendFileSync(computer.download(version), '\0');
}

async function changedBeforeTheInstaller(world, nassaj, version) {
  const { computer } = world;
  const before = { attempts: computer.attempts(), server: await computer.server() };
  await nassaj.disconnect();
  await nassaj.clickNotice();
  await nassaj.question(SAYS.restart);
  await changeDuringStop(world, nassaj, version);
  await nassaj.question(SAYS.damaged);
  assert.equal(computer.attempts(), before.attempts, 'An installer was started');
  if (await computer.server() === before.server) throw new Unproven('the file was changed too early: the server had not been stopped');
  await nassaj.press(SAYS.ok);
  await assertSameUser(world, nassaj);
  return 'the server had stopped for the update and was started again; "the file has changed" was shown; the page works';
}

async function downloadsAgain({ computer, feed }, nassaj, version) {
  assert.equal(fs.existsSync(computer.download(version)), false, 'The changed file stayed');
  feed.downloads();
  await nassaj.wake();
  await until('the new download', () => computer.isIntact(version), TURN_MS);
  return `${feed.downloads()} more download, and the file is the published one`;
}

async function changedAfterTheDownload(world, nassaj, version) {
  const { computer } = world;
  const [attempts, assertSameFiles] = [computer.attempts(), computer.rememberFiles()];
  fs.appendFileSync(computer.download(version), '\0');
  await close(nassaj);
  assert.equal(await computer.installersRunning(), 0);
  assert.equal(computer.attempts(), attempts, 'An installer was started');
  assert.equal(fs.existsSync(computer.download(version)), false, 'The changed file stayed');
  assertSameFiles();
  await close((await open(world)).nassaj);
  return 'closing installed nothing and removed the file; the same version opens again with the same user';
}

/** A4 */
async function damaged(world, check) {
  await begin(world);
  const version = offer(world, 1);
  world.feed.spoil();
  const { nassaj } = await open(world);
  await check('A4 one byte changed in the download', () => byteChangedOnTheWay(world, nassaj, version));
  world.feed.mend();
  await nassaj.wake();
  await nassaj.notice();
  await check('A4 changed between the stop and the installer', () => changedBeforeTheInstaller(world, nassaj, version));
  await check('A4 the next check downloads again', () => downloadsAgain(world, nassaj, version));
  await check('A4 changed after the download', () => changedAfterTheDownload(world, nassaj, version));
}

/** A2, A9 */
async function restart(world, check) {
  const { computer } = world;
  await begin(world, { older: true });
  const version = offer(world);
  const { nassaj } = await open(world);
  await nassaj.notice();
  await nassaj.disconnect();
  const watch = await computer.watchUpdate();
  await check('A2 "Restart now"', async () => {
    await nassaj.clickNotice();
    assert.ok((await nassaj.question(SAYS.restart)).includes(version), 'The question does not name the version');
    const since = Date.now();
    await nassaj.press(SAYS.restart);
    const next = await computer.openedByItself(since);
    await assertUpdated(world, next);
    await close(next);
    return `${version} opened by itself: same port, sign-in, project and chat; one entry, one shortcut in each place`;
  });
  await check('A9 order after "Restart now"', () => assertCleanOrder(world, watch));
}

/** A6 */
async function older(world, check) {
  const { computer } = world;
  await begin(world);
  if (computer.isOlder()) {
    // Alone: let the newer version take the data over first, as after an update.
    computer.stampServer(computer.newer.version);
    await close((await open(world)).nassaj);
  }
  await check('A6 older version over newer data', async () => {
    await computer.installOlder();
    const nassaj = await computer.open();
    const page = await nassaj.screen('rollback');
    await page.locator('#restore').click();
    await assertSameUser(world, nassaj);
    await close(nassaj);
    assert.ok(fs.readdirSync(path.dirname(computer.database)).some((name) => name.includes('.from-')), 'The newer database was not put aside');
    return 'the older version refused the newer database, gave back the copy from before the update, and kept the newer one aside';
  });
}

async function refusedForNewTurn(world, nassaj, page) {
  await nassaj.clickNotice();
  await nassaj.question(SAYS.restart);
  const turn = await startTurn(page, world.model);
  await withoutUpdate(world, async () => {
    await nassaj.press(SAYS.restart);
    await nassaj.question(SAYS.busy);
    await nassaj.press(SAYS.ok);
  });
  await turn.finish();
  await nassaj.question(SAYS.restart);
  await nassaj.press(SAYS.later);
  return 'the turn began behind the open question; "Restart now" was refused with the reason, no installer; the turn ended normally and the question came back';
}

async function returnsOffline(world, connection) {
  const { computer } = world;
  const { installed } = computer.component();
  assert.equal(fs.existsSync(installed), false, 'The update left the component in place, so nothing had to return');
  const nassaj = await computer.open({ env: { HTTPS_PROXY: connection.address } });
  await assertUpdated(world, nassaj);
  assert.ok(fs.existsSync(installed));
  await close(nassaj);
  return `opened without a question and without a connection (${connection.refused()} requests of the server refused)`;
}

/** What an update with another pinned component leaves: the agreement, and an archive that is not the wanted one. */
function outdateComponent({ computer }) {
  const { installed, kept, archives } = computer.component();
  const [wanted] = archives();
  fs.rmSync(installed, { recursive: true });
  fs.renameSync(path.join(kept, wanted), path.join(kept, `${'0'.repeat(64)}.tgz`));
  return wanted;
}

async function waitsForConnection(world, connection) {
  const { computer } = world;
  const wanted = outdateComponent(world);
  const nassaj = await computer.open({ env: { HTTPS_PROXY: connection.address } });
  const page = await nassaj.screen('component');
  await until('the reason', async () => (await page.locator('#component-problem').innerText()).trim());
  const reason = (await page.locator('#component-problem').innerText()).trim();
  assert.equal(await computer.server(), undefined, 'The server did not wait for the component');
  await nassaj.disconnect();
  connection.open();
  await until('the application', () => nassaj.notes('navigated').some((address) => address.startsWith('http://127.0.0.1:')), COMPONENT_MS);
  await assertSameUser(world, nassaj);
  assert.deepEqual(computer.component().archives(), [wanted], 'The old archive stayed');
  await close(nassaj);
  return `the page said "${reason}" and went on without a click once the connection was back; the outdated archive is gone`;
}

/** A7, A1, A9, A12 */
async function closing(world, check) {
  const { computer } = world;
  await begin(world, { older: true });
  offer(world);
  const { nassaj, page } = await open(world);
  await nassaj.notice();
  await check('A7 "Restart now" after a turn began', () => refusedForNewTurn(world, nassaj, page));
  const watch = await computer.watchUpdate();
  const connection = await startConnection();
  try {
    const isInstalled = await check('A1 installed by closing', async () => {
      await close(nassaj);
      const { seconds } = await watch.result;
      assert.equal(await computer.runningCount(), 0, 'Nassaj opened although the user had closed it');
      assert.equal(computer.serverVersion(), computer.newer.version);
      await computer.assertOneCopy(computer.newer.version);
      return `installed in ${seconds} s and stayed closed; one entry, one shortcut in each place; the next check opens it`;
    });
    await check('A9 order after closing', () => assertCleanOrder(world, watch));
    if (!isInstalled) return;
    await check('A1 and A12: opens offline with the same user and component', () => returnsOffline(world, connection));
    await check('A12 offline with another pinned component', () => waitsForConnection(world, connection));
  } finally {
    connection.close();
  }
}

async function readyDuringTurn(world, nassaj, page) {
  const turn = await startTurn(page, world.model);
  await nassaj.notice();
  await withoutUpdate(world, async () => {
    await nassaj.clickNotice();
    await nassaj.question(SAYS.busy);
    await nassaj.press(SAYS.ok);
    await nassaj.pressX();
    await nassaj.question(SAYS.stay);
    await nassaj.press(SAYS.stay);
  });
  assert.ok(nassaj.isRunning());
  assert.ok(!(await text(page)).includes(`end-${turn.name}`), 'The turn had ended before the questions');
  await turn.finish();
  return 'announced during the turn; a click names the running task, closing asks and "Stay open" keeps it; no installer; the turn ended normally';
}

/** The refused click was a wish, so the question comes by itself once the turn is over, and never after "Later". */
async function askedWhenIdle({ computer }, nassaj, version) {
  assert.ok((await nassaj.question(SAYS.restart)).includes(version), 'The question does not name the version');
  await nassaj.press(SAYS.later);
  await delay(REMINDER_MS);
  assert.equal(await nassaj.asks(SAYS.restart), false, 'It came back after "Later"');
  assert.equal(await computer.installersRunning(), 0, 'An installer runs');
  return 'asked by itself once the turn had ended; silent after "Later"';
}

async function crashAfterRefusal(world, nassaj) {
  const { computer, user } = world;
  const before = await computer.server();
  await computer.crashServer();
  await until('the next server', async () => { const pid = await computer.server(); return pid && pid !== before; });
  await until('its answer', () => fetch(`http://127.0.0.1:${user.port}/health`).then(({ ok }) => ok, () => false));
  await assertSameUser(world, nassaj);
  return 'the killed server was replaced by itself below the open page';
}

/** Open Nassaj as soon as the installer works, and see who is there in the end. */
async function openedDuringUpdate(world, nassaj) {
  const { computer } = world;
  const before = computer.serverVersion();
  const watch = await computer.watchUpdate();
  await leave(nassaj);
  await watch.started;
  if (!computer.isInstalled()) throw new Unproven('the old version had left before it could be opened again');
  await computer.open();
  const { restarted, installerCode, seconds } = await watch.result;
  assert.equal(restarted, 0, 'A server was started under the running installer');
  const last = await computer.onlyOne();
  await assertSameUser(world, last);
  // Opened after the installer had looked for a running Nassaj, it can keep the old version in place; both are whole.
  assert.ok([0, EXIT_CODES.oldVersionKept].includes(installerCode), `The installer ended with ${installerCode}`);
  await computer.assertOneCopy(installerCode === 0 ? computer.newer.version : before);
  await close(last);
  return `opened while the installer worked (${seconds} s, code ${installerCode}): no server until it ended, then one Nassaj by itself with the same user`;
}

/** A7, and Nassaj opened again during an update at closing. */
async function busy(world, check) {
  await begin(world);
  const version = offer(world, 2);
  const { nassaj, page } = await open(world);
  await check('A7 ready while a turn runs', () => readyDuringTurn(world, nassaj, page));
  await check('A7 asked once more when the turn has ended', () => askedWhenIdle(world, nassaj, version));
  await check('A7 a later crash of the server', () => crashAfterRefusal(world, nassaj));
  await check('Nassaj opened again during the update', () => openedDuringUpdate(world, nassaj));
}

/** A10 */
async function broken(world, check) {
  const { computer } = world;
  await begin(world);
  const version = offer(world, 3);
  computer.breakServer();
  const nassaj = await computer.open();
  await check('A10 the next version from the error page', async () => {
    const page = await nassaj.screen('error');
    await page.locator('#open-update').waitFor({ timeout: TURN_MS });
    assert.ok((await page.locator('#offer-text').innerText()).includes(version));
    const since = Date.now();
    await page.locator('#open-update').click();
    await nassaj.question(SAYS.restart);
    await nassaj.disconnect();
    const watch = await computer.watchUpdate();
    await nassaj.press(SAYS.restart);
    const next = await computer.openedByItself(since);
    assert.equal((await watch.result).installerCode, 0);
    await assertUpdated(world, next);
    await close(next);
    return 'the server could not start; the page offered the next version, which opened by itself with the same user';
  });
}

/** Run what a cut-off installation left for the next sign-in: it finishes the update and opens Nassaj. */
async function finishAtSignIn(world, command) {
  const { computer } = world;
  const since = Date.now();
  assert.equal(await computer.runCommand(command), 0);
  const nassaj = await computer.openedByItself(since);
  await assertUpdated(world, nassaj);
  await close(nassaj);
}

/** A3, A3b, A3c; the last one needs the empty place that the one before it leaves. */
async function interrupted(world, check) {
  const { computer } = world;
  await begin(world);
  /** A check that failed leaves an installation nobody knows, so the next one gets a new one. */
  const recover = (isPassed) => (isPassed ? undefined : begin(world));
  await recover(await check('A3 installer ended before the old files left', async () => {
    const assertSameFiles = computer.rememberFiles();
    if (!await computer.cutInstallerEarly()) throw new Unproven('the old files had already left');
    assertSameFiles();
    await close((await open(world)).nassaj);
    return 'no file changed; Nassaj opens with the same user';
  }));
  await recover(await check('A3b a file of the old version held open', async () => {
    await computer.updateWithHeldFile();
    await close((await open(world)).nassaj);
    return 'exit code 2, no file changed, nothing waits for the next sign-in; Nassaj opens with the same user';
  }));
  await recover(await check('A3 installer ended after the old files left', async () => {
    await finishAtSignIn(world, await computer.cutInstallerLate());
    return 'the command in RunOnce, run by the test, finished the update and opened Nassaj; same user, one entry; the entry in RunOnce is gone';
  }));
  await check('A3b uninstall while an update waits to be finished', async () => {
    await computer.uninstallWithRecovery();
    return 'no program file, entry, shortcut or RunOnce command is left; the data stayed';
  });
  await check('A3c a file could not be unpacked', async () => {
    await finishAtSignIn(world, await computer.installIncompletely());
    return 'exit code 4 although Nassaj.exe was there; the command stayed in RunOnce, and run by the test it installed the rest and opened Nassaj with the same user';
  });
}

/** Every part with the names of its checks, in the order of a whole run. */
export const PARTS = {
  running: { run: running, checks: ['A8 installer by hand during a turn', 'A8 Nassaj.exe killed while its server stops'] },
  damaged: { run: damaged, checks: ['A4 one byte changed in the download', 'A4 changed between the stop and the installer', 'A4 the next check downloads again', 'A4 changed after the download'] },
  restart: { run: restart, checks: ['A2 "Restart now"', 'A9 order after "Restart now"'] },
  older: { run: older, checks: ['A6 older version over newer data'] },
  closing: { run: closing, checks: ['A7 "Restart now" after a turn began', 'A1 installed by closing', 'A9 order after closing',
    'A1 and A12: opens offline with the same user and component', 'A12 offline with another pinned component'] },
  busy: { run: busy, checks: ['A7 ready while a turn runs', 'A7 asked once more when the turn has ended', 'A7 a later crash of the server', 'Nassaj opened again during the update'] },
  broken: { run: broken, checks: ['A10 the next version from the error page'] },
  interrupted: { run: interrupted, checks: ['A3 installer ended before the old files left', 'A3b a file of the old version held open',
    'A3 installer ended after the old files left', 'A3b uninstall while an update waits to be finished', 'A3c a file could not be unpacked'] },
};
