/** B-2153. Keep a separate server-owned Antigravity hook when the normal plugin lacks it. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { hashTree, sameFileMap } from './bundle-file-set.js';
import { NATIVE_REDACT_ENTRIES, REDACTION_BUNDLE_FILES, REDACTION_BUNDLE_ID } from './claude-hook-bundle-pin.js';
import { chooseHookNode } from './hook-node.js';
import { renderNativeEntry } from './native-entry.js';
import { lastRedactionBundle } from './redaction-bundle-deploy.js';
import { REDACTION_TAG } from './redaction-entries.js';

import { writeAtomic } from '../isolation/codex-shared-skills.js';
import { readRegularTextSync } from '../isolation/read-regular-file-sync.js';

const NAME = 'nassaj-redaction';
const manifest = JSON.stringify({ name: NAME, version: '1.0.0', components: ['hooks'] });
const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const read = (file) => stat(file) ? readRegularTextSync(file) : null;
const hooksOf = (doc) => Object.values(doc).flatMap(events => events?.PostToolUse ?? []).flatMap(group => group?.hooks ?? []);

function primaryHasHook(home) {
  const text = read(path.join(home, '.gemini/config/plugins/nassaj/hooks.json'));
  return text && hooksOf(JSON.parse(text)).some(hook => hook?.command?.includes(REDACTION_TAG));
}

function hookDocument(command) {
  const { matcher, timeout } = NATIVE_REDACT_ENTRIES.agy;
  return JSON.stringify({ redaction: { PostToolUse: [{ matcher, hooks: [{ type: 'command', command, timeout }] }] } });
}

function expected(home, { operator = os.homedir(), bundle = lastRedactionBundle() }) {
  if (process.platform === 'win32' || !bundle?.verified || bundle.bundleId !== REDACTION_BUNDLE_ID
    || path.basename(bundle.dir) !== REDACTION_BUNDLE_ID || primaryHasHook(home)) return null;
  if (!stat(bundle.dir)?.isDirectory() || !sameFileMap(hashTree(bundle.dir), REDACTION_BUNDLE_FILES)) return null;
  const command = renderNativeEntry('agy', bundle.dir, operator, chooseHookNode({}));
  return command ? hookDocument(command) : null;
}

/** Refuse linked ancestors, including an existing file named like the plugin. */
function location(home, create) {
  if (!stat(home)?.isDirectory()) return null;
  let dir = home;
  for (const part of ['.gemini', 'config', 'plugins', NAME]) {
    dir = path.join(dir, part);
    if (!stat(dir) && create) fs.mkdirSync(dir, { mode: 0o700 });
    if (!stat(dir)?.isDirectory()) return null;
  }
  return { plugin: path.join(dir, 'plugin.json'), hooks: path.join(dir, 'hooks.json') };
}

/** Only canonical, enabled and currently verified plugins count for protection. */
export function hasAgyFallback(home, options = {}) {
  try {
    const files = location(home, false);
    if (!files || read(files.plugin) !== manifest) return false;
    const config = JSON.parse(read(path.join(home, '.gemini/config/config.json')) ?? '{}');
    if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
    if ('plugins' in config && (!config.plugins || typeof config.plugins !== 'object' || Array.isArray(config.plugins))) return false;
    const want = expected(home, options);
    return !!want && [undefined, true].includes(config?.plugins?.[NAME]?.enabled) && read(files.hooks) === want;
  } catch { return false; }
}

/** Replace our own files atomically. Unrelated plugins are never overwritten or deleted. */
export function syncAgyFallback(home, options = {}) {
  try {
    const want = expected(home, options);
    const files = location(home, !!want);
    if (!files) return;
    const installed = read(files.plugin);
    const hooks = read(files.hooks);
    if (installed !== null && installed !== manifest) return;
    if (hooks !== null && hooks !== '{}') {
      const owned = hooksOf(JSON.parse(hooks));
      const command = owned[0]?.command;
      if (typeof command !== 'string' || !command.endsWith('# nassaj-agy-redaction') || hooks !== hookDocument(command)) return;
    }
    if (!want && installed !== manifest) return;
    if (hooks !== (want ?? '{}')) writeAtomic(files.hooks, Buffer.from(want ?? '{}'), 0o600);
    if (!installed) writeAtomic(files.plugin, Buffer.from(manifest), 0o600);
  } catch (error) {
    console.warn('[agy] redaction plugin unavailable', { code: error?.code ?? 'invalid_plugin' });
  }
}
