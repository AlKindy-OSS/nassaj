/**
 * The `config` of every Codex SDK launch (`new Codex({ config })`), composed in
 * one place so the real-CLI proofs (T-2107 qa high 4) run the exact object the
 * spawn chokepoint (server/openai-codex.js) builds.
 */

import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export type CodexLaunchConfigInput = {
  /** codexMultiAgentConfig(...) for this turn (ADR-206 S1, B-1616). */
  multiAgentConfig: Readonly<Record<string, unknown>>;
  /** The T-1315 per-turn slot (codexTurnDeveloperInstructions). */
  developerInstructions: string;
  sandboxMode: string;
  /** ADR-174 docs roots, writable only under workspace-write. */
  docsWritableRoots: readonly string[];
  /** ADR-227 / T-2107: the local-engine overrides, or null for a cloud chat. */
  localConfig: Readonly<Record<string, unknown>> | null;
};

/**
 * ADR-134 v1 denies MCP and external delegation as surfaces, and `mcp_servers: {}` was written
 * for that. It does not enforce it: Codex MERGES an override into the config, so an empty table
 * removes nothing and the member's own servers, and a trusted project's, still load (measured
 * on codex-cli 0.177.4 and 0.179.0; B-2117). ADR-280 §9 adds nassaj's relay server beside them,
 * in the thread params only (composeCodexRelayThreadConfig). ADR-174: no product-derived path may widen the sandbox into governance. The local overrides
 * (generated provider, context window, vendor features off) come last.
 */
export function composeCodexLaunchConfig(input: CodexLaunchConfigInput): Record<string, unknown> {
  const { multiAgentConfig, developerInstructions, sandboxMode, docsWritableRoots, localConfig } = input;
  return {
    ...multiAgentConfig,
    mcp_servers: {},
    developer_instructions: developerInstructions,
    ...(sandboxMode === 'workspace-write' && docsWritableRoots.length > 0
      ? { 'sandbox_workspace_write.writable_roots': docsWritableRoots }
      : {}),
    ...(localConfig ?? {}),
  };
}

/** The name of nassaj's relay server in a Codex run. */
export const CODEX_RELAY_SERVER = 'nassaj_relay';

/** What a run needs to reach the relay (peer-relay `attachRelayToRun`). */
export type CodexRelayAccess = { readonly url: string; readonly token: string; readonly toolNames: readonly string[]; readonly memberToolNames?: readonly string[] };

/** A server name as Codex shows it to the model and to hooks. */
const shownServerName = (name: string) => name.replace(/[^A-Za-z0-9_]/gu, '_');

/**
 * The relay's server name beside the member's and project's servers (`configured`). Codex would
 * merge a server of the same name into ours and shows `-` as `_`, so ours takes the next name
 * that reads like none of theirs, and theirs is left as it is.
 */
export function codexRelayServerName(configured: readonly string[]): string {
  const shown = new Set(configured.map(shownServerName));
  let name = CODEX_RELAY_SERVER;
  for (let n = 2; shown.has(name); n++) name = `${CODEX_RELAY_SERVER}_${n}`;
  return name;
}

/**
 * ADR-134 amendment A2 (ADR-280 §9): the `config` of `thread/start` / `thread/resume` that adds
 * exactly one MCP server with exactly the relay's own tools (`relay.toolNames`: sessions, and
 * reminders since ADR-281). Never put it on argv or in the environment: it holds the run's token.
 * `name` is codexRelayServerName's. Not `required`: a relay fault never fails the turn.
 */
export function composeCodexRelayThreadConfig(relay: CodexRelayAccess, name: string): Record<string, unknown> {
  return { mcp_servers: { [name]: {
    url: relay.url,
    http_headers: { Authorization: `Bearer ${relay.token}` },
    enabled_tools: [...relay.toolNames, ...(relay.memberToolNames ?? [])],
    // Codex's own prompt is off: under approval policy `never` it refuses the call instead of asking.
    // The member tools exist only beside Nassaj's policy hook, which decides them; the relay then runs
    // a call only if that hook allowed it (codex-member-tools.ts).
    default_tools_approval_mode: 'approve',
    startup_timeout_sec: 5,
    tool_timeout_sec: 30,
    required: false,
  } } };
}

/**
 * The permission mode a run really has, from its sandbox and approval values (ADR-280 §5).
 * `on-request` with full access asks only for some commands, but it can ask: `default`.
 */
export function codexEffectivePermissionMode(sandboxMode: string, approvalPolicy: string): string {
  if (approvalPolicy !== 'never') return 'default';
  if (sandboxMode === 'danger-full-access') return 'bypassPermissions';
  return sandboxMode === 'workspace-write' ? 'acceptEdits' : 'default';
}

/**
 * What Codex itself is launched with for a relayed message (ADR-280 §5). A Codex chat takes three
 * modes; another recorded one (`plan`, `dontAsk`, `auto`, from the member's Claude settings) is
 * held by Claude's rules over the asking launch.
 */
export function codexDeliveryLaunchMode(mode: string): string {
  return mode === 'acceptEdits' || mode === 'bypassPermissions' ? mode : 'default';
}

/** T-2279. Codex merges same-name tables, so never reuse a predictable server name.
 * Only variable names reach argv. Blank those values in model shells without changing member exclusions. */
export function codexSdkRelayLaunch(relay: Pick<CodexRelayAccess, 'url' | 'toolNames'>, secret: string) {
  const name = CODEX_RELAY_SERVER + '_' + randomBytes(12).toString('hex');
  const shim = fileURLToPath(new URL('../../../../assets/peer-relay/relay-shim.js', import.meta.url));
  const env = { NASSAJ_RELAY_PLUGIN: 'peer-relay', NASSAJ_RELAY_URL: relay.url, NASSAJ_RELAY_ENROLMENT: secret };
  const variables = Object.keys(env);
  const config = {
    shell_environment_policy: { set: Object.fromEntries(variables.map(key => [key, ''])) },
    mcp_servers: { [name]: {
      command: process.execPath, args: [shim, '--codex'], env_vars: variables,
      enabled_tools: [...relay.toolNames], default_tools_approval_mode: 'approve',
      startup_timeout_sec: 5, tool_timeout_sec: 30, required: true,
    } },
  };
  return { name, env, config };
}
