/**
 * ADR-268: the MCP server names one gen-2 spawn configures, so the engine can split
 * `<server>_<tool>` names. Gen 2 reads `mcp.servers` (a server with `disabled: true` is off);
 * a member file still in the gen-1 shape (`mcp.<name>` with `enabled`) is translated by the
 * vendor, so both shapes are read. A file that does not parse contributes nothing: its tools
 * then match no server and are denied (fail-closed).
 */
import fs from 'node:fs';
import path from 'node:path';

import { parseJsonc } from '../../opencode-jsonc.js';

const asObject = (value: unknown): Record<string, unknown> | null =>
  (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null);

/** Enabled server names of one parsed config, gen-2 or gen-1 shape. */
function mcpNamesOf(config: unknown): string[] {
  const mcp = asObject(asObject(config)?.mcp);
  if (!mcp) return [];
  const servers = asObject(mcp.servers);
  if (servers) {
    return Object.entries(servers).filter(([, entry]) => asObject(entry)?.disabled !== true).map(([name]) => name);
  }
  return Object.entries(mcp).filter(([, entry]) => asObject(entry) && asObject(entry)?.enabled !== false).map(([name]) => name);
}

/**
 * @param configHome the child's `$XDG_CONFIG_HOME/opencode`
 * @param inlineConfig the child's OPENCODE_CONFIG_CONTENT, if any
 */
export function configuredOpenCode2McpServers(configHome: string, inlineConfig?: string): string[] {
  const names = new Set<string>();
  for (const file of ['opencode.json', 'opencode.jsonc']) {
    try {
      for (const name of mcpNamesOf(parseJsonc(fs.readFileSync(path.join(configHome, file), 'utf8')))) names.add(name);
    } catch { /* absent or not JSONC: nothing from it */ }
  }
  try {
    for (const name of mcpNamesOf(parseJsonc(inlineConfig ?? 'null'))) names.add(name);
  } catch { /* not JSON: nothing */ }
  return [...names].sort();
}
