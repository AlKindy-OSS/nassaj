/**
 * T-2255 S4: the staged Windows folder, still without its window, checked file by file, then its server started on Linux with
 * this host's native modules in place of the Windows ones.
 *
 *   NASSAJ_WINDOWS_STAGE=desktop/release/user/win-unpacked node --import tsx --test <this file>
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadExclusionPolicy } from '../scripts/lib/release-generation/production-closure.mjs';
import { isPublicExportPath } from '../scripts/operator-gate/export-allow-paths.mjs';
import {
  copyStagedRuntime, createProfile, freePort, launcherEnvironment, sandboxedCommand, sandboxUnavailable, signIn, startPackagedServer,
  waitForHealth,
} from '../server/platform/__tests__/packaged-desktop.fixture.mjs';

import { missingComponents } from './component.cjs';
import { allowFile, assertRuntime, assertWindowsBinary, neededPackages, sourceNotice } from './package-windows.mjs';
import { ABSENT_BY_NAME, importedPackages, missingImports, namedPackages, SERVER_CODE } from './runtime-packages.mjs';
import { SCREEN_ASSETS } from './screen-assets.mjs';
import { readSettings } from './settings.cjs';
import { assertInstalledSize, INSTALLED_LIMIT } from './size-gate.mjs';
import { ICON_SIZES, iconImages } from './windows-icon.mjs';
import { assertClientLoads } from './windows-smoke.mjs';

const stage = process.env.NASSAJ_WINDOWS_STAGE && path.resolve(process.env.NASSAJ_WINDOWS_STAGE);
const skip = stage ? false : 'set NASSAJ_WINDOWS_STAGE to a staged win-unpacked folder';
const runtime = stage && path.join(stage, 'resources', 'runtime');
const DESKTOP = path.dirname(fileURLToPath(import.meta.url));
const readRoot = (file) => JSON.parse(fs.readFileSync(path.join(DESKTOP, '..', file), 'utf8'));
const lock = readRoot('package-lock.json');
const policy = loadExclusionPolicy(readRoot('scripts/release-excluded-packages.json'));
/** Windows allows 259 characters; the longest folder of the installer is C:\Users\<20 characters>\AppData\Local\Programs\Nassaj.old. */
const MAX_INSTALLED_PATH = 259 - 64;

test('the folder holds the launcher, the server, its own Node and nothing private', { skip }, () => {
  assert.deepEqual(fs.readdirSync(path.join(stage, 'resources')).sort(), ['desktop.json', 'launcher', 'nassaj.ico', 'runtime']);
  const native = [];
  for (const entry of fs.readdirSync(stage, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    assert.ok(allowFile(entry.name, entry.isSymbolicLink()), file);
    if (entry.name.endsWith('.node') || entry.name.endsWith('.exe')) {
      if (entry.name.endsWith('.node') || path.dirname(file) === runtime) {
        assertWindowsBinary(file, fs.readFileSync(file));
      }
      native.push(entry.name);
    }
  }
  for (const name of ['better_sqlite3.node', 'conpty.node', 'node.exe']) assert.ok(native.includes(name), name);
  for (const file of ['LICENSE', 'NOTICE', 'SOURCE.txt', 'LICENSE.node.txt', 'EXTERNAL_PACKAGES.json']) assert.ok(fs.existsSync(path.join(runtime, file)), file);
});

test('no package whose licence forbids it is shipped, and the launcher knows what to fetch', { skip }, () => {
  for (const name of policy.names) assert.ok(!fs.existsSync(path.join(runtime, 'node_modules', name)), name);
  const shipped = Object.keys(lock.packages)
    .filter((entry) => policy.isExcluded(entry.split('node_modules/').at(-1)) && fs.existsSync(path.join(runtime, entry)));
  assert.deepEqual(shipped, []);
  const [sdk, ...others] = missingComponents(runtime);
  assert.deepEqual(others, []);
  assert.equal(sdk.name, '@anthropic-ai/claude-agent-sdk');
  assert.equal(new URL(sdk.tarballUrl).origin, 'https://registry.npmjs.org');
  assert.match(sdk.integrity, /^sha512-/);
});

test('only public files are staged, with the address of their source', { skip }, async (t) => {
  const { version } = JSON.parse(fs.readFileSync(path.join(runtime, 'package.json'), 'utf8'));
  const { commit } = JSON.parse(fs.readFileSync(path.join(runtime, 'dist-server/BUILD_PROVENANCE.json'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(runtime, 'SOURCE.txt'), 'utf8'), sourceNotice({ version, commit }));
  const own = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-own-files-'));
  t.after(() => fs.rmSync(own, { recursive: true, force: true }));
  for (const absent of ['shared', 'scripts', 'package-lock.json', '.nassaj-local-preview', 'dist-server/node_modules']) {
    assert.ok(!fs.existsSync(path.join(runtime, absent)), absent);
  }
  assert.deepEqual(fs.readdirSync(path.join(runtime, 'server')).sort(), ['assets', 'bin', 'governance', 'harness-locks']);
  for (const folder of ['server', 'public']) {
    for (const entry of fs.readdirSync(path.join(runtime, folder), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.relative(runtime, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, '/');
      assert.ok(isPublicExportPath(file), file);
      fs.cpSync(path.join(runtime, file), path.join(own, file));
    }
  }
  // The gate itself is private, so a public checkout stages without it.
  const gate = await import('../scripts/operator-gate/leak-rules.mjs').catch(() => null);
  if (!gate) return t.diagnostic('leak gate not in this checkout');
  assert.deepEqual(gate.scanTree(own), []);
});

test('the icon for the window and the installer has every size', { skip }, () => {
  const images = iconImages(fs.readFileSync(path.join(stage, 'resources', 'nassaj.ico')));
  assert.deepEqual(images.map(({ size }) => size), ICON_SIZES);
});

test('the folder says which copy it is, and follows the public releases (A14)', { skip }, () => {
  const { version } = JSON.parse(fs.readFileSync(path.join(runtime, 'package.json'), 'utf8'));
  const settings = readSettings(path.join(stage, 'resources'));
  assert.deepEqual([settings.fourPartVersion, settings.testBuild, settings.feed],
    [version, stage.includes(`${path.sep}test${path.sep}`), 'https://github.com/AlKindy-OSS/nassaj']);
});

test('Z5: the whole folder stays below the limit of an installed copy', { skip }, (t) => {
  t.diagnostic(`${assertInstalledSize(stage)} bytes`);
});

test('no file is too deep for the folders of the installer', { skip }, () => {
  const deep = fs.readdirSync(stage, { recursive: true }).filter((file) => file.length > MAX_INSTALLED_PATH);
  assert.deepEqual(deep, []);
});

/** The staged folder outside the repository, whose own packages would hide a missing one. */
function outsideRepository(t) {
  const scratch = fs.mkdtempSync('/var/tmp/nassaj-desktop-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  return { scratch, app: path.join(scratch, 'stage', 'resources', 'runtime') };
}

test('Z1: every import of the staged server is met inside the folder, and each needed package is missed when it is gone', { skip }, async (t) => {
  const { app } = outsideRepository(t);
  fs.cpSync(runtime, app, { recursive: true });
  const packages = await neededPackages(app, lock, policy);
  assert.ok((await assertRuntime(app, packages)) <= INSTALLED_LIMIT);

  const away = path.join(app, '..', 'away');
  const without = async (entry, check) => {
    fs.renameSync(path.join(app, entry), away);
    try { await check(); } finally { fs.renameSync(away, path.join(app, entry)); }
  };
  const direct = [...(await importedPackages(app, SERVER_CODE)).keys()].filter((name) => !ABSENT_BY_NAME.includes(name));
  for (const name of direct) {
    await without(`node_modules/${name}`, async () => {
      const missing = await missingImports(app, SERVER_CODE, { allowed: ABSENT_BY_NAME });
      assert.ok(missing.some((line) => line.startsWith(name)), `${name} is gone, but the check says: ${missing}`);
    });
  }
  // What a package loads by a computed name is known from the lock file alone.
  for (const entry of packages) await without(entry, () => assert.rejects(assertRuntime(app, packages), new RegExp(`^${entry}$`, 'm')));
  t.diagnostic(`${direct.length} direct packages, ${packages.length} in all`);
});

test('Z1: a package that the server only names in a text is shipped, or known not to be loaded', { skip }, () => {
  const absent = Object.entries({ ...lock.packages[''].dependencies, ...lock.packages[''].optionalDependencies })
    .map(([name]) => name).filter((name) => !fs.existsSync(path.join(runtime, 'node_modules', name)));
  // The component, and a word in the rules for agents about a tool of the project itself.
  assert.deepEqual([...namedPackages(runtime, SERVER_CODE, absent).keys()].sort(), ['@anthropic-ai/claude-agent-sdk', 'vite']);
});

test('Z1: the launcher finds each of its own files', { skip }, async (t) => {
  const launcher = path.join(outsideRepository(t).scratch, 'launcher');
  fs.cpSync(path.join(stage, 'resources', 'launcher'), launcher, { recursive: true });
  const check = () => missingImports(launcher, ['.'], { allowed: [] });
  assert.deepEqual(await check(), []);
  const page = fs.readFileSync(path.join(launcher, 'screen/index.html'), 'utf8');
  const named = [...page.matchAll(/(?:src|href)="([^"]+)"/g)].map(([, file]) => file);
  for (const file of [...named, ...Object.keys(SCREEN_ASSETS).map((name) => `assets/${name}`)]) {
    assert.ok(fs.existsSync(path.join(launcher, 'screen', file)), file);
  }
  assert.deepEqual(fs.readdirSync(launcher).filter((name) => /\.(?:test|fixture)\./.test(name)), []);
  for (const file of fs.readdirSync(launcher).filter((name) => name.endsWith('.cjs') && name !== 'main.cjs')) {
    fs.renameSync(path.join(launcher, file), path.join(launcher, 'away'));
    assert.ok((await check()).some((line) => line.includes(path.parse(file).name)), file);
    fs.renameSync(path.join(launcher, 'away'), path.join(launcher, file));
  }
});

/** The staged folder in the sandbox, with this host's programs in place of the Windows ones. */
function runnableHere(t) {
  const layout = outsideRepository(t);
  copyStagedRuntime(runtime, layout.app);
  return layout;
}

test('Z2: the staged server signs in, serves its page, saves a file, opens a terminal and stops', { skip: skip || sandboxUnavailable() || false }, async (t) => {
  const layout = runnableHere(t);
  const profile = createProfile(layout.scratch);
  const server = startPackagedServer(layout, launcherEnvironment(profile, await freePort()));
  t.after(() => server.kill());
  const health = await waitForHealth(server);
  assert.equal(health.updateMode, 'desktop');
  assert.ok('desktopIdentitySha256' in health, 'the build constant must select the desktop profile');
  await assertClientLoads(`http://127.0.0.1:${server.port}`);

  const { call, token } = await signIn(server, profile);
  const accepted = async (response) => {
    assert.ok(response.ok, `${response.status} ${await response.clone().text()}${server.output().slice(-1500)}`);
    return response.json();
  };
  const { project: { projectId } } = await accepted(await call('/api/projects/create-project', { method: 'POST', body: { path: profile.project } }));
  const note = { filePath: path.join(profile.project, 'note.txt'), content: 'saved by the small runtime' };
  await accepted(await call(`/api/projects/${projectId}/file`, { method: 'PUT', body: note }));
  assert.equal(fs.readFileSync(note.filePath, 'utf8'), note.content);
  assert.match((await accepted(await call('/api/settings/push/vapid-public-key'))).publicKey, /^[\w-]{80,}$/);

  const { terminal } = await accepted(await call('/api/terminals', { method: 'POST', body: { cwd: profile.project } }));
  await readInTerminal(`ws://127.0.0.1:${server.port}/terminal?token=${encodeURIComponent(token)}`, terminal.id, 'cat note.txt\r', note.content);

  server.child.send({ type: 'shutdown' });
  assert.deepEqual(await server.exited, { code: 0, signal: null });
  assert.doesNotMatch(server.output(), /ERR_MODULE_NOT_FOUND|Cannot find (module|package)/);
});

/** Type `line` into the terminal and wait until it shows `expected`. */
function readInTerminal(url, terminalId, line, expected) {
  return new Promise((resolve, reject) => {
    let output = '';
    const socket = new WebSocket(url);
    const deadline = setTimeout(() => { socket.close(); reject(new Error(`the terminal showed: ${output}`)); }, 30_000);
    socket.onopen = () => socket.send(JSON.stringify({ type: 'init', terminalId, cols: 120, rows: 30 }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.type === 'attached') socket.send(JSON.stringify({ type: 'input', data: line }));
      if (message.type === 'output') output += message.data;
      if (!output.includes(expected)) return;
      clearTimeout(deadline);
      socket.close();
      resolve();
    };
  });
}

for (const what of ['modules', 'rare']) {
  test(`Z2: windows-probe.mjs ${what} passes on the staged folder`, { skip: skip || sandboxUnavailable() || false }, (t) => {
    const layout = runnableHere(t);
    const { home } = createProfile(layout.scratch);
    const { command, args } = sandboxedCommand(layout, [path.join(DESKTOP, 'windows-probe.mjs'), what, path.join(layout.scratch, 'stage')], [DESKTOP]);
    const env = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: home, USERPROFILE: home, TMPDIR: home, NASSAJ_DISPOSABLE_PROFILE: '1' };
    const { status, stdout, stderr } = spawnSync(command, args, { env, encoding: 'utf8', timeout: 240_000 });
    assert.equal(status, 0, `${stdout}\n${stderr}`.slice(-6000));
    t.diagnostic(stdout.split('\n')[0]);
  });
}
