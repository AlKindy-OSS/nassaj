/**
 * codex-home-hooks — nassaj's Codex guard hooks in a member's CODEX_HOME, written by
 * the server from its own nassaj-core on every launch (T-2128 release blocker).
 *
 * The trust check (codex-hook-trust.js, T-2128 qa M5) refuses a home whose hooks.json
 * lacks any guard the server's nassaj-core dist/codex/hooks.json declares. Measured on
 * this host: every member home carried only the old service-gate hook, and
 * sync-harness-homes refuses `--apply` on isolated member homes, so no member Codex
 * chat would start. This module closes that gap the way codex-skills-launch.ts does
 * for skills: before the trust check, the member's hooks.json is merged with the
 * dist rendered for the server's core.
 *
 * The merge mirrors nassaj-core's scripts/lib/service_gate_config.py merge_fragment:
 * only handlers carrying a tag this server owns (NASSAJ_CODEX_HOOK_TAGS, plus any tag
 * the dist itself carries) are replaced, at the slot of the first group that held
 * one; every other group, handler and key stays as the member left it (B-1869).
 * The write is atomic, mode 0600, and only on change. T-2128 qa round 1:
 * - the dist is classified by readCoreDist (H2, fleet lag): a tampered or incoherent dist
 *   refuses the launch instead of being copied into the home; an older core (missing guards,
 *   no dist, pre-H1 wrappers) installs only the trusted-form guards it has, never a synthesised
 *   one, and the launch goes on (the session badge says the guards are incomplete);
 * - hooks.json is read without blocking and only as a regular file of at most 1 MiB, so a
 *   FIFO or a huge file cannot stall the server (H1);
 * - a hooks.json that is a symlink (inside the home or not) refuses the launch: nothing is
 *   written through a link (L);
 * - a hooks.json the member broke refuses with a message the member can act on (M4).
 * The operator home stays with sync-harness-homes. Nothing here trusts a hook: config.toml
 * trust stays with codex-hook-trust.js.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { blockingGuardHandler, CODEX_HOOK_TRUST_CODE, NASSAJ_CODEX_HOOK_TAGS, readCoreDist } from './codex-hook-trust.js';
import { resolveCoreRoot } from './codex-shared-skills.js';
import { FILE_TOO_LARGE, MAX_CONFIG_FILE_BYTES, readRegularTextSync } from './read-regular-file-sync.js';

/** service_gate_config.py TRAILING_TAG. */
const TRAILING_TAG = /#\s*(\S+)\s*$/u;

/** realpath of `p`, or null when it does not resolve. */
function realOrNull(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}

/** True for a JSON object (not an array, not null, no foreign prototype). */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Logs why a member's hooks were not installed (paths and codes only, never file contents). */
function logSkip(file, reason, cause) {
  console.warn('[Codex] member hooks.json not installed', { file, reason, cause: cause instanceof Error ? cause.message : cause });
}

/** A typed refusal (same code as the trust check): the spawn does not start. */
function refusal(problem) {
  return Object.assign(new Error(`The Codex service guard could not be enabled for this chat: ${problem}`), {
    code: CODEX_HOOK_TRUST_CODE,
  });
}

/** Tags a handler carries: its `name` and its command's trailing `# <tag>` (handler_tags). */
function handlerTags(handler) {
  if (!handler || typeof handler !== 'object') return [];
  const match = TRAILING_TAG.exec(typeof handler.command === 'string' ? handler.command : '');
  return [...(typeof handler.name === 'string' ? [handler.name] : []), ...(match ? [match[1]] : [])];
}

/**
 * The server's core dist classified (readCoreDist). Tamper refuses the launch (qa round 1 H2);
 * core lag is logged (no secrets: paths and guard names) and goes on.
 * @param {string} core realpath of nassaj-core
 * @returns {ReturnType<typeof readCoreDist>}
 */
function renderedDist(core) {
  let dist;
  try { dist = readCoreDist(core); } catch (error) {
    logSkip(path.join(core, 'dist', 'codex', 'hooks.json'), 'dist_unrecognised', error);
    throw refusal(`this server's nassaj-core Codex hooks do not match the guard set this server requires (${error.message}); `
      + 'the server operator must update nassaj-core and nassaj together.');
  }
  const incomplete = [...dist.missing, ...dist.partial];
  if (incomplete.length > 0) {
    console.warn('[Codex] nassaj-core Codex guards incomplete on this server; update nassaj-core', { core, incomplete });
  }
  return dist;
}

/**
 * The dist's hooks with every PreToolUse guard set to stop the call when it fails (T-2261, B-2114):
 * today's nassaj-core does not ask for that, and Codex otherwise runs a call whose guard crashed,
 * timed out or answered with plain text.
 */
function blockingFragment(fragment) {
  if (!Object.hasOwn(fragment, 'PreToolUse')) return fragment;
  const PreToolUse = fragment.PreToolUse.map((group) => ({ ...group, hooks: group.hooks.map(blockingGuardHandler) }));
  return { ...fragment, PreToolUse };
}

/** replace_groups: drop owned handlers from `groups`, put `fresh` where the first one was. */
function replaceGroups(groups, fresh, owned) {
  const kept = [];
  let slot = null;
  for (const group of groups) {
    const inner = isPlainObject(group) ? group.hooks : null;
    const ours = (handler) => handlerTags(handler).some((tag) => owned.has(tag));
    if (!Array.isArray(inner) || !inner.some(ours)) { kept.push(group); continue; }
    const rest = inner.filter((handler) => !ours(handler));
    if (rest.length > 0) kept.push({ ...group, hooks: rest });
    if (slot === null) slot = kept.length;
  }
  const at = slot ?? kept.length;
  return [...kept.slice(0, at), ...structuredClone(fresh), ...kept.slice(at)];
}

/**
 * merge_fragment (hooks only): `doc` with `fragment` installed; every other key kept. Only own
 * keys count (a member event named like an Object.prototype key is just a key), and the result
 * is built with define semantics, so no key can reach a prototype.
 * @throws {Error} when `hooks` is not an object, or an event the fragment installs is not a list
 */
function mergeHooks(doc, fragment) {
  if (Object.hasOwn(doc, 'hooks') && !isPlainObject(doc.hooks)) throw new Error('"hooks" is not an object');
  const owned = new Set([...NASSAJ_CODEX_HOOK_TAGS,
    ...Object.values(fragment).flat().flatMap((group) => group.hooks).flatMap(handlerTags)]);
  const current = Object.hasOwn(doc, 'hooks') ? doc.hooks : {};
  const merged = Object.entries(current).map(([event, groups]) => {
    if (Array.isArray(groups)) return [event, replaceGroups(groups, Object.hasOwn(fragment, event) ? fragment[event] : [], owned)];
    if (Object.hasOwn(fragment, event)) throw new Error(`"hooks.${event}" is not a list`);
    return [event, groups];
  });
  for (const [event, groups] of Object.entries(fragment)) {
    if (!Object.hasOwn(current, event)) merged.push([event, structuredClone(groups)]);
  }
  return { ...doc, hooks: Object.fromEntries(merged) };
}

/**
 * `<codexHome>/hooks.json` and whether it exists. A symlink there is refused, wherever it
 * points: nassaj never writes through a link in a member's home (qa round 1 L).
 * @returns {{file: string, exists: boolean}}
 */
function memberHooksFile(codexHome) {
  const file = path.join(codexHome, 'hooks.json');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    logSkip(file, 'member_hooks_symlink');
    throw refusal(`your Codex hooks.json (${file}) is a symlink; nassaj does not write through links in your Codex home. `
      + 'Replace it with a regular file (or delete it), then retry.');
  }
  return { file, exists: Boolean(stat) };
}

/** Writes `text` over `file` atomically (staged sibling + rename), mode 0600; a failure is the typed refusal. */
function writeAtomic(file, text) {
  const staged = path.join(path.dirname(file), `.${path.basename(file)}.nassaj-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(staged, text, { mode: 0o600, flag: 'wx' });
    fs.renameSync(staged, file);
  } catch (error) {
    logSkip(file, 'write_failed', error);
    throw refusal(`your Codex hooks.json (${file}) could not be written (${error?.code ?? 'error'}); `
      + 'check that your Codex home is writable, then retry.');
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

/**
 * The member's current hooks.json document ({} when absent). A FIFO, a directory, a file over
 * 1 MiB or a body that is not a JSON object refuses the launch with what the member can do.
 */
function readMemberDoc(target) {
  if (!target.exists) return {};
  let text;
  try { text = readRegularTextSync(target.file); } catch (error) {
    logSkip(target.file, 'member_hooks_unreadable', error);
    const what = error?.code === FILE_TOO_LARGE ? `is larger than ${MAX_CONFIG_FILE_BYTES} bytes` : 'is not a regular file';
    throw refusal(`your Codex hooks.json (${target.file}) ${what}; delete it (nassaj writes a new one), then retry.`);
  }
  let doc = null;
  try { doc = JSON.parse(text); } catch { /* reported below */ }
  if (!isPlainObject(doc)) {
    logSkip(target.file, 'member_hooks_unparsable');
    throw refusal(`your Codex hooks.json (${target.file}) is not a valid JSON object; delete it or fix it, then retry.`);
  }
  return doc;
}

/**
 * Before a Codex launch, installs nassaj's guard hooks from the server's own nassaj-core
 * into the member's `<codexHome>/hooks.json`. Never weakens the trust check that follows:
 * a home this cannot fix is left as it is and the launch is refused here, naming what to do.
 * @param {string} codexHome the launch's CODEX_HOME (the member's, not a derived local home)
 * @param {{home?: string, coreRoot?: string|null}} [opts] `home` locates the operator's
 *   ~/.codex; `coreRoot` defaults to resolveCoreRoot()
 * @returns {{ok: true, written: boolean, reason?: string}} `reason` names a skip
 *   (operator_home, no_core, no_installable_guards)
 * @throws {Error & {code: string}} CODEX_HOOK_TRUST_FAILED when the dist is not the pinned set,
 *   or hooks.json is a symlink, not a small regular file, not a JSON object, not mergeable or
 *   cannot be written
 */
export function materializeCodexHomeHooks(codexHome, opts = {}) {
  const operator = realOrNull(path.join(opts.home || os.homedir(), '.codex'));
  if (operator && realOrNull(codexHome) === operator) return { ok: true, written: false, reason: 'operator_home' };
  const coreRoot = 'coreRoot' in opts ? opts.coreRoot : resolveCoreRoot();
  const core = coreRoot ? realOrNull(coreRoot) : null;
  if (!core) return { ok: true, written: false, reason: 'no_core' };
  const fragment = blockingFragment(renderedDist(core).hooks);
  if (Object.keys(fragment).length === 0) return { ok: true, written: false, reason: 'no_installable_guards' };
  const target = memberHooksFile(codexHome);
  const doc = readMemberDoc(target);
  let merged;
  try { merged = mergeHooks(doc, fragment); } catch (error) {
    logSkip(target.file, 'member_hooks_unmergeable', error);
    throw refusal(`your Codex hooks.json (${target.file}) cannot take nassaj's hooks: ${error.message}; `
      + 'fix it or delete it, then retry.');
  }
  if (target.exists && JSON.stringify(merged) === JSON.stringify(doc)) return { ok: true, written: false };
  writeAtomic(target.file, `${JSON.stringify(merged, null, 2)}\n`);
  return { ok: true, written: true };
}
