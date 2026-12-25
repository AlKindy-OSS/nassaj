/**
 * Bounded child runner of every harness update / version read (T-1749,
 * moved out of update.service.ts for T-1871 so the snapshot flows share it).
 * A hard timeout SIGKILLs the whole POSIX process group, and the result is
 * resolved only once the group is proven dead (`quiesced`) — rollback must
 * never start while an updater child can still write the install. Windows has no process
 * group: there the tree is ended by taskkill, and only its success counts (ADR-276 D10).
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

// eslint-disable-next-line boundaries/no-unknown -- the root command service owns the canonical secret-stripping environment.
import { cleanSpawnEnv } from '@/services/command-board-custom.js';
import { ALL_HARNESS_UPDATERS_OFF_ENV } from '@/shared/harness-updater-switches.js';
import { probeUserWorkflowUnits, type UserUnitProbe } from '@/modules/workflow-supervisor/index.js';

import { killWindowsTree } from '../../../platform/kill-tree.js';

import { hasLiveHarnessLaunch } from './spawn-admission.js';
import type { RunResult } from './update-jobs.js';

/** Options of one bounded child run. */
export interface RunCommandOptions {
  env: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs: number;
  /** Called with the pid (= process group id) right after the spawn succeeded. */
  onSpawn?: (pid: number) => void;
  /**
   * T-2062: receives each complete output line live (ANSI CSI/OSC and `\r`
   * stripped, length-capped, at most MAX_LIVE_LINES per run). Never throws out.
   */
  onLine?: (line: string) => void;
}

/** Max characters of one live line, and max live lines per run. */
const MAX_LIVE_LINE_LEN = 500;
const MAX_LIVE_LINES = 2_000;
const MAX_PENDING_CHARS = 8_192;
const ANSI_OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/gu;
const ANSI_CSI = /\u001b\[[0-?]*[ -/]*[@-~]/gu;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/gu;

/**
 * One display-safe output line: OSC then CSI sequences removed, only the text
 * after the last `\r` kept (progress redraws), other control bytes dropped,
 * trimmed and capped at MAX_LIVE_LINE_LEN.
 */
export function sanitizeOutputLine(raw: string): string {
  const noAnsi = raw.replace(ANSI_OSC, '').replace(ANSI_CSI, '');
  const lastCr = noAnsi.trimEnd().lastIndexOf('\r');
  const visible = lastCr === -1 ? noAnsi : noAnsi.slice(lastCr + 1);
  return visible.replace(CONTROL, '').trim().slice(0, MAX_LIVE_LINE_LEN);
}

/** Splits streamed chunks into lines for `onLine`, bounded in count and buffer size. */
function makeLineSplitter(onLine: ((line: string) => void) | undefined) {
  let delivered = 0;
  const emit = (raw: string) => {
    if (!onLine || delivered >= MAX_LIVE_LINES) return;
    const line = sanitizeOutputLine(raw);
    if (line === '') return;
    delivered += 1;
    try {
      onLine(line);
    } catch {
      /* a sink failure never breaks the run */
    }
  };
  return () => {
    let pending = '';
    return {
      push(chunk: string) {
        const parts = `${pending}${chunk}`.split('\n');
        pending = (parts.pop() ?? '').slice(-MAX_PENDING_CHARS);
        for (const part of parts) emit(part);
      },
      flush() {
        if (pending !== '') emit(pending);
        pending = '';
      },
    };
  };
}

/**
 * Hands the new group id to `onSpawn` (the durable updater record). If that
 * record cannot be written the group is killed at once: an updater nobody can
 * later prove dead must not keep running (the run then ends as a failure).
 */
function recordSpawn(groupId: number, onSpawn: (pid: number) => void): void {
  try {
    onSpawn(groupId);
  } catch {
    try {
      process.kill(process.platform === 'win32' ? groupId : -groupId, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/** How long a program that taskkill ended may take to be gone. */
const WINDOWS_EXIT_WAIT_MS = 10_000;

/** Ends `child` with its children on Windows; true only when taskkill succeeded and all of them let go of its output. */
async function endWindowsTree(child: ChildProcess): Promise<boolean> {
  const closed = once(child, 'close').then(() => true, () => true);
  const isRunning = child.exitCode === null && child.signalCode === null;
  if (isRunning && !(await killWindowsTree(child.pid))) return false;
  return Promise.race([closed, delay(WINDOWS_EXIT_WAIT_MS, false, { ref: false })]);
}

/** Hard cap on a single update child process. */
export const UPDATE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_CAPTURE_BYTES = 64 * 1024;

/** `current` with `chunk` added, cut at MAX_CAPTURE_BYTES. */
function appendBounded(current: string, chunk: unknown): string {
  const marker = '\n[output truncated]';
  const contentLimit = MAX_CAPTURE_BYTES - marker.length;
  if (current.length >= contentLimit) {
    return current.endsWith(marker) ? current : `${current.slice(0, contentLimit)}${marker}`;
  }
  const next = `${current}${String(chunk)}`;
  return next.length <= contentLimit ? next : `${next.slice(0, contentLimit)}${marker}`;
}

/** Waits up to 2 seconds for a killed POSIX group to be gone. */
async function waitForGroupDeath(groupId: number): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      process.kill(-groupId, 0);
    } catch {
      return true;
    }
    await delay(20);
  }
  return false;
}

/** Default bounded command runner (spawn + hard timeout + SIGKILL). */
export function runHarnessUpdateCommand(
  cmd: string,
  args: string[],
  opts: RunCommandOptions,
): Promise<RunResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let child: ReturnType<typeof spawn> | null = null;
    let groupId: number | null = null;
    const newSplitter = makeLineSplitter(opts.onLine);
    const outLines = newSplitter();
    const errLines = newSplitter();
    let spawnError: string | undefined;
    const notStarted = (err: unknown) => {
      stderr = appendBounded(stderr, err instanceof Error ? err.message : String(err));
      if (!child?.pid) spawnError = String((err as NodeJS.ErrnoException | null)?.code ?? 'unknown');
      finish(null);
    };
    const finish = (code: number | null, quiesced = true) => {
      if (settled) return;
      settled = true;
      outLines.flush();
      errLines.flush();
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, quiesced, ...(spawnError ? { spawnError } : {}) });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child?.pid && process.platform === 'win32') {
        void endWindowsTree(child).then((ended) => finish(null, ended));
        return;
      }
      try {
        if (child?.pid) process.kill(-child.pid, 'SIGKILL');
        else child?.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      // Resolve only from close/error below: rollback must not begin while any
      // member of the update process group can still be mutating the install.
    }, opts.timeoutMs);
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      groupId = child.pid ?? null;
    } catch (err) {
      notStarted(err);
      return;
    }
    if (groupId !== null && opts.onSpawn) recordSpawn(groupId, opts.onSpawn);
    child.stdout?.on('data', (b) => {
      stdout = appendBounded(stdout, b.toString());
      outLines.push(b.toString());
    });
    child.stderr?.on('data', (b) => {
      stderr = appendBounded(stderr, b.toString());
      errLines.push(b.toString());
    });
    child.on('error', notStarted);
    child.on('close', (code) => {
      // Past the time limit on Windows, endWindowsTree above has the answer.
      if (timedOut && process.platform === 'win32') return;
      const ended = timedOut && groupId !== null ? waitForGroupDeath(groupId) : Promise.resolve(true);
      void ended.then((quiesced) => finish(code, quiesced));
    });
  });
}

/** Which unregistered launch keeps a harness busy (null = none). */
export type UnregisteredLaunch = 'live_launch' | 'live_unit' | null;

/**
 * The gate's second leg (item 6): launches this process started outside the
 * presence run registry. In-process children are counted by spawn-admission
 * (`live_launch`); the workflow leg runs as a DETACHED systemd user unit
 * (`wf-*.service` → task-runner → `claude -p`) that outlives this process, so
 * it is probed via probeUserWorkflowUnits (`live_unit`). A host with no user
 * manager for this uid (B-1474) cannot run such units and reads as free; a
 * probe that cannot decide throws and the caller fails CLOSED.
 */
export async function defaultHasUnregisteredLaunch(
  providerIds: string[],
  probeUnits: () => Promise<UserUnitProbe> = probeUserWorkflowUnits,
): Promise<UnregisteredLaunch> {
  if (hasLiveHarnessLaunch(providerIds)) return 'live_launch';
  if (!providerIds.includes('claude')) return null;
  const probe = await probeUnits();
  return probe.state === 'present' && probe.units.length > 0 ? 'live_unit' : null;
}

/** `<binary> --version` under cleanSpawnEnv, self-updaters off, with a 10 s cap; stdout, else stderr, else null. */
export function defaultRunVersion(cmd: string, args: string[]): Promise<string | null> {
  return runHarnessUpdateCommand(cmd, args, {
    env: { ...cleanSpawnEnv(), ...ALL_HARNESS_UPDATERS_OFF_ENV } as NodeJS.ProcessEnv, timeoutMs: 10_000,
  }).then((r) =>
    r.stdout.trim() !== '' ? r.stdout : r.stderr.trim() !== '' ? r.stderr : null,
  );
}
