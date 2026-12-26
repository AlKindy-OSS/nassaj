/**
 * claude-managed-settings — B-14 / T-1023
 *
 * Separates "operator-imposed policy" from "user personal preference" in Claude
 * Code settings, and implements a two-layer policy delivery mechanism so that
 * hooks (zero-rule-guard, config-protection), permissions, and other policy keys
 * reach EVERY isolated session (CLAUDE_CONFIG_DIR=~/.nassaj-users/<id>/.claude)
 * without a symlink that would pollute the central file with personal writes.
 *
 * Layer 1 — /etc symlink path (unconditional; Claude Code loads this tier for
 *   EVERY session regardless of CLAUDE_CONFIG_DIR or settingSources):
 *     ~/.claude/managed-settings.json  ←  kept in sync by syncManagedSettingsFile()
 *     /etc/claude-code/managed-settings.json  →  symlink to the above (in place
 *       since 2026-06-11; requires sudo only if the symlink ever needs recreation).
 *   Claude Code's admin tier wins over the user tier for any key present in both,
 *   and a PreToolUse hook listed here cannot be suppressed by user settings.
 *
 * Layer 2 — user settings seeding (defense-in-depth, personal-pref aware):
 *     mergePolicyIntoUserSettings() seeds all POLICY_KEYS into the user's isolated
 *     settings.json at every spawn, preserving every key that is NOT a policy key
 *     (e.g. theme, language, verbosity). This ensures:
 *       (a) if the /etc symlink ever breaks, the user still has the policy in their
 *           own file;
 *       (b) nassaj's own code can read the complete effective policy from one file
 *           without consulting /etc.
 *
 * Entry point: applyOperatorPolicy(userClaudeDir, operatorHome?) — call this in
 * resolveProviderEnv's claude case, after provisionUserDirs(), on every spawn so
 * policy changes propagate without a server restart or re-provisioning.
 *
 * Design constraints:
 *   - Never reads from / writes to real ~/.claude or ~/.nassaj-users during tests —
 *     all paths are passed as explicit arguments so tests can sandbox with temp dirs.
 *   - Personal preference keys (theme, language, verbosity, …) are NEVER written to
 *     managed-settings.json and NEVER overridden in the user settings; they stay
 *     exclusively in the user tier.
 *   - All writes are atomic (tmp-file + rename) to protect against partial reads by
 *     a concurrent Claude Code process.
 *   - Every public function is non-blocking: errors are caught, logged, and never
 *     propagated to the spawn path.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// T-2147 (ADR-236 U3): the single rule for swapping the tagged redaction pair (built-ins only).
// eslint-disable-next-line boundaries/no-unknown
import { deployedEntriesIn, withoutDeployedHooks, withRedactionEntries } from '../model-redaction/redaction-entries.js';

// ---------- Policy key registry ----------

/**
 * Settings keys that are OPERATOR-IMPOSED POLICY.
 * These must reach every isolated session and may not be overridden by user prefs.
 *
 *   hooks                            zero-rule-guard, config-protection, graphify hints
 *   permissions                      allow / deny rules
 *   cleanupPeriodDays                engine sweeper pinned out of the way (ADR-259 D1: 3650)
 *   enabledPlugins                   fleet-wide plugin catalogue
 *   extraKnownMarketplaces           fleet-standard plugin sources
 *   effortLevel                      operator-default effort level / effort cap
 *   skipDangerousModePermissionPrompt  operator-controlled safety flag
 *
 * Any key NOT in this list is treated as a personal user preference and is never
 * copied into managed-settings.json or overwritten in the user tier.
 */
export const POLICY_KEYS = Object.freeze([
  'hooks',
  'permissions',
  'cleanupPeriodDays',
  'enabledPlugins',
  'extraKnownMarketplaces',
  'effortLevel',
  'skipDangerousModePermissionPrompt',
]);

// ---------- Internal helpers ----------

/**
 * Read a JSON object, returning {} for missing settings. Read failures are
 * tolerated on the spawn path and propagated before explicit writes.
 *
 * @param {string} filePath
 * @param {boolean} [strict] Reject unreadable or malformed settings before an operator write.
 * @returns {object}
 */
function safeReadJson(filePath, strict = false) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
    if (strict) throw new Error('Invalid operator settings');
  } catch (error) {
    if (strict && error.code !== 'ENOENT') throw error;
    // Missing settings, or a best-effort read for the spawn path.
  }
  return {};
}

/**
 * Atomically write `content` as indented JSON to `filePath` using a sibling
 * temp file + rename so any concurrent reader never sees a partial write. The
 * temp file is cleaned up on failure (best-effort).
 *
 * B-2128: an existing file keeps its mode; the temp file is private until it has it.
 *
 * Top-level keys are sorted alphabetically for a stable, diffable output.
 *
 * @param {string} filePath  absolute destination path
 * @param {object} content   plain object to serialise
 */
function atomicWriteJson(filePath, content) {
  const dir = path.dirname(filePath);
  const rand = Math.random().toString(36).slice(2);
  const tmp = path.join(dir, `.mgs-tmp-${Date.now()}-${rand}.json`);

  // Sort top-level keys so identical policy always produces identical bytes.
  const sorted = /** @type {object} */ ({});
  for (const key of Object.keys(content).sort()) {
    sorted[key] = content[key];
  }

  fs.mkdirSync(dir, { recursive: true });
  const existing = fs.statSync(filePath, { throwIfNoEntry: false });
  try {
    fs.writeFileSync(tmp, JSON.stringify(sorted, null, 2) + '\n', { encoding: 'utf8', mode: existing ? 0o600 : 0o666 });
    if (existing) fs.chmodSync(tmp, existing.mode & 0o777);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort */ }
    throw err;
  }
}

/**
 * Canonical JSON string of an object (top-level keys sorted) for content
 * comparison. Used to skip unnecessary writes when the file is already current.
 *
 * @param {object} obj
 * @returns {string}
 */
function toCanonical(obj) {
  const sorted = /** @type {object} */ ({});
  for (const key of Object.keys(obj).sort()) {
    sorted[key] = obj[key];
  }
  return JSON.stringify(sorted, null, 2) + '\n';
}

// ---------- Redaction bundle entries (T-2147) ----------

/**
 * T-2147 (ADR-236 Addendum U3): what the server's redaction bundle deploy returned for this call,
 * provided by redaction-bundle-deploy.js once the server has started it (null before, and in any
 * process that never starts it, which keeps the pair it finds: KEEP_DEPLOYED).
 * @type {null | (() => {verified: boolean, entries: object[]|null})}
 */
let redactionBundleSource = null;

/** Sets (or clears with null) the provider of the verified redaction bundle. */
export function setRedactionBundleSource(source) {
  redactionBundleSource = typeof source === 'function' ? source : null;
}

/** T-2255: the entries are `sh` commands. Windows cannot run them; there the SDK callbacks do their work. */
const rendersEntries = () => process.platform !== 'win32';

/**
 * True when the pair the server rendered earlier must go: its deploy ran in this call and did NOT verify
 * (qa H1), or this platform takes no entries.
 */
const withdrawsDeployed = (redaction) => redaction?.verified === false || (Boolean(redaction) && !rendersEntries());

/** `settings` without the tagged hooks that name a server-deployed bundle (operator-owned ones stay). */
function withoutDeployedPair(settings) {
  if (!settings.hooks || typeof settings.hooks !== 'object') return settings;
  return { ...settings, hooks: withoutDeployedHooks(settings.hooks) };
}

/**
 * T-2273: this process knows nothing about the bundle (the background supervisor never deploys it), so
 * it can neither render the pair nor say that it must go: the one already on disk stays.
 */
const KEEP_DEPLOYED = Object.freeze({ verified: null, entries: null });

/** `explicit` when the caller passed one (null included), else a fresh result from the provider, else KEEP_DEPLOYED. */
function redactionFor(explicit) {
  if (explicit !== undefined) return explicit;
  try {
    return redactionBundleSource?.() ?? KEEP_DEPLOYED;
  } catch {
    return KEEP_DEPLOYED;
  }
}

/** Under KEEP_DEPLOYED, `policy` with the deployed pair of the first of `settingsList` that has one; else `policy`. */
function keepingDeployedPair(policy, bundle, ...settingsList) {
  if (bundle !== KEEP_DEPLOYED) return policy;
  const entries = settingsList.map((settings) => deployedEntriesIn(settings.hooks)).find((list) => list.length > 0);
  return entries ? { ...policy, hooks: withRedactionEntries(policy.hooks, entries) } : policy;
}

// ---------- Public API ----------

/**
 * Read the operator's settings.json from `claudeDir` and return only the
 * POLICY_KEYS sections. Keys absent in settings.json are absent in the result.
 *
 * T-2147: with a VERIFIED redaction bundle result, the tagged redaction hooks are dropped from the
 * policy (in memory only) and the bundle's rendered pair is added, each in its own group; a policy
 * that was empty becomes `{hooks: <pair>}`. Without one (null, or unverified) the operator's policy
 * passes through unchanged, its own tagged entries included. Pure: the deploy runs elsewhere.
 *
 * @param {string} claudeDir  absolute path to a .claude/ directory (operator's)
 * @param {{verified: boolean, entries: object[]|null}|null} [redaction] ensureRedactionBundle's result
 * @returns {object}          subset of settings containing only policy keys
 */
export function readOperatorPolicySettings(claudeDir, redaction = null) {
  const settings = safeReadJson(path.join(claudeDir, 'settings.json'));
  const policy = /** @type {object} */ ({});
  for (const key of POLICY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(settings, key)) {
      policy[key] = settings[key];
    }
  }
  if (!redaction?.verified || !Array.isArray(redaction.entries) || !rendersEntries()) return policy;
  return { ...policy, hooks: withRedactionEntries(policy.hooks, redaction.entries) };
}

/**
 * Writes ONE policy key into the operator's own settings.json and re-syncs the
 * managed tier, so the change reaches every session without a restart.
 *
 * WHY THE OPERATOR FILE AND NOT THE MANAGED ONE (ADR-100): `settings.json` is
 * the SOURCE — `syncManagedSettingsFile` rewrites managed-settings.json from it
 * on every spawn, so a value written straight into the managed file is erased
 * moments later. Every other key here follows the same direction.
 *
 * The only caller today is the engine retention pin (ADR-259 D1) writing
 * `cleanupPeriodDays`. Retention days themselves live in `app_config` only.
 *
 * @param {string} key    must be one of POLICY_KEYS
 * @param {unknown} value JSON-serialisable value
 * @param {string} [operatorHome]
 * @param {{revertOnManagedMismatch?: boolean}} [options] false keeps a written source even when
 *   the managed tier did not follow (the pin: the source is the truth, D1)
 * @returns {boolean} true when the source and the managed tier both read `value`
 */
export function setOperatorPolicyKey(key, value, operatorHome = os.homedir(), { revertOnManagedMismatch = true } = {}) {
  if (!POLICY_KEYS.includes(key)) {
    console.error(`[managed-settings] refusing to write non-policy key "${key}"`);
    return false;
  }
  try {
    const claudeDir = path.join(operatorHome, '.claude');
    const settingsPath = path.join(claudeDir, 'settings.json');
    const settings = safeReadJson(settingsPath, true);
    const changed = settings[key] !== value;
    if (changed) atomicWriteJson(settingsPath, { ...settings, [key]: value });
    // The spawn path tolerates sync failures. An explicit save must verify the managed tier.
    syncManagedSettingsFile(claudeDir);
    if (safeReadJson(path.join(claudeDir, 'managed-settings.json'))[key] === value) return true;
    // Otherwise the next spawn could apply a change the owner was told failed.
    if (changed && revertOnManagedMismatch) atomicWriteJson(settingsPath, settings);
    return false;
  } catch (error) {
    console.error(`[managed-settings] failed to write ${key}:`, error.message);
    return false;
  }
}

/**
 * Keep `claudeDir/managed-settings.json` in sync with the policy extracted from
 * `claudeDir/settings.json`.
 *
 * managed-settings.json is the file /etc/claude-code/managed-settings.json symlinks
 * to (symlink in place since 2026-06-11). Updating it here immediately updates the
 * system-wide admin tier that Claude Code loads unconditionally for ALL sessions —
 * including isolated CLAUDE_CONFIG_DIR sessions — without requiring sudo (nassaj
 * owns ~/.claude/managed-settings.json).
 *
 * The file contains EXACTLY the POLICY_KEYS present in settings.json, no more.
 * Personal keys (theme, …) are deliberately excluded. Writes are skipped when the
 * content is already current (idempotent, cheap on repeated spawns).
 *
 * @param {string} claudeDir  absolute path to the operator's .claude/ directory
 * @param {object|null} [redaction] the redaction bundle result (default: the registered provider's)
 */
export function syncManagedSettingsFile(claudeDir, redaction) {
  try {
    const bundle = redactionFor(redaction);
    const policy = readOperatorPolicySettings(claudeDir, bundle);
    const withdraw = withdrawsDeployed(bundle);
    if (Object.keys(policy).length === 0 && !withdraw) {
      // settings.json missing or has no policy keys — nothing to write.
      return;
    }

    const managedPath = path.join(claudeDir, 'managed-settings.json');
    const current = safeReadJson(managedPath);
    // T-2147 qa H1: with no operator policy, an unverified bundle still takes back the pair the
    // server rendered earlier; nothing else in the managed file is touched.
    const target = Object.keys(policy).length > 0 ? keepingDeployedPair(policy, bundle, current) : withoutDeployedPair(current);

    if (toCanonical(current) === toCanonical(target)) {
      return; // Already current — skip the write.
    }

    atomicWriteJson(managedPath, target);
  } catch (err) {
    console.error('[managed-settings] syncManagedSettingsFile failed (non-blocking)', {
      claudeDir,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * The member settings a launch writes: `userSettings` (every personal key kept) with each policy key
 * replaced by the operator's value; with `withdrawDeployed` and no `hooks` in the policy, the pair
 * the server rendered earlier is dropped. Pure; shared with the drift check (B-1901), which judges
 * a member file as the next launch will seed it.
 * @param {object} userSettings the member's current settings ({} when absent)
 * @param {object} policySettings extracted by readOperatorPolicySettings()
 * @param {{withdrawDeployed?: boolean}} [options]
 * @returns {object}
 */
export function mergedUserSettings(userSettings, policySettings, { withdrawDeployed = false } = {}) {
  const merged = { ...userSettings, ...policySettings };
  if (withdrawDeployed && !Object.prototype.hasOwnProperty.call(policySettings, 'hooks')) {
    return withoutDeployedPair(merged);
  }
  return merged;
}

/**
 * Merge operator policy settings into a user's per-user settings.json.
 *
 * Rules:
 *   - Policy keys are ALWAYS taken from `policySettings` (operator wins, no exceptions).
 *   - Every key NOT in POLICY_KEYS is preserved from the user's existing file (personal
 *     preferences such as theme, language, verbosity survive unchanged).
 *   - Creates settings.json if absent (policy-only initial content).
 *   - Idempotent: no write when the merged result equals the existing content.
 *   - Non-blocking: errors are caught, logged, and never thrown to the spawn path.
 *
 * T-2147 qa H1: with `withdrawDeployed` (the server's bundle did not verify), a member file whose
 * hooks the policy does not replace loses the tagged pair the server rendered earlier, even when
 * the policy is empty.
 *
 * @param {string} userClaudeDir  absolute path to the user's isolated .claude/ dir
 * @param {object} policySettings  extracted by readOperatorPolicySettings()
 * @param {{withdrawDeployed?: boolean}} [options]
 */
export function mergePolicyIntoUserSettings(userClaudeDir, policySettings, { withdrawDeployed = false } = {}) {
  if (!policySettings || typeof policySettings !== 'object' || Array.isArray(policySettings)) return;
  if (Object.keys(policySettings).length === 0 && !withdrawDeployed) return;

  try {
    const settingsPath = path.join(userClaudeDir, 'settings.json');
    const userSettings = safeReadJson(settingsPath);
    const merged = mergedUserSettings(userSettings, policySettings, { withdrawDeployed });

    // Skip write if nothing changed.
    if (JSON.stringify(merged) === JSON.stringify(userSettings)) {
      return;
    }

    atomicWriteJson(settingsPath, merged);
  } catch (err) {
    console.error('[managed-settings] mergePolicyIntoUserSettings failed (non-blocking)', {
      userClaudeDir,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Per-spawn entry point for B-14 / T-1023 policy delivery.
 *
 * Executes both layers on every Claude session spawn:
 *   1. Reads operator policy from `operatorHome/.claude/settings.json`.
 *   2. Syncs `operatorHome/.claude/managed-settings.json` (Layer 1 — /etc path).
 *   3. Seeds policy into `userClaudeDir/settings.json` (Layer 2 — defense-in-depth).
 *
 * Policy changes in the operator settings.json propagate to all future spawns
 * without a server restart or re-provisioning.
 *
 * Call this in resolveProviderEnv's claude case, after provisionUserDirs(), before
 * setting CLAUDE_CONFIG_DIR.
 *
 * T-2147: one redaction bundle result (ensured once, before both tiers) feeds both writes. T-2273: in a
 * process with no bundle provider, both tiers keep the deployed pair they hold.
 *
 * @param {string} userClaudeDir  absolute path to the user's isolated .claude/ dir
 * @param {string} [operatorHome] operator home directory (default: os.homedir())
 * @param {{redaction?: object|null}} [options] the redaction bundle result (default: the registered provider's)
 */
export function applyOperatorPolicy(userClaudeDir, operatorHome = os.homedir(), { redaction } = {}) {
  try {
    const operatorClaudeDir = path.join(operatorHome, '.claude');
    const bundle = redactionFor(redaction);
    syncManagedSettingsFile(operatorClaudeDir, bundle);
    // A new config dir has no pair of its own yet: the managed tier's is the current one.
    const policy = keepingDeployedPair(readOperatorPolicySettings(operatorClaudeDir, bundle), bundle,
      safeReadJson(path.join(userClaudeDir, 'settings.json')), safeReadJson(path.join(operatorClaudeDir, 'managed-settings.json')));
    mergePolicyIntoUserSettings(userClaudeDir, policy, { withdrawDeployed: withdrawsDeployed(bundle) });
  } catch (err) {
    // Outer safety net: individual functions already catch; this guards against
    // unexpected failures (e.g. operatorHome missing) without blocking spawn.
    console.error('[managed-settings] applyOperatorPolicy failed (non-blocking)', {
      userClaudeDir,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ---------- Engine retention pin (ADR-259 D1) ----------

/**
 * The value the CLI itself recommends for "keep for a long time" (it rejects 0).
 * Nassaj's own sweep deletes conversations; the CLI's start-up sweeper must not.
 */
export const ENGINE_RETENTION_PIN_DAYS = 3650;
/** The system-wide admin tier; on some hosts a symlink to the operator's managed file. */
export const ETC_MANAGED_SETTINGS_PATH = '/etc/claude-code/managed-settings.json';
const RETENTION_KEY = 'cleanupPeriodDays';

/** `cleanupPeriodDays` of a settings file, or null when absent or unreadable. */
function readRetentionValue(filePath) {
  const value = safeReadJson(filePath)[RETENTION_KEY];
  return value === undefined ? null : value;
}

/** The isolated user config dirs that exist, the operator's own dir excluded. */
function existingUserDirs(userClaudeDirs, operatorClaudeDir) {
  const operator = path.resolve(operatorClaudeDir);
  return [...new Set(userClaudeDirs.map((dir) => path.resolve(dir)))]
    .filter((dir) => dir !== operator && fs.existsSync(dir));
}

/** Pins one isolated user's settings.json through the spawn-time merge; returns the change or failure. */
function pinUserFile(dir) {
  const file = path.join(dir, 'settings.json');
  const oldValue = readRetentionValue(file);
  if (oldValue === ENGINE_RETENTION_PIN_DAYS) return { changed: false, ok: true, oldValue };
  mergePolicyIntoUserSettings(dir, { [RETENTION_KEY]: ENGINE_RETENTION_PIN_DAYS });
  const ok = readRetentionValue(file) === ENGINE_RETENTION_PIN_DAYS;
  return { changed: ok, ok, oldValue };
}

/**
 * ADR-259 D1 (F1): one unconditional, idempotent pin of `cleanupPeriodDays` to 3650 in the
 * operator's source `settings.json` (which re-syncs the managed tier every time) and in every
 * existing isolated user's `settings.json`. Never throws; failures are returned and logged.
 *
 * @param {{operatorHome?: string, userClaudeDirs?: string[]}} [options]
 * @returns {{sourceOk: boolean, changes: Array<{fileClass: 'source'|'user', oldValue: unknown}>, failures: number}}
 */
export function pinEngineRetention({ operatorHome = os.homedir(), userClaudeDirs = [] } = {}) {
  const claudeDir = path.join(operatorHome, '.claude');
  const sourcePath = path.join(claudeDir, 'settings.json');
  const changes = [];
  let failures = 0;
  const before = readRetentionValue(sourcePath);
  setOperatorPolicyKey(RETENTION_KEY, ENGINE_RETENTION_PIN_DAYS, operatorHome, { revertOnManagedMismatch: false });
  const sourceOk = readRetentionValue(sourcePath) === ENGINE_RETENTION_PIN_DAYS;
  if (!sourceOk) failures += 1;
  else if (before !== ENGINE_RETENTION_PIN_DAYS) changes.push({ fileClass: 'source', oldValue: before });
  for (const dir of existingUserDirs(userClaudeDirs, claudeDir)) {
    const result = pinUserFile(dir);
    if (!result.ok) failures += 1;
    else if (result.changed) changes.push({ fileClass: 'user', oldValue: result.oldValue });
  }
  if (failures > 0) console.error('[managed-settings] engine retention pin incomplete', { failures });
  return { sourceOk, changes, failures };
}

/** True when `linkPath` exists and resolves to the same file as `targetPath`. */
function resolvesTo(linkPath, targetPath) {
  try {
    return fs.realpathSync(linkPath) === fs.realpathSync(targetPath);
  } catch {
    return false;
  }
}

/**
 * ADR-259 D7 `enginePin`: the source value, the managed value, how many existing isolated user
 * files read the pin, and whether the /etc tier resolves to the managed file. `ok` means the
 * source and every user file read 3650 and, when the /etc link is live, the managed tier too
 * (that tier wins over both). A missing link is reported, not a failure. Read-only.
 *
 * @param {{operatorHome?: string, userClaudeDirs?: string[], etcPath?: string}} [options]
 */
export function readEngineRetentionPin({
  operatorHome = os.homedir(), userClaudeDirs = [], etcPath = ETC_MANAGED_SETTINGS_PATH,
} = {}) {
  const claudeDir = path.join(operatorHome, '.claude');
  const managedPath = path.join(claudeDir, 'managed-settings.json');
  const source = readRetentionValue(path.join(claudeDir, 'settings.json'));
  const managed = readRetentionValue(managedPath);
  const users = existingUserDirs(userClaudeDirs, claudeDir);
  const pinned = users.filter((dir) => readRetentionValue(path.join(dir, 'settings.json')) === ENGINE_RETENTION_PIN_DAYS).length;
  const etcLink = resolvesTo(etcPath, managedPath);
  const ok = source === ENGINE_RETENTION_PIN_DAYS && pinned === users.length
    && (!etcLink || managed === ENGINE_RETENTION_PIN_DAYS);
  return { expected: ENGINE_RETENTION_PIN_DAYS, source, managed, userFiles: { total: users.length, pinned }, etcLink, ok };
}
