/**
 * ADR-280 R3, sending side — how one OpenCode turn gets the relay's tools.
 *
 * The server hands the plugin the relay's address and the run's token in the reply to its hello
 * (fd 3), and the plugin adds one MCP server to OpenCode's configuration in memory. Nothing goes
 * through the environment, arguments or a file: the model's shell can read all three.
 *
 * OpenCode names an MCP tool `<server>_<tool>`, so the relay's server name must not equal, start
 * or be started by a name the member configured; otherwise the parity engine could not tell the
 * two apart and would refuse both.
 */
import fs from 'node:fs';
import path from 'node:path';

import { sanitizeMcpName } from '@/services/permission-parity/opencode-claude-tools.js';
import { withRelayTools } from '@/services/permission-parity/relay-tool-allowance.js';

import { parseJsonc } from './opencode-jsonc.js';

/** What the plugin needs to add the relay to OpenCode's configuration. */
export type OpenCodeRelay = {
  readonly server: string;
  readonly url: string;
  readonly token: string;
  readonly toolNames: readonly string[];
  readonly gate?: ReturnType<typeof openCodeRelayGate>;
};

/**
 * A transform acknowledgement covers the plugin. Only discovery on this grant proves the
 * connection. Loss also removes the automatic allowance, including after a late name clash.
 */
export function openCodeRelayGate(signal: AbortSignal, unavailable: () => void) {
  let resolve!: (ready: boolean) => void;
  const discovery = new Promise<boolean>((done) => { resolve = done; });
  let active = false;
  let lost = false;
  const onLost = () => {
    if (lost || signal.aborted) return;
    lost = true;
    active = false;
    resolve(false);
    unavailable();
  };
  signal.addEventListener('abort', () => resolve(false), { once: true });
  return {
    onReady: () => resolve(true),
    onLost,
    acknowledge: (attached: boolean) => { if (!attached) onLost(); },
    allowed: () => active && !signal.aborted,
    async wait() {
      const timer = setTimeout(onLost, 5000);
      active = await discovery && !lost;
      clearTimeout(timer);
    },
  };
}

const PREFERRED_NAMES = ['nassaj_relay', 'nassaj-relay'];
/** The files OpenCode merges from its config directory. */
const CONFIG_FILES = ['config.json', 'opencode.json', 'opencode.jsonc'];

/** Every MCP server name the turn's own configuration holds, disabled ones too; null when a file does not parse. */
export function openCodeMcpNamesInUse(configHome: string, inlineConfig?: string): string[] | null {
  const names = new Set<string>();
  const texts = CONFIG_FILES.map((file) => {
    try {
      return fs.readFileSync(path.join(configHome, file), 'utf8');
    } catch {
      return null;
    }
  });
  try {
    for (const text of [...texts, inlineConfig ?? null]) {
      if (text === null || text.trim() === '') continue;
      const { mcp } = (parseJsonc(text) ?? {}) as { mcp?: unknown };
      if (!mcp || typeof mcp !== 'object') continue;
      for (const name of Object.keys(mcp)) names.add(name);
      const servers = (mcp as { servers?: unknown }).servers;
      if (servers && typeof servers === 'object') for (const name of Object.keys(servers)) names.add(name);
    }
  } catch {
    return null;
  }
  return [...names];
}

const clashes = (a: string, b: string) => a === b || a.startsWith(`${b}_`) || b.startsWith(`${a}_`);

/** The first relay server name no configured server can be confused with. */
export function freeOpenCodeRelayName(configured: readonly string[]): string {
  const used = configured.map(sanitizeMcpName);
  const isFree = (name: string) => !used.some((other) => clashes(name, other));
  const preferred = PREFERRED_NAMES.find(isFree);
  if (preferred) return preferred;
  let suffix = 2;
  while (!isFree(`nassaj-relay-${suffix}`)) suffix += 1;
  return `nassaj-relay-${suffix}`;
}

/** The turn's tool adapter with the relay's tools, under this turn's server name, run without a prompt. */
export function withOpenCodeRelayTools<T>(adapter: T, relay: Pick<OpenCodeRelay, 'server' | 'toolNames' | 'gate'>): T {
  const own = new Set(relay.toolNames.map((tool) => `mcp__${sanitizeMcpName(relay.server)}__${tool}`));
  return withRelayTools(adapter, (_call, { tool_name: name }) => (own.has(name) && (!relay.gate || relay.gate.allowed()) ? name : null));
}
