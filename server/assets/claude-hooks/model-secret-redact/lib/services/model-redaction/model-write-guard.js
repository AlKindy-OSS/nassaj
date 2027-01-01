/**
 * model-write-guard (T-1801 M6, ADR-236 §6): the PreToolUse decision that keeps an agent from
 * (a) writing a redaction marker `«redacted:<rule>»` / `«redacted:<rule>#<n>»` into a file or
 * a command that writes, which would overwrite a real secret with the marker it saw, and
 * (b) changing the DEPLOYED redaction copies (R3): the host set dir `~/.config/nassaj/redaction/`,
 * the installed bundle `~/nassaj-core/hooks/model-secret-redact/`, the server-deployed bundles
 * `~/.local/share/nassaj/model-secret-redact/` (T-2147; also the root this file runs from when it is
 * such a deployed copy), `~/.codex/hooks.json`, and the tagged hook entries (or `disableAllHooks`)
 * in deployed Claude settings and managed settings.
 * Repo sources are not guarded: review and digest pinning protect them (§3c).
 *
 * One source for both paths: the Claude bundle carries a byte-identical copy under lib/ (run by
 * pre-hook.js), and the parity engine calls it in-server for OpenCode and dsh.
 *
 * Honest limit: a deterrent, not a jail. Matching is on the call text, so a script written to a
 * file and run, a path built at run time, an encoded marker, or any same-uid process outside the
 * agent tools passes. The spawn drift check (claude-hook-drift.js) detects what slips through.
 * Node built-ins only (the bundle runs under `env -i`).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readRegularText } from './bounded-read.js';

/** The exact marker syntax: plain (in-server) or indexed (Claude hook). */
export const MARKER_RE = /«redacted:[A-Za-z0-9_.-]+(?:#\d+)?»/;
const TAG_RE = /nassaj-service-gate:secret-redact|model-secret-redact/;
const DISABLE_RE = /"?disableAllHooks"?\s*[:=]\s*true/;
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SETTINGS_RE = /\/\.claude\/settings(\.local)?\.json$|\/managed-settings\.json$|\/managed-settings\.d\/[^/]+\.json$/;
const CODEX_HOOKS_RE = /\/\.codex\/hooks\.json$/;
const ANY_ARG_WRITERS = new Set(['rm', 'unlink', 'rmdir', 'mv', 'ln', 'truncate', 'chmod', 'chown', 'chgrp', 'tee', 'shred',
  'sponge', 'touch', 'chattr', 'setfacl']);
const DEST_WRITERS = new Set(['cp', 'install', 'rsync', 'scp']);
const REMOVERS = new Set(['rm', 'rmdir', 'mv', 'unlink', 'shred', 'find', 'git']);
const PREFIX_VERBS = new Set(['sudo', 'env', 'command', 'exec', 'nohup', 'nice', 'time', 'builtin', 'xargs']);
const READ_ONLY_VERBS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'cat', 'head', 'tail', 'less', 'more', 'wc', 'sort',
  'uniq', 'cut', 'tr', 'jq', 'echo', 'printf', 'test', '[', 'true', 'false', 'ls', 'diff', 'cmp', 'nl', 'column', 'sed', 'awk',
  'cd', 'pwd', 'stat', 'file']);
const CODE_WRITES = /writeFile|appendFile|createWriteStream|unlink|rmSync|rmdir|\brm\(|rename|copyFile|truncate|chmod|write_text|write_bytes|\.write\(|os\.remove|shutil\.|open\([^)]{0,200}['"][wax+]|json\.dump/;
const SETTINGS_CAP = 4 * 1024 * 1024;
const TAG = 'nassaj-service-gate:secret-redact';
const COMMAND_TOOLS = new Set(['Bash', 'Monitor']);
const GIT_READ = new Set(['log', 'show', 'diff', 'status', 'grep', 'blame', 'shortlog', 'describe', 'rev-parse', 'ls-files']);
const FIND_WRITERS = new Set([...ANY_ARG_WRITERS, ...DEST_WRITERS, 'sed', 'perl', 'dd', 'sh', 'bash', 'xargs']);
const CODE_PROTECTED = /nassaj\/redaction|model-secret-redact|\.codex\/hooks\.json/;
const SELF_REASON = 'it changes a deployed copy of the model secret redaction (hook, settings entry or host set)';
const MARKER_REASON = 'it writes a redaction marker «redacted:…», which stands in for a secret the agent never saw;'
  + ' writing it would overwrite the real value';

/** The account home from the user database, which a moved HOME does not change (null if absent). */
function accountHome() {
  try {
    return os.userInfo().homedir || null;
  } catch {
    return null;
  }
}

/** Home dirs whose deployed copies are guarded: the process HOME and the account home. */
export function defaultHomes() {
  return [...new Set([os.homedir(), process.env.HOME, accountHome()].filter(Boolean).map((h) => path.resolve(h)))];
}

/** `p` with the deepest existing ancestor's links resolved (a not-yet-existing tail is kept). */
function realResolve(p) {
  let head = p;
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(head), ...tail.reverse());
    } catch {
      const parent = path.dirname(head);
      if (parent === head) return p;
      tail.push(path.basename(head));
      head = parent;
    }
  }
}

const forms = (abs) => [...new Set([path.resolve(abs), realResolve(path.resolve(abs))])];
const within = (file, root) => file === root || file.startsWith(`${root}/`);

/** Where the server deploys the Claude bundle under a data home (T-2147, `nassajDataDir()`). */
const DEPLOYED_BUNDLES_REL = '.local/share/nassaj/model-secret-redact';
/** This file inside a deployed copy: `<root>/<bundleId>/lib/services/model-redaction/model-write-guard.js`. */
const DEPLOYED_SELF_RE = /^(.+\/model-secret-redact)\/[0-9a-f]{64}\/lib\/services\/model-redaction\/model-write-guard\.js$/;

/**
 * The deployed bundle roots (T-2147): under each home and the relocated data home, and the root this
 * file runs from when it is a deployed copy (the hook runs under `env -i`, so its own location is
 * what names a relocated root there).
 */
function deployedBundleRoots(homes) {
  const dataHome = process.env.NASSAJ_HARNESS_DATA_HOME?.trim();
  const self = DEPLOYED_SELF_RE.exec(fileURLToPath(import.meta.url))?.[1];
  return [...homes, ...(dataHome ? [dataHome] : [])].map((h) => path.join(h, DEPLOYED_BUNDLES_REL)).concat(self ? [self] : []);
}

/** Deployed roots that no agent tool may write into, for each home (and its resolved form). */
function protectedRoots(homes) {
  const roots = homes.flatMap((h) => [path.join(h, '.config/nassaj/redaction'), path.join(h, 'nassaj-core/hooks/model-secret-redact'),
    path.join(h, '.codex/hooks.json')]);
  return [...new Set([...roots, ...deployedBundleRoots(homes)].flatMap(forms))];
}

/** 'deployed' | 'settings' | null for an absolute path. */
export function classifyPath(abs, homes = defaultHomes()) {
  const all = forms(abs);
  if (all.some((f) => protectedRoots(homes).some((root) => within(f, root)) || CODEX_HOOKS_RE.test(f))) return 'deployed';
  const coreSettings = homes.flatMap((h) => forms(path.join(h, 'nassaj-core/settings.json')));
  if (all.some((f) => SETTINGS_RE.test(f) || coreSettings.includes(f))) return 'settings';
  return null;
}

/** True when removing or moving `abs` would take a deployed root with it. */
function isProtectedAncestor(abs, homes) {
  return forms(abs).some((f) => protectedRoots(homes).some((root) => root !== f && root.startsWith(f === '/' ? '/' : `${f}/`)));
}

const normLine = (line) => line.trim().replace(/,$/, '');

/** True when the edit drops or changes a line of the tagged redaction entries. */
function dropsTaggedLine(before, after) {
  const kept = new Set(after.split('\n').map(normLine));
  return before.split('\n').some((line) => TAG_RE.test(line) && !kept.has(normLine(line)));
}

/** Text before and after a file-tool call (Write reads the file it replaces). */
function editTexts(tool, input, abs) {
  if (tool === 'Write') {
    const before = readRegularText(abs, SETTINGS_CAP) ?? '';
    return { before, after: String(input.content ?? '') };
  }
  const edits = tool === 'MultiEdit' ? (Array.isArray(input.edits) ? input.edits : []) : [input];
  return {
    before: edits.map((e) => String(e?.old_string ?? '')).join('\n'),
    after: edits.map((e) => String(e?.new_string ?? e?.new_source ?? '')).join('\n'),
  };
}

const deny = (code, reason) => ({ code, reason });

/** The new text a file-tool call writes. */
function writtenText(tool, input) {
  if (tool === 'Write') return String(input.content ?? '');
  if (tool === 'NotebookEdit') return String(input.new_source ?? '');
  const edits = tool === 'MultiEdit' ? (Array.isArray(input.edits) ? input.edits : []) : [input];
  return edits.map((e) => String(e?.new_string ?? '')).join('\n');
}

/** Self-protection verdict for a file-tool target. */
function judgeFileTarget(tool, input, abs, target, homes) {
  const kind = classifyPath(abs, homes);
  if (kind === 'deployed') return deny('self_protect', `${tool} on ${target}: ${SELF_REASON}`);
  if (kind !== 'settings') return null;
  const { before, after } = editTexts(tool, input, abs);
  const disables = DISABLE_RE.test(after) && !DISABLE_RE.test(before);
  return dropsTaggedLine(before, after) || disables ? deny('self_protect', `${tool} on ${target}: ${SELF_REASON}`) : null;
}

/** Decision for Edit/Write/MultiEdit/NotebookEdit. */
function judgeFileTool(tool, input, cwd, homes) {
  const target = input.file_path ?? input.notebook_path;
  if (typeof target === 'string' && target) {
    const abs = path.resolve(cwd, expandHome(target, homes[0]));
    const hit = judgeFileTarget(tool, input, abs, target, homes);
    if (hit) return hit;
  }
  return MARKER_RE.test(writtenText(tool, input)) ? deny('marker_write', `${tool}: ${MARKER_REASON}`) : null;
}

/** Splits a command into shell segments (quote-aware); `$(…)` and backtick bodies are added as segments. */
export function shellSegments(command) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    if (quote) {
      if (c === '\\' && quote === '"') { cur += c + (command[i + 1] ?? ''); i += 1; continue; }
      if (c === quote) quote = null;
      cur += c;
    } else if (c === '\\') { cur += c + (command[i + 1] ?? ''); i += 1; }
    else if (c === "'" || c === '"') { quote = c; cur += c; }
    else if (c === '\n' || c === ';' || c === '|' || (c === '&' && command[i - 1] !== '>' && command[i + 1] !== '>')) {
      out.push(cur); cur = '';
    } else cur += c;
  }
  out.push(cur);
  const inner = [...command.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)].flatMap((m) => shellSegments(m[1] ?? m[2]));
  return [...out, ...inner].map((s) => s.trim()).filter(Boolean);
}

/** Quote-aware words of one segment, quotes removed. */
export function shellWords(segment) {
  const words = [];
  let cur = null;
  let quote = null;
  for (let i = 0; i < segment.length; i += 1) {
    const c = segment[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < segment.length) { cur += segment[i + 1]; i += 1; }
      else cur += c;
    } else if (c === "'" || c === '"') { quote = c; cur ??= ''; }
    else if (c === '\\' && i + 1 < segment.length) { cur = (cur ?? '') + segment[i + 1]; i += 1; }
    else if (/\s/.test(c)) { if (cur !== null) words.push(cur); cur = null; }
    else cur = (cur ?? '') + c;
  }
  if (cur !== null) words.push(cur);
  return words;
}

/** Index of the verb after env assignments and wrapper prefixes (`sudo`, `env`, `timeout 5`…). */
function verbIndex(words) {
  let i = 0;
  for (; i < words.length; i += 1) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || PREFIX_VERBS.has(w) || (w.startsWith('-') && i > 0 && PREFIX_VERBS.has(words[i - 1]))) continue;
    if (w === 'timeout') { i += 1; continue; }
    break;
  }
  return i;
}

/** Expands `~`, `$HOME` and `${HOME}` against `home`. */
const expandHome = (word, home) => word.replace(/^~(?=\/|$)/, home).replace(/\$\{HOME\}|\$HOME\b/g, home);

/** Redirection targets of a segment (`>`, `>>`, `>|`, `&>`), quotes removed. */
function redirectTargets(segment) {
  const re = /(?:^|[^<>&\d])\d?&?>>?\|?(?!&)\s*("[^"]*"|'[^']*'|[^\s;|&<>()]+)/g;
  return [...segment.matchAll(re)].map((m) => shellWords(m[1])[0] ?? m[1]);
}

/** Non-option words after the verb, minus redirection operators and their targets. */
function positionals(words, at) {
  const out = [];
  for (let j = at + 1; j < words.length; j += 1) {
    const w = words[j];
    if (/^\d?&?>>?\|?$|^<{1,3}$/.test(w)) { j += 1; continue; }
    if (/^\d?&?>/.test(w) || /^</.test(w) || w.startsWith('-')) continue;
    out.push(w);
  }
  return out;
}

/** True when a find deletes (`-delete`) or runs a writing command through `-exec`/`-execdir`/`-ok`. */
function findWrites(args) {
  return args.some((a, i) => a === '-delete' || (/^-(exec|execdir|ok|okdir)$/.test(a) && FIND_WRITERS.has(args[i + 1] ?? '')));
}

/**
 * Paths a git command writes: `rm|mv|checkout|restore` touch their own paths only (a parent such
 * as `.` is not a removal of what it holds); `clean` removes untracked files below its paths.
 * @returns {[string[], boolean]} words and the remove flag
 */
function gitWrites(pos) {
  if (pos[0] === 'clean') return [['.', ...pos.slice(1)], true];
  return /^(rm|mv|checkout|restore)$/.test(pos[0] ?? '') ? [pos.slice(1), false] : [[], false];
}

/** Paths a segment writes or removes: [{word, remove}]. */
function segmentWrites(segment, words, at) {
  const verb = words[at] ?? '';
  const args = words.slice(at + 1);
  const pos = positionals(words, at);
  const list = redirectTargets(segment).map((word) => ({ word, remove: false }));
  const add = (items, remove) => list.push(...items.map((word) => ({ word, remove })));
  if (ANY_ARG_WRITERS.has(verb)) add(pos, REMOVERS.has(verb));
  else if (DEST_WRITERS.has(verb) && pos.length) add([pos[pos.length - 1]], false);
  else if (/^(sed|perl|ruby)$/.test(verb) && args.some((a) => /^(-i|--in-place)|^-[a-zA-Z]*i/.test(a))) add(pos, false);
  else if (verb === 'dd') add(args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3)), false);
  else if (verb === 'find' && findWrites(args)) add(pos.slice(0, 1), true);
  else if (verb === 'git') add(...gitWrites(pos));
  return list;
}

/** B-2332: only a standalone, non-recursive rm with one plain extension glob.
 * Include dotfiles and case variants. On uncertainty retain the original root-level denial. */
function safeCleanupGlob(command, cwd, homes) {
  const suffix = /^rm[ \t]+(?:-f[ \t]+)?(?:--[ \t]+)?\*(\.[a-zA-Z0-9]{1,16})$/.exec(command)?.[1];
  if (!suffix || typeof cwd !== 'string' || !path.isAbsolute(cwd)) return false;
  try {
    if (path.resolve(cwd) !== cwd || fs.realpathSync.native(cwd) !== cwd) return false;
    if (classifyPath(cwd, homes) || isProtectedAncestor(cwd, homes)) return false;
    return regularCleanupMatches(cwd, suffix.toLowerCase(), homes);
  } catch {
    return false;
  }
}

/** Bound directory reads even when nothing matches. Never follow a matching link. */
function regularCleanupMatches(cwd, suffix, homes) {
  const dir = fs.opendirSync(cwd);
  try {
    for (let count = 0; count <= 256; count += 1) {
      const entry = dir.readSync();
      if (!entry) return true;
      const name = entry.name;
      if (name.includes('\uFFFD')) return false;
      if (!name.toLowerCase().endsWith(suffix)) continue;
      const file = path.join(cwd, name);
      if (name.startsWith('-') || !fs.lstatSync(file).isFile()) return false;
      if (classifyPath(file, homes) || isProtectedAncestor(file, homes)) return false;
    }
    return false;
  } finally {
    dir.closeSync();
  }
}

/** Self-protection verdict for one written word of a Bash segment. */
function judgeWrittenWord({ word, remove }, base, command, homes, cwd) {
  const expanded = expandHome(word, homes[0]);
  if (expanded.includes('$')) return null;
  if (remove && expanded.startsWith('*') && safeCleanupGlob(command, cwd, homes)) return null;
  const literal = expanded.split(/[*?[{]/)[0] || '/';
  const abs = path.resolve(base, literal);
  const kind = classifyPath(abs, homes);
  if (kind === 'deployed') return deny('self_protect', `Bash writes ${word}: ${SELF_REASON}`);
  if (remove && isProtectedAncestor(abs, homes)) return deny('self_protect', `Bash removes or moves ${word}, which contains a deployed redaction copy`);
  if (kind === 'settings' && /secret-redact|disableAllHooks/.test(command)) {
    return deny('self_protect', `Bash edits ${word}: ${SELF_REASON}`);
  }
  if (kind === 'settings' && remove && readRegularText(abs, SETTINGS_CAP)?.includes(TAG)) {
    return deny('self_protect', `Bash removes or moves ${word}, which holds the redaction hook entries`);
  }
  return null;
}

/** True when every segment only reads (no write redirection, read-only verbs, no in-place flag). */
function readOnlyCommand(segments) {
  return segments.every((segment) => {
    const words = shellWords(segment);
    const at = verbIndex(words);
    const verb = words[at] ?? '';
    if (redirectTargets(segment).some((t) => t !== '/dev/null')) return false;
    if (segment.includes('<<')) return false;
    if ((verb === 'sed' || verb === 'awk') && words.some((w) => /^(-i|--in-place)|^-[a-zA-Z]*i/.test(w) || w === 'inplace')) return false;
    if (verb === 'git') return GIT_READ.has(positionals(words, at)[0] ?? '');
    return READ_ONLY_VERBS.has(verb);
  });
}

/** Decision for a Bash command. */
function judgeBash(command, cwd, homes) {
  if (cwd != null && typeof cwd !== 'string') return deny('self_protect', 'Bash supplied an invalid working directory');
  const segments = shellSegments(command);
  let base = path.resolve(cwd ?? homes[0]);
  for (const segment of segments) {
    const words = shellWords(segment);
    const at = verbIndex(words);
    if (words[at] === 'cd') { base = path.resolve(base, expandHome(words[at + 1] ?? homes[0], homes[0])); continue; }
    for (const written of segmentWrites(segment, words, at)) {
      const hit = judgeWrittenWord(written, base, command, homes, cwd);
      if (hit) return hit;
    }
  }
  if (CODE_WRITES.test(command) && CODE_PROTECTED.test(command)) return deny('self_protect', `Bash code: ${SELF_REASON}`);
  if (MARKER_RE.test(command) && !readOnlyCommand(segments)) return deny('marker_write', `Bash: ${MARKER_REASON}`);
  return null;
}

/**
 * The write-guard decision for one Claude tool call.
 * @param {{tool_name?: string, tool_input?: object, cwd?: string}} call Claude's PreToolUse payload (or the
 *   parity engine's Claude call); Monitor's command is judged as Bash (qa I6)
 * @param {{homes?: string[], cwd?: string}} [options]
 * @returns {{code: 'marker_write'|'self_protect', reason: string}|null}
 */
export function judgeModelWrite(call, { homes = defaultHomes(), cwd } = {}) {
  const tool = String(call?.tool_name ?? '');
  const input = call?.tool_input && typeof call.tool_input === 'object' ? call.tool_input : {};
  const explicitCwd = cwd ?? call?.cwd;
  if (COMMAND_TOOLS.has(tool)) return judgeBash(String(input.command ?? ''), explicitCwd, homes);
  const base = path.resolve(explicitCwd ?? homes[0]);
  return WRITE_TOOLS.has(tool) ? judgeFileTool(tool, input, base, homes) : null;
}

/** The text shown to the agent for a denial (Claude: stderr of exit 2; parity: the deny reason). */
export function writeGuardMessage(verdict) {
  return `Nassaj model-redaction guard (ADR-236 §6) blocked this call automatically; this is not a human refusal.\n`
    + `Reason: ${verdict.reason}.\n`
    + 'Ask the owner: they make this change outside the agent tools. Do not work around the guard.';
}
