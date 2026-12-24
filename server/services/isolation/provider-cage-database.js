/**
 * provider-cage-database (B-2161) — hides the database this server really uses from a sandboxed chat.
 *
 * The fixed list in provider-cage-wiring.js names `~/.local/share/nassaj-dev`, but the public
 * installer keeps the database in `~/.local/share/nassaj`, and DATABASE_PATH can name any place. So
 * the location is read from the same resolver the server uses, and a linked file is followed.
 *
 *  - The database has its own folder (the normal case): the whole folder is replaced by an empty
 *    read-only one, which also covers copies made while the chat runs. Only what a chat runs or
 *    reads there comes back, read-only (see keptEntries), and the chat's project when it lies there.
 *  - The folder is a shared one (the home folder, `~/.local/share`, the application's own folder, a
 *    system folder): only the database, the files named after it and the server's backup folders are
 *    hidden. A database replaced, or a side file such as `-wal` made again, while a chat runs is
 *    readable by that chat; the server warns about this once at start.
 *
 * The folders above a hidden place are pinned in the sandbox (provider-cage.js), but a link to the
 * database can be repointed, and something outside can move the data. So the server records at start
 * the real path of the file and the device and inode of its folders (recordCageDatabase), and a launch
 * is refused when one of them is missing or differs. A file restored under the same name is fine;
 * data moved or linked elsewhere on purpose is accepted by a server restart.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// eslint-disable-next-line boundaries/dependencies -- pure path leaf; the database barrel would open DB code.
import { resolveDatabaseFilePath } from '../../modules/database/database-path.js';
// eslint-disable-next-line boundaries/no-unknown -- the one rule for folders no chat may work in.
import { isForbiddenProjectRoot } from '../../shared/secret-path-guard.js';
import { findAppRoot, getModuleDir } from '../../utils/runtime-paths.js';
// eslint-disable-next-line boundaries/no-unknown -- the one place that knows where the server deploys the hook.
import { redactionBundleRoot } from '../model-redaction/redaction-bundle-deploy.js';

import { CageDatabaseRefusal } from './provider-cage-refusal.js';

/** Folders the server fills with copies of the database, beside it. */
const COPY_DIRS = Object.freeze(['scheduled-backups', 'nassaj-update-db-snapshots', 'migration-backups']);
/** Images attached to a chat; the prompt gives the harness their paths (chat-image-store.js). */
const CHAT_IMAGES_DIR = 'chat-images';
/** Hiding one of these, or a folder above it, would stop every program. */
const SYSTEM_DIRS = Object.freeze(['/usr/bin', '/usr/lib', '/usr/share', '/usr/local/bin', '/usr/local/lib', '/bin', '/lib',
  '/etc', '/var/lib', '/var/tmp', '/tmp', '/run', '/dev', '/proc']);

/** @param {string} dir @param {string} target @returns {boolean} `target` is `dir` or lies inside it. */
function contains(dir, target) {
  const relative = path.relative(dir, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** @param {string} p */
function real(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/** The entry of `dir` that `target`, strictly inside it, belongs to. @param {string} dir @param {string} target */
const firstLevel = (dir, target) => path.join(dir, path.relative(dir, target).split(path.sep)[0]);

/**
 * @typedef {{ dir: string, base: string, id: string }} DatabaseFolder
 * @typedef {{ path: string, link?: string, writable?: boolean }} KeptEntry
 */

/** The configured database file, or null when it lives in memory and nothing is on disk. */
function configuredFile() {
  return process.env.DATABASE_PATH === ':memory:' ? null : resolveDatabaseFilePath();
}

/**
 * The folders that hold the database: the configured one and, for a linked file, the one it is
 * really in, because SQLite keeps the side files there. Null when the file or a folder is missing.
 * @param {string} file
 * @returns {DatabaseFolder[]|null}
 */
function findFolders(file) {
  try {
    const target = fs.realpathSync(file);
    if (!fs.statSync(target).isFile()) return null;
    /** @type {Map<string, DatabaseFolder>} */
    const folders = new Map();
    for (const name of [file, target]) {
      const dir = fs.realpathSync(path.dirname(name));
      const { dev, ino } = fs.statSync(dir, { bigint: true });
      folders.set(path.join(dir, path.basename(name)), { dir, base: path.basename(name), id: `${dev}:${ino}` });
    }
    return [...folders.values()];
  } catch {
    return null;
  }
}

/** Folders a chat needs whole; a data folder that is or holds one of them is a shared one. */
function isSharedFolder(dir, appRoot) {
  return [os.homedir(), path.join(os.homedir(), '.local', 'share'), appRoot, ...SYSTEM_DIRS]
    .some((p) => contains(dir, real(p)));
}

/**
 * What the server started with, by configured path: the real path of the file, and for each folder
 * id whether it is a shared folder. `shared` is decided once, because a chat can link `~/.local/share`
 * elsewhere afterwards. Null: missing at start.
 * @type {Map<string, { realFile: string, shared: Map<string, boolean> }|null>}
 */
const recorded = new Map();

/** The real path of the database file: findFolders lists its folder last. @param {DatabaseFolder[]} folders */
function realFileOf(folders) {
  const { dir, base } = folders[folders.length - 1];
  return path.join(dir, base);
}

/** @param {string} file @param {string} appRoot */
function record(file, appRoot) {
  const folders = findFolders(file);
  recorded.set(file, folders && {
    realFile: realFileOf(folders),
    shared: new Map(folders.map(({ id, dir }) => [id, isSharedFolder(dir, appRoot)])),
  });
  return folders;
}

const defaultAppRoot = () => findAppRoot(getModuleDir(import.meta.url));

/**
 * Records the database folder this server started with. Call once at start, after the database is
 * open. Does nothing with the sandbox off, and never throws: a database that is missing now makes
 * every sandboxed launch refuse until the server is started again.
 * @param {{ appRoot?: string }} [options] test seam
 */
export function recordCageDatabase({ appRoot = defaultAppRoot() } = {}) {
  const file = configuredFile();
  if (process.env.NASSAJ_PROVIDER_CAGE !== 'true' || !file) return;
  const folders = record(file, appRoot);
  if (!folders) {
    console.error('[provider-cage] the database is missing at start; sandboxed launches will be refused', { file });
  } else if ([...(recorded.get(file)?.shared.values() ?? [])].includes(true)) {
    console.warn('[provider-cage] the database shares its folder with other files, so a sandboxed chat can read a database '
      + 'file that is replaced or made again while the chat runs; give the database its own folder', { file });
  }
}

/**
 * The folders to hide now, checked against what the server started with. A process that never called
 * recordCageDatabase records at its first launch.
 * @param {string} file
 * @param {string} appRoot
 * @returns {Array<DatabaseFolder & { shared: boolean }>}
 */
function verifiedFolders(file, appRoot) {
  const folders = findFolders(file);
  if (!folders) throw new CageDatabaseRefusal('missing', file);
  if (!recorded.has(file)) record(file, appRoot);
  const start = recorded.get(file);
  if (!start || realFileOf(folders) !== start.realFile
    || new Set(folders.map(({ id }) => id)).size !== start.shared.size || folders.some(({ id }) => !start.shared.has(id))) {
    throw new CageDatabaseRefusal('replaced', file);
  }
  return folders.map((folder) => ({ ...folder, shared: start.shared.get(folder.id) === true }));
}

/**
 * The entries of `dir` a chat may still use, read-only: the program being started, the Node.js and
 * PATH folders the server runs with (install.sh puts Node.js beside the database), the Claude
 * redaction hook and the attached images. Each comes back as its first level below `dir`, because a
 * program needs the files next to it; an entry that is a link comes back as a link and its target.
 * @param {string} dir
 * @param {string} cmd
 * @returns {KeptEntry[]}
 */
function keptEntries(dir, cmd) {
  const alias = path.dirname(resolveDatabaseFilePath());
  /** @type {Map<string, KeptEntry>} */
  const kept = new Map();
  for (const used of [cmd, process.execPath, ...(process.env.PATH ?? '').split(path.delimiter),
    redactionBundleRoot(), path.join(dir, CHAT_IMAGES_DIR)]) {
    if (!path.isAbsolute(used) || !fs.existsSync(used)) continue;
    const named = [dir, alias].filter((base) => used !== base && contains(base, used))
      .map((base) => path.join(dir, path.relative(base, used)));
    for (const target of [...named, real(used)]) {
      if (target === dir || !contains(dir, target)) continue;
      const entry = firstLevel(dir, target);
      if (COPY_DIRS.includes(path.basename(entry)) || !fs.existsSync(entry)) continue;
      kept.set(entry, fs.lstatSync(entry).isSymbolicLink() ? { path: entry, link: real(entry) } : { path: entry });
    }
  }
  return [...kept.values()];
}

/**
 * The working folder, when it lies in the hidden data folder and may come back writable. Refuses the
 * data folder itself, a secret location, and the entries the server keeps or runs there.
 * @param {string} dir @param {string|undefined} cwd @param {KeptEntry[]} kept
 * @returns {KeptEntry[]}
 */
function workingFolder(dir, cwd, kept) {
  const target = cwd ? real(cwd) : '';
  if (!target || !contains(dir, target)) return [];
  const entry = firstLevel(dir, target);
  if (target === dir || isForbiddenProjectRoot(target) || COPY_DIRS.includes(path.basename(entry))
    || path.basename(entry) === CHAT_IMAGES_DIR || kept.some((k) => k.path === entry)) {
    throw new CageDatabaseRefusal('working_folder', dir);
  }
  return [{ path: target, writable: true }];
}

/**
 * The database files and backup folders in a shared folder. Listed again once when one of them (a
 * `-wal` that SQLite just removed) is gone before the launch: bubblewrap cannot hide a missing file.
 * @param {DatabaseFolder} folder
 * @returns {Array<{ path: string, isDirectory: boolean }>}
 */
function databaseEntries({ dir, base }) {
  const list = () => fs.readdirSync(dir)
    .filter((name) => name === base || name.startsWith(`${base}-`) || name.startsWith(`${base}.`) || COPY_DIRS.includes(name))
    .map((name) => real(path.join(dir, name)));
  let entries = list();
  if (!entries.every((p) => fs.existsSync(p))) entries = list();
  return entries.flatMap((p) => {
    const stat = fs.statSync(p, { throwIfNoEntry: false });
    return stat ? [{ path: p, isDirectory: stat.isDirectory() }] : [];
  });
}

/**
 * What to hide so that a sandboxed chat cannot read the configured database.
 *
 * @param {{ cmd: string, cwd?: string, stores?: Array<string|undefined>, hiddenDirs?: string[] }} spec
 *   stores: the folders every chat gets writable (caches, transcripts, member folders).
 *   hiddenDirs: folders the fixed list already blanks; nothing comes back inside those.
 * @param {{ appRoot?: string }} [options] test seam
 * @returns {{ hideLast: Array<{ path: string, keep: KeptEntry[] }>, maskFiles: string[] }}
 * @throws {CageDatabaseRefusal} when the database cannot be hidden for this launch.
 */
export function cageDatabaseOverlay({ cmd, cwd, stores = [], hiddenDirs = [] }, { appRoot = defaultAppRoot() } = {}) {
  const file = configuredFile();
  if (!file) return { hideLast: [], maskFiles: [] };
  /** @type {Map<string, KeptEntry[]>} */
  const hidden = new Map();
  /** @type {Set<string>} */
  const masked = new Set();
  for (const folder of verifiedFolders(file, appRoot)) {
    const { dir } = folder;
    if (folder.shared) {
      for (const entry of databaseEntries(folder)) {
        if (entry.isDirectory) hidden.set(entry.path, []);
        else masked.add(entry.path);
      }
      continue;
    }
    if (stores.some((p) => p && contains(dir, real(p)))) throw new CageDatabaseRefusal('shared_store', dir);
    const kept = hiddenDirs.some((p) => contains(p, dir)) ? [] : keptEntries(dir, cmd);
    hidden.set(dir, [...kept, ...workingFolder(dir, cwd, kept)]);
  }
  // Outer folders first: a mount inside a folder must come after that folder's own.
  const hideLast = [...hidden].sort(([a], [b]) => a.length - b.length).map(([dir, keep]) => ({ path: dir, keep }));
  return { hideLast, maskFiles: [...masked].sort() };
}
