/**
 * ADR-268 §6 step 5: the crossing's parity self-test of a freshly installed OpenCode 2 binary.
 *
 * Runs the first four steps of a gen-2 turn (turn.ts) and stops before the fifth: Nassaj's own
 * `serve` with fd 3 and a per-turn password, the listener checked, the plugin load forced, and
 * the V2 plugin's hello awaited and checked. The turn is released only to this test, which
 * stops `serve` at that point: no `run`, no prompt, no model. Everything lives in a throwaway
 * HOME and XDG tree under /var/tmp (never tmpfs), so no member store is opened or migrated.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { type ParityTurnIo, startParityTurnWith } from '../../opencode-parity-runtime.js';
import type { OpenCodeSpawn } from '../opencode-adapter.js';

import { OPENCODE2_PARITY_PROTOCOL, gen2HelloPolicy } from './hello.js';
import { OPENCODE_GEN2_LAUNCH } from './launch.js';
import { OPENCODE_GEN2_PARITY_PLUGIN } from './parity-plugin.js';
import { OPENCODE_GEN2_PERMISSIONS } from './permissions.js';
import { spawnOpenCodeServe, triggerPluginLoad } from './serve.js';

/** Inputs of one self-test; every effect is injectable. */
export type OpenCode2SelfTestOptions = {
  /** Parent of the throwaway tree (default /var/tmp). */
  scratchParent?: string;
  /** Hello deadline (default 30 s, as a turn). */
  timeoutMs?: number;
  spawn?: OpenCodeSpawn;
};

const SELF_TEST_TEXT = 'nassaj crossing self-test';

/**
 * The parity engine type the turn expects. `createClaudeParityEngine`'s declaration omits
 * `userPromptSubmit`, which the runtime object has (the JS launcher passes the same object).
 */
type ParityEngine = ReturnType<Parameters<typeof OPENCODE_GEN2_LAUNCH.prepareParityTurn>[0]['createEngine']>;

/** The throwaway tree: HOME, XDG dirs, the turn's cwd, an empty Claude home and managed dir. */
function scratchTree(root: string) {
  const dirs = { home: path.join(root, 'home'), cwd: path.join(root, 'work'), claude: path.join(root, 'claude'),
    managed: path.join(root, 'managed'), parity: path.join(root, 'parity'), mirror: path.join(root, 'mirror') };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dirs.claude, '.claude'), { mode: 0o700 });
  fs.writeFileSync(path.join(dirs.claude, '.claude', 'settings.json'), '{}');
  fs.writeFileSync(path.join(dirs.managed, 'managed-settings.json'), '{}');
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', HOME: dirs.home,
    XDG_CONFIG_HOME: path.join(dirs.home, '.config'), XDG_DATA_HOME: path.join(dirs.home, '.local/share'),
    XDG_STATE_HOME: path.join(dirs.home, '.local/state'), XDG_CACHE_HOME: path.join(dirs.home, '.cache') };
  return { dirs, env };
}

/** True when the plugin's hello from Nassaj's own `serve` was accepted. Never throws. */
async function helloAccepted(binary: string, root: string, options: OpenCode2SelfTestOptions): Promise<boolean> {
  const { dirs, env: base } = scratchTree(root);
  const permission = OPENCODE_GEN2_PERMISSIONS.resolveLaunch({ permissionMode: 'default' }, { userId: null, cwd: dirs.cwd }, {
    claudeEnv: () => ({ HOME: dirs.claude, CLAUDE_CONFIG_DIR: path.join(dirs.claude, '.claude'), PATH: base.PATH }),
    managedSettingsDir: dirs.managed });
  const plugin = OPENCODE_GEN2_PARITY_PLUGIN.ensure(dirs.parity);
  const env = OPENCODE_GEN2_LAUNCH.applyParityEnv(base, { l1Text: permission.permission, pluginFile: plugin.file });
  const prepared = OPENCODE_GEN2_LAUNCH.prepareParityTurn({ mirrorHome: dirs.mirror, sessionId: null, cwd: dirs.cwd,
    createEngine: (turn) => permission.createEngine({ ...turn, home: dirs.home, mcpServers: [], harnessEnv: env }) as unknown as ParityEngine });
  const serve = spawnOpenCodeServe({ spawn: options.spawn ?? spawn, binary, cwd: dirs.cwd, env });
  let handedOver = false;
  const io: ParityTurnIo = {
    channel: serve.child.stdio[3] as ParityTurnIo['channel'],
    exited: serve.exited,
    ready: serve.listening.then(({ url }) => { void triggerPluginLoad(url, serve.password, dirs.cwd); return true; }, () => false),
    helloPolicy: (nonce) => gen2HelloPolicy({ nonce, pluginDigest: plugin.hash, cwd: dirs.cwd }),
    protocol: OPENCODE2_PARITY_PROTOCOL,
    deliver: () => { handedOver = true; void serve.stop(); },
    kill: () => { void serve.stop(); },
    cleanup: () => serve.stop(),
    callIdOf: (part) => part.id,
  };
  const turn = startParityTurnWith(prepared, { pluginDigest: plugin.hash, prompt: SELF_TEST_TEXT, userText: SELF_TEST_TEXT,
    userId: null, writer: { send: () => {} }, timeoutMs: options.timeoutMs }, io);
  const released = await turn.released;
  await turn.finish();
  return released.ok && handedOver;
}

/**
 * Proves the installed gen-2 binary loads Nassaj's V2 parity plugin and says hello over fd 3.
 * False on any failure; the throwaway tree is always removed.
 */
export async function runOpenCode2ParitySelfTest(binary: string, options: OpenCode2SelfTestOptions = {}): Promise<boolean> {
  const root = fs.mkdtempSync(path.join(options.scratchParent ?? '/var/tmp', 'nassaj-opencode2-selftest-'));
  try {
    fs.chmodSync(root, 0o700);
    return await helloAccepted(binary, root, options);
  } catch {
    return false;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
