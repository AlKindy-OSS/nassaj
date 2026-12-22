/**
 * ADR-266 (B-855): in-server schedule for the database backup.
 *
 * Started only by the primary server process (same condition as the update
 * candidate sweep). It checks every 15 minutes, first 10 minutes after boot;
 * a backup is due when the newest copy on disk is at least the interval old.
 * It skips while the update-maintenance gate is closed, never keeps the
 * process alive (unref timers) and never throws into the server.
 *
 * Only knob: NASSAJ_DB_BACKUP_INTERVAL_HOURS (default 24, 0 disables, min 1).
 */
import path from 'node:path';

import {
  listScheduledBackups,
  runScheduledBackup,
  scheduledBackupDirectory,
  type BackupOutcome,
  type BackupWorkerTask,
  type RunScheduledBackupOptions,
} from '@/modules/database/scheduled-backup.js';
import { describeProviderSecretsKeySource } from '@/services/isolation/provider-secrets-key-manager.js';

export const DB_BACKUP_INTERVAL_ENV = 'NASSAJ_DB_BACKUP_INTERVAL_HOURS';
export const DB_BACKUP_DEFAULT_INTERVAL_HOURS = 24;
export const DB_BACKUP_CHECK_EVERY_MS = 15 * 60 * 1000;
export const DB_BACKUP_FIRST_CHECK_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** A copy older than this many intervals reads `stale` (one missed cycle tolerated). */
const STALE_AFTER_INTERVALS = 2;

export type DbBackupPublicStatus = 'ok' | 'stale' | 'failed' | 'disabled' | 'insufficient_disk';
type Logger = Pick<Console, 'log' | 'warn' | 'error'>;
type LastAttempt = { atMs: number; status: BackupOutcome['status']; code: string | null };

export type DbBackupSchedulerOptions = {
  databasePath: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  isMaintenanceActive?: () => boolean;
  audit?: (action: 'db_backup_failed' | 'db_backup_succeeded', metadata: Record<string, unknown>) => void;
  runTask?: (task: BackupWorkerTask) => Promise<unknown>;
  statfs?: RunScheduledBackupOptions['statfs'];
  logger?: Logger;
};

/**
 * Parses the interval: unset → 24; `0` → disabled; integer ≥ 1 → hours.
 * Anything else falls back to 24 with one warning.
 */
export const parseBackupIntervalHours = (raw: string | undefined, logger: Pick<Console, 'warn'> = console): number => {
  if (raw === undefined || raw.trim() === '') return DB_BACKUP_DEFAULT_INTERVAL_HOURS;
  const value = raw.trim();
  if (/^\d+$/.test(value)) {
    const hours = Number(value);
    if (hours === 0 || (hours >= 1 && hours <= 24 * 365)) return hours;
  }
  logger.warn(`[db-backup] invalid ${DB_BACKUP_INTERVAL_ENV}; using ${DB_BACKUP_DEFAULT_INTERVAL_HOURS}`);
  return DB_BACKUP_DEFAULT_INTERVAL_HOURS;
};

/** Shared state of one scheduler instance; every helper below reads or updates it. */
type SchedulerState = {
  options: DbBackupSchedulerOptions;
  logger: Logger;
  now: () => number;
  intervalHours: number;
  intervalMs: number;
  timers: NodeJS.Timeout[];
  running: boolean;
  lastAttempt: LastAttempt | null;
};

const listBackups = (state: SchedulerState) => {
  try { return listScheduledBackups(scheduledBackupDirectory(state.options.databasePath)); } catch { return []; }
};

/** Remembers the attempt; logs it, and audits it when it failed. */
const recordAttempt = (state: SchedulerState, outcome: BackupOutcome, atMs: number): void => {
  state.lastAttempt = { atMs, status: outcome.status, code: outcome.code ?? null };
  if (outcome.status === 'ok') {
    try { state.options.audit?.('db_backup_succeeded', {}); }
    catch { /* persistence must not affect backup completion */ }
    state.logger.log('[db-backup] backup written', { file: outcome.file, bytes: outcome.bytes });
    return;
  }
  state.logger.error('[db-backup] backup failed', { status: outcome.status, code: outcome.code });
  try { state.options.audit?.('db_backup_failed', { status: outcome.status, code: outcome.code ?? null }); }
  catch { /* audit is best-effort */ }
};

/** Why this check must not run now, or null when it may proceed. */
const skipReason = (state: SchedulerState): string | null => {
  if (state.intervalHours === 0) return 'disabled';
  if (state.running) return 'already_running';
  let maintenance = true;
  try { maintenance = state.options.isMaintenanceActive?.() ?? false; } catch { maintenance = true; }
  return maintenance ? 'maintenance' : null;
};

/** One scheduling decision; resolves to what happened. Never rejects. */
const checkNow = async (state: SchedulerState): Promise<BackupOutcome> => {
  const reason = skipReason(state);
  if (reason) return { status: 'skipped', code: reason };
  const atMs = state.now();
  const newest = listBackups(state).at(-1);
  if (newest && atMs - newest.takenAtMs < state.intervalMs) return { status: 'skipped', code: 'not_due' };
  state.running = true;
  try {
    const { databasePath, runTask, statfs } = state.options;
    const outcome = await runScheduledBackup({ databasePath, nowMs: atMs, runTask, statfs, logger: state.logger });
    if (outcome.status !== 'skipped') recordAttempt(state, outcome, atMs);
    return outcome;
  } finally {
    state.running = false;
  }
};

/** The one word published on the public /health. */
const publicStatus = (state: SchedulerState): DbBackupPublicStatus => {
  if (state.intervalHours === 0) return 'disabled';
  const newest = listBackups(state).at(-1);
  const last = state.lastAttempt;
  if (last && last.status !== 'ok' && (!newest || last.atMs > newest.takenAtMs)) {
    return last.status === 'insufficient_disk' ? 'insufficient_disk' : 'failed';
  }
  if (!newest || state.now() - newest.takenAtMs > STALE_AFTER_INTERVALS * state.intervalMs) return 'stale';
  return 'ok';
};

/** Owner-only detail: no paths, no key bytes. */
const ownerStatus = (state: SchedulerState) => {
  const entries = listBackups(state);
  const newest = entries.at(-1);
  const last = state.lastAttempt;
  const key = describeProviderSecretsKeySource();
  return {
    status: publicStatus(state),
    intervalHours: state.intervalHours,
    count: entries.length,
    totalBytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
    lastSuccessAt: newest ? new Date(newest.takenAtMs).toISOString() : null,
    lastAttemptAt: last ? new Date(last.atMs).toISOString() : null,
    lastErrorCode: last && last.status !== 'ok' ? last.code : null,
    providerSecretsKeySource: key.source,
    providerSecretsKeyFilePresent: key.filePresent,
  };
};

/** Arms the unref'd first check and then the periodic one; no-op when disabled or started. */
const startTimers = (state: SchedulerState): void => {
  if (state.intervalHours === 0) {
    state.logger.warn(`[db-backup] scheduled backup disabled (${DB_BACKUP_INTERVAL_ENV}=0)`);
    return;
  }
  if (state.timers.length) return;
  const tick = () => { void checkNow(state).catch(() => undefined); };
  const first = setTimeout(() => {
    tick();
    const every = setInterval(tick, DB_BACKUP_CHECK_EVERY_MS);
    every.unref();
    state.timers.push(every);
  }, DB_BACKUP_FIRST_CHECK_MS);
  first.unref();
  state.timers.push(first);
  state.logger.log('[db-backup] scheduler started', { intervalHours: state.intervalHours,
    directory: path.basename(scheduledBackupDirectory(state.options.databasePath)) });
};

const stopTimers = (state: SchedulerState): void => {
  for (const timer of state.timers.splice(0)) { clearTimeout(timer); clearInterval(timer); }
};

/** Builds the scheduler; nothing runs until `start()` or `checkNow()`. */
export const createDbBackupScheduler = (options: DbBackupSchedulerOptions) => {
  const logger = options.logger ?? console;
  const intervalHours = parseBackupIntervalHours((options.env ?? process.env)[DB_BACKUP_INTERVAL_ENV], logger);
  const state: SchedulerState = {
    options, logger, now: options.now ?? Date.now, intervalHours, intervalMs: intervalHours * HOUR_MS,
    timers: [], running: false, lastAttempt: null,
  };
  return {
    checkNow: () => checkNow(state),
    publicStatus: () => publicStatus(state),
    ownerStatus: () => ownerStatus(state),
    start: () => startTimers(state),
    stop: () => stopTimers(state),
    intervalHours,
  };
};

export type DbBackupScheduler = ReturnType<typeof createDbBackupScheduler>;

let activeScheduler: DbBackupScheduler | null = null;

/** Creates and starts the process-wide scheduler. Never throws. */
export const startDbBackupScheduler = (options: DbBackupSchedulerOptions): DbBackupScheduler | null => {
  try {
    activeScheduler?.stop();
    activeScheduler = createDbBackupScheduler(options);
    activeScheduler.start();
    return activeScheduler;
  } catch (error) {
    (options.logger ?? console).error('[db-backup] scheduler not started', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
};

/** The running scheduler, or null in a process that does not schedule backups. */
export const getDbBackupScheduler = (): DbBackupScheduler | null => activeScheduler;

/** The public /health field: one status word, nothing else. */
export const dbBackupHealth = (scheduler: DbBackupScheduler | null = activeScheduler):
  { status: DbBackupPublicStatus } | null => {
  if (!scheduler) return null;
  try { return { status: scheduler.publicStatus() }; } catch { return { status: 'failed' }; }
};
