/**
 * The Windows stager (ADR-276 D4): a clean commit in, the folder of the application without its window
 * out, also as a zip. It compiles nothing native: every binary is a pinned or lock-file download, checked
 * before use. The window is compiled on Windows and added by window-folder.mjs.
 *
 *   npm run stage:win [-- --test-build]     (root and desktop packages installed with `npm ci`)
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import { externalPackagesFromLock } from '../scripts/build-release-generation.mjs';
import { loadExclusionPolicy } from '../scripts/lib/release-generation/production-closure.mjs';
import { isPublicExportPath } from '../scripts/operator-gate/export-allow-paths.mjs';
import { applyCodexSdkImageOnly } from '../scripts/patch-codex-sdk-image-only.mjs';

import { desktopVersion } from './desktop-version.cjs';
import {
  ABSENT_BY_NAME, importedPackages, keepPackages, missingImports, missingPackages, NOT_SHIPPED, runtimePackages,
  SERVER_CODE,
} from './runtime-packages.mjs';
import { copyScreenAssets, SCREEN_ASSETS } from './screen-assets.mjs';
import { writeSettings } from './settings.cjs';
import { assertInstalledSize } from './size-gate.mjs';
import { createIcon } from './windows-icon.mjs';

const DESKTOP = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(DESKTOP);
const NODE_ABI = '137';
const WINDOWS = { os: 'win32', cpu: 'x64' };
const PE_X64 = 0x8664;
/** What the installed server reads beside `dist` and `dist-server`: tracked files of the public export only. */
const RUNTIME_FILES = ['package.json', 'LICENSE', 'NOTICE', 'server/assets', 'server/governance', 'server/harness-locks',
  'server/bin', 'public/api-docs.html', 'public/modelConstants.js'];
const PUBLIC_REPOSITORY = 'https://github.com/AlKindy-OSS/nassaj';
const PINNED = {
  node: {
    url: 'https://nodejs.org/dist/v24.18.1/node-v24.18.1-win-x64.zip',
    sha256: 'ec56b84a7551893ab2324ebdfdc4ab974a63b4781162600b68a1293cc3e53765',
  },
  sqlite: {
    url: `https://github.com/WiseLibs/better-sqlite3/releases/download/v12.6.2/better-sqlite3-v12.6.2-node-v${NODE_ABI}-win32-x64.tar.gz`,
    sha256: '697a0e0cf5068742b6ef01c6c91b6dd7e3a838822ab037e6d6f5cd7508f3ac3e',
  },
};

/** The staged tree is checked by loading it on Windows; Linux may prepare it from prebuilt files. */
export function assertHost({ platform, arch, versions }) {
  if (!['win32', 'linux'].includes(platform) || arch !== 'x64' || versions.modules !== NODE_ABI) {
    throw new Error('Staging the Windows app needs Node 24 x64 on Windows or Linux');
  }
}

/** Both builds must come from this exact clean commit. */
export function assertInputs(client, server, version, commit) {
  for (const [artifact, built] of Object.entries({ client, server })) {
    const matches = built.artifact === artifact && built.version === version && built.commit === commit
      && built.dirty === false && /^[a-f0-9]{64}$/.test(built.buildId);
    if (!matches) throw new Error(`The ${artifact} build has the wrong provenance`);
  }
}

/** False for links and for names that can hold a credential or a database. */
export function allowFile(name, isLink) {
  return !isLink && !/^\.(env|git|npmrc)/i.test(name) && !/\.(pem|key|db|sqlite3?)(-(wal|shm|journal))?$/i.test(name);
}

export function assertWindowsBinary(name, bytes) {
  const header = bytes.length >= 0x40 ? bytes.readUInt32LE(0x3c) : Infinity;
  const isX64 = bytes.length >= header + 6 && bytes.toString('latin1', 0, 2) === 'MZ'
    && bytes.toString('latin1', header, header + 4) === 'PE\0\0' && bytes.readUInt16LE(header + 4) === PE_X64;
  if (!isX64) throw new Error(`${name} is not a Windows x64 binary`);
}

/** A `prebuilds/<system>` folder that Windows x64 never loads. */
export function isForeignPrebuild(relative) {
  const [parent, name] = relative.split('/').slice(-2);
  return parent === 'prebuilds' && name !== 'win32-x64';
}

export function verifyDigest(name, bytes, sha256) {
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error(`${name} does not match its pinned SHA-256`);
  return bytes;
}

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

function readCleanCommit() {
  if (git('status', '--porcelain').trim()) throw new Error('Commit or remove local changes before staging');
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  return { version, commit: git('rev-parse', 'HEAD').trim() };
}

async function download({ url, sha256 }) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return verifyDigest(path.basename(url), Buffer.from(await response.arrayBuffer()), sha256);
}

/** Every entry below `directory` as a forward-slash relative path, folders before their content. */
function* walk(directory, relative = '') {
  for (const entry of fs.readdirSync(path.join(directory, relative), { withFileTypes: true })) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    yield { name, entry };
    if (entry.isDirectory() && fs.existsSync(path.join(directory, name))) yield* walk(directory, name);
  }
}

async function buildApplication({ version, commit }, scratch, runtime) {
  const { buildReleaseCandidate } = await import('../scripts/build-release-candidate.mjs');
  const candidate = path.join(scratch, 'candidate');
  await buildReleaseCandidate({ sourceRoot: ROOT, candidateRoot: candidate, version, commit });
  const provenance = (artifact) => JSON.parse(fs.readFileSync(path.join(candidate, artifact, 'BUILD_PROVENANCE.json'), 'utf8'));
  assertInputs(provenance('client'), provenance('server'), version, commit);
  fs.mkdirSync(runtime);
  fs.renameSync(path.join(candidate, 'client'), path.join(runtime, 'dist'));
  fs.renameSync(path.join(candidate, 'server'), path.join(runtime, 'dist-server'));
  // The build constant that alone selects the desktop profile (C1).
  fs.writeFileSync(path.join(runtime, 'dist-server', 'server', 'bootstrap-release-profile.js'),
    "export const ROOT_ADMISSION_REQUIRED = false;\nexport const PROFILE_ID = 'desktop';\n");
}

/** The offer of the corresponding source that AGPL-3.0 section 6 asks for. */
export function sourceNotice({ version, commit }) {
  return `Nassaj ${version} is free software under AGPL-3.0. See LICENSE and NOTICE.\n\n`
    + `Source: ${PUBLIC_REPOSITORY}/tree/v${version}\nVersion: ${version}\nBuild commit: ${commit}\n`;
}

function copyRuntimeFiles(source, runtime) {
  for (const file of git('ls-files', '-z', '--', ...RUNTIME_FILES).split('\0').filter(Boolean)) {
    if (/(^|\/)(__tests__|__fixtures__)\/|\.test\.[cm]?[jt]sx?$/.test(file) || !isPublicExportPath(file)) continue;
    fs.mkdirSync(path.dirname(path.join(runtime, file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), path.join(runtime, file));
  }
  fs.writeFileSync(path.join(runtime, 'SOURCE.txt'), sourceNotice(source));
}

const readRoot = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));

/** The packages of the lock file that the server loads on Windows, for Windows; no install script runs on this machine. */
async function installPackages(runtime) {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Start the stager with: npm run stage:win');
  const lockFile = path.join(runtime, 'package-lock.json');
  fs.copyFileSync(path.join(ROOT, 'package-lock.json'), lockFile);
  execFileSync(process.execPath, [npm, 'ci', '--omit=dev', '--os=win32', '--cpu=x64', '--ignore-scripts', '--no-audit', '--no-fund'],
    { cwd: runtime, stdio: 'inherit' });
  fs.rmSync(lockFile);
  await applyCodexSdkImageOnly(runtime);
  const lock = readRoot('package-lock.json');
  const exclusions = loadExclusionPolicy(readRoot('scripts/release-excluded-packages.json'));
  const packages = await neededPackages(runtime, lock, exclusions);
  keepPackages(runtime, packages);
  // The release's exclusion policy: such a package is never shipped, the launcher fetches the pinned version.
  fs.writeFileSync(path.join(runtime, 'EXTERNAL_PACKAGES.json'), `${JSON.stringify(externalPackagesFromLock(lock, exclusions), null, 2)}\n`);
  return packages;
}

/** The lock paths of what the compiled server of `runtime` needs on Windows. */
export async function neededPackages(runtime, lock, { isExcluded }) {
  const names = [...(await importedPackages(runtime, SERVER_CODE)).keys()].filter((name) => name !== NOT_SHIPPED);
  return runtimePackages(lock, names, { isExcluded, platform: WINDOWS });
}

async function addPinnedBinaries(scratch, runtime) {
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(await download(PINNED.node));
  const folder = path.basename(PINNED.node.url, '.zip');
  for (const [from, to] of [['node.exe', 'node.exe'], ['LICENSE', 'LICENSE.node.txt']]) {
    fs.writeFileSync(path.join(runtime, to), await zip.file(`${folder}/${from}`).async('nodebuffer'));
  }
  const archive = path.join(scratch, 'sqlite.tar.gz');
  fs.writeFileSync(archive, await download(PINNED.sqlite));
  execFileSync('tar', ['-xzf', archive, '-C', path.join(runtime, 'node_modules', 'better-sqlite3')]);
}

/** Remove what must not ship, then prove that every program file left is for Windows x64. */
function sealRuntime(runtime) {
  for (const { name, entry } of walk(runtime)) {
    if (isForeignPrebuild(name) || !allowFile(entry.name, entry.isSymbolicLink())) {
      fs.rmSync(path.join(runtime, name), { recursive: true });
    }
  }
  for (const { name } of walk(runtime)) {
    if (name.endsWith('.node') || name === 'node.exe') assertWindowsBinary(name, fs.readFileSync(path.join(runtime, name)));
  }
}

/** Z1 and Z5 of ADR-276 on the finished folder: nothing needed is missing, and nothing large came back. */
export async function assertRuntime(runtime, packages) {
  const assertNone = (missing) => { if (missing.length) throw new Error(`The runtime lacks:\n${missing.join('\n')}`); };
  assertNone(missingPackages(runtime, packages));
  assertNone(await missingImports(runtime, SERVER_CODE, { allowed: ABSENT_BY_NAME }));
  return assertInstalledSize(runtime);
}

/** What is in git of the launcher, without its tests: `*.cjs` of this folder and its page. */
function copyLauncher(launcher) {
  copyScreenAssets();
  const own = git('ls-files', '-z', '--', 'desktop/*.cjs', 'desktop/screen').split(' ')
    .filter((file) => /^desktop\/([^/]+\.cjs|screen\/.+)$/.test(file) && !/\.(test|fixture)\.cjs$/.test(file))
    .map((file) => file.slice('desktop/'.length));
  for (const file of [...own, ...Object.keys(SCREEN_ASSETS).map((name) => `screen/assets/${name}`)]) {
    fs.mkdirSync(path.dirname(path.join(launcher, file)), { recursive: true });
    fs.copyFileSync(path.join(DESKTOP, file), path.join(launcher, file));
  }
}

/** Lay out the application folder of PROTOCOL.md around the finished runtime; returns that folder. */
async function assemble({ version }, runtime, testBuild) {
  const output = path.join(DESKTOP, 'release', testBuild ? 'test' : 'user');
  const stage = path.join(output, 'win-unpacked');
  const resources = path.join(stage, 'resources');
  fs.rmSync(output, { recursive: true, force: true });
  fs.mkdirSync(resources, { recursive: true });
  fs.renameSync(runtime, path.join(resources, 'runtime'));
  copyLauncher(path.join(resources, 'launcher'));
  // The installer is built elsewhere, from this folder alone.
  writeSettings(resources, { version, testBuild });
  fs.writeFileSync(path.join(resources, 'nassaj.ico'), await createIcon(path.join(ROOT, 'public', 'logo.svg')));
  assertInstalledSize(stage);
  return stage;
}

/** The staged folder as one file, for the machine that adds the window and builds the installer. */
async function zip(stage, testBuild) {
  const { default: JSZip } = await import('jszip');
  const archive = new JSZip();
  for (const { name, entry } of walk(stage)) if (entry.isFile()) archive.file(name, fs.readFileSync(path.join(stage, name)));
  const file = path.join(path.dirname(stage), `Nassaj-win32-x64${testBuild ? '-test' : ''}.zip`);
  await pipeline(archive.generateNodeStream({ streamFiles: true, compression: 'DEFLATE', compressionOptions: { level: 1 } }), fs.createWriteStream(file));
  return file;
}

async function main(argv) {
  assertHost(process);
  const source = readCleanCommit();
  desktopVersion(source.version);
  // Inside the checkout: the builds are renamed into it, and a system temporary folder may be another drive.
  const release = path.join(DESKTOP, 'release');
  fs.mkdirSync(release, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(release, '.stage-'));
  try {
    const runtime = path.join(scratch, 'runtime');
    await buildApplication(source, scratch, runtime);
    copyRuntimeFiles(source, runtime);
    const packages = await installPackages(runtime);
    await addPinnedBinaries(scratch, runtime);
    sealRuntime(runtime);
    console.log(`${packages.length} packages, ${await assertRuntime(runtime, packages)} bytes in the runtime folder`);
    const testBuild = argv.includes('--test-build');
    const stage = await assemble(source, runtime, testBuild);
    console.log(`Staged ${source.version} (${source.commit}) in ${stage}, without the window; ${await zip(stage, testBuild)}`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
