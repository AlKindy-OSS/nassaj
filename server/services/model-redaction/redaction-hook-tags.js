/** Tag handling shared with the generator, which must run before the bundle pin exists. */
/** The tag every redaction entry carries (the in-server engines skip tagged hooks, R5). */
export const REDACTION_TAG = '# nassaj-service-gate:secret-redact';

/** `hooks` without the hooks whose command matches `drop`; groups left empty are dropped. */
export function withoutHooks(hooks, drop) {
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
