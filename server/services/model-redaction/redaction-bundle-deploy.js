/**
 * redaction-bundle-deploy (T-2147, ADR-236 Addendum U3): the server deploys the Claude redaction
 * hook bundle itself, so a node needs no install step (owner 2026-12-07: no manual step on any node).
 *
 * Location: `<nassajDataDir()>/model-secret-redact/<bundleId>/` (production
 * `~/.local/share/nassaj/model-secret-redact/<id>`), outside every git tree. `bundleId` is the
 * generated REDACTION_BUNDLE_ID (fileSetDigest of every bundle file). Files 0444, directories 0700
 * (see seal()); a directory is never rewritten: a new bundle is a new name, so running sessions keep theirs.
 *
 * ensureRedactionBundle() never throws and never blocks boot or a spawn:
 *  1. `<root>/<id>` present and every file matches the pin → verified;
 *  2. else the source (`APP_ROOT/server/assets/claude-hooks/model-secret-redact`, byte-exact in
 *     every release) is checked against the compiled-in pin, copied to a sibling temp dir,
 *     re-checked, sealed and renamed to `<id>`; `EEXIST`/`ENOTEMPTY` from that rename (another
 *     process won) is success once the existing dir verifies;
 *  3. a present `<id>` that does not verify is moved aside and replaced (audit
 *     `redaction_bundle_restored`);
 *  4. a source that does not match the pin installs nothing: unverified, `bundle_source_mismatch`.
 * Only a verified result carries the rendered entries; the policy reader adds them only then, so no
 * session is pointed at a directory the server has not just verified. The entries run the Node that
 * hook-node.js picks (T-2273); no bundle file depends on it.
 *
 * Runs at server start (startRedactionBundleDeploy), before every Claude spawn (through the
 * managed-settings source) and on the known-value service's 60 s sweep (refreshRedactionBundle).
 * Retention never deletes this server's id or any id a settings file names, and deletes nothing
 * when one of those files cannot be read.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { harnessDataHome, nassajDataDir } from '../../modules/providers/harness-update/snapshot/paths.js';
import { findAppRoot, getModuleDir } from '../../utils/runtime-paths.js';
import { setRedactionBundleSource, syncManagedSettingsFile } from '../isolation/claude-managed-settings.js';

import { readRegularFile, readRegularText } from './bounded-read.js';
import { hashTree, sameFileMap, sha256 } from './bundle-file-set.js';
import { CLAUDE_HOOK_ENTRIES, REDACTION_BUNDLE_FILES, REDACTION_BUNDLE_ID } from './claude-hook-bundle-pin.js';
import { chooseHookNode } from './hook-node.js';
import { bundleIdsInSettings, renderDeployedEntries } from './redaction-entries.js';

const BUNDLE_DIRNAME = 'model-secret-redact';
const ROOT_MODE = 0o700;
const SEALED_DIR_MODE = 0o700;
const SEALED_FILE_MODE = 0o444;
const FILE_CAP = 4 * 1024 * 1024;
const SETTINGS_CAP = 16 * 1024 * 1024;
const ID_RE = /^[0-9a-f]{64}$/;
const RETAIN_NEWEST = 3;
const RETAIN_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const LOG_TAG = '[model-redaction]';
const RACE_CODES = new Set(['EEXIST', 'ENOTEMPTY']);

/** The entry templates (`@BUNDLE_DIR@` unrendered) in settings-entry shape, from the pin. */
const ENTRY_TEMPLATES = Object.freeze(CLAUDE_HOOK_ENTRIES.map(({ event, matcher, command, timeout }) => ({
  event, matcher, hook: { type: 'command', command, timeout },
})));

/** Where this release keeps the byte-exact bundle (dist-server rewrites .js and drops the .json files). */
export function defaultBundleSource() {
  return path.join(findAppRoot(getModuleDir(import.meta.url)), 'server', 'assets', 'claude-hooks', BUNDLE_DIRNAME);
}

/** `<nassajDataDir(dataHome)>/model-secret-redact` (relocated by NASSAJ_HARNESS_DATA_HOME). */
export function redactionBundleRoot(dataHome = harnessDataHome()) {
  return path.join(nassajDataDir(dataHome), BUNDLE_DIRNAME);
}

/**
 * An unverified result. Whatever the cause, the drift problem is `bundle_source_mismatch` (qa ع1);
 * `cause` (source_differs | deploy_failed | path_unsafe) is for the log only.
 */
const failure = (cause, bundleId) => ({ verified: false, dir: null, bundleId, entries: null, restored: false,
  problem: 'bundle_source_mismatch', cause });

/** True when `dir` is a real directory holding exactly `files` (bounded, non-blocking reads). */
function verifies(dir, files) {
  try {
    return fs.lstatSync(dir).isDirectory() && sameFileMap(hashTree(dir), files);
  } catch {
    return false;
  }
}

/** Removes `dir` (read-only files go too: unlinking needs only the directory's write bit). */
function removeTree(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Files 0444, directories 0700. Not 0555 directories (the design's first choice): a tree like that
 * makes every recursive rm of a data home fail with EACCES (the isolated test runner, the
 * upgrade-path gate's sandbox teardown, the SSO e2e teardown), while the same uid can chmod it back
 * anyway; the write guard and the per-spawn verify are what protect the copy.
 */
function seal(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) seal(file);
    else fs.chmodSync(file, SEALED_FILE_MODE);
  }
  fs.chmodSync(dir, SEALED_DIR_MODE);
}

/** Copies exactly the pinned files from `source`; null when a source file is missing or differs. */
function copyPinned(source, tmp, files) {
  for (const [rel, digest] of Object.entries(files)) {
    const data = readRegularFile(path.join(source, rel), FILE_CAP);
    if (!data || sha256(data) !== digest) return null;
    const target = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: ROOT_MODE });
    fs.writeFileSync(target, data, { flag: 'wx', mode: 0o600 });
  }
  return tmp;
}

/** Installs `<root>/<id>` from `source`; returns null on success, else a failure cause. */
function install({ root, sourceDir, files, bundleId }) {
  const target = path.join(root, bundleId);
  const tmp = path.join(root, `.${bundleId}.tmp.${process.pid}.${Date.now()}`);
  try {
    fs.mkdirSync(tmp, { mode: ROOT_MODE });
    if (!copyPinned(sourceDir, tmp, files)) return 'source_differs';
    if (!verifies(tmp, files)) return 'deploy_failed';
    seal(tmp);
    try {
      fs.renameSync(tmp, target);
    } catch (error) {
      // Another process won the race (qa ت2): success once what it installed verifies.
      if (!RACE_CODES.has(error?.code) || !verifies(target, files)) throw error;
    }
    return verifies(target, files) ? null : 'deploy_failed';
  } finally {
    if (fs.existsSync(tmp)) removeTree(tmp);
  }
}

/** Moves a present `<id>` that (checked again now) does not verify out of the way; its new path or null. */
function setAside(root, bundleId, files) {
  const target = path.join(root, bundleId);
  try {
    fs.lstatSync(target);
  } catch {
    return null;
  }
  if (verifies(target, files)) return null;
  const aside = path.join(root, `.${bundleId}.bad.${process.pid}.${Date.now()}`);
  fs.renameSync(target, aside);
  return aside;
}

let config = null;
let lastResult = null;

/**
 * Verifies, or deploys, this build's bundle under `root`. Never throws.
 * @param {{root?: string, sourceDir?: string, files?: Record<string, string>, bundleId?: string,
 *   systemNode?: string, execPath?: string, audit?: (action: string, metadata: object) => void,
 *   logger?: {warn: (line: string) => void}}} [options] `systemNode` and `execPath` as chooseHookNode takes them
 * @returns {{verified: boolean, dir: string|null, bundleId: string, entries: object[]|null, restored: boolean,
 *   problem: null|'bundle_source_mismatch', cause?: string, node?: string}} `node` is the Node the entries run
 */
export function ensureRedactionBundle({ root = redactionBundleRoot(), sourceDir = defaultBundleSource(), files = REDACTION_BUNDLE_FILES,
  bundleId = REDACTION_BUNDLE_ID, systemNode, execPath, audit = () => {}, logger = console } = {}) {
  let result;
  try {
    result = deploy({ root, sourceDir, files, bundleId, audit, node: chooseHookNode({ systemNode, execPath }) });
  } catch (error) {
    result = failure('deploy_failed', bundleId);
    result.code = error?.code ?? 'error';
  }
  if (!result.verified && lastResult?.cause !== result.cause) {
    try {
      logger.warn(`${LOG_TAG} ${JSON.stringify({ event: 'redaction_bundle_unverified', cause: result.cause, code: result.code })}`);
    } catch { /* a broken logger must not break the caller */ }
  }
  lastResult = result;
  return result;
}

/** One ensure pass (may throw; ensureRedactionBundle turns that into a failure). */
function deploy({ root, sourceDir, files, bundleId, audit, node }) {
  const dir = path.join(root, bundleId);
  const entries = renderDeployedEntries(ENTRY_TEMPLATES, dir, node);
  if (!entries) return failure('path_unsafe', bundleId);
  const verified = { verified: true, dir, bundleId, entries, node, restored: false, problem: null };
  if (verifies(dir, files)) return verified;
  fs.mkdirSync(root, { recursive: true, mode: ROOT_MODE });
  const aside = setAside(root, bundleId, files);
  const cause = install({ root, sourceDir, files, bundleId });
  if (aside) {
    removeTree(aside);
    if (!cause) audit('redaction_bundle_restored', { bundleId });
  }
  return cause ? failure(cause, bundleId) : { ...verified, restored: Boolean(aside) };
}

/** The result of the latest ensure in this process (null before the first one). */
export function lastRedactionBundle() {
  return lastResult;
}

/**
 * The parsed settings file, `{}` when absent, or null when it exists and cannot be read or parsed
 * (retention then deletes nothing).
 */
function readSettingsForRetention(file) {
  try {
    fs.lstatSync(file);
  } catch (error) {
    return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? {} : null;
  }
  try {
    const parsed = JSON.parse(readRegularText(file, SETTINGS_CAP) ?? '');
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Settings files whose tagged entries may name a bundle: managed, operator, every member tier. */
function settingsFilesFor(operatorHome) {
  const claudeDir = path.join(operatorHome, '.claude');
  const usersRoot = path.join(operatorHome, '.nassaj-users');
  const memberFiles = [];
  for (const user of fs.existsSync(usersRoot) ? fs.readdirSync(usersRoot, { withFileTypes: true }) : []) {
    if (!user.isDirectory()) continue;
    memberFiles.push(path.join(usersRoot, user.name, '.gemini/config/plugins/nassaj-redaction/hooks.json'));
    for (const tier of fs.readdirSync(path.join(usersRoot, user.name), { withFileTypes: true })) {
      if (tier.isDirectory()) memberFiles.push(path.join(usersRoot, user.name, tier.name, 'settings.json'));
    }
  }
  return [path.join(claudeDir, 'managed-settings.json'), path.join(claudeDir, 'settings.json'), ...memberFiles];
}

/** Every bundle id a settings file names, or null when one of them cannot be read. */
export function referencedBundleIds(operatorHome) {
  const ids = new Set();
  for (const file of settingsFilesFor(operatorHome)) {
    const settings = readSettingsForRetention(file);
    if (settings === null) return null;
    if (file.endsWith('hooks.json')) {
      for (const match of JSON.stringify(settings).matchAll(/model-secret-redact\/([0-9a-f]{64})/gu)) ids.add(match[1]);
    } else for (const id of bundleIdsInSettings(settings)) ids.add(id);
  }
  return ids;
}

/**
 * Removes deployed bundles nobody needs: never `keepId`, never a referenced id, never anything when
 * a settings file cannot be read; of the rest the newest three stay and nothing younger than 24 h
 * goes. Leftover temp and set-aside dirs older than 24 h go too. Returns the removed names.
 * @param {{root: string, keepId: string, operatorHome: string, now?: number}} options
 */
export function pruneRedactionBundles({ root, keepId, operatorHome, now = Date.now() }) {
  let referenced;
  try {
    referenced = referencedBundleIds(operatorHome);
  } catch {
    referenced = null;
  }
  if (referenced === null || !fs.existsSync(root)) return [];
  const aged = (name) => now - fs.lstatSync(path.join(root, name)).mtimeMs > RETAIN_MIN_AGE_MS;
  const names = fs.readdirSync(root);
  const candidates = names.filter((name) => ID_RE.test(name) && name !== keepId && !referenced.has(name))
    .sort((a, b) => fs.lstatSync(path.join(root, b)).mtimeMs - fs.lstatSync(path.join(root, a)).mtimeMs)
    .slice(RETAIN_NEWEST);
  const leftovers = names.filter((name) => /^\.[0-9a-f]{64}\.(tmp|bad)\./.test(name));
  const removed = [...candidates, ...leftovers].filter(aged);
  for (const name of removed) removeTree(path.join(root, name));
  return removed;
}

/**
 * Ensure, then bring the managed tier in line (no write when it is current), then retention. What
 * server start and the 60 s sweep run. Never throws; null before startRedactionBundleDeploy.
 */
export function refreshRedactionBundle() {
  if (!config) return null;
  const result = ensureRedactionBundle(config);
  try {
    syncManagedSettingsFile(path.join(config.operatorHome, '.claude'), result);
    if (result.verified) pruneRedactionBundles({ root: config.root, keepId: result.bundleId, operatorHome: config.operatorHome });
  } catch { /* both are best effort; the next sweep retries */ }
  return result;
}

/**
 * Server start: from now on every writer of the managed and member tiers gets the verified entries
 * (claude-managed-settings source), and the managed tier is brought in line at once.
 * @param {{operatorHome?: string, dataHome?: string, sourceDir?: string,
 *   audit?: (action: string, metadata: object) => void, logger?: {warn: (line: string) => void}}} [options]
 */
export function startRedactionBundleDeploy({ operatorHome = os.homedir(), dataHome = harnessDataHome(), sourceDir = defaultBundleSource(),
  audit = () => {}, logger = console } = {}) {
  config = { operatorHome, root: redactionBundleRoot(dataHome), sourceDir, audit, logger };
  const current = config;
  setRedactionBundleSource(() => ensureRedactionBundle(current));
  return refreshRedactionBundle();
}

/** Test hook: forget the configuration and the last result. */
export function stopRedactionBundleDeployForTests() {
  config = null;
  lastResult = null;
  setRedactionBundleSource(null);
}
