'use strict';

/**
 * Packages whose licence does not let us ship them (scripts/release-excluded-packages.json): the user's
 * machine fetches the exact version from its publisher's registry, checked against the pinned SHA-512.
 */
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const LIST = 'EXTERNAL_PACKAGES.json';
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const FOLDER_LOCKED = new Set(['EACCES', 'EPERM', 'EROFS', 'EBUSY']);

function installedVersion(directory) {
  try {
    return JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
}

/** The packages the stager left out that this runtime does not have in the pinned version yet. */
function missingComponents(runtime) {
  const list = path.join(runtime, LIST);
  if (!fs.existsSync(list)) return [];
  return JSON.parse(fs.readFileSync(list, 'utf8'))
    .filter(({ installPath, version }) => installedVersion(path.join(runtime, installPath)) !== version);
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
  if (`sha512-${createHash('sha512').update(bytes).digest('base64')}` !== integrity) throw new Error('desktop_component_damaged');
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

/** Install every missing package; `fetch` is Electron's, which follows the system proxy. */
async function installComponents(runtime, { fetch, signal = new AbortController().signal }) {
  for (const component of missingComponents(runtime)) {
    await place(await download(component, { fetch, signal }), path.join(runtime, component.installPath));
  }
}

module.exports = { installComponents, missingComponents };
