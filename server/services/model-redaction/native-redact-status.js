/**
 * native-redact-status (T-1801 M7, ADR-236): whether the Codex or agy PostToolUse redaction hook
 * really runs for a session.
 *
 *  - Codex: the server's nassaj-core dist declares the pinned entry (readCoreDist `redact`, the same
 *    reading the launch installs into the member's home from) AND the files the Codex hook runs
 *    (NATIVE_HOOK_FILES, the import closure of native-hook.js) are a bundle nassaj-core has shipped
 *    (KNOWN_NATIVE_BUNDLE_SHA256, T-2147 U4). Other files of the directory do not count.
 *  - agy: the member's own installed nassaj plugin (`<agy HOME>/.gemini/config/plugins/nassaj/
 *    hooks.json`, host-rendered) holds the pinned entry (qa round 1 M1) AND the whole bundle matches
 *    this build (unchanged in 2.3.3.6: the agy part of U4 is deferred by the owner, 2026-12-07).
 * Anything unreadable reads as not shipped, so the badge says "unenforced" rather than guessing.
 */
import fs from 'node:fs';
import path from 'node:path';

import { readCoreDist } from '../isolation/codex-hook-trust.js';
import { resolveCoreRoot } from '../isolation/codex-shared-skills.js';
import { userConfigDir } from '../isolation/provision-user-dirs.js';
import { readRegularTextSync } from '../isolation/read-regular-file-sync.js';

import { digestOfFiles, hashTree, sameFileMap } from './bundle-file-set.js';
import { NATIVE_HOOK_FILES, NATIVE_REDACT_ENTRIES, REDACTION_BUNDLE_FILES } from './claude-hook-bundle-pin.js';
import { KNOWN_NATIVE_BUNDLE_SHA256 } from './native-bundle-known.js';

const CORE_TOKEN = '@NASSAJ_CORE@';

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

/**
 * @param {string} provider 'codex' | 'antigravity' (any other provider: false)
 * @param {{coreRoot?: string|null, userId?: unknown, agyHomeFor?: (userId: unknown) => string}} [options]
 * @returns {boolean}
 */
export function nativeRedactHookShipped(provider, { coreRoot = resolveCoreRoot(), userId = null,
  agyHomeFor = (id) => userConfigDir(id, '') } = {}) {
  try {
    const core = coreRoot ? fs.realpathSync(coreRoot) : null;
    if (!core) return false;
    const bundle = path.join(core, 'hooks', 'model-secret-redact');
    if (provider === 'codex') return nativeBundleKnown(bundle) && readCoreDist(core).redact === true;
    if (provider === 'antigravity') {
      return wholeBundleMatches(bundle) && userId !== null && userId !== undefined && agyPluginShipsRedact(agyHomeFor(userId), core);
    }
  } catch {
    return false;
  }
  return false;
}
