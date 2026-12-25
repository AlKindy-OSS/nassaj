/**
 * The Windows installer (ADR-276 S7, D4): a staged folder with its window in, Nassaj-Setup-x64.exe out,
 * with the nassaj-windows.json that the updater reads (feed.cjs). Runs on Windows: NSIS starts its own output.
 *
 *   npm run installer:win -- <staged folder> [--as-older <four-part version>] [--feed http://127.0.0.1:<port>/<path>]
 *
 * --as-older packs the same test folder as an earlier version, so that an update can be tried on it;
 * --feed names the releases that this test installer follows, on this computer.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { desktopVersion } from './desktop-version.cjs';
import { APP_ID, BUILD_MARK, FEED_FILE, INSTALLER_NAME } from './product.cjs';
import { readSettings, writeSettings } from './settings.cjs';
import { assertInstalledSize, assertSize, INSTALLER_LIMIT, measureParts } from './size-gate.mjs';
import { assertWindow } from './window-folder.mjs';
import { stagedExecutable } from './windows-program.mjs';

const DESKTOP = path.dirname(fileURLToPath(import.meta.url));
/** The code of electron-builder asks for a version of Electron even for a prepared folder; nothing of it is used or fetched. */
const UNUSED_ELECTRON_VERSION = '45.8.2';

export function installerConfig({ version, testBuild, icon, output, project = DESKTOP }) {
  return {
    electronVersion: UNUSED_ELECTRON_VERSION,
    appId: APP_ID, productName: 'Nassaj', directories: { output },
    extraMetadata: { version: desktopVersion(version) },
    copyright: BUILD_MARK[testBuild ? 'test' : 'user'],
    win: { icon, requestedExecutionLevel: 'asInvoker' },
    // Without a provider electron-builder writes no latest.yml; the launcher reads our own file.
    publish: null,
    nsis: {
      artifactName: INSTALLER_NAME,
      uninstallDisplayName: `Nassaj ${version}${testBuild ? ' (test)' : ''}`,
      oneClick: true, perMachine: false, packElevateHelper: false, runAfterFinish: true,
      createDesktopShortcut: true, createStartMenuShortcut: true, shortcutName: 'Nassaj',
      deleteAppDataOnUninstall: false,
      // Updates are full downloads (ADR-276 D8), so there is no block map to build or to publish.
      differentialPackage: false,
      installerLanguages: ['en_US', 'ar_SA'],
      include: path.join(project, 'installer.nsh'),
    },
  };
}

/** Write what the launcher reads before it downloads, from the bytes of the installer itself; returns the installer. */
export function describeInstaller(output, { version }) {
  const installer = path.join(output, INSTALLER_NAME);
  if (!fs.statSync(installer, { throwIfNoEntry: false })?.size) throw new Error(`${INSTALLER_NAME} was not built`);
  if (fs.existsSync(path.join(output, 'latest.yml'))) throw new Error('electron-builder wrote a latest.yml, which nothing reads');
  const bytes = fs.readFileSync(installer);
  const sha512 = createHash('sha512').update(bytes).digest('base64');
  const description = { version: desktopVersion(version), fourPartVersion: version, file: INSTALLER_NAME, size: bytes.length, sha512 };
  fs.writeFileSync(path.join(output, FEED_FILE), `${JSON.stringify(description, null, 2)}\n`);
  return installer;
}

/** What the staged files say about themselves, so no option can mislabel an installer; refuses an incomplete or unfit folder. */
async function describeStage(stage) {
  await stagedExecutable(stage);
  const resources = path.join(stage, 'resources');
  const { fourPartVersion, testBuild } = readSettings(resources);
  const { version } = JSON.parse(fs.readFileSync(path.join(resources, 'runtime', 'package.json'), 'utf8'));
  if (version !== fourPartVersion) throw new Error(`desktop.json says ${fourPartVersion}, the server is ${version}`);
  assertWindow(stage, testBuild);
  assertInstalledSize(stage);
  return { version, testBuild, icon: path.join(resources, 'nassaj.ico') };
}

/** An update needs a lower version to start from; only a test build may pretend to be one. */
export function assertOlder(older, { version, testBuild }) {
  const [wanted, staged] = [older, version].map((text) => desktopVersion(text).split('.').map(Number));
  const first = wanted.findIndex((part, index) => part !== staged[index]);
  if (!testBuild) throw new Error('Only a test build can be packed as an older version');
  if (first < 0 || wanted[first] > staged[first]) throw new Error(`${older} is not an older version than ${version}`);
}

/** Run `work` while the staged folder says that it is `version` and follows `feed`; its own settings return afterwards. */
async function withSettings(stage, { version, testBuild, feed }, work) {
  const resources = path.join(stage, 'resources');
  const own = path.join(resources, 'desktop.json');
  const saved = fs.readFileSync(own);
  try {
    writeSettings(resources, { version, testBuild, feed });
    return await work();
  } finally {
    fs.writeFileSync(own, saved);
  }
}

/** A project for electron-builder that names no other package, so that it can fetch none. */
function createProject() {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-pack-'));
  const { name, productName, description, author, license } = JSON.parse(fs.readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name, productName, description, author, license, private: true, version: '0.0.1' }));
  for (const file of ['installer.nsh', 'installer-extract.nsh']) fs.copyFileSync(path.join(DESKTOP, file), path.join(project, file));
  return project;
}

async function pack(stage, source, output) {
  const { Arch, Platform, build } = await import('electron-builder');
  fs.rmSync(output, { recursive: true, force: true });
  const project = createProject();
  try {
    await build({
      projectDir: project, prepackaged: stage, publish: 'never', targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64),
      config: installerConfig({ ...source, output, project }),
    });
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
  const installer = describeInstaller(output, source);
  const size = assertSize('The installer', fs.statSync(installer).size, INSTALLER_LIMIT, measureParts(stage));
  console.log(`${INSTALLER_NAME}: ${size} bytes`);
  return installer;
}

/** Pack a complete staged folder; `older` and `feed` are for test builds. */
export async function buildInstaller(stage, { older, feed } = {}) {
  const source = await describeStage(stage);
  if (older !== undefined) assertOlder(older, source);
  const kind = source.testBuild ? 'test' : 'user';
  const output = path.join(DESKTOP, 'release', `${kind}-installer${older === undefined ? '' : '-older'}`);
  const packed = { ...source, version: older ?? source.version };
  return withSettings(stage, { ...packed, feed }, () => pack(stage, packed, output));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { positionals: [stage], values } = parseArgs({ allowPositionals: true, options: { 'as-older': { type: 'string' }, feed: { type: 'string' } } });
  if (!stage) throw new Error('Name the staged folder');
  console.log(await buildInstaller(path.resolve(stage), { older: values['as-older'], feed: values.feed }));
}
