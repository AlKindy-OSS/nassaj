/**
 * codex-policy-flags — how Nassaj's policy hook reaches a Codex process (ADR-275 S6a, T-2261).
 *
 * The hook travels in the command line (`-c`), not in the member's hooks.json. Measured on
 * codex-cli 0.179.0: a hook file can be replaced while a run is going, and a sub-agent started
 * after that runs without its hooks; `--ignore-user-config` drops the trust saved in config.toml; and the
 * member's or the project's config can switch hooks off. None of these reaches a `-c` hook that is
 * pinned on with `features.hooks` and trusted with `hooks.state`. It needs no nassaj-core, changes
 * nothing in the member's own terminal and leaves nothing behind when Nassaj is rolled back.
 *
 * `onFailure: "block"` turns every failure of the hook (timeout, crash, missing command, bad
 * output) into a denial. Codex still runs the tool when a hook ends with exit 0 and unknown text,
 * so the command itself maps everything except the exact allow token to exit 2 with a reason.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parityPermissionTimeoutMs } from './parity-permissions.js';

/** Not a `# nassaj-service-gate(:…)` tag: an older Nassaj must neither own nor refuse this hook. */
export const CODEX_POLICY_HOOK_TAG = '# nassaj-claude-policy';
export const CODEX_POLICY_SOCKET_ENV = 'NASSAJ_CODEX_POLICY_SOCKET';
/** The key Codex gives the first PreToolUse hook of the command line. */
export const CODEX_POLICY_HOOK_KEY = '/<session-flags>/config.toml:pre_tool_use:0:0';
const ALLOW_TOKEN = 'nassaj-codex-policy:allow:v1';
const CLIENT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'codex-policy-hook-client.js');

/**
 * The three time limits, from the member card's own limit (Claude's, operator override included):
 * the check ends 5 s after the card, and Codex waits 10 s more before it gives up on the hook.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function codexPolicyTimes(env = process.env) {
  const cardMs = parityPermissionTimeoutMs(false, env);
  return { cardMs, innerMs: cardMs + 5_000, outerSec: Math.ceil((cardMs + 15_000) / 1000) };
}

const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

/** The hook command: only the exact allow token passes; anything else is exit 2 with a reason. */
export function codexPolicyHookCommand({ innerMs, node = process.execPath, client = CLIENT }) {
  return `o=$(NODE_OPTIONS= ${shellQuote(node)} ${shellQuote(client)} ${innerMs}); r=$?; `
    + `[ "$r" = 0 ] && [ "$o" = "${ALLOW_TOKEN}" ] && exit 0; `
    + '[ "$r" = 2 ] || echo "Nassaj: the permission check failed (exit $r); the call was denied." >&2; '
    + `exit 2 ${CODEX_POLICY_HOOK_TAG}`;
}

/** How long Codex waits for an event hook: longer than any limit a member can set on his own hooks. */
const EVENT_TIMEOUT_SEC = 86_400;

/**
 * The hook that asks the policy server what the member's Claude hooks say at `event`
 * (codex-member-hooks.js). A prompt hook can refuse a message, so its failure refuses it; at the
 * other events Claude goes on without a hook that failed.
 */
export function codexEventHookGroup(event, { node = process.execPath, client = CLIENT } = {}) {
  const refuses = event === 'UserPromptSubmit';
  return { hooks: [{ type: 'command', command: `NODE_OPTIONS= ${shellQuote(node)} ${shellQuote(client)} 0 ${refuses ? 'refuse' : 'go-on'} ${CODEX_POLICY_HOOK_TAG}`,
    timeout: EVENT_TIMEOUT_SEC, ...(refuses ? { onFailure: 'block' } : {}) }] };
}

/** The key Codex gives the first hook of `event` on the command line. */
export const codexEventHookKey = (event) => `/<session-flags>/config.toml:${event.replace(/(?!^)[A-Z]/gu, '_$&').toLowerCase()}:0:0`;

/** A TOML inline value (strings, numbers, booleans, arrays and tables with quoted keys). */
export function tomlInline(value) {
  if (Array.isArray(value)) return `[${value.map(tomlInline).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}=${tomlInline(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The PreToolUse group of one command, on every tool, failing closed. */
export const codexPolicyHookGroup = (command, timeoutSec) => ({
  matcher: '.*', hooks: [{ type: 'command', command, timeout: timeoutSec, onFailure: 'block' }],
});

/**
 * The `-c` values that install, trust and pin the policy hook. `unified_exec_tty=false`: no hook
 * fires for text typed into a running terminal, so interactive terminals are off.
 * @param {{ groups: object[], events?: string[], trust?: Array<{ key: string, hash: string }> }} input
 *   `events` are the other Codex events the member has Claude hooks for
 * @returns {string[]}
 */
export function codexPolicyConfigLines({ groups, events = [], trust = [] }) {
  const state = Object.fromEntries(trust.map(({ key, hash }) => [key, { enabled: true, trusted_hash: hash }]));
  return [
    'features.hooks=true',
    'features.unified_exec_tty=false',
    `hooks.PreToolUse=${tomlInline(groups)}`,
    ...events.map((event) => `hooks.${event}=${tomlInline([codexEventHookGroup(event)])}`),
    ...(trust.length ? [`hooks.state=${tomlInline(state)}`] : []),
  ];
}
