/**
 * ADR-268 §1–§3: the gen-2 child env, applied last (after every sanitize and endpoint guard).
 *
 * Env contract: OpenCode 2 silently ignores OPENCODE_PERMISSION, OPENCODE_PURE,
 * OPENCODE_DISABLE_LSP_DOWNLOAD and OPENCODE_EXPERIMENTAL* (S0), so no OPENCODE_* variable
 * outside the measured-effective list reaches a gen-2 child: one that is ignored would look
 * like a control while doing nothing. The inline config carries what those variables did:
 *  - `plugins`: the V2 parity plugin directory FIRST (gen 2 loads directory entries; the V1
 *    `plugin` key is dropped);
 *  - `lsp: false`, `formatter: false`;
 *  - L1 as agent-level `permissions`, appended after any rules already there (last match wins).
 * On Windows (T-2255) also a fixed `shell`.
 * TMPDIR (Windows: TEMP and TMP) is the member's own on-disk directory, never the shared `/tmp/opencode`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { windowsPowerShell } from '@/platform/windows-opencode.js';
import { OPENCODE_DISABLE_PROJECT_CONFIG_ENV } from '@/services/isolation/opencode-baseurl-guard.js';

import { OPENCODE_PROJECT_CONFIG_OFF_FOR_EVERY_SPAWN, readInlineConfig } from '../../opencode-parity-launch.js';

/**
 * OPENCODE_* variables measured effective; every other one is removed. OPENCODE_DISABLE_AUTOUPDATE
 * (2.6.4 and 2.6.7): only the interactive screen looks for updates, and with `update: "auto"` or
 * `autoupdate: true` in the member's own config it installs them. This variable stops that; the
 * same keys in the inline config do not. `serve`, `run` and `session` never asked.
 */
export const OPENCODE2_EFFECTIVE_ENV = Object.freeze([
  'OPENCODE_CONFIG_CONTENT', OPENCODE_DISABLE_PROJECT_CONFIG_ENV, 'OPENCODE_DISABLE_AUTOUPDATE', 'OPENCODE_DB', 'OPENCODE_SERVER_PASSWORD',
]);
/** Nassaj's own variables never handed to the child, and the per-turn password (set by `serve`). */
const STRIPPED = /^NASSAJ_OPENCODE_PARITY_|^OPENCODE_SERVER_PASSWORD$/u;

type Rule = { action: string; resource: string; effect: string };
type AgentRules = Record<string, { permissions: Rule[] }>;

const asObject = (value: unknown): Record<string, unknown> =>
  (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});

/** Inline `agents` with L1 appended to each agent's own `permissions`. */
function withAgentRules(current: unknown, l1: AgentRules): Record<string, unknown> {
  const agents = { ...asObject(current) };
  for (const [name, { permissions }] of Object.entries(l1)) {
    const agent = asObject(agents[name]);
    const own = Array.isArray(agent.permissions) ? agent.permissions : [];
    agents[name] = { ...agent, permissions: [...own, ...permissions] };
  }
  return agents;
}

/** The member's own temp directory (XDG cache of the child), created owner-only. */
export function memberTmpDir(env: NodeJS.ProcessEnv): string {
  const cache = env.XDG_CACHE_HOME || path.join(env.HOME || (process.platform === 'win32' ? os.homedir() : '/nonexistent'), '.cache');
  const dir = path.join(cache, 'opencode', 'tmp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * The gen-2 child env for the turn.
 * @param parity `l1Text` (emitOpenCode2Rules JSON), `pluginFile` (the V2 plugin's index.js)
 */
export function applyOpenCode2ParityEnv(env: NodeJS.ProcessEnv, parity: { l1Text: string; pluginFile: string }): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (STRIPPED.test(key) || (key.startsWith('OPENCODE_') && !OPENCODE2_EFFECTIVE_ENV.includes(key))) continue;
    next[key] = value;
  }
  const inline = readInlineConfig(next.OPENCODE_CONFIG_CONTENT);
  const ours = path.dirname(parity.pluginFile);
  const others = (Array.isArray(inline.plugins) ? inline.plugins : []).filter((entry) => entry !== ours);
  delete inline.plugin;
  inline.plugins = [ours, ...others];
  inline.lsp = false;
  inline.formatter = false;
  if (process.platform === 'win32') inline.shell = windowsPowerShell();
  inline.agents = withAgentRules(inline.agents, (JSON.parse(parity.l1Text) as { agents: AgentRules }).agents);
  next.OPENCODE_CONFIG_CONTENT = JSON.stringify(inline);
  if (OPENCODE_PROJECT_CONFIG_OFF_FOR_EVERY_SPAWN) next[OPENCODE_DISABLE_PROJECT_CONFIG_ENV] = '1';
  next.TMPDIR = memberTmpDir(next);
  if (process.platform === 'win32') Object.assign(next, { TEMP: next.TMPDIR, TMP: next.TMPDIR });
  return next;
}
