import { readOptionalString } from '@/shared/utils.js';

/** Agents a Nassaj-launched turn runs under: OpenCode's default, or `--agent plan` in plan mode. */
const NASSAJ_TURN_AGENTS = new Set(['build', 'plan']);

/**
 * B-2013: the fixed `--title` nassaj-core's free-model bridge passes to every `opencode run`
 * (BRIDGE_SESSION_TITLE in scripts/lib/free-model/runner.mjs). Change both together.
 */
const FREE_MODEL_BRIDGE_SESSION_TITLE = 'nassaj-free-model-bridge';

/** Whether the permission JSON carries the `question` deny rule `opencode run` stamps. */
function hasOpenCodeRunSignature(permission: string | null): boolean {
  let rules: unknown;
  try {
    rules = JSON.parse(permission ?? '');
  } catch {
    return false;
  }
  return Array.isArray(rules) && rules.some((rule: unknown) => {
    const entry = rule as { permission?: unknown; action?: unknown } | null;
    return entry?.permission === 'question' && entry.action === 'deny';
  });
}

/**
 * B-2013: whether a top-level session is a detached free-model bridge run
 * (`opencode run`, with or without `--agent <role>`), not a conversation. It needs the
 * `opencode run` signature (its `question` deny rule; a TUI session carries none) plus
 * one bridge marker: the bridge's exact `--title`, or a role agent instead of the
 * `build`/`plan` agent every Nassaj turn runs under. Markers come from real opencode
 * 1.19 rows. Gen 2 can omit the permission and agent fields, so only the exact
 * reserved title identifies a new bridge run there. Migrated rows can retain gen-1 rules.
 */
export function isDetachedAgentRun(
  row: { agent: string | null; permission: string | null; title: string | null },
  generation: 1 | 2,
): boolean {
  if (generation === 2 && row.title === FREE_MODEL_BRIDGE_SESSION_TITLE) return true;
  if (!hasOpenCodeRunSignature(row.permission)) return false;
  if (row.title === FREE_MODEL_BRIDGE_SESSION_TITLE) return true;
  const agent = readOptionalString(row.agent);
  return Boolean(agent && !NASSAJ_TURN_AGENTS.has(agent));
}
