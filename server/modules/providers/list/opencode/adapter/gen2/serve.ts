/**
 * ADR-268 §1 (B1): the Nassaj-owned `opencode serve` of one gen-2 turn.
 *
 *  1. spawned detached (own process group), fd 3 = the parity channel, a fresh 32-byte
 *     password in env only (never argv, never logged), `--hostname 127.0.0.1 --port 0`;
 *  2. the port comes from serve's own stdout line, and the listening socket on it must belong
 *     to the pid Nassaj spawned (Nassaj never picks a port in advance). Windows has no /proc: there the
 *     plugin's accepted hello over the pipe is the proof, and no prompt leaves Nassaj before it;
 *  3. the plugin loads lazily per directory: `GET /api/location` with the turn's cwd triggers it;
 *  4. stop = TERM to the group, KILL of the whole tree after 3 s. The pid is recorded under
 *     Nassaj's state dir while serve lives, so a server that crashed mid-turn kills the
 *     survivor at the next boot (`reconcileOpenCodeServeSurvivors`) once its server is gone.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';

import { readRuntimeProcessIdentity } from '@/modules/execution-permissions/index.js';
import { killWindowsTree } from '@/platform/kill-tree.js';
import { openPluginPipeOnWindows, pipeSpawnOptions } from '@/platform/policy-channel.js';
import { readWindowsProcessIdentity } from '@/platform/windows-process-identity.js';

import { parityRoot } from '../../opencode-parity-launch.js';
import { killChildTree, killProcessTree } from '../../opencode-parity-runtime.js';
import type { OpenCodeSpawn } from '../opencode-adapter.js';

import { assertGen2Argv, gen2ServeArgv, gen2ServerUrl } from './argv.js';

export const OPENCODE2_PASSWORD_ENV = 'OPENCODE_SERVER_PASSWORD';
const LISTENING = /server listening on http:\/\/127\.0\.0\.1:(\d{1,5})\b/u;
const STOP_GRACE_MS = 3_000;
const PORT_TIMEOUT_MS = 30_000;

export type ServeStart = { spawn: OpenCodeSpawn; binary: string; cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number };

/** A spawned serve: its child, password, the moment it listens, and its stop. */
export type ServeProcess = {
  child: ChildProcess;
  /** Windows: the plugin's pipe, in place of the child's fd 3. */
  pipe: ReturnType<typeof openPluginPipeOnWindows>;
  password: string;
  /** Settles once serve exited (or failed to spawn). */
  exited: Promise<void>;
  /** The loopback URL once serve listens on a socket it owns; rejects otherwise. */
  listening: Promise<{ port: number; url: string }>;
  stop(immediate?: boolean): Promise<void>;
};

/** Socket inodes listening on 127.0.0.1:`port` (from /proc/net/tcp). */
function listeningInodes(port: number): string[] {
  const local = `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  try {
    return fs.readFileSync('/proc/net/tcp', 'utf8').split('\n').slice(1).map((line) => line.trim().split(/\s+/u))
      .filter((cols) => cols[1] === local && cols[3] === '0A').map((cols) => cols[9]);
  } catch {
    return [];
  }
}

/** True when `pid` holds the listening socket of `port`. */
export function listenerOwnedBy(pid: number, port: number): boolean {
  const inodes = new Set(listeningInodes(port).map((inode) => `socket:[${inode}]`));
  if (inodes.size === 0) return false;
  try {
    return fs.readdirSync(`/proc/${pid}/fd`).some((fd) => {
      try { return inodes.has(fs.readlinkSync(`/proc/${pid}/fd/${fd}`)); } catch { return false; }
    });
  } catch {
    return false;
  }
}

/** Resolves with the port from serve's stdout line; rejects on exit or timeout. */
function readListeningPort(child: ChildProcess, exited: Promise<void>, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('opencode serve did not report a port')), timeoutMs);
    void exited.then(() => { clearTimeout(timer); reject(new Error('opencode serve exited before listening')); });
    child.stdout?.on('data', (chunk) => {
      out = (out + chunk).slice(-4096);
      const match = LISTENING.exec(out);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
  });
}

/** The pid record that lets the next boot kill a serve that outlived a crash. */
const recordDir = () => path.join(parityRoot(), 'serve-pids');

type Identity = { pid?: number; bootId?: string; startTicks?: string; startTime?: string } | null | undefined;

const isWindows = () => process.platform === 'win32';
const hasEnded = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

function writeRecord(pid: number, record: { serve: Identity; owner: Identity }): void {
  try {
    fs.mkdirSync(recordDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(recordDir(), `${pid}.json`), JSON.stringify(record), { mode: 0o600 });
  } catch (error) {
    console.warn('[OpenCode] serve pid record not written', { error: error instanceof Error ? error.message : String(error) });
  }
}

/** Windows takes a moment to say when a process started; a serve that ended meanwhile gets no record. */
async function recordServeOnWindows(child: ChildProcess, pid: number): Promise<void> {
  const [serve, owner] = await Promise.all([readWindowsProcessIdentity(pid), readWindowsProcessIdentity(process.pid)]);
  if (serve && owner && !hasEnded(child)) writeRecord(pid, { serve, owner });
}

function recordServe(child: ChildProcess, pid: number): void {
  if (isWindows()) void recordServeOnWindows(child, pid);
  else writeRecord(pid, { serve: readRuntimeProcessIdentity(pid), owner: readRuntimeProcessIdentity(process.pid) });
}

const forgetServe = (pid: number) => fs.rmSync(path.join(recordDir(), `${pid}.json`), { force: true });

/** Abort the tree immediately on a forced stop. On normal completion allow a graceful exit. */
async function stopServe(child: ChildProcess, exited: Promise<void>, immediate: boolean): Promise<void> {
  const { pid } = child;
  if (!pid) return;
  if (process.platform === 'win32') {
    // A console program there has no gentle stop, and its number may belong to another process once it ended.
    // The kill can fail (then `exited` settles too), and the record is all that still names this server.
    if (!hasEnded(child)) child.once('exit', () => forgetServe(pid));
    await killChildTree(child);
    await Promise.race([exited, new Promise((resolve) => { setTimeout(resolve, STOP_GRACE_MS).unref?.(); })]);
    if (hasEnded(child)) forgetServe(pid);
    return;
  }
  if (child.exitCode === null && child.signalCode === null) {
    if (immediate) await killChildTree(child);
    else {
      try { process.kill(-pid, 'SIGTERM'); } catch { /* gone */ }
    }
    await Promise.race([exited, new Promise((resolve) => { setTimeout(resolve, STOP_GRACE_MS).unref?.(); })]);
    if (child.exitCode === null && child.signalCode === null) await killProcessTree(pid);
  }
  try { process.kill(-pid, 'SIGKILL'); } catch { /* group already empty */ }
  forgetServe(pid);
}

/** Spawns serve now; `listening` settles once its own socket is verified. */
export function spawnOpenCodeServe({ spawn, binary, cwd, env, timeoutMs = PORT_TIMEOUT_MS }: ServeStart): ServeProcess {
  const password = randomBytes(32).toString('hex');
  const argv = gen2ServeArgv();
  assertGen2Argv(argv);
  const pipe = openPluginPipeOnWindows();
  const child = spawn(binary, argv, pipeSpawnOptions({ cwd, env: { ...env, [OPENCODE2_PASSWORD_ENV]: password },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'], detached: true }, pipe));
  const exited = new Promise<void>((resolve) => { child.once('exit', () => resolve()); child.once('error', () => resolve()); });
  if (pipe) void exited.then(pipe.close);
  if (child.pid) recordServe(child, child.pid);
  child.stderr?.resume();
  const listening = readListeningPort(child, exited, timeoutMs).then((port) => {
    if (!child.pid || (!isWindows() && !listenerOwnedBy(child.pid, port))) throw new Error('the listener is not owned by Nassaj\'s serve');
    return { port, url: gen2ServerUrl(port) };
  });
  listening.catch(() => {});
  let stopping: Promise<void> | null = null;
  return { child, pipe, password, exited, listening, stop: (immediate = false) => (stopping ??= stopServe(child, exited, immediate)) };
}

/** Spawns serve and waits until it listens (self-test, listener checks). */
export async function startOpenCodeServe(start: ServeStart) {
  const serve = spawnOpenCodeServe(start);
  try {
    const { port, url } = await serve.listening;
    return { pid: serve.child.pid as number, port, url, password: serve.password, stop: serve.stop };
  } catch (error) {
    await serve.stop();
    throw error;
  }
}

/** Forces the per-directory plugin load for `cwd` (true when serve answered for that directory). */
export async function triggerPluginLoad(url: string, password: string, cwd: string): Promise<boolean> {
  try {
    // OpenCode decodes this header, so a path with `%` changes when sent as it is, and `fetch` refuses non-Latin characters (B-2210).
    const directory = encodeURIComponent(cwd);
    const response = await fetch(`${url}/api/location`, { headers: {
      authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, 'x-opencode-directory': directory,
    } });
    // The body is not needed; cancelling it frees the connection now (B-2081).
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

/** Undefined when Windows cannot verify the process. Retry on the next boot. */
async function stillRunning(recorded: Identity): Promise<boolean | undefined> {
  if (!recorded?.pid) return false;
  const live: Identity = isWindows() ? await readWindowsProcessIdentity(recorded.pid) : readRuntimeProcessIdentity(recorded.pid);
  if (isWindows() && live === undefined) return undefined;
  return Boolean(live && live.bootId === recorded.bootId && live.startTicks === recorded.startTicks && live.startTime === recorded.startTime);
}

/** Kills a recorded serve with its tree; false when Windows could not. */
async function killRecorded(pid: number): Promise<boolean> {
  if (isWindows()) return killWindowsTree(pid);
  await killProcessTree(pid);
  return true;
}

/**
 * Boot: kills every recorded serve whose server is gone and that is still the same process.
 * A serve of a draining predecessor (its owner still runs) is left to that server.
 */
export async function reconcileOpenCodeServeSurvivors(dir: string = recordDir()): Promise<number> {
  let killed = 0;
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch { return 0; }
  for (const name of names) {
    const file = path.join(dir, name);
    let recorded: { serve?: Identity; owner?: Identity } | null = null;
    try { recorded = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { recorded = null; }
    if (await stillRunning(recorded?.owner) !== false) continue;
    const running = await stillRunning(recorded?.serve);
    if (running === undefined) continue;
    if (running) {
      if (!await killRecorded(recorded?.serve?.pid as number)) continue; // tried again at the next start
      killed += 1;
    }
    fs.rmSync(file, { force: true });
  }
  return killed;
}
