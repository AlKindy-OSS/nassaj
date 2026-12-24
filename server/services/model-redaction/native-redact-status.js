/**
 * native-redact-status (T-1801 M7, ADR-236): whether the Codex or agy PostToolUse redaction hook
 * really runs for a session.
 *
 *  - Codex: the server's nassaj-core dist declares the pinned entry (readCoreDist `redact`, the same
 *    reading the launch installs into the member's home from) AND the files the Codex hook runs
 *    (NATIVE_HOOK_FILES, the import closure of native-hook.js) are a bundle nassaj-core has shipped
 *    (KNOWN_NATIVE_BUNDLE_SHA256, T-2147 U4). Other files of the directory do not count.
 *  - agy: the nassaj plugin installed in the home the run uses (ADR-278: the credential owner's under
 *    a grant; `.gemini/config/plugins/nassaj/hooks.json`, host-rendered) holds the pinned entry (qa
 *    round 1 M1) AND the member did not disable the plugin AND the whole bundle matches this build
 *    (unchanged in 2.3.3.6: the agy part of U4 is deferred by the owner, 2026-12-07).
 * Anything unreadable reads as not shipped, so the badge says "unenforced" rather than guessing.
 */
import fs from 'node:fs';
import path from 'node:path';

import { agyPluginHome } from '../isolation/agy-member-plugin.js';
import { readCoreDist } from '../isolation/codex-hook-trust.js';
import { resolveCoreRoot } from '../isolation/codex-shared-skills.js';
import { resolveCredentialChoice } from '../isolation/credential-choice.js';
import { readRegularTextSync } from '../isolation/read-regular-file-sync.js';

import { projectCoverageKnown } from './agy-project-coverage.js';
import { hasAgyFallback } from './agy-redaction-plugin.js';
import { codexRedactionChecked } from './codex-redaction-status.js';
import { digestOfFiles, hashTree, sameFileMap } from './bundle-file-set.js';
import { NATIVE_HOOK_FILES, NATIVE_REDACT_ENTRIES, REDACTION_BUNDLE_FILES } from './claude-hook-bundle-pin.js';
import { KNOWN_NATIVE_BUNDLE_SHA256 } from './native-bundle-known.js';

const CORE_TOKEN = '@NASSAJ_CORE@';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Whether agy loads the nassaj plugin of `home`: `agy plugin disable` records it in config.json.
 * No config.json, or no word about the plugin, is enabled. Throws when the file cannot be read or parsed.
 */
function agyPluginEnabled(home) {
  const file = path.join(home, '.gemini', 'config', 'config.json');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return true;
  const config = JSON.parse(readRegularTextSync(file, { followLink: true }));
  const { plugins = {} } = config;
  return isObject(config) && isObject(plugins) && [undefined, true].includes(plugins.nassaj?.enabled);
}

/** True when the member's installed agy plugin holds the pinned entry, rendered for `core`. */
function agyPluginShipsRedact(home, core) {
  const file = path.join(home, '.gemini', 'config', 'plugins', 'nassaj', 'hooks.json');
  const doc = JSON.parse(readRegularTextSync(file, { followLink: true }));
  const want = { ...NATIVE_REDACT_ENTRIES.agy, command: NATIVE_REDACT_ENTRIES.agy.command.replaceAll(CORE_TOKEN, core) };
  const groups = Object.values(doc ?? {}).flatMap((events) => (Array.isArray(events?.PostToolUse) ? events.PostToolUse : []));
  return groups.some((group) => group?.matcher === want.matcher
    && Array.isArray(group.hooks) && group.hooks.some((hook) => hook?.command === want.command));
}

/** True when the Codex/agy hook files under `bundle` are a released nassaj-core bundle (U4). */
export function nativeBundleKnown(bundle) {
  const digest = digestOfFiles(bundle, Object.keys(NATIVE_HOOK_FILES));
  return digest !== null && KNOWN_NATIVE_BUNDLE_SHA256.includes(digest);
}

/** True when the whole bundle under `bundle` is this build's (agy, until its U4 follow-up). */
function wholeBundleMatches(bundle) {
  return fs.existsSync(bundle) && sameFileMap(hashTree(bundle), REDACTION_BUNDLE_FILES);
}

/** The home an agy run of this member (in this session) loads its plugin from. */
const agyRunHome = (userId, sessionId) =>
  agyPluginHome(userId, resolveCredentialChoice({ user: userId, unit: 'agy', sessionId }));

/**
 * @param {string} provider 'codex' | 'antigravity' (any other provider: false)
 * @param {{coreRoot?: string|null, userId?: unknown, sessionId?: string|null, requireRun?: boolean,
 *   agyHomeFor?: (userId: unknown, sessionId: string|null) => string|null}} [options]
 * @returns {boolean}
 */
export function nativeRedactHookShipped(provider, { coreRoot = resolveCoreRoot(), userId = null,
  sessionId = null, requireRun = false, agyHomeFor = agyRunHome } = {}) {
  try {
    const codex = provider === 'codex';
    if (codex && userId != null) return codexRedactionChecked(userId, sessionId);
    const agy = provider === 'antigravity';
    if (agy && (requireRun || sessionId) && !projectCoverageKnown(userId, sessionId)) return false;
    const home = agy && userId != null ? agyHomeFor(userId, sessionId) : null;
    if (home && hasAgyFallback(home)) return true;
    const core = coreRoot ? fs.realpathSync(coreRoot) : null;
    if (!core) return false;
    const bundle = path.join(core, 'hooks', 'model-secret-redact');
    if (codex) return nativeBundleKnown(bundle) && readCoreDist(core).redact === true;
    if (agy) {
      if (userId === null || userId === undefined || !wholeBundleMatches(bundle)) return false;
      return home !== null && agyPluginEnabled(home) && agyPluginShipsRedact(home, core);
    }
  } catch {
    return false;
  }
  return false;
}
