/**
 * agy-member-plugin (ADR-278, B-2130): keeps the nassaj plugin (guards, redaction hook, agents, skills)
 * of every member's Antigravity home at what this server's nassaj-core ships.
 *
 * agy reads `$HOME/.gemini/config/plugins/nassaj`, and a member's HOME is `~/.nassaj-users/<id>`. The sync
 * runs at each agy chat launch, at each agy terminal, and once after server start. Each file is verified
 * against the core manifest on its own and replaced atomically, hooks.json first, so the guards are never
 * missing or half written. Whatever nassaj did not write itself is kept under
 * `<member home>/.nassaj-replaced/agy-plugin/` before it is replaced; nothing kept there is ever deleted.
 * The independent redaction plugin is managed separately when the primary plugin lacks its hook.
 *
 * The shipped files are always all checked. Only the work a member can make large (clearing what does not
 * belong there, looking for an identical kept copy) has a time budget, because it blocks the server.
 *
 * It never throws and never refuses a launch: on any failure the installed plugin stays. The operator's
 * own home stays with nassaj-core's scripts/sync-harness-homes. NASSAJ_AGY_PLUGIN_SYNC=0 turns it off.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// eslint-disable-next-line boundaries/no-unknown -- ADR-236: the shared, pinned hook bundle supplied by the server.
import { syncAgyFallback } from '../model-redaction/agy-redaction-plugin.js';

import {
  ensureRealDirChain, fileMatches, loadVerifiedTree, resolveCoreRoot, writeAtomic,
} from './codex-shared-skills.js';
import { isMemberActor } from './credential-actor.js';
// Namespace import on purpose: spawn-path tests mock this module with a partial export set.
import * as userDirs from './provision-user-dirs.js';
import { MAX_CONFIG_FILE_BYTES, readRegularFileSync, readRegularTextSync } from './read-regular-file-sync.js';

const SOURCE_PREFIX = 'agy/nassaj/';
const HOOKS = 'hooks.json';
const CORE_TOKEN = '@NASSAJ_CORE@';
const RECORD_NAME = '.nassaj-agy-plugin.json';
const RECORD_OWNER = 'nassaj-dev agy-member-plugin (ADR-278)';
/** The core path goes unquoted into the shell commands of hooks.json. */
const PLAIN_PATH = /^\/[A-Za-z0-9._/-]+$/u;
/** writeAtomic's temp name: another process may be about to rename it. */
const TEMP_NAME = /^\..+\.\d+\.[0-9a-f]{12}\.tmp$/u;
const TEMP_GRACE_MS = 60_000;
/** For what a member added: about 1000 small files (B-2143). Spent at most twice per sync. */
const CLEAR_BUDGET_MS = 200;

/**
 * @typedef {Map<string, {bytes: Buffer, mode: number, sha256: string}>} PluginFiles
 * @typedef {{ok: true, files: PluginFiles, problems: string[]} | {ok: false, reason: string}} PluginSource
 *   `problems` names the files that do not match the manifest; they are not in `files`
 * @typedef {{ok: boolean, reason?: string, written: number, removed: number, kept?: string|null,
 *   errors?: string[], problems?: string[]}} SyncResult `ok`: the plugin is as shipped now
 */

const NOTHING = Object.freeze({ written: 0, removed: 0 });
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const lstat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const isEnabled = () => process.env.NASSAJ_AGY_PLUGIN_SYNC !== '0';

/**
 * The plugin this server's nassaj-core ships, rendered for its path, hooks.json first.
 * @param {{coreRoot?: string}} [opts]
 * @returns {PluginSource}
 */
export function loadAgyPluginSource(opts = {}) {
  const root = resolveCoreRoot(opts);
  if (!root || !fs.existsSync(root)) return { ok: false, reason: 'core_root_unresolved' };
  const core = fs.realpathSync(root);
  if (!PLAIN_PATH.test(core)) return { ok: false, reason: 'core_path_not_plain' };
  const tree = loadVerifiedTree(core, SOURCE_PREFIX, 1);
  if (!tree.ok) return tree;
  // A core without the plugin must not empty the members' homes.
  const listsHooks = tree.files.has(HOOKS) || tree.problems.some((problem) => problem.endsWith(` ${SOURCE_PREFIX}${HOOKS}`));
  if (!listsHooks) return { ok: false, reason: 'plugin_not_in_manifest' };
  const names = [...tree.files.keys()].sort((a, b) => Number(b === HOOKS) - Number(a === HOOKS));
  const files = new Map(names.map((rel) => {
    const { bytes: raw, mode } = tree.files.get(rel);
    const bytes = rel === HOOKS ? Buffer.from(raw.toString('utf8').replaceAll(CORE_TOKEN, core)) : raw;
    return [rel, { bytes, mode, sha256: sha256(bytes) }];
  }));
  return { ok: true, files, problems: tree.problems };
}

/** Path to sha256 of each file nassaj installed; empty when absent, unreadable or malformed. */
function readRecord(file) {
  try {
    return new Map(Object.entries(JSON.parse(readRegularTextSync(file)).files));
  } catch {
    return new Map();
  }
}

/** Writes the record when it changed. */
function writeRecord(file, record) {
  const files = Object.fromEntries([...record].sort(([a], [b]) => (a < b ? -1 : 1)));
  const text = `${JSON.stringify({ owner: RECORD_OWNER, files }, null, 2)}\n`;
  const bytes = Buffer.from(text);
  if (!isSameFile(file, { bytes, mode: 0o644 })) writeAtomic(file, bytes, 0o644);
}

/** True when `target` already is the wanted file; the size is compared before anything is read. */
function isSameFile(target, { bytes, mode }) {
  const st = lstat(target);
  return Boolean(st?.isFile()) && st.size === bytes.length && fileMatches(target, bytes, mode);
}

/** Identifies one installed entry: its sha256, or its link target, or (large, special, unreadable) its inode. */
function fingerprint(target) {
  const st = fs.lstatSync(target);
  if (st.isSymbolicLink()) return `link:${fs.readlinkSync(target)}`;
  const byInode = `inode:${st.ino}:${st.size}:${st.mtimeMs}`;
  if (!st.isFile() || st.size > MAX_CONFIG_FILE_BYTES) return byInode;
  try {
    return sha256(readRegularFileSync(target));
  } catch {
    return byInode;
  }
}

function isTempInFlight(target) {
  return TEMP_NAME.test(path.basename(target)) && Date.now() - (lstat(target)?.mtimeMs ?? Date.now()) < TEMP_GRACE_MS;
}

/** The folders above `rel`, outermost first: 'a/b/c' has 'a' and 'a/b'. */
const parentsOf = (rel) => rel.split('/').slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join('/'));

/** The first folder above `rel` that is a link or a file instead. */
const blockedParent = (base, rel) => parentsOf(rel).find((dir) => lstat(path.join(base, dir))?.isDirectory() === false);

/** The entries of one folder as they are read, so a huge folder can be left early. Throws when unreadable. */
function* entriesOf(dir) {
  const handle = fs.opendirSync(dir);
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) yield entry;
  } finally {
    handle.closeSync();
  }
}

const isLate = (deadline) => performance.now() >= deadline;
/** Half of it at most goes to looking for identical kept copies, so the clearing itself always advances. */
function startBudget(run) {
  const now = performance.now();
  run.searchUntil = now + run.budgetMs / 2;
  run.clearUntil = now + run.budgetMs;
}
const at = (run, rel) => path.join(run.pluginDir, rel);

/** True for a file exactly as nassaj wrote it. */
const isOurs = (run, rel) => run.record.has(rel) && fingerprint(at(run, rel)) === run.record.get(rel);

/** The sets kept earlier, real folders only: a linked one could lead back to the plugin itself. */
function keptSets(run) {
  if (run.sets) return run.sets;
  run.sets = [];
  try {
    for (const entry of entriesOf(run.asideRoot)) {
      if (isLate(run.searchUntil)) break;
      if (entry.isDirectory()) run.sets.push(path.join(run.asideRoot, entry.name));
    }
  } catch { /* absent or unreadable: the entry is stored once more */ }
  return run.sets;
}

/** True when `copy` holds `source` for good: the same file, or an equal one that has no other name. */
function isKeptCopy(copy, source, print) {
  const kept = lstat(copy);
  const st = fs.lstatSync(source);
  if (!kept) return false;
  if (kept.ino === st.ino && kept.dev === st.dev) return true;
  return kept.nlink === 1 && kept.mode === st.mode && kept.size === st.size && fingerprint(copy) === print;
}

/** The earlier set that already holds this entry; undefined when there is none or the time is up. */
function findKept(run, source, rel) {
  const print = fingerprint(source);
  for (const set of keptSets(run)) {
    if (isLate(run.searchUntil)) return undefined;
    if (blockedParent(set, rel) || !isKeptCopy(path.join(set, rel), source, print)) continue;
    // The search takes time: an edit made meanwhile is not in that copy.
    return fingerprint(source) === print ? set : undefined;
  }
  return undefined;
}

/** Refuses a set-aside folder that is not a real one. */
function checkAsideRoot(run) {
  for (const dir of [path.dirname(run.asideRoot), run.asideRoot]) {
    if (lstat(dir)?.isDirectory() === false) throw new Error(`${dir} is not a folder`);
  }
}

/** The path of one entry in this run's set, its parents made. */
function asidePath(run, rel) {
  const dest = path.join(run.asideDir, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  run.kept = run.asideDir;
  return dest;
}

/**
 * Keeps an entry aside while it stays in place, so hooks.json is never missing. A second name for the
 * same file (or the same link target), not a byte copy: instant for any size, and the replacement is a
 * new file. Content an earlier set already holds is not stored again.
 */
function keepAside(run, source, rel) {
  checkAsideRoot(run);
  const earlier = findKept(run, source, rel);
  if (earlier) { run.kept ??= earlier; return; }
  const dest = asidePath(run, rel);
  if (fs.lstatSync(source).isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(source), dest);
  else fs.linkSync(source, dest);
}

/** Removes one file or link, kept aside first unless it is exactly what nassaj wrote. */
function takeAway(run, rel) {
  if (!isOurs(run, rel)) keepAside(run, at(run, rel), rel);
  fs.rmSync(at(run, rel), { force: true });
}

/**
 * Removes a folder the core does not ship: file by file while there is time, so that content kept before
 * is not stored again, then whatever is left in one move.
 */
function clearFolder(run, rel) {
  attempt(run, rel, () => clearExtras(run, rel));
  try {
    fs.rmdirSync(at(run, rel));
  } catch {
    if (!lstat(at(run, rel))?.isDirectory()) return;
    checkAsideRoot(run);
    const dest = asidePath(run, rel);
    fs.renameSync(at(run, rel), lstat(dest) ? `${dest}.${crypto.randomUUID()}` : dest);
    run.removed += 1;
  }
}

/** Removes what the core does not ship from one folder of the plugin ('' is the plugin itself). */
function clearExtras(run, dir) {
  for (const entry of entriesOf(at(run, dir))) {
    if (isLate(run.clearUntil)) { run.isCut = true; return; }
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (run.shippedDirs.has(rel) && entry.isDirectory()) attempt(run, rel, () => clearExtras(run, rel));
    else if (entry.isDirectory()) attempt(run, rel, () => clearFolder(run, rel));
    else if (!run.files.has(rel) && !isTempInFlight(at(run, rel))) attempt(run, rel, () => removeExtra(run, rel));
  }
}

/** Removes one file or link the core does not ship. */
function removeExtra(run, rel) {
  takeAway(run, rel);
  run.removed += 1;
}

/** Installs one source file: clears its way, keeps what the member had there, replaces it atomically. */
function installFile(run, rel, wanted) {
  const target = at(run, rel);
  const blocked = blockedParent(run.pluginDir, rel);
  if (blocked) takeAway(run, blocked);
  if (!isSameFile(target, wanted)) {
    if (lstat(target)?.isDirectory()) clearFolder(run, rel);
    else if (lstat(target) && !isOurs(run, rel)) keepAside(run, target, rel);
    ensureRealDirChain(run.pluginDir, path.dirname(target));
    writeAtomic(target, wanted.bytes, wanted.mode);
    run.written += 1;
  }
  run.nextRecord.set(rel, wanted.sha256);
}

/** True when one folder of the plugin holds something the core does not ship. */
function hasExtras(run, dir) {
  for (const entry of entriesOf(at(run, dir))) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!run.shippedDirs.has(rel) || hasExtras(run, rel)) return true;
    } else if (!run.files.has(rel) && !isTempInFlight(at(run, rel))) return true;
  }
  return false;
}

/** Looks at the plugin again: a step can fail only because another process did it first. */
function isAsShipped(run) {
  const isInPlace = ([rel, wanted]) => !blockedParent(run.pluginDir, rel) && isSameFile(at(run, rel), wanted);
  try {
    return lstat(run.pluginDir)?.isDirectory() === true && [...run.files].every(isInPlace) && !hasExtras(run, '');
  } catch {
    return false;
  }
}

/** Runs one file's step; its failure is noted and the other files go on. */
function attempt(run, rel, step) {
  try {
    step();
  } catch (error) {
    run.errors.push(`${rel}: ${error?.code ?? error?.message}`);
    if (run.record.has(rel)) run.nextRecord.set(rel, run.record.get(rel));
  }
}

/** Makes the plugin folder a real one; a link or file standing there is kept aside. */
function openPluginDir(run) {
  const st = lstat(run.pluginDir);
  if (st?.isDirectory()) return;
  if (st) {
    keepAside(run, run.pluginDir, path.basename(run.pluginDir));
    fs.rmSync(run.pluginDir);
  }
  fs.mkdirSync(run.pluginDir, { recursive: true, mode: 0o755 });
}

/** The state of one sync. Its set of kept entries is named by time, and made only when it is needed. */
function newRun(memberRoot, source, budgetMs) {
  const config = path.join(memberRoot, '.gemini', 'config');
  const asideRoot = path.join(memberRoot, '.nassaj-replaced', 'agy-plugin');
  const stamp = new Date().toISOString().replace(/[-:]|\.\d+/gu, '');
  const run = {
    pluginDir: path.join(config, 'plugins', 'nassaj'), recordFile: path.join(config, RECORD_NAME),
    asideRoot, asideDir: path.join(asideRoot, `${stamp}-${crypto.randomBytes(4).toString('hex')}`), sets: null,
    files: source.files, shippedDirs: new Set([...source.files.keys()].flatMap(parentsOf)),
    record: readRecord(path.join(config, RECORD_NAME)), nextRecord: new Map(),
    budgetMs, searchUntil: 0, clearUntil: 0, isCut: false, written: 0, removed: 0, kept: null, errors: [],
  };
  startBudget(run);
  return run;
}

/** Every shipped file first, then what does not belong there, then the record. */
function convergeRun(run, isWhole) {
  attempt(run, 'nassaj', () => openPluginDir(run));
  if (run.errors.length > 0) return;
  for (const [rel, wanted] of run.files) attempt(run, rel, () => installFile(run, rel, wanted));
  if (isWhole) {
    startBudget(run);
    attempt(run, 'nassaj', () => clearExtras(run, ''));
  }
  // What was not looked at keeps its entry, so nassaj's own old files stay known as its own.
  if (!isWhole || run.isCut) run.nextRecord = new Map([...run.record, ...run.nextRecord]);
  attempt(run, RECORD_NAME, () => writeRecord(run.recordFile, run.nextRecord));
}

/**
 * Makes the nassaj plugin of one member home equal to `source`. A file whose source did not verify keeps
 * its installed copy, and then nothing is removed. Throws only when the home itself cannot be read.
 * @param {string} memberRoot the member's HOME (`~/.nassaj-users/<id>`)
 * @param {PluginSource} source
 * @param {number} [budgetMs] time for what the member added; the rest waits for the next sync
 * @returns {SyncResult}
 */
export function convergeAgyPlugin(memberRoot, source, budgetMs = CLEAR_BUDGET_MS) {
  if (!source.ok) return { ok: false, reason: source.reason, ...NOTHING };
  const above = ['.gemini', '.gemini/config', '.gemini/config/plugins'].map((dir) => path.join(memberRoot, dir));
  if (!lstat(memberRoot)?.isDirectory() || above.some((dir) => lstat(dir)?.isDirectory() === false)) {
    return { ok: false, reason: 'home_not_plain_folders', ...NOTHING };
  }
  const run = newRun(memberRoot, source, budgetMs);
  const isWhole = source.problems.length === 0;
  convergeRun(run, isWhole);
  const { written, removed, kept, errors } = run;
  const ok = isWhole && ((errors.length === 0 && !run.isCut) || isAsShipped(run));
  return { ok, ...(ok || !run.isCut ? {} : { reason: 'more_to_clear' }), written, removed, kept, errors, problems: source.problems };
}

/** One log line when something changed or failed: paths, counts and codes, never file contents. */
function report(home, result) {
  const { errors = [], problems = [], ...rest } = result;
  const detail = { home, ...rest, errors: errors.slice(0, 5), problems: problems.slice(0, 5) };
  if (!result.ok) console.warn('[agy] nassaj plugin not fully updated; the chat goes on', detail);
  else if (result.written + result.removed + errors.length > 0) console.log('[agy] nassaj plugin updated', detail);
  return result;
}

/** convergeAgyPlugin that never throws. */
function convergeSafely(home, source) {
  try {
    return report(home, convergeAgyPlugin(home, source));
  } catch (error) {
    return report(home, { ok: false, reason: 'failed', ...NOTHING, errors: [String(error?.code ?? error?.message)] });
  }
}

/**
 * The home whose plugin an agy run of this member loads: the credential owner's under a grant (the grant
 * home links its `.gemini` there), else the member's own.
 * @param {unknown} userId
 * @param {{grantedBy: number|null}|null} [handle] the run's credential handle
 * @returns {string|null} null for a caller that is not a member
 */
export function agyPluginHome(userId, handle = null) {
  return isMemberActor(userId) ? userDirs.userConfigDir(handle?.grantedBy ?? userId, '') : null;
}

/**
 * Brings the plugin of the home this agy launch uses up to date. Synchronous, so it is done before the
 * spawn; never throws and never blocks the launch.
 * @param {unknown} userId
 * @param {{grantedBy: number|null}|null} [handle] the run's credential handle; null for the member's own home
 * @returns {SyncResult}
 */
export function syncAgyPluginForLaunch(userId, handle = null) {
  const home = isEnabled() ? agyPluginHome(userId, handle) : null;
  if (!home) return { ok: true, ...NOTHING };
  try {
    userDirs.provisionUserDirs?.(handle?.grantedBy ?? userId);
    const result = convergeSafely(home, loadAgyPluginSource());
    syncAgyFallback(home);
    return result;
  } catch (error) {
    return report(home, { ok: false, reason: 'failed', ...NOTHING, errors: [String(error?.code ?? error?.message)] });
  }
}

/**
 * The same for every existing member home with agy state, one per event-loop turn, once the server listens:
 * terminals and the badge are right before anyone's first message. Creates no home. Never rejects.
 * @returns {Promise<void>}
 */
export async function syncAgyPluginsAtBoot() {
  if (!isEnabled()) return;
  try {
    const usersRoot = path.dirname(userDirs.userConfigDir(1, ''));
    if (!fs.existsSync(usersRoot)) return;
    const homes = fs.readdirSync(usersRoot).filter(isMemberActor).map((id) => path.join(usersRoot, id));
    const source = loadAgyPluginSource();
    for (const home of homes.filter((dir) => lstat(path.join(dir, '.gemini'))?.isDirectory())) {
      convergeSafely(home, source);
      syncAgyFallback(home);
      await new Promise((resolve) => { setImmediate(resolve); });
    }
  } catch (error) {
    console.warn('[agy] nassaj plugin sweep failed', { error: error?.code ?? error?.message });
  }
}
