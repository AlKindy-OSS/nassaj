/**
 * codex-protected-files — the files of a Codex home that decide whether hooks run (ADR-275 S6b,
 * T-2261): hooks.json, Nassaj's trust cache, and the hook settings inside config.toml. Measured on
 * codex-cli 0.179.0: replacing hooks.json during a run leaves the next sub-agent without the core
 * guards, so a tool may not write them in any mode, bypass included. Every other line of
 * config.toml follows Claude's rules (it is in the adapter's sensitive set: Claude asks).
 */
import fs from 'node:fs';
import path from 'node:path';

import { pathForms } from './path-rule-match.js';

const ALWAYS = new Set(['hooks.json', '.nassaj-hook-trust.json']);
const CONFIG = 'config.toml';
const HOOK_WORDS = /hooks|trusted_hash|\[\s*features\s*\]/u;

/** The name of `file` inside `codexHome` ('' for the home itself), or null when it is elsewhere. */
function nameInHome(file, codexHome) {
  const home = pathForms(codexHome);
  const target = pathForms(file);
  for (const [root, value] of [[home.normal, target.normal], [home.real, target.real]]) {
    const relative = path.relative(root, value);
    if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) return relative;
  }
  return null;
}

/** The lines of a config.toml that decide about hooks: hook tables, hook keys and the feature switch. */
function hookLines(text) {
  const kept = [];
  let table = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const header = /^\[+\s*([^\]]+?)\s*\]/u.exec(line);
    if (header) table = header[1].replaceAll(/["'\s]/gu, '');
    const inHooks = /^hooks(?:\.|$)/u.test(table);
    const feature = table === 'features' && /^["']?hooks["']?\s*=/u.test(line);
    if (inHooks || feature || (!table && /^["']?(?:features["']?\s*\.\s*["']?)?hooks\b/u.test(line)) || (!table && /^features\s*=.*hooks/u.test(line))) kept.push(line);
  }
  return kept.filter(Boolean).join('\n');
}

/** Whether an edit changes the hook lines of the config; an edit that cannot be replayed is judged by its text. */
function changesHooks(file, edit) {
  let before = '';
  try { before = fs.readFileSync(file, 'utf8'); } catch { /* a new file */ }
  if (typeof edit.content === 'string') return hookLines(before) !== hookLines(edit.content);
  if (!edit.old_string && !edit.new_string) return hookLines(before) !== '';
  if (edit.old_string && before.includes(edit.old_string)) {
    return hookLines(before) !== hookLines(before.replace(edit.old_string, () => edit.new_string));
  }
  return HOOK_WORDS.test(`${edit.old_string}\n${edit.new_string}`);
}

/**
 * Whether one file edit would change a protected file.
 * @param {{ file_path: string, content?: string, old_string?: string, new_string?: string }} edit absolute path
 * @param {string|undefined} codexHome
 */
export function editsProtectedCodexFile(edit, codexHome) {
  if (!codexHome) return false;
  const name = nameInHome(edit.file_path, codexHome);
  if (name === null) return false;
  return ALWAYS.has(name) || (name === CONFIG && changesHooks(edit.file_path, edit));
}

/**
 * Whether a shell command writes a protected file. A write of the whole home (`rm -r`, `mv`)
 * counts; a write of config.toml counts when the command mentions hook settings.
 * @param {string[]} writes absolute paths the command writes
 * @param {string} command
 * @param {string|undefined} codexHome
 */
export function shellWritesProtectedCodexFile(writes, command, codexHome) {
  if (!codexHome) return false;
  return writes.some((file) => {
    const name = nameInHome(file, codexHome);
    if (name === null) return nameInHome(codexHome, file) !== null && /\b(?:rm|mv)\b/u.test(command);
    if (name === '') return /\b(?:rm|mv|ln)\b/u.test(command);
    return ALWAYS.has(name) || (name === CONFIG && HOOK_WORDS.test(command));
  });
}
