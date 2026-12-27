/**
 * ADR-280 R4, sending side — how one Antigravity turn gets the relay's tools.
 *
 * agy takes no MCP server at launch, but it loads plugins from any folder passed with
 * `--add-dir`. nassaj passes a folder of its own after the project's, so no file of the member
 * changes. The server in it (assets/peer-relay/relay-shim.js) forwards to nassaj's listener.
 *
 * Measured on agy 1.6.1: it records the folder in the conversation and loads it again on every
 * resume, passed or not; of two plugins with one name it keeps one, by path. So the plugin's
 * name carries its digest (no member, project or older release has it), older versions are
 * removed at launch, and a server that is not the one named for the run offers nothing.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as databaseModule from '@/modules/database/index.js';
import { attachRelayToRun, relayAddressFor, type RelayProcess, type RelayRunInput } from '@/modules/peer-relay/index.js';
import { ensureContentAddressedDir, nassajStateDir, type DirContents } from '@/shared/content-addressed-dir.js';

/** The folder for `--add-dir`, its plugin's name, its server as agy names it, and where that reaches nassaj, for which tools. */
export type AgyRelay = {
  readonly dir: string; readonly plugin: string; readonly server: string; readonly url: string; readonly toolNames: readonly string[];
};

const SHIM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../assets/peer-relay/relay-shim.js');
const VERSION_DIR = /^relay-[0-9a-f]{32}$/u;

/** The plugin's files around one shim; agy shows its server as `<plugin>_relay`. */
function pluginOf(shim: Buffer) {
  const digest = createHash('sha256').update(shim).digest('hex');
  const plugin = `nassaj-relay-${digest.slice(0, 8)}`;
  const contents: DirContents = {
    [`.agents/plugins/${plugin}/plugin.json`]: JSON.stringify({ name: plugin, version: '1.0.0', description: 'nassaj session relay' }),
    // agy expands ${PLUGIN_ROOT} in arguments only, so the command is a name found on PATH.
    [`.agents/plugins/${plugin}/mcp_config.json`]: JSON.stringify({ mcpServers: { relay: { command: 'node', args: ['${PLUGIN_ROOT}/relay-shim.mjs'] } } }),
    [`.agents/plugins/${plugin}/relay-shim.mjs`]: shim,
  };
  return { plugin, contents, name: `relay-${digest.slice(0, 32)}` };
}

/** Removes the other versions' folders, so a conversation that recorded one resumes with this one alone. */
function removeOtherVersions(root: string, current: string): void {
  for (const name of fs.readdirSync(root)) {
    if (name !== current && VERSION_DIR.test(name)) fs.rmSync(path.join(root, name), { recursive: true, force: true });
  }
}

/** The verified plugin folder in nassaj's state folder; throws when it cannot be made intact. */
export function ensureAgyRelayDir(root: string = nassajStateDir('agy-relay'), shim: Buffer = fs.readFileSync(SHIM)): Pick<AgyRelay, 'dir' | 'plugin'> {
  const { plugin, contents, name } = pluginOf(shim);
  const dir = ensureContentAddressedDir(root, name, contents, (quarantine) => {
    databaseModule.auditLogDb?.record('agy_relay_plugin_quarantined', { metadata: { engine: 'antigravity', quarantine } });
    console.warn('[agy] relay plugin dir was not intact; quarantined and re-staged', { code: 'agy_relay_plugin_quarantined', quarantine });
  });
  if (!dir) throw new Error('The Antigravity relay plugin directory is not intact.');
  removeOtherVersions(root, name);
  return { dir, plugin };
}

/** What this member's next agy process gets, or null: the turn then runs without the tools. Never throws. */
export async function agyRelayFor(userId: number | null): Promise<AgyRelay | null> {
  const address = await relayAddressFor(userId);
  if (!address) return null;
  try {
    const { dir, plugin } = ensureAgyRelayDir();
    return { dir, plugin, server: `${plugin}_relay`, ...address };
  } catch (error) {
    console.warn(JSON.stringify({ level: 'warn', msg: 'relay_attach_failed', component: 'agy-relay',
      error: error instanceof Error ? error.name : 'unknown' }));
    return null;
  }
}

/** The environment of the agy process: which plugin may answer, the address, and a secret that works once. */
export function agyRelayEnv(relay: AgyRelay, process: RelayProcess): Record<string, string> {
  return { NASSAJ_RELAY_PLUGIN: relay.plugin, NASSAJ_RELAY_URL: relay.url, NASSAJ_RELAY_ENROLMENT: process.enrolmentSecret };
}

/** Lets `process` act for one turn until `signal` aborts. */
export function attachAgyTurn(turn: Pick<RelayRunInput, 'userId' | 'sessionId' | 'permissionMode' | 'cwd' | 'delivery' | 'signal' | 'beforeCall'>
  & { process: RelayProcess }) {
  return attachRelayToRun({ ...turn, foreignSenders: () => [] });
}
