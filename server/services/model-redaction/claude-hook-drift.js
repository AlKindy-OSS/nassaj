/**
 * claude-hook-drift (T-1801 M6, ADR-236 §6 and Coverage): at every Claude spawn, checks that the
 * deployed redaction copies are what this build expects, because the Claude hook is silent when
 * its bundle, its Node, `/usr/bin/env` or `/usr/bin/timeout` is missing (M4) and an agent
 * or a person could drop or change the tagged entries. Problems:
 *   redact_entry_missing | redact_entry_changed   the PostToolUse redaction entry (M4)
 *   guard_entry_missing  | guard_entry_changed    the PreToolUse write-guard entry (M6)
 *     (T-2147: compared with the pair rendered for the server's verified deployed bundle)
 *   bundle_missing | bundle_tampered   the deployed bundle directory (T-2147:
 *     `<nassajDataDir()>/model-secret-redact/<bundleId>`) against this build's pin (`bundle_outdated`
 *     named a stale nassaj-core copy, which no Claude session runs any more)
 *   bundle_source_mismatch   the server could not verify or deploy its bundle (ADR-236 U3), so no
 *     session is pointed at it and the operator's own entries pass through
 *   binary_missing:<node|env|timeout>   the K5 wrapper's binaries; `node` when neither the Node the entry
 *     names nor its `/usr/bin/node` fallback is usable (T-2273)
 *   hooks_disabled       `disableAllHooks: true` in a loaded settings source, unless that source is
 *     outside the managed tier and the managed tier holds the pair (Claude still runs managed hooks)
 *   foreign_output_hook  another PostToolUse hook that names `updatedToolOutput` (C-1l; chained on 2.1.337)
 * State: `ok`; `not_installed` (both entries and the bundle absent: the server has not deployed in
 * this process); otherwise `drift`. This module only reports. Whether a chat starts is decided by
 * claude-redaction-gate.js (T-2273), which adds `host_set_*` and `self_test:*` problems of its own.
 * The result is kept per member and served by the model-redaction status endpoints: the owner sees
 * the worst state, a member their own (M5 shows it).
 * Reads only; never throws (a failed check is state `unknown`).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { mergedUserSettings, readOperatorPolicySettings } from '../isolation/claude-managed-settings.js';
import { readClaudeSpawnSettings } from '../isolation/claude-spawn-settings.js';

import { readRegularText } from './bounded-read.js';
import { hashTree, sameFileMap } from './bundle-file-set.js';
import { CLAUDE_HOOK_ENTRIES, REDACTION_BUNDLE_FILES } from './claude-hook-bundle-pin.js';
import { systemNodeState } from './hook-node.js';
import { defaultRedactionDir, readHostKey } from './host-fingerprint-set.js';
import { lastRedactionBundle } from './redaction-bundle-deploy.js';
import { REDACTION_TAG as TAG, SYSTEM_NODE } from './redaction-entries.js';

const MANAGED_LABEL = 'managed policy settings';
const NOT_INSTALLED = new Set(['redact_entry_missing', 'guard_entry_missing', 'bundle_missing']);
const SCRIPT_RE = /(?:~|\$HOME|\$\{HOME\}|\/)[^\s'";|&<>]*\.(?:c?m?js|sh|py)\b/g;
const SCRIPT_CAP = 1024 * 1024;
/** Bound on stored per-user results and on member trees the pre-launch check reads. */
export const MAX_USERS = 1000;
const RANK = Object.freeze({ ok: 0, not_installed: 1, unknown: 2, drift: 3 });
const CHECK_PATH = '/usr/bin:/bin';
const POLICY_CAP = 16 * 1024 * 1024;

/** True when `file` is an executable regular file and, for `/usr/bin/node`, not known to be unusable. */
function isUsableBinary(file) {
  if (file === SYSTEM_NODE) return systemNodeState() !== 'bad';
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The wrapper binaries it cannot run; `node` is the one the rendered entry names, else `/usr/bin/node`. */
function binaryProblems(node, isExecutable) {
  const candidates = { node: [node, SYSTEM_NODE], env: ['/usr/bin/env'], timeout: ['/usr/bin/timeout'] };
  return Object.entries(candidates).filter(([, files]) => !files.some((file) => isExecutable(file)))
    .map(([name]) => `binary_missing:${name}`);
}

/** The loaded sources whose hooks Claude runs (allowManagedHooksOnly keeps managed ones only). */
function hookSources(sources) {
  const loaded = sources.filter((source) => source.status === 'ok' && source.settings);
  const managedOnly = loaded.some((s) => s.label === MANAGED_LABEL && s.settings.allowManagedHooksOnly === true);
  return managedOnly ? loaded.filter((s) => s.label === MANAGED_LABEL) : loaded;
}

/** Every command hook of `event` in `sources`: [{matcher, command, timeout}]. */
function hooksOf(sources, event) {
  return sources.flatMap((source) => {
    const groups = source.settings.hooks?.[event];
    return (Array.isArray(groups) ? groups : []).flatMap((group) => (Array.isArray(group?.hooks) ? group.hooks : [])
      .filter((hook) => typeof hook?.command === 'string')
      .map((hook) => ({ matcher: group.matcher, command: hook.command, timeout: hook.timeout })));
  });
}

/**
 * Missing or changed tagged entries. `pins` null (no verified deployed bundle, so no rendered pair
 * to compare with): only a missing entry is reported; bundle_source_mismatch says the rest.
 */
function entryProblems(sources, pins) {
  return CLAUDE_HOOK_ENTRIES.flatMap(({ name, event }, i) => {
    const tagged = hooksOf(sources, event).filter((hook) => hook.command.includes(TAG));
    if (tagged.length === 0) return [`${name}_entry_missing`];
    const pin = pins?.[i];
    if (!pin) return [];
    const exact = tagged.some((hook) => hook.matcher === pin.matcher && hook.command === pin.hook.command
      && hook.timeout === pin.hook.timeout);
    return exact ? [] : [`${name}_entry_changed`];
  });
}

/** The redaction command of `entries` (the deployed pair) as the loaded settings hold it, or null. */
function redactionCommandIn(sources, entries) {
  const pin = entries?.[CLAUDE_HOOK_ENTRIES.findIndex(({ name }) => name === 'redact')];
  if (!pin) return null;
  return hooksOf(hookSources(sources), pin.event).find((hook) => hook.command === pin.hook.command)?.command ?? null;
}

/** The label of the source whose `disableAllHooks` stops the redaction hook, or null when none does. */
function hooksDisabledBy(active, entries) {
  const off = active.filter((source) => source.settings.disableAllHooks === true);
  const managed = active.filter((source) => source.label === MANAGED_LABEL);
  const managedHoldsPair = entries && entryProblems(managed, entries).length === 0;
  const effective = managedHoldsPair ? off.filter((source) => source.label === MANAGED_LABEL) : off;
  return effective[0]?.label ?? null;
}

/** Bundle problems: [] when `dir` holds exactly this build's files (a deployed dir has no manifest). */
function bundleProblems(dir, pinnedFiles) {
  if (!fs.existsSync(dir)) return ['bundle_missing'];
  return sameFileMap(hashTree(dir), pinnedFiles) ? [] : ['bundle_tampered'];
}

/** True when an untagged PostToolUse hook names updatedToolOutput, inline or in a script it runs. */
function hasForeignOutputHook(sources, home) {
  return hooksOf(sources, 'PostToolUse').filter((hook) => !hook.command.includes(TAG)).some((hook) => {
    if (hook.command.includes('updatedToolOutput')) return true;
    return [...hook.command.matchAll(SCRIPT_RE)].some(([word]) => {
      const file = word.replace(/^~(?=\/)|^\$\{HOME\}|^\$HOME/, home);
      // Bounded and non-blocking: a member can point this at a FIFO (qa I7). An oversized or
      // unreadable script is not proof of a foreign rewrite, so it does not count.
      return readRegularText(file, SCRIPT_CAP)?.includes('updatedToolOutput') ?? false;
    });
  });
}

/** Problems of the server's deployed bundle (or why there is none); hashed once per call site. */
function bundleState(redaction, pinnedFiles) {
  const deployed = redaction?.verified ? redaction : null;
  return deployed ? bundleProblems(deployed.dir, pinnedFiles) : [redaction?.problem ?? 'bundle_missing'];
}

/**
 * The drift state of the Claude redaction hook for one spawn's settings.
 * @param {{sources: Array<{label: string, status: string, settings: object|null}>, home: string,
 *   isExecutable?: (file: string) => boolean, pinnedFiles?: Record<string, string>,
 *   redaction?: {verified: boolean, dir: string|null, entries: object[]|null, problem: string|null, node?: string}|null,
 *   bundle?: string[], now?: number}} input `sources` as readClaudeSpawnSettings returns them; `home`
 *   the spawn's HOME; `redaction` the server's latest bundle deploy result (default: this process's
 *   last one); `bundle` its problems when the caller already computed them (B-1901)
 * @returns {{state: 'ok'|'not_installed'|'drift', problems: string[], checkedAt: string}}
 */
export function checkClaudeHookDrift({ sources, home, isExecutable = isUsableBinary, pinnedFiles = REDACTION_BUNDLE_FILES,
  redaction = lastRedactionBundle(), bundle = null, now = Date.now() }) {
  const active = hookSources(sources);
  const deployed = redaction?.verified ? redaction : null;
  const problems = [
    ...(hooksDisabledBy(active, deployed?.entries ?? null) ? ['hooks_disabled'] : []),
    ...entryProblems(active, deployed?.entries ?? null),
    ...(bundle ?? bundleState(redaction, pinnedFiles)),
    ...binaryProblems(deployed?.node ?? SYSTEM_NODE, isExecutable),
    ...(hasForeignOutputHook(active, home) ? ['foreign_output_hook'] : []),
  ];
  const notInstalled = [...NOT_INSTALLED].every((p) => problems.includes(p))
    && problems.every((p) => NOT_INSTALLED.has(p) || p.startsWith('binary_missing:'));
  const state = problems.length === 0 ? 'ok' : notInstalled ? 'not_installed' : 'drift';
  return { state, problems, checkedAt: new Date(now).toISOString() };
}

/** The chat notice a member gets when their spawn turns to drift (the client translates the code). */
export const REDACTION_HOOK_DRIFT_NOTICE_CODE = 'redaction_hook_drift';
export const REDACTION_HOOK_DRIFT_NOTICE_TEXT = 'Model secret redaction is incomplete on this node. Tell the owner.';

/**
 * Whether the owner switch is on, read from the database (T-2273: the running service learns of a
 * change only at its next refresh). Loaded lazily so a Claude spawn does not pull the database in at
 * import; any failure reads as on (§2: an unverifiable switch is on).
 * @param {string} [home] the home whose host key signed the switch
 */
export async function modelRedactionSwitchOn(home = os.homedir()) {
  try {
    const { readStoredSwitch } = await import('./model-redaction-switch.js');
    return readStoredSwitch(readHostKey(defaultRedactionDir(home))).enabled !== false;
  } catch {
    return true;
  }
}

/**
 * Latest result per user key (qa I9) with its record time; bounded, oldest forgotten first. An
 * entry older than DRIFT_ENTRY_TTL_MS is forgotten (qa R2-1), so a member who stopped spawning
 * Claude does not keep a stale state in everyone's view.
 */
const byUser = new Map();

/** A spawn result counts for a day; a member's next spawn refreshes it. */
export const DRIFT_ENTRY_TTL_MS = 24 * 60 * 60 * 1000;

const signature = (result) => `${result.state}|${result.problems.join(',')}`;
const userKey = (userId) => String(userId ?? 'anonymous');

/** Drops expired entries; the map is in record order, so the scan stops at the first fresh one. */
function pruneExpired(now) {
  for (const [key, entry] of byUser) {
    if (now - entry.atMs <= DRIFT_ENTRY_TTL_MS) break;
    byUser.delete(key);
  }
}

/**
 * Stores a spawn result for a user. Returns true when the state or problems changed for that user
 * (the chat line is shown only then, qa T5).
 */
export function recordClaudeHookDrift(userId, result, { now = Date.now() } = {}) {
  pruneExpired(now);
  const key = userKey(userId);
  const before = byUser.get(key)?.result;
  byUser.delete(key);
  if (byUser.size >= MAX_USERS) byUser.delete(byUser.keys().next().value);
  byUser.set(key, { result, atMs: now });
  return !before || signature(before) !== signature(result);
}

/** A member's latest unexpired spawn result, or null when they have none. */
export function getClaudeHookDriftForUser(userId, { now = Date.now() } = {}) {
  pruneExpired(now);
  return byUser.get(userKey(userId))?.result ?? null;
}

/** The worst state of `results` (non-empty), its problems merged and sorted, the latest time. */
function worstOf(results) {
  const worst = results.reduce((a, b) => (RANK[b.state] > RANK[a.state] ? b : a));
  const problems = [...new Set(results.filter((r) => r.state === worst.state).flatMap((r) => r.problems))].sort();
  const checkedAt = results.map((r) => r.checkedAt).sort().at(-1);
  return { state: worst.state, problems, checkedAt };
}

/**
 * The owner view: the worst state over all members' unexpired spawns (problems merged, latest
 * time), with each member's result in `byUser`. With none, a fresh read-only check of what a
 * member launch loads (B-1901, see launchSettingsCheck).
 * @param {{now?: number, operatorHome?: string, managedSettingsDir?: string}} [options]
 *   `managedSettingsDir` replaces /etc/claude-code (test seam)
 */
export function getClaudeHookDriftStatus({ now = Date.now(), operatorHome = os.homedir(), managedSettingsDir } = {}) {
  pruneExpired(now);
  if (byUser.size === 0) return { ...launchSettingsCheck(operatorHome, managedSettingsDir), byUser: {} };
  const perUser = Object.fromEntries([...byUser].map(([key, entry]) => [key, entry.result]));
  return { ...worstOf(Object.values(perUser)), byUser: perUser };
}

/** Problems every launch on this server shares: the bundle, the wrapper's binaries, the host set, the self-test. */
const isServerWide = (problem) => /^(?:bundle_|binary_missing:|host_set_|self_test:)/.test(problem);

/**
 * The hook state that applies to one member's run (qa R2-1): their own latest spawn (`source:
 * 'spawn'`), else the node-wide worst state (`source: 'precheck'`: they have not spawned Claude
 * yet, so no own result exists). T-2189 F1: the header treats a precheck guess as unverified.
 * qa I3: other members' spawns say nothing certain about this member's own settings, so their
 * drift counts here only when a problem is server-wide; otherwise this member's state is `unknown`.
 * The pre-launch check (no spawn recorded yet) reads the launch trees themselves and stands.
 * @returns {{state: string, source: 'spawn'|'precheck'}}
 */
export function claudeHookStateForUser(userId, { now = Date.now(), ...fallback } = {}) {
  const own = getClaudeHookDriftForUser(userId, { now });
  if (own) return { state: own.state, source: 'spawn' };
  const node = getClaudeHookDriftStatus({ now, ...fallback });
  const othersOnly = Object.keys(node.byUser ?? {}).length > 0;
  const memberSpecific = node.state === 'drift' && othersOnly && !node.problems.some(isServerWide);
  return { state: memberSpecific ? 'unknown' : node.state, source: 'precheck' };
}

/** Test hook: forgets every stored result. */
export function resetClaudeHookDriftForTests() {
  byUser.clear();
}

/** A failed check: state `unknown`, which still shows the warning. */
const failedCheck = (error) => ({ state: 'unknown', problems: [`check_failed:${String(error?.code ?? 'error').toLowerCase()}`],
  checkedAt: new Date().toISOString() });

/**
 * The check for a spawn env; any failure is `unknown` (never throws). `seed` maps the sources read
 * to what the launch will load (B-1901: the member tier as the launch seeds it).
 */
function safeCheck(env, cwd, ctx, { bundle = null, seed = (sources) => sources } = {}) {
  try {
    const sources = seed(readClaudeSpawnSettings(env, cwd, ctx));
    return checkClaudeHookDrift({ sources, home: env.HOME || os.homedir(), bundle });
  } catch (error) {
    return failedCheck(error);
  }
}

/** True unless `file` is plainly absent (an unreadable path counts as present: fail closed). */
function mayExist(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    return error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR';
  }
}

/**
 * The config dirs of members who have launched Claude here (`<home>/.nassaj-users/<id>/.claude`
 * holding a settings.json, readable or not), sorted and bounded. A member without one has not
 * launched yet; their first launch seeds it from the operator policy before Claude starts.
 * Throws when the members root exists but cannot be listed.
 */
export function launchedMemberConfigDirs(operatorHome) {
  const usersRoot = path.join(operatorHome, '.nassaj-users');
  let entries;
  try {
    entries = fs.readdirSync(usersRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  }
  const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(usersRoot, entry.name, '.claude'))
    .filter((dir) => mayExist(path.join(dir, 'settings.json'))).sort();
  if (dirs.length > MAX_USERS) throw Object.assign(new Error('too many member trees'), { code: 'too_many_members' });
  return dirs;
}

/**
 * The operator policy every launch seeds into the member tier, with the server's latest bundle
 * result (fail closed: throws when there is none yet, or when the operator file exists and is not
 * a readable JSON object, since the policy reader would silently read that as empty).
 */
function seededPolicy(operatorHome, redaction) {
  if (!redaction) throw Object.assign(new Error('no bundle result yet'), { code: 'bundle_unknown' });
  const claudeDir = path.join(operatorHome, '.claude');
  const file = path.join(claudeDir, 'settings.json');
  if (mayExist(file)) {
    let parsed = null;
    try {
      parsed = JSON.parse(readRegularText(file, POLICY_CAP) ?? '');
    } catch { /* classified below */ }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Object.assign(new Error('operator policy unreadable'), { code: 'policy_unreadable' });
    }
  }
  return readOperatorPolicySettings(claudeDir, redaction);
}

/**
 * The sources with the member tier as the next launch writes it (mergePolicyIntoUserSettings): a
 * missing file becomes the policy alone; an unreadable one stays unreadable (fail closed).
 */
function seededSources(sources, policy, withdrawDeployed) {
  return sources.map((source) => {
    if (source.label !== 'user settings' || source.status === 'unreadable') return source;
    return { ...source, status: 'ok', settings: mergedUserSettings(source.settings ?? {}, policy, { withdrawDeployed }) };
  });
}

/**
 * B-1901: the node-wide state before any Claude launch in this process. Every member launch runs
 * with CLAUDE_CONFIG_DIR set to the member's tree, so it loads the managed tier Claude really reads
 * (`/etc/claude-code`, absent on some nodes) and the member's settings, never the operator's own
 * `~/.claude/settings.json`. Each member file is judged as the launch seeds it first (operator
 * policy merged in memory, so a pair rendered for a previous bundle id does not count). The worst
 * state over those trees decides; with no member tree yet, the operator HOME as before. Read-only;
 * never throws (an unlistable root, too many trees, no bundle result or an unreadable operator
 * policy is `unknown`).
 */
function launchSettingsCheck(operatorHome, managedSettingsDir) {
  const ctx = { managedSettingsDir };
  let dirs;
  try {
    dirs = launchedMemberConfigDirs(operatorHome);
  } catch (error) {
    return failedCheck(error);
  }
  if (dirs.length === 0) return safeCheck({ HOME: operatorHome, PATH: CHECK_PATH }, operatorHome, ctx);
  const redaction = lastRedactionBundle();
  let bundle;
  let policy;
  try {
    bundle = bundleState(redaction, REDACTION_BUNDLE_FILES);
    policy = seededPolicy(operatorHome, redaction);
  } catch (error) {
    return failedCheck(error);
  }
  const seed = (sources) => seededSources(sources, policy, redaction.verified === false);
  // The filesystem root as cwd: project settings belong to each chat's own directory (the per-spawn
  // check reads them); the operator HOME would load the operator's settings.json as a project file.
  const cwd = path.parse(operatorHome).root;
  return worstOf(dirs.map((dir) => safeCheck({ HOME: operatorHome, CLAUDE_CONFIG_DIR: dir, PATH: CHECK_PATH },
    cwd, ctx, { bundle, seed })));
}

/** The `env` values Claude takes from the sources of `label` into its own env, and so into its hooks' (later files win). */
function settingsEnv(sources, label) {
  const values = sources.filter((source) => source.label === label && source.status === 'ok')
    .flatMap(({ settings }) => (settings.env && typeof settings.env === 'object' ? Object.entries(settings.env) : []));
  return Object.fromEntries(values.filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))
    .map(([name, value]) => [name, String(value)]));
}

/**
 * Checks what one Claude spawn will load. Reads only, records nothing, never throws.
 * @param {NodeJS.ProcessEnv} env the final spawn env
 * @param {string|null} cwd
 * @param {{userId?: string|number|null, managedSettingsDir?: string}} [ctx] `managedSettingsDir`
 *   replaces /etc/claude-code (test seam)
 * @returns {{result: {state: string, problems: string[], checkedAt: string}, command: string|null,
 *   disabledBy: string|null, memberEnv: Record<string, string>, managedEnv: Record<string, string>}} `command` is
 *   the redaction command those settings run, null when they do not hold the deployed one; `disabledBy` names
 *   the settings source that turns the hook off; `memberEnv` and `managedEnv` are the `env` Claude adds to its
 *   own, managed last. A project's `env` is left out: Claude ignores HOME there (measured, T-2273 review).
 */
export function inspectClaudeHookForSpawn(env, cwd, { userId = null, managedSettingsDir } = {}) {
  const dir = cwd || env.HOME || os.homedir();
  const ctx = { userId, managedSettingsDir };
  const result = safeCheck(env, dir, ctx);
  if (result.state === 'unknown') return { result, command: null, disabledBy: null, memberEnv: {}, managedEnv: {} };
  const sources = readClaudeSpawnSettings(env, dir, ctx);
  const entries = lastRedactionBundle()?.entries ?? null;
  return { result, command: redactionCommandIn(sources, entries), disabledBy: hooksDisabledBy(hookSources(sources), entries),
    memberEnv: settingsEnv(sources, 'user settings'), managedEnv: settingsEnv(sources, MANAGED_LABEL) };
}
