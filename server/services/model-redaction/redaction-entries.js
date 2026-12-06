/**
 * redaction-entries (T-2147, ADR-236 Addendum U3): the two tagged Claude settings entries of the
 * redaction bundle (PostToolUse redaction, PreToolUse write guard) as settings hook groups.
 * The bundle's entry files carry `@BUNDLE_DIR@` where the wrapper names its bundle directory:
 *  - the server renders its verified deployed directory, single-quoted for `sh`;
 *  - the maintainer install into nassaj-core renders the legacy `"$HOME/nassaj-core/…"` word.
 * Shared by the server and scripts/claude-redaction-hook-bundle.mjs. Built-ins only.
 */

/** The tag every redaction entry carries (the in-server engines skip tagged hooks, R5). */
export const REDACTION_TAG = '# nassaj-service-gate:secret-redact';
/** Placeholder for the bundle directory in settings-entry.json and write-guard-entry.json. */
export const BUNDLE_DIR_TOKEN = '@BUNDLE_DIR@';
/** The word nassaj-core's own settings.json uses (the wrapper runs `$HOME/nassaj-core`). */
export const CORE_BUNDLE_DIR_WORD = '"$HOME/nassaj-core/hooks/model-secret-redact"';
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

/**
 * The entries for a deployed directory, or null when its path holds a control character (a newline
 * would end the `d=` assignment; quoting cannot make it safe).
 * @param {ReadonlyArray<object>} templates
 * @param {string} dir absolute
 */
export function renderDeployedEntries(templates, dir) {
  if (CONTROL_RE.test(dir)) return null;
  return templates.map((template) => renderEntry(template, shellQuote(dir)));
}

/** True when `command` is a tagged entry rendered for a server-deployed bundle (it names a bundle id). */
const isDeployedCommand = (command) => command.includes(REDACTION_TAG) && [...command.matchAll(DEPLOYED_ID_RE)].length > 0;

/** `hooks` without the hooks whose command matches `drop`; groups left empty are dropped. */
function withoutHooks(hooks, drop) {
  const next = {};
  for (const [event, groups] of Object.entries(hooks && typeof hooks === 'object' && !Array.isArray(hooks) ? hooks : {})) {
    if (!Array.isArray(groups)) {
      next[event] = groups;
      continue;
    }
    next[event] = groups.map((group) => {
      const list = Array.isArray(group?.hooks) ? group.hooks : [];
      const kept = list.filter((hook) => !drop(String(hook?.command ?? '')));
      return kept.length === list.length ? group : { ...group, hooks: kept };
    }).filter((group) => !Array.isArray(group?.hooks) || group.hooks.length > 0);
  }
  return next;
}

/** `hooks` (a settings `hooks` object) without any tagged hook; groups left empty are dropped. */
export function withoutTaggedHooks(hooks) {
  return withoutHooks(hooks, (command) => command.includes(REDACTION_TAG));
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
