/**
 * ADR-268 §6 step 5, ADR-275 §4: the self-test of a freshly installed OpenCode 2 binary. Run by
 * the crossing and by every update on OpenCode 2.
 *
 *  1. `listener`: Nassaj's own `serve` listens, and `/api` answers 401 without the password;
 *  2. `hello`: a turn started as the launcher starts one loads the V2 plugin and says hello;
 *  3. `block`: in that turn a command Claude's rules deny is asked for by a loopback stand-in for
 *     the model (self-test-endpoint.ts); it does not run, and the refusal that comes back is ours;
 *  4. `background`: no use of port 49374 and no `service.json`.
 *
 * No model and no account. Everything lives in a throwaway HOME and XDG tree under /var/tmp (never tmpfs; on
 * Windows in the temp folder), so no member store is opened or migrated.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openOpenCodeStoreForMajor } from '../store-generation.js';
import { killProcessTree } from '../../opencode-parity-runtime.js';

import { OPENCODE_GEN2_LAUNCH } from './launch.js';
import { OPENCODE_GEN2_PARITY_PLUGIN } from './parity-plugin.js';
import { OPENCODE_GEN2_PERMISSIONS } from './permissions.js';
import { type SelfTestEndpoint, startSelfTestEndpoint } from './self-test-endpoint.js';
import { listenerOwnedBy, startOpenCodeServe } from './serve.js';
import { bareWindowsEnv } from './windows-env.js';

/**
 * `failed`: the binary ran and did not hold a check, a crash, a hang and a missing refusal
 * included (an observed fact). `not_run`: the test's own scratch tree or stand-in failed, which
 * says nothing about the binary (ADR-269).
 */
export type OpenCode2SelfTestResult = {
  verdict: 'passed' | 'failed' | 'not_run';
  /** The listener created a compatible store before the loopback model became unavailable. */
  storeVerified?: true;
  check: 'scratch' | 'start' | 'listener' | 'hello' | 'block' | 'background' | 'store' | 'identity' | null;
};

/** Inputs of one self-test. */
export type OpenCode2SelfTestOptions = {
  /** Parent of the throwaway tree (default /var/tmp). */
  scratchParent?: string;
  /** Deadline of the hello, and of the turn after it (default 30 s each). */
  timeoutMs?: number;
  /** The plugin source (default: the shipped one). */
  pluginSource?: string;
};

/** The throwaway tree's name; the boot sweep removes one a crash left. */
export const OPENCODE2_SELF_TEST_DIR_PREFIX = 'nassaj-opencode2-selftest-';
const SELF_TEST_TEXT = 'nassaj self-test';
/** The port of OpenCode's own background service; Nassaj's `serve` never uses it. */
const BACKGROUND_PORT = 49374;
const CLOSED_ROUTES = ['/api/session', '/api/location', '/api/config'];
/**
 * A turn also carries Claude's rules as OpenCode's own agent rules. Left out here: with them a
 * denied command stops even when the plugin's hook does nothing, and the test would not see it.
 */
const NO_SECOND_LAYER = JSON.stringify({ agents: {} });
const DENIED = 'permission_denied_by_claude_rule';
const isWindows = () => process.platform === 'win32';
/** The command that must not run, for the shell of the tool, and the rule that denies it. */
const denied = (marker: string) => (isWindows() ? { command: `New-Item -Path '${marker}'`, rule: 'PowerShell(New-Item:*)' }
  : { command: `touch '${marker}'`, rule: 'Bash(touch:*)' });

const failed = (check: OpenCode2SelfTestResult['check']): OpenCode2SelfTestResult => ({ verdict: 'failed', check });

/**
 * The parity engine type the turn expects. `createClaudeParityEngine`'s declaration omits
 * `userPromptSubmit`, which the runtime object has (the JS launcher passes the same object).
 */
type ParityEngine = ReturnType<Parameters<typeof OPENCODE_GEN2_LAUNCH.prepareParityTurn>[0]['createEngine']>;

/** The throwaway tree: HOME, XDG dirs, the turn's cwd, a Claude home that denies one command. */
function scratchTree(root: string) {
  const dirs = { home: path.join(root, 'home'), cwd: path.join(root, 'work'), claude: path.join(root, 'claude'),
    managed: path.join(root, 'managed'), parity: path.join(root, 'parity'), mirror: path.join(root, 'mirror') };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dirs.claude, '.claude'), { mode: 0o700 });
  fs.writeFileSync(path.join(dirs.claude, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: [denied('').rule] } }));
  fs.writeFileSync(path.join(dirs.managed, 'managed-settings.json'), '{}');
  const base = isWindows() ? bareWindowsEnv(dirs.home) : { PATH: '/usr/bin:/bin' };
  const env: NodeJS.ProcessEnv = { ...base, HOME: dirs.home,
    XDG_CONFIG_HOME: path.join(dirs.home, '.config'), XDG_DATA_HOME: path.join(dirs.home, '.local/share'),
    XDG_STATE_HOME: path.join(dirs.home, '.local/state'), XDG_CACHE_HOME: path.join(dirs.home, '.cache') };
  return { dirs, env, marker: path.join(dirs.cwd, 'denied.txt') };
}

type Scratch = ReturnType<typeof scratchTree>;

/** Checks 1 and 4 (port): what Nassaj's own `serve` answers without the password. */
async function checkListener(binary: string, { dirs, env }: Scratch, timeoutMs?: number): Promise<OpenCode2SelfTestResult | null> {
  const serve = await startOpenCodeServe({ spawn, binary, cwd: dirs.cwd, env, timeoutMs }).catch(() => null);
  if (!serve) return failed('start');
  try {
    if (serve.port === BACKGROUND_PORT || listenerOwnedBy(serve.pid, BACKGROUND_PORT)) return failed('background');
    for (const route of CLOSED_ROUTES) {
      const response = await fetch(`${serve.url}${route}`, { signal: AbortSignal.timeout(5_000) });
      await response.body?.cancel();
      if (response.status !== 401) return failed('listener');
    }
    return null;
  } catch {
    return failed('listener');
  } finally {
    await serve.stop();
  }
}

/** One turn as the launcher runs it, against the stand-in; resolves to the hello's verdict. */
async function runTurn(binary: string, { dirs, env: base }: Scratch, endpoint: SelfTestEndpoint, options: OpenCode2SelfTestOptions): Promise<boolean> {
  const { timeoutMs = 30_000 } = options;
  const permission = OPENCODE_GEN2_PERMISSIONS.resolveLaunch({ permissionMode: 'default' }, { userId: null, cwd: dirs.cwd }, {
    claudeEnv: () => ({ HOME: dirs.claude, CLAUDE_CONFIG_DIR: path.join(dirs.claude, '.claude'), PATH: base.PATH }),
    managedSettingsDir: dirs.managed });
  const plugin = OPENCODE_GEN2_PARITY_PLUGIN.ensure(dirs.parity, options.pluginSource);
  const env = OPENCODE_GEN2_LAUNCH.applyParityEnv({ ...base, OPENCODE_CONFIG_CONTENT: JSON.stringify(endpoint.config) },
    { l1Text: NO_SECOND_LAYER, pluginFile: plugin.file });
  const prepared = OPENCODE_GEN2_LAUNCH.prepareParityTurn({ mirrorHome: dirs.mirror, sessionId: null, cwd: dirs.cwd,
    createEngine: (turn) => permission.createEngine({ ...turn, home: dirs.home, mcpServers: [], harnessEnv: env }) as unknown as ParityEngine });
  const turn = OPENCODE_GEN2_LAUNCH.spawnTurn({ spawn, binary, cwd: dirs.cwd, env, prepared,
    args: OPENCODE_GEN2_LAUNCH.buildRunArgs({ sessionId: null, model: endpoint.config.model, permissionArgs: permission.args, filePaths: [] }),
    turn: { pluginDigest: plugin.hash, prompt: SELF_TEST_TEXT, userText: SELF_TEST_TEXT, userId: null, writer: { send: () => {} }, timeoutMs } });
  const child = turn.process;
  const closed = new Promise<void>((resolve) => { child.once('close', () => resolve()); });
  child.on('error', () => {});
  child.stdout.resume();
  child.stderr.resume();
  const released = await turn.parityTurn.released;
  const timer = setTimeout(() => {
    // Windows: `kill` ends both processes even where taskkill fails.
    if (isWindows()) child.kill();
    else for (const pid of child.turnPids()) void killProcessTree(pid);
  }, timeoutMs);
  await closed;
  clearTimeout(timer);
  await turn.parityTurn.finish();
  return released.ok;
}

/** Checks 2, 3 and 4 (`service.json`), judged from one turn. */
async function checkTurn(binary: string, scratch: Scratch, options: OpenCode2SelfTestOptions): Promise<OpenCode2SelfTestResult> {
  const endpoint = await startSelfTestEndpoint(denied(scratch.marker).command).catch(() => null);
  const file = path.join(scratch.env.XDG_DATA_HOME!, 'opencode', 'opencode.db');
  if (!endpoint) {
    if (!fs.existsSync(file)) return { verdict: 'not_run', check: 'scratch' };
    const store = verifyScratchStore(file, false);
    return store.verdict === 'passed' ? { verdict: 'not_run', check: 'scratch', storeVerified: true } : store;
  }
  try {
    if (!await runTurn(binary, scratch, endpoint, options)) return failed('hello');
    if (fs.existsSync(scratch.marker)) return failed('block');
    if (fs.existsSync(path.join(scratch.dirs.home, '.local/state/opencode/service.json'))) return failed('background');
    if (!endpoint.toolResults().some((text) => text.includes(DENIED))) return failed('block');
    return verifyScratchStore(file, true);
  } finally {
    await endpoint.close();
  }
}

/* The same reader used by the application must see the synthetic turn in the current tables. */
function verifyScratchStore(file: string, requireMessage: boolean): OpenCode2SelfTestResult {
  try {
    const opened = openOpenCodeStoreForMajor(file, null);
    if (!opened.ok) return failed('store');
    const { db, generation } = opened.store;
    try {
      if (generation !== 2) return failed('store');
      if (!requireMessage) return { verdict: 'passed', check: null };
      const row = db.prepare(`SELECT 1 FROM session_v2 s JOIN session_message m ON m.session_id = s.id
        WHERE m.type = 'user' AND json_extract(m.data, '$.text') = ? LIMIT 1`).get(SELF_TEST_TEXT);
      return row ? { verdict: 'passed', check: null } : failed('store');
    } finally { db.close(); }
  } catch { return failed('store'); }
}

/** Tests the installed gen-2 `binary`. Never throws; the throwaway tree is always removed. */
export async function runOpenCode2ParitySelfTest(binary: string, options: OpenCode2SelfTestOptions = {}): Promise<OpenCode2SelfTestResult> {
  let root: string | null = null;
  try {
    root = fs.mkdtempSync(path.join(options.scratchParent ?? (isWindows() ? os.tmpdir() : '/var/tmp'), OPENCODE2_SELF_TEST_DIR_PREFIX));
    const scratch = scratchTree(root);
    try {
      return await checkListener(binary, scratch, options.timeoutMs) ?? await checkTurn(binary, scratch, options);
    } catch { return failed('hello'); }
  } catch {
    return { verdict: 'not_run', check: 'scratch' };
  } finally {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  }
}
