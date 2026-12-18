/**
 * run-liveness-ledger.service.ts — B-213 Stage 1: a reply that outlived a restart.
 *
 * WHY. A provider CLI is a child of the server and survives a forced server exit (PM2
 * `treekill: false`); spike 2026-12-17 (real Claude CLI 2.1.325): after its parent was
 * SIGKILLed the CLI was re-parented to pid 1, ran three more tool calls and wrote its
 * final answer to the transcript (34 -> 70 lines), then exited on its own. The in-memory
 * run maps die with the server, so the successor said "idle" while that reply was being
 * written. This ledger is the durable record that lets the successor see it.
 *
 * WRITES (review M3). `recordRunStart` runs where session-process-monitor resolves the
 * CLI pid (a pid given at registration, or a run tag resolved on the next 5 s poll), and
 * `recordRunEnd` in `unregisterSessionProcess`. Between the spawn and that first poll no
 * row exists: a forced exit inside those ~5 s leaves a run this ledger never saw (today's
 * behaviour). Every write fails open: a database fault is logged, never thrown into the
 * poll loop or a spawn.
 *
 * IDENTITY (review M2). One kernel identity on both sides: `readRuntimeProcessIdentity`
 * (pid + boot id + start ticks) for the CLI and for this server. A row is an ORPHAN when
 * its server identity is not this process; it is ALIVE when its boot id is this boot and
 * the pid still has the recorded start ticks (pid-reuse guard) and is not a zombie.
 *
 * DISPLAY (review H2). `isOrphanRunAlive` is true when ANY orphan row of the session is
 * alive; it is OR-ed with the in-memory probe at the egress points only, so every
 * `isXSessionActive` control decision is unchanged. Read faults answer false (today).
 *
 * STOP (owner decision D1, reviews M1, M4, L5). One SIGINT to ONE pid, never a process
 * group, no escalation. The target is the recorded pid, or under the provider cage the
 * single non-bwrap process at the end of the wrapper chain: a SIGINT to the outer bwrap
 * only kills the wrapper and leaves the CLI running (measured 2026-12-17). Before the
 * signal the recorded identity is re-read and, when the run had a tag, the target's
 * environ must carry exactly that tag. Only providers whose CLI was proven to end on
 * SIGINT with the cage on and off are signalled (ORPHAN_STOP_PROVEN_PROVIDERS); any other
 * provider's orphan reads as working and its stop answers `unstoppable`.
 */

import fs from 'node:fs';
import path from 'node:path';

import { runLivenessDb, type RunLivenessKey, type RunLivenessRow } from '@/modules/database/index.js';
import { environHasExactPair, readRuntimeProcessIdentity } from '@/modules/execution-permissions/index.js';

import { auditSharedTurn, decideTurnStop } from '../list/claude/claude-shared-turn-authority.js';
import { isSharedSessionWritingEnabled } from '../list/claude/shared-session-writing-flag.js';

import { registerActiveSessionSource } from './session-busy.js';

/** Kernel identity of one process (same shape as readRuntimeProcessIdentity). */
export type ProcessIdentity = { pid: number; bootId: string; startTicks: string };

/** The persistence port; the default is the `run_liveness` repository. */
export type RunLedgerStore = {
  insert(row: RunLivenessRow): void;
  deleteExact(key: RunLivenessKey): void;
  listBySession(sessionId: string): RunLivenessRow[];
  listAll(): RunLivenessRow[];
};

/** The /proc port (injected in tests for the cage-chain shape). */
export type RunLedgerProcesses = {
  identity(pid: number): ProcessIdentity | null;
  isZombie(pid: number): boolean;
  children(pid: number): number[];
  executable(pid: number): string;
  environ(pid: number): Buffer | null;
  signal(pid: number, signal: NodeJS.Signals): void;
};

export type OrphanStopInput = { sessionId: string; provider: string; starterUserId: number | null; requesterUserId: number | null };
export type OrphanStopVerdict = 'not_found' | 'unstoppable' | 'forbidden' | 'signalled' | 'failed';

/** What the websocket layer needs: display and stop, nothing else. */
export type OrphanRunControl = {
  isAlive(sessionId: string): boolean;
  stop(sessionId: string, requesterUserId: number | null): OrphanStopVerdict;
};

/** Env variable carrying the run tag (session-process-monitor PROCESS_TAG_ENV_VAR). */
const PROCESS_TAG_ENV = 'CCUI_PROCESS_TAG';
const BOOT_UNAVAILABLE = 'boot-unavailable';
/** A wrapper chain deeper than this is not the cage; refuse instead of guessing. */
const MAX_WRAPPER_DEPTH = 3;

/**
 * Providers whose orphaned CLI was proven (2026-12-17, real binary, cage on and off) to
 * end on one SIGINT to the resolved pid: claude 2.1.325, whole tree gone within 3 s.
 * codex, cursor, opencode and antigravity are not proven yet (M4): shown, not stopped.
 */
export const ORPHAN_STOP_PROVEN_PROVIDERS: ReadonlySet<string> = new Set(['claude']);

const readText = (file: string): string | null => {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
};

/** Real /proc access. Every read failure is "unknown", never a throw. */
export const procfsRunProcesses: RunLedgerProcesses = {
  identity: (pid) => readRuntimeProcessIdentity(pid),
  isZombie: (pid) => {
    const stat = readText(`/proc/${pid}/stat`);
    return stat !== null && stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z');
  },
  children: (pid) => {
    try {
      return fs.readdirSync(`/proc/${pid}/task`).flatMap((task) => (readText(`/proc/${pid}/task/${task}/children`) ?? '')
        .trim().split(/\s+/u).filter(Boolean).map(Number));
    } catch {
      return [];
    }
  },
  executable: (pid) => {
    try { return fs.readlinkSync(`/proc/${pid}/exe`); } catch { return ''; }
  },
  environ: (pid) => {
    try { return fs.readFileSync(`/proc/${pid}/environ`); } catch { return null; }
  },
  signal: (pid, signal) => { process.kill(pid, signal); },
};

/** console.warn at most once a minute per message, so a failing read on a hot path cannot flood the log. */
function throttledWarn(intervalMs = 60_000): (message: unknown, ...rest: unknown[]) => void {
  const lastAt = new Map<string, number>();
  return (message, ...rest) => {
    const key = String(message);
    const now = Date.now();
    if (now - (lastAt.get(key) ?? -Infinity) < intervalMs) return;
    lastAt.set(key, now);
    console.warn(message, ...rest);
  };
}

type LedgerDeps = {
  store: RunLedgerStore;
  serverIdentity: () => ProcessIdentity | null;
  authorizeStop: (input: OrphanStopInput) => boolean;
  processes?: RunLedgerProcesses;
  now?: () => number;
  warn?: (...args: unknown[]) => void;
};

/** Liveness of a ledger row as seen by this server (M2: one kernel identity on both sides). */
function createRowLiveness(serverIdentity: () => ProcessIdentity | null, processes: RunLedgerProcesses) {
  /** The recorded CLI still runs: same boot, same pid start ticks, not a zombie. */
  const isRowAlive = (row: RunLivenessRow): boolean => {
    const server = serverIdentity();
    if (!server || server.bootId === BOOT_UNAVAILABLE || row.bootId !== server.bootId) return false;
    const current = processes.identity(row.cliPid);
    return Boolean(current && current.bootId === row.bootId && current.startTicks === row.cliStartTicks)
      && !processes.isZombie(row.cliPid);
  };
  /** A row another server identity recorded (a predecessor's run). */
  const isOrphan = (row: RunLivenessRow): boolean => {
    const server = serverIdentity();
    return Boolean(server) && !(row.serverPid === server?.pid && row.serverStartTicks === server?.startTicks);
  };
  return { isRowAlive, isOrphan };
}

/**
 * L5: one SIGINT to one pid. Walks the cage wrappers to the single CLI process, re-checks
 * the run tag and the identity around the read, and refuses when anything is ambiguous.
 */
function createOrphanSignaller(
  processes: RunLedgerProcesses,
  isRowAlive: (row: RunLivenessRow) => boolean,
  warn: (...args: unknown[]) => void,
) {
  const resolveSignalTarget = (row: RunLivenessRow): number | null => {
    if (!isRowAlive(row)) return null;
    let target = row.cliPid;
    for (let depth = 0; path.basename(processes.executable(target)) === 'bwrap'; depth += 1) {
      const kids = processes.children(target);
      if (depth >= MAX_WRAPPER_DEPTH || kids.length !== 1) return null;
      target = kids[0];
    }
    const before = processes.identity(target);
    if (!before) return null;
    if (row.runTag) {
      const environ = processes.environ(target);
      if (!environ || !environHasExactPair(environ, PROCESS_TAG_ENV, row.runTag)) return null;
    }
    const after = processes.identity(target);
    return after && after.startTicks === before.startTicks && isRowAlive(row) ? target : null;
  };
  return (row: RunLivenessRow): boolean => {
    const target = resolveSignalTarget(row);
    if (target === null) return false;
    try {
      processes.signal(target, 'SIGINT');
      return true;
    } catch (error) {
      warn('[run-ledger] SIGINT failed', { sessionId: row.sessionId, code: (error as NodeJS.ErrnoException)?.code ?? 'error' });
      return false;
    }
  };
}

type RunStartInput = { sessionId: string; provider: string; cliPid: number; runTag: string | null; starterUserId: number | null };

/** The row for a run, or null when either identity cannot be read (no /proc: ledger off). */
function buildRow(input: RunStartInput, server: ProcessIdentity | null, cli: ProcessIdentity | null, recordedAt: number): RunLivenessRow | null {
  if (!input.sessionId || !server || !cli || server.bootId === BOOT_UNAVAILABLE) return null;
  return {
    sessionId: input.sessionId, provider: input.provider, bootId: cli.bootId, cliPid: cli.pid,
    cliStartTicks: cli.startTicks, runTag: input.runTag, starterUserId: input.starterUserId,
    serverPid: server.pid, serverStartTicks: server.startTicks, recordedAt,
  };
}

/** Builds a ledger over its ports. The module default uses SQLite and /proc. */
export function createRunLivenessLedger(deps: LedgerDeps) {
  const processes = deps.processes ?? procfsRunProcesses;
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? throttledWarn();
  const { isRowAlive, isOrphan } = createRowLiveness(deps.serverIdentity, processes);
  const interrupt = createOrphanSignaller(processes, isRowAlive, warn);
  const liveOrphanRows = (sessionId: string): RunLivenessRow[] => (
    deps.store.listBySession(sessionId).filter((row) => isOrphan(row) && isRowAlive(row))
  );
  const recordRunEnd = (key: RunLivenessKey | null): void => {
    if (!key) return;
    try {
      deps.store.deleteExact(key);
    } catch (error) {
      warn('[run-ledger] delete failed (fail open)', { sessionId: key.sessionId, error: (error as Error)?.message });
    }
  };

  return {
    /** Records a pid-backed run; returns its exact key, or null (ledger off or write fault). */
    recordRunStart(input: RunStartInput): RunLivenessKey | null {
      try {
        const row = buildRow(input, deps.serverIdentity(), processes.identity(input.cliPid), now());
        if (!row) return null;
        deps.store.insert(row);
        return { sessionId: row.sessionId, bootId: row.bootId, cliPid: row.cliPid, cliStartTicks: row.cliStartTicks };
      } catch (error) {
        warn('[run-ledger] record failed (fail open)', { sessionId: input.sessionId, error: (error as Error)?.message });
        return null;
      }
    },

    /** Deletes exactly the row recordRunStart returned. Never throws. */
    recordRunEnd,

    /** B-1132: the row recordRunStart wrote for `key`, or null (none, or a read fault). */
    readRunRow(key: RunLivenessKey | null): RunLivenessRow | null {
      if (!key) return null;
      try {
        return deps.store.listBySession(key.sessionId).find((row) => row.bootId === key.bootId
          && row.cliPid === key.cliPid && row.cliStartTicks === key.cliStartTicks) ?? null;
      } catch (error) {
        warn('[run-ledger] read failed (holding)', { sessionId: key.sessionId, error: (error as Error)?.message });
        return null;
      }
    },

    /** True when ANY predecessor run of the session is alive. Read faults answer false. */
    isOrphanRunAlive(sessionId: string): boolean {
      if (!sessionId) return false;
      try {
        return liveOrphanRows(sessionId).length > 0;
      } catch (error) {
        warn('[run-ledger] read failed (answering idle)', { sessionId, error: (error as Error)?.message });
        return false;
      }
    },

    /** Sessions with a live predecessor run. THROWS on a read fault (hard delete fails closed). */
    liveOrphanSessionIds(): string[] {
      const ids = deps.store.listAll().filter((row) => isOrphan(row) && isRowAlive(row)).map((row) => row.sessionId);
      return [...new Set(ids)];
    },

    /**
     * STOP on a predecessor run. The caller has passed the write gate for this non-empty id.
     * Unproven providers are never signalled; the stop right is checked per distinct starter.
     */
    stopOrphanRun(sessionId: string, requesterUserId: number | null): OrphanStopVerdict {
      if (!sessionId) return 'not_found';
      let rows: RunLivenessRow[];
      try { rows = liveOrphanRows(sessionId); } catch { return 'failed'; }
      if (rows.length === 0) return 'not_found';
      if (rows.some((row) => !ORPHAN_STOP_PROVEN_PROVIDERS.has(row.provider))) return 'unstoppable';
      const starters = new Map(rows.map((row) => [row.starterUserId, row]));
      for (const [starterUserId, row] of starters) {
        if (!deps.authorizeStop({ sessionId, provider: row.provider, starterUserId, requesterUserId })) return 'forbidden';
      }
      return rows.filter(interrupt).length > 0 ? 'signalled' : 'failed';
    },

    /** Boot load for the watcher: deletes dead rows of other servers, returns live orphans. */
    loadOrphanRows(): RunLivenessRow[] {
      const live: RunLivenessRow[] = [];
      for (const row of deps.store.listAll()) {
        if (!isOrphan(row)) continue;
        if (isRowAlive(row)) live.push(row);
        else recordRunEnd(row);
      }
      return live;
    },

    isRowAlive,
  };
}

export type RunLivenessLedger = ReturnType<typeof createRunLivenessLedger>;

/**
 * M1: the stop right over an orphan, from the starter stored in its row. The starter may
 * always stop; anyone else gets today's rule (ADR-173 P5 decideTurnStop when shared
 * writing is on, any writer when it is off). An orphan is never "stuck" (nothing measures
 * its progress), so the stuck-writer branch does not apply. Every non-starter attempt is
 * audited.
 */
export function createOrphanStopAuthorizer(deps: {
  sharingEnabled: () => boolean;
  decide: (input: { sessionId: string; requesterUserId: unknown; starterUserId: unknown; stuck: boolean }) => { allowed: boolean; role: string | null };
  audit: (action: 'shared_turn_stop', userId: unknown, metadata: Record<string, unknown>) => void;
}): (input: OrphanStopInput) => boolean {
  return ({ sessionId, starterUserId, requesterUserId }) => {
    const isStarter = requesterUserId !== null && starterUserId !== null && requesterUserId === starterUserId;
    if (isStarter) return true;
    const { allowed, role } = deps.sharingEnabled()
      ? deps.decide({ sessionId, requesterUserId, starterUserId, stuck: false })
      : { allowed: true, role: null };
    deps.audit('shared_turn_stop', requesterUserId, { sessionId, starterUserId, role, allowed, stuck: false, orphanRun: true });
    return allowed;
  };
}

/**
 * Watches the predecessor runs loaded at boot (the set only shrinks) and reports each
 * session whose last live row ended, unless a run of this process is live there (H2).
 */
export function createOrphanRunWatcher(deps: {
  ledger: Pick<RunLivenessLedger, 'loadOrphanRows' | 'isRowAlive' | 'recordRunEnd'>;
  isInMemoryActive: (sessionId: string, provider: string) => boolean;
  onIdle: (sessionId: string, provider: string) => void;
  intervalMs?: number;
}) {
  let tracked: RunLivenessRow[] = [];
  let timer: ReturnType<typeof setInterval> | null = null;

  const stop = (): void => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  const tick = (): void => {
    const ended = tracked.filter((row) => !deps.ledger.isRowAlive(row));
    if (ended.length === 0) return;
    tracked = tracked.filter((row) => !ended.includes(row));
    for (const row of ended) deps.ledger.recordRunEnd(row);
    const sessions = new Map(ended.map((row) => [row.sessionId, row.provider]));
    for (const [sessionId, provider] of sessions) {
      if (tracked.some((row) => row.sessionId === sessionId)) continue;
      try {
        if (!deps.isInMemoryActive(sessionId, provider)) deps.onIdle(sessionId, provider);
      } catch (error) {
        console.warn('[run-ledger] idle report failed', { sessionId, error: (error as Error)?.message });
      }
    }
    if (tracked.length === 0) stop();
  };

  return {
    /** Loads, prunes and starts polling; returns how many live orphans are tracked. */
    start(): number {
      try {
        tracked = deps.ledger.loadOrphanRows();
      } catch (error) {
        console.warn('[run-ledger] boot load failed (no orphan tracking)', { error: (error as Error)?.message });
        tracked = [];
      }
      if (tracked.length > 0 && !timer) {
        timer = setInterval(tick, deps.intervalMs ?? 2000);
        timer.unref?.();
      }
      return tracked.length;
    },
    stop,
    tracked: (): number => tracked.length,
  };
}

let cachedServerIdentity: ProcessIdentity | null | undefined;
/** This server's identity, read once (it never changes for the life of the process). */
function serverIdentity(): ProcessIdentity | null {
  if (cachedServerIdentity === undefined) cachedServerIdentity = readRuntimeProcessIdentity(process.pid);
  return cachedServerIdentity;
}

const defaultLedger = createRunLivenessLedger({
  store: runLivenessDb,
  serverIdentity,
  authorizeStop: createOrphanStopAuthorizer({
    sharingEnabled: () => isSharedSessionWritingEnabled(),
    decide: decideTurnStop,
    audit: auditSharedTurn,
  }),
});

/** session-process-monitor write site (pid resolved). */
export const recordRunStart = defaultLedger.recordRunStart;
/** session-process-monitor write site (run unregistered). */
export const recordRunEnd = defaultLedger.recordRunEnd;
/** B-1132: a run's own row by its exact key (the drain hold proof). */
export const readRunRow = defaultLedger.readRunRow;
/** Display predicate for the REST and status-frame egress points. */
export const isOrphanRunAlive = defaultLedger.isOrphanRunAlive;

/** The websocket dependency: display and the orphan stop. */
export const orphanRunControl: OrphanRunControl = {
  isAlive: defaultLedger.isOrphanRunAlive,
  stop: defaultLedger.stopOrphanRun,
};

/**
 * Composition-root entry (after listen): the hard-delete busy source (L3) and the 2 s
 * watcher that reports a predecessor run's end with the existing idle frame.
 */
export function startOrphanRunWatcher(deps: {
  isInMemoryActive: (sessionId: string, provider: string) => boolean;
  onIdle: (sessionId: string, provider: string) => void;
}): ReturnType<typeof createOrphanRunWatcher> {
  registerActiveSessionSource('orphan-runs', () => defaultLedger.liveOrphanSessionIds());
  const watcher = createOrphanRunWatcher({ ledger: defaultLedger, ...deps });
  const count = watcher.start();
  if (count > 0) console.log(`[run-ledger] watching ${count} reply process(es) that outlived the previous server`);
  return watcher;
}
