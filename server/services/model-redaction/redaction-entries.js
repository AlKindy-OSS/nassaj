/**
 * redaction-entries (T-2147, ADR-236 Addendum U3): the two tagged Claude settings entries of the
 * redaction bundle (PostToolUse redaction, PreToolUse write guard) as settings hook groups.
 * The bundle's entry files carry `@BUNDLE_DIR@` where the wrapper names its bundle directory:
 *  - the server renders its verified deployed directory, single-quoted for `sh`;
 *  - the maintainer install into nassaj-core renders the legacy `"$HOME/nassaj-core/…"` word.
 */

import { CLAUDE_HOOK_ENTRIES } from './claude-hook-bundle-pin.js';
import { REDACTION_TAG, withoutHooks, withoutTaggedHooks } from './redaction-hook-tags.js';

export { REDACTION_TAG, withoutTaggedHooks };

/** Placeholder for the bundle directory in settings-entry.json and write-guard-entry.json. */
export const BUNDLE_DIR_TOKEN = '@BUNDLE_DIR@';
/** The word nassaj-core's own settings.json uses (the wrapper runs `$HOME/nassaj-core`). */
export const CORE_BUNDLE_DIR_WORD = '"$HOME/nassaj-core/hooks/model-secret-redact"';
// Read the literal Node assignment from the pinned template, never from a deployed file or shell.
const pinnedCommand = CLAUDE_HOOK_ENTRIES.find(entry => entry.name === 'redact')?.command;
/** The absolute Node path reviewed with the redaction bundle (ADR-265 A1.3). */
export const SYSTEM_NODE = pinnedCommand?.match(/; n=(\/(?:[a-zA-Z0-9_-]+\/)+node); /u)?.[1];
if (!SYSTEM_NODE) throw new Error('Pinned redaction template has no fixed Node path.');
const NODE_ASSIGNMENT = `n=${SYSTEM_NODE};`;
/** A deployed bundle directory named by a rendered entry: `…/model-secret-redact/<bundleId>`. */
const DEPLOYED_ID_RE = /model-secret-redact\/([0-9a-f]{64})(?=['/])/g;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** `value` as one `sh` word in single quotes (`'` becomes `'\''`). */
export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/**
 * An entry file's content with `@BUNDLE_DIR@` replaced by `dirWord` (already a shell word).
 * @param {{event: string, matcher: string, hook: {type: string, command: string, timeout: number}}} template
 * @param {string} dirWord
 */
export function renderEntry(template, dirWord) {
  if (!template.hook.command.includes(BUNDLE_DIR_TOKEN)) throw new Error('entry template has no @BUNDLE_DIR@');
  return { event: template.event, matcher: template.matcher,
    hook: { ...template.hook, command: template.hook.command.replaceAll(BUNDLE_DIR_TOKEN, dirWord) } };
}

/** `entry` running `node` first, and SYSTEM_NODE when that file is gone (T-2273). */
function withNode(entry, node) {
  if (node === SYSTEM_NODE) return entry;
  if (!entry.hook.command.includes(NODE_ASSIGNMENT)) throw new Error('entry template has no node assignment');
  const command = entry.hook.command.replace(NODE_ASSIGNMENT, () => `n=${shellQuote(node)}; [ -x "$n" ] || ${NODE_ASSIGNMENT}`);
  return { ...entry, hook: { ...entry.hook, command } };
}

/**
 * The entries for a deployed directory, or null when a path holds a control character (a newline
 * would end the `d=` or `n=` assignment; quoting cannot make it safe).
 * @param {ReadonlyArray<object>} templates
 * @param {string} dir absolute
 * @param {string} [node] absolute path of the Node to run; SYSTEM_NODE leaves the commands as they are
 */
export function renderDeployedEntries(templates, dir, node = SYSTEM_NODE) {
  if (CONTROL_RE.test(dir) || CONTROL_RE.test(node)) return null;
  return templates.map((template) => withNode(renderEntry(template, shellQuote(dir)), node));
}

/** True when `command` is a tagged entry rendered for a server-deployed bundle (it names a bundle id). */
const isDeployedCommand = (command) => command.includes(REDACTION_TAG) && [...command.matchAll(DEPLOYED_ID_RE)].length > 0;

/** The entries of a settings `hooks` object that name a server-deployed bundle, as withRedactionEntries takes them. */
export function deployedEntriesIn(hooks) {
  return Object.entries(hooks && typeof hooks === 'object' ? hooks : {}).flatMap(([event, groups]) =>
    (Array.isArray(groups) ? groups : []).flatMap((group) => (Array.isArray(group?.hooks) ? group.hooks : [])
      .filter((hook) => isDeployedCommand(String(hook?.command ?? '')))
      .map((hook) => ({ event, matcher: group.matcher, hook }))));
}

/**
 * `hooks` without the tagged hooks that name a server-deployed bundle (qa code review H1): what the
 * server rendered earlier and must take back when its bundle no longer verifies. Tagged entries
 * that name no bundle id (nassaj-core's own, the operator's) stay.
 */
export function withoutDeployedHooks(hooks) {
  return withoutHooks(hooks, isDeployedCommand);
}

/** `hooks` without tagged hooks, then each entry once, each in its own group. */
export function withRedactionEntries(hooks, entries) {
  const next = withoutTaggedHooks(hooks);
  for (const entry of entries) next[entry.event] = [...(next[entry.event] ?? []), { matcher: entry.matcher, hooks: [entry.hook] }];
  return next;
}

/** The deployed bundle ids named by tagged hooks of a settings object. */
export function bundleIdsInSettings(settings) {
  const ids = new Set();
  for (const groups of Object.values(settings?.hooks ?? {})) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
        const command = String(hook?.command ?? '');
        if (command.includes(REDACTION_TAG)) for (const [, id] of command.matchAll(DEPLOYED_ID_RE)) ids.add(id);
      }
    }
  }
  return ids;
}
