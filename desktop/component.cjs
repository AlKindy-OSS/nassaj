'use strict';

/**
 * Packages whose licence does not let us ship them (scripts/release-excluded-packages.json): the user's
 * machine fetches the exact version from its publisher's registry, checked against the pinned SHA-512.
 * An update replaces the installation folder, so the user's agreement and the checked archive stay in
 * a folder of the user data, `kept` below, and the component is put back without a question (D8).
 */
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const LIST = 'EXTERNAL_PACKAGES.json';
const AGREEMENT = 'agreement.json';
const ARCHIVE = '.tgz';
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const FOLDER_LOCKED = new Set(['EACCES', 'EPERM', 'EROFS', 'EBUSY']);

function installedVersion(directory) {
  try {
    return JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
}

/** The packages the stager left out of this runtime. */
function listComponents(runtime) {
  const list = path.join(runtime, LIST);
  return fs.existsSync(list) ? JSON.parse(fs.readFileSync(list, 'utf8')) : [];
}

/** Those that this runtime does not have in the pinned version yet. */
function missingComponents(runtime) {
  return listComponents(runtime)
    .filter(({ installPath, version }) => installedVersion(path.join(runtime, installPath)) !== version);
}

/** What the user agrees to: a package from a source, in any version. */
const agreementOf = ({ name, tarballUrl }) => `${name} ${new URL(tarballUrl).host}`;

function readAgreements(kept) {
  try {
    const agreements = JSON.parse(fs.readFileSync(path.join(kept, AGREEMENT), 'utf8'));
    return Array.isArray(agreements) ? agreements : [];
  } catch {
    return []; // Never agreed, or not readable: the user is asked.
  }
}

/** True when the user agreed before to every package that is missing now, from the same source. */
function isComponentAgreed(runtime, kept) {
  const agreements = readAgreements(kept);
  return missingComponents(runtime).every((component) => agreements.includes(agreementOf(component)));
}

/** Remember the user's agreement to the packages that are missing now. */
function agreeToComponents(runtime, kept) {
  const agreements = new Set([...readAgreements(kept), ...missingComponents(runtime).map(agreementOf)]);
  fs.mkdirSync(kept, { recursive: true });
  replaceFile(path.join(kept, AGREEMENT), JSON.stringify([...agreements]));
}

function replaceFile(file, content) {
  fs.writeFileSync(`${file}.new`, content);
  fs.renameSync(`${file}.new`, file);
}

const integrityOf = (bytes) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
/** Named after its content, so two versions never share a file. */
const archiveName = ({ integrity }) => createHash('sha256').update(integrity).digest('hex') + ARCHIVE;

/** The archive kept from an earlier download, or null when there is none or its bytes changed. */
function readKept(component, kept) {
  try {
    const bytes = fs.readFileSync(path.join(kept, archiveName(component)));
    return integrityOf(bytes) === component.integrity ? bytes : null;
  } catch {
    return null;
  }
}

/** Keep the new archives and drop those of packages no longer listed. Without them the next update downloads again. */
function keepArchives(archives, wanted, kept) {
  try {
    fs.mkdirSync(kept, { recursive: true });
    for (const [name, bytes] of archives) replaceFile(path.join(kept, name), bytes);
    for (const name of fs.readdirSync(kept)) if (name.endsWith(ARCHIVE) && !wanted.includes(name)) fs.rmSync(path.join(kept, name));
  } catch (error) {
    console.error('[COMPONENT] the archive could not be kept:', error.message);
  }
}

async function download({ tarballUrl, integrity }, { fetch, signal }) {
  let bytes;
  try {
    const response = await fetch(tarballUrl, { signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (cause) {
    throw new Error('desktop_component_unreachable', { cause });
  }
  if (integrityOf(bytes) !== integrity) throw new Error('desktop_component_damaged');
  return bytes;
}

/** Unpack with the tar that Windows 10 and later include; the archive comes in as input, not as a path. */
function unpack(archive, directory) {
  const command = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
  return new Promise((resolve, reject) => {
    const child = spawn(command, ['-xzf', '-', '--strip-components=1'], { cwd: directory, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error('desktop_component_damaged'))));
    child.stdin.once('error', () => {}); // tar ended early; its exit code decides
    child.stdin.end(archive);
  });
}

/** Flush `target` to the disk. Windows needs a writable handle for it and cannot flush a folder. */
function flush(target, isFolder) {
  const isWindows = process.platform === 'win32';
  if (isWindows && isFolder) return;
  const descriptor = fs.openSync(target, isWindows ? 'r+' : 'r');
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function flushTree(directory) {
  for (const entry of fs.readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() || entry.isDirectory()) flush(path.join(entry.parentPath, entry.name), entry.isDirectory());
  }
  flush(directory, true);
}

/** Unpack beside the target, flush and rename, so an interrupted install is never taken for a finished one. */
async function place(archive, target) {
  let staging = null;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    staging = fs.mkdtempSync(path.join(path.dirname(target), '.incoming-'));
    await unpack(archive, staging);
    flushTree(staging);
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(staging, target);
  } catch (error) {
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
    throw FOLDER_LOCKED.has(error.code) ? new Error('desktop_component_folder_locked', { cause: error }) : error;
  }
}

/**
 * Install every missing package, from its kept archive when that is intact. `fetch` is that of Node,
 * which follows HTTPS_PROXY as Nassaj.exe starts it (R3); `onDownload` tells that the network is needed.
 */
async function installComponents(runtime, { fetch, kept = null, onDownload = () => {}, signal = new AbortController().signal }) {
  const archives = new Map();
  for (const component of missingComponents(runtime)) {
    let archive = kept && readKept(component, kept);
    if (!archive) {
      onDownload();
      archive = await download(component, { fetch, signal });
    }
    await place(archive, path.join(runtime, component.installPath));
    archives.set(archiveName(component), archive);
  }
  if (kept && archives.size > 0) keepArchives(archives, listComponents(runtime).map(archiveName), kept);
}

module.exports = { agreeToComponents, installComponents, isComponentAgreed, missingComponents };
