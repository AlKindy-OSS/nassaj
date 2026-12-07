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
import { withoutDeployedHooks, withRedactionEntries } from '../model-redaction/redaction-entries.js';

// ---------- Policy key registry ----------

/**
 * Settings keys that are OPERATOR-IMPOSED POLICY.
 * These must reach every isolated session and may not be overridden by user prefs.
 *
 *   hooks                            zero-rule-guard, config-protection, graphify hints
 *   permissions                      allow / deny rules
 *   cleanupPeriodDays                data-retention policy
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
 * Read and parse a JSON file, returning {} on any error (missing, empty, or
 * malformed). Never throws.
 *
 * @param {string} filePath
 * @returns {object}
 */
function safeReadJson(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Missing, malformed, or unreadable — treated as empty.
  }
  return {};
}

/**
 * Atomically write `content` as indented JSON to `filePath` using a sibling
 * temp file + rename so any concurrent reader never sees a partial write. The
 * temp file is cleaned up on failure (best-effort).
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
  fs.writeFileSync(tmp, JSON.stringify(sorted, null, 2) + '\n', { encoding: 'utf8' });
  try {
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
 * process that never starts it, where the policy passes through unchanged).
 * @type {null | (() => {verified: boolean, entries: object[]|null})}
 */
let redactionBundleSource = null;

/** Sets (or clears with null) the provider of the verified redaction bundle. */
export function setRedactionBundleSource(source) {
  redactionBundleSource = typeof source === 'function' ? source : null;
}

/** True when the server's deploy ran in this call and did NOT verify: its earlier pair must go (qa H1). */
const withdrawsDeployed = (redaction) => redaction?.verified === false;

/** `settings` without the tagged hooks that name a server-deployed bundle (operator-owned ones stay). */
function withoutDeployedPair(settings) {
  if (!settings.hooks || typeof settings.hooks !== 'object') return settings;
  return { ...settings, hooks: withoutDeployedHooks(settings.hooks) };
}

/** `explicit` when the caller passed one (null included), else a fresh result from the provider. */
function redactionFor(explicit) {
  if (explicit !== undefined) return explicit;
  try {
    return redactionBundleSource?.() ?? null;
  } catch {
    return null;
  }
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
  if (!redaction?.verified || !Array.isArray(redaction.entries)) return policy;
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
 * The only caller today is the storage-policy route writing
 * `cleanupPeriodDays`; the measured reason it exists is that the key was set in
 * NO layer at all (2026-08-04), so the install was silently running Claude's
 * 30-day default while the operator believed a longer period was in force.
 * Retention that lives only in someone's memory is not a policy.
 *
 * @param {string} key    must be one of POLICY_KEYS
 * @param {unknown} value JSON-serialisable value
 * @param {string} [operatorHome]
 * @returns {boolean} true when written
 */
export function setOperatorPolicyKey(key, value, operatorHome = os.homedir()) {
  if (!POLICY_KEYS.includes(key)) {
    console.error(`[managed-settings] refusing to write non-policy key "${key}"`);
    return false;
  }
  try {
    const claudeDir = path.join(operatorHome, '.claude');
    const settingsPath = path.join(claudeDir, 'settings.json');
    const settings = safeReadJson(settingsPath);
    if (settings[key] === value) {
      // Already current: skip the write but still re-sync, since the managed
      // tier may have been reset independently.
      syncManagedSettingsFile(claudeDir);
      return true;
    }
    settings[key] = value;
    atomicWriteJson(settingsPath, settings);
    syncManagedSettingsFile(claudeDir);
    return true;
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
    const target = Object.keys(policy).length > 0 ? policy : withoutDeployedPair(current);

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
 * T-2147: one redaction bundle result (ensured once, before both tiers) feeds both writes.
 *
 * @param {string} userClaudeDir  absolute path to the user's isolated .claude/ dir
 * @param {string} [operatorHome] operator home directory (default: os.homedir())
 * @param {{redaction?: object|null}} [options] the redaction bundle result (default: the registered provider's)
 */
export function applyOperatorPolicy(userClaudeDir, operatorHome = os.homedir(), { redaction } = {}) {
  try {
    const operatorClaudeDir = path.join(operatorHome, '.claude');
    const bundle = redactionFor(redaction);
    const policy = readOperatorPolicySettings(operatorClaudeDir, bundle);
    syncManagedSettingsFile(operatorClaudeDir, bundle);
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
