/**
 * claude-hook-drift (T-1801 M6, ADR-236 §6 and Coverage): at every Claude spawn, checks that the
 * deployed redaction copies are what this build expects, because the Claude hook is silent when
 * its bundle, `/usr/bin/node`, `/usr/bin/env` or `/usr/bin/timeout` is missing (M4) and an agent
 * or a person could drop or change the tagged entries. Problems:
 *   redact_entry_missing | redact_entry_changed   the PostToolUse redaction entry (M4)
 *   guard_entry_missing  | guard_entry_changed    the PreToolUse write-guard entry (M6)
 *     (T-2147: compared with the pair rendered for the server's verified deployed bundle)
 *   bundle_missing | bundle_tampered   the deployed bundle directory (T-2147:
 *     `<nassajDataDir()>/model-secret-redact/<bundleId>`) against this build's pin (`bundle_outdated`
 *     named a stale nassaj-core copy, which no Claude session runs any more)
 *   bundle_source_mismatch   the server could not verify or deploy its bundle (ADR-236 U3), so no
 *     session is pointed at it and the operator's own entries pass through
 *   binary_missing:<node|env|timeout>   the K5 wrapper's fixed binaries
 *   hooks_disabled       `disableAllHooks: true` in a loaded settings source
 *   foreign_output_hook  another PostToolUse hook that names `updatedToolOutput` (last write wins, C-1l)
 * State: `ok`; `not_installed` (both entries and the bundle absent: the server has not deployed in
 * this process); otherwise `drift`. A warning, not a refusal (owner decision 3): the spawn goes on, the
 * result is kept per member, logged when it changes and served by the model-redaction status
 * endpoints: the owner sees the worst state, a member their own (M5 shows it).
 * Reads only; never throws (a failed check is state `unknown`).
 */
import fs from 'node:fs';
import os from 'node:os';

import { readClaudeSpawnSettings } from '../isolation/claude-spawn-settings.js';

import { readRegularText } from './bounded-read.js';
import { hashTree, sameFileMap } from './bundle-file-set.js';
import { CLAUDE_HOOK_ENTRIES, REDACTION_BUNDLE_FILES } from './claude-hook-bundle-pin.js';
import { lastRedactionBundle } from './redaction-bundle-deploy.js';
import { REDACTION_TAG as TAG } from './redaction-entries.js';

const MANAGED_LABEL = 'managed policy settings';
const BINARIES = Object.freeze({ node: '/usr/bin/node', env: '/usr/bin/env', timeout: '/usr/bin/timeout' });
const NOT_INSTALLED = new Set(['redact_entry_missing', 'guard_entry_missing', 'bundle_missing']);
const SCRIPT_RE = /(?:~|\$HOME|\$\{HOME\}|\/)[^\s'";|&<>]*\.(?:c?m?js|sh|py)\b/g;
const SCRIPT_CAP = 1024 * 1024;
const MAX_USERS = 1000;
const RANK = Object.freeze({ ok: 0, not_installed: 1, unknown: 2, drift: 3 });
const LOG_TAG = '[model-redaction]';

/** True when `file` is an executable regular file. */
function isExecutableFile(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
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

/**
 * The drift state of the Claude redaction hook for one spawn's settings.
 * @param {{sources: Array<{label: string, status: string, settings: object|null}>, home: string,
 *   isExecutable?: (file: string) => boolean, pinnedFiles?: Record<string, string>,
 *   redaction?: {verified: boolean, dir: string|null, entries: object[]|null, problem: string|null}|null,
 *   now?: number}} input `sources` as readClaudeSpawnSettings returns them; `home` the spawn's HOME;
 *   `redaction` the server's latest bundle deploy result (default: this process's last one)
 * @returns {{state: 'ok'|'not_installed'|'drift', problems: string[], checkedAt: string}}
 */
export function checkClaudeHookDrift({ sources, home, isExecutable = isExecutableFile, pinnedFiles = REDACTION_BUNDLE_FILES,
  redaction = lastRedactionBundle(), now = Date.now() }) {
  const active = hookSources(sources);
  const deployed = redaction?.verified ? redaction : null;
  const problems = [
    ...(active.some((source) => source.settings.disableAllHooks === true) ? ['hooks_disabled'] : []),
    ...entryProblems(active, deployed?.entries ?? null),
    ...(deployed ? bundleProblems(deployed.dir, pinnedFiles) : [redaction?.problem ?? 'bundle_missing']),
    ...Object.entries(BINARIES).filter(([, file]) => !isExecutable(file)).map(([name]) => `binary_missing:${name}`),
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
 * Whether the owner switch is on. Loaded lazily so a Claude spawn does not pull the known-value
 * service in at import; any failure reads as on (§2: an unverifiable switch is on).
 */
export async function modelRedactionSwitchOn() {
  try {
    const { getModelRedactionStatus } = await import('./known-value-runtime.js');
    return getModelRedactionStatus().enabled !== false;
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

/**
 * The owner view: the worst state over all members' unexpired spawns (problems merged, latest
 * time), with each member's result in `byUser`. With none, a fresh read-only check of the
 * server's own HOME.
 */
export function getClaudeHookDriftStatus({ now = Date.now() } = {}) {
  pruneExpired(now);
  if (byUser.size === 0) {
    const home = os.homedir();
    return { ...safeCheck({ HOME: home, PATH: '/usr/bin:/bin' }, home, {}), byUser: {} };
  }
  const results = [...byUser.values()].map((entry) => entry.result);
  const worst = results.reduce((a, b) => (RANK[b.state] > RANK[a.state] ? b : a));
  const problems = [...new Set(results.filter((r) => r.state === worst.state).flatMap((r) => r.problems))].sort();
  const checkedAt = results.map((r) => r.checkedAt).sort().at(-1);
  const perUser = Object.fromEntries([...byUser].map(([key, entry]) => [key, entry.result]));
  return { state: worst.state, problems, checkedAt, byUser: perUser };
}

/**
 * The hook state that applies to one member's run (qa R2-1): their own latest spawn, else the
 * node-wide worst state (they have not spawned Claude yet, so no own result exists).
 */
export function claudeHookStateForUser(userId, { now = Date.now() } = {}) {
  return (getClaudeHookDriftForUser(userId, { now }) ?? getClaudeHookDriftStatus({ now })).state;
}

/** Test hook: forgets every stored result. */
export function resetClaudeHookDriftForTests() {
  byUser.clear();
}

/** The check for a spawn env; any failure is `unknown` (never throws). */
function safeCheck(env, cwd, ctx) {
  try {
    const sources = readClaudeSpawnSettings(env, cwd, ctx);
    return checkClaudeHookDrift({ sources, home: env.HOME || os.homedir() });
  } catch (error) {
    return { state: 'unknown', problems: [`check_failed:${error?.code ?? 'error'}`], checkedAt: new Date().toISOString() };
  }
}

/**
 * Runs the check for one Claude spawn, records it for the member and logs a non-ok state (codes
 * only). `changed` is true when the member's state or problems differ from their previous spawn.
 * @param {NodeJS.ProcessEnv} env the final spawn env
 * @param {string|null} cwd
 * @param {{userId?: string|number|null, logger?: {warn: (line: string) => void}, managedSettingsDir?: string}} [ctx]
 *   `managedSettingsDir` replaces /etc/claude-code (test seam)
 * @returns {{result: {state: string, problems: string[], checkedAt: string}, changed: boolean}}
 */
export function checkClaudeHookDriftForSpawn(env, cwd, { userId = null, logger = console, managedSettingsDir } = {}) {
  const result = safeCheck(env, cwd || env.HOME || os.homedir(), { userId, managedSettingsDir });
  const changed = recordClaudeHookDrift(userId, result);
  if (result.state !== 'ok' && changed) {
    try {
      logger.warn(`${LOG_TAG} ${JSON.stringify({ event: 'claude_hook_drift', state: result.state, problems: result.problems })}`);
    } catch { /* a broken logger must not break the spawn */ }
  }
  return { result, changed };
}
