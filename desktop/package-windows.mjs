/**
 * The Windows stager (ADR-276 D4): a clean commit in, an unsigned Nassaj-win32-x64 zip out.
 * It compiles nothing native: every binary is a pinned or lock-file download, checked before use.
 *
 *   npm run stage:win [-- --test-build]     (root and desktop packages installed with `npm ci`)
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { isPublicExportPath } from '../scripts/operator-gate/export-allow-paths.mjs';

const DESKTOP = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(DESKTOP);
const NODE_ABI = '137';
const PE_X64 = 0x8664;
const VERSION_LIMITS = [Infinity, Infinity, 64, 999];
/** What the installed server reads beside `dist` and `dist-server`: tracked files of the public export only. */
const RUNTIME_SOURCES = ['package.json', 'package-lock.json', 'LICENSE', 'NOTICE', 'server', 'shared', 'scripts',
  'public/api-docs.html', 'public/modelConstants.js'];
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

/** ADR-276 D6: `A.B.C.D` becomes `A.B.(C*1000+D)`, which Windows and the updater can order. */
export function desktopVersion(version) {
  const parts = /^\d+(\.\d+){3}$/.test(version) ? version.split('.').map(Number) : [];
  if (!parts.length || parts.some((part, index) => part > VERSION_LIMITS[index])) {
    throw new Error(`The version ${version} has no Windows form`);
  }
  const [major, minor, patch, build] = parts;
  return `${major}.${minor}.${patch * 1000 + build}`;
}

/** The smoke runner attaches to the test build only; a user never receives it. */
export function fusesFor({ testBuild }) {
  return { runAsNode: false, enableNodeOptionsEnvironmentVariable: false, enableNodeCliInspectArguments: testBuild };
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
  const client = provenance('client');
  assertInputs(client, provenance('server'), version, commit);
  fs.mkdirSync(runtime);
  fs.renameSync(path.join(candidate, 'client'), path.join(runtime, 'dist'));
  fs.renameSync(path.join(candidate, 'server'), path.join(runtime, 'dist-server'));
  // The page names its files below /assets/generations/, which the server reads from this second copy.
  const { seedServedClientGeneration } = await import('../scripts/lib/release-generation/generation-build-steps.mjs');
  seedServedClientGeneration(runtime, { sourceOid: commit, buildId: client.buildId });
  // The build constant that alone selects the desktop profile (C1).
  fs.writeFileSync(path.join(runtime, 'dist-server', 'server', 'bootstrap-release-profile.js'),
    "export const ROOT_ADMISSION_REQUIRED = false;\nexport const PROFILE_ID = 'desktop';\n");
}

/** The offer of the corresponding source that AGPL-3.0 section 6 asks for. */
export function sourceNotice({ version, commit }) {
  return `Nassaj ${version} is free software under AGPL-3.0. See LICENSE and NOTICE.\n\n`
    + `Source: ${PUBLIC_REPOSITORY}/tree/v${version}\nVersion: ${version}\nBuild commit: ${commit}\n`;
}

function copySources(source, runtime) {
  for (const file of git('ls-files', '-z', '--', ...RUNTIME_SOURCES).split('\0').filter(Boolean)) {
    if (/(^|\/)(__tests__|__fixtures__)\/|\.test\.[cm]?[jt]sx?$/.test(file) || !isPublicExportPath(file)) continue;
    fs.mkdirSync(path.dirname(path.join(runtime, file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), path.join(runtime, file));
  }
  fs.writeFileSync(path.join(runtime, 'SOURCE.txt'), sourceNotice(source));
}

/** Production packages for Windows from the lock file; no install script runs on this machine. */
async function installPackages(runtime) {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Start the stager with: npm run stage:win');
  execFileSync(process.execPath, [npm, 'ci', '--omit=dev', '--os=win32', '--cpu=x64', '--ignore-scripts', '--no-audit', '--no-fund'],
    { cwd: runtime, stdio: 'inherit' });
  execFileSync(process.execPath, [path.join(runtime, 'scripts', 'patch-codex-sdk-image-only.mjs'), '--apply'], { stdio: 'inherit' });
  await leaveOutExcludedPackages(runtime);
}

/** The release's exclusion policy: such a package is never shipped, the launcher fetches the pinned version. */
async function leaveOutExcludedPackages(runtime) {
  const read = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
  const { loadExclusionPolicy } = await import('../scripts/lib/release-generation/production-closure.mjs');
  const { removeExcludedPackages } = await import('../scripts/lib/release-generation/generation-build-steps.mjs');
  const { externalPackagesFromLock } = await import('../scripts/build-release-generation.mjs');
  const exclusions = loadExclusionPolicy(read('scripts/release-excluded-packages.json'));
  removeExcludedPackages(runtime, exclusions);
  fs.writeFileSync(path.join(runtime, 'EXTERNAL_PACKAGES.json'),
    `${JSON.stringify(externalPackagesFromLock(read('package-lock.json'), exclusions), null, 2)}\n`);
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

/** The packer has its own exclusion rules; a file it leaves out would fail only on the user's machine. */
export function assertPacked(staged, packed) {
  for (const { name, entry } of walk(staged)) {
    if (entry.isFile() && !fs.existsSync(path.join(packed, name))) throw new Error(`${name} was not packed`);
  }
}

async function packElectron({ version }, runtime, testBuild) {
  const { Arch, Platform, build } = await import('electron-builder');
  const output = path.join(DESKTOP, 'release', testBuild ? 'test' : 'user');
  fs.rmSync(output, { recursive: true, force: true });
  await build({
    projectDir: DESKTOP, publish: 'never', targets: Platform.WINDOWS.createTarget(['zip'], Arch.x64),
    config: {
      appId: 'tech.alkindy.nassaj', productName: 'Nassaj', npmRebuild: false,
      electronDownload: { checksums: createRequire(import.meta.url)('electron/checksums.json') },
      artifactName: `Nassaj-win32-x64${testBuild ? '-test' : ''}.\${ext}`,
      directories: { output }, extraMetadata: { version: desktopVersion(version) },
      files: ['*.cjs', '!*.test.cjs', 'screen/**'],
      // electron-builder drops a `node_modules` at the root of `from`, so the parent folder is given.
      extraResources: [{ from: path.dirname(runtime), to: '.', filter: [`${path.basename(runtime)}/**/*`] }],
      win: { icon: path.join(ROOT, 'public', 'logo-256.png') },
      electronFuses: fusesFor({ testBuild }),
    },
  });
  assertPacked(runtime, path.join(output, 'win-unpacked', 'resources', 'runtime'));
  return output;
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
    copySources(source, runtime);
    await installPackages(runtime);
    await addPinnedBinaries(scratch, runtime);
    sealRuntime(runtime);
    console.log(`Staged ${source.version} (${source.commit}) in ${await packElectron(source, runtime, argv.includes('--test-build'))}`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
