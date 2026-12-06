/**
 * known-value.service (T-1801 M2, ADR-236 §2): keeps the host set of known
 * secret fingerprints current, in memory for the in-server engine and in
 * `host.fp` for out-of-process hooks.
 *
 * Refresh happens on start, on an `fs.watch` of every credential directory
 * (Claude rotates its access token about every 8 h; the parent dir is watched so
 * an atomic rename stays visible), on `notifySecretsChanged()` and the
 * process-wide secret-change signal, and on a 60 s sweep that also attaches
 * directories created later and drops watchers of removed ones.
 *
 * Cost (M2-1): a refresh whose value-set digest (keyed HMAC over the sorted
 * values and the switch) is unchanged recomputes nothing and leaves `host.fp`
 * alone, except that the file is rewritten from the cached fingerprints once
 * REWRITE_AFTER_MS has passed, so `generatedAt` never reaches the 10 min stale
 * mark. The in-server substring index is built lazily on first use, once per set.
 *
 * Provisioning marker (R1): written after the first successful write; the node is
 * also recorded in the database, and a missing marker on a recorded node is
 * rewritten and audited. A failed refresh keeps the last good set (stale, never
 * empty). Nothing here logs a value: log lines carry event, code and reason only.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { onSecretsChanged } from '../isolation/secret-change-signal.js';

import {
  HOST_FP_FILE,
  HOST_KEY_DAMAGED,
  STALE_AFTER_MS,
  buildHostSetDocument,
  createFingerprintMatcher,
  ensureHostKey,
  fingerprintValues,
  hasProvisionedMarker,
  readHostSet,
  replaceHostKey,
  writeHostSet,
  writeProvisionedMarker,
} from './host-fingerprint-set.js';
import { CLAUDE_HOOK_LIB_DIGEST, CLAUDE_REDACTION_VERIFIED_VERSIONS } from './claude-hook-lib-digest.js';
import { createSubstringMatcher } from './known-value-substring-matcher.js';
import type { WatchTarget } from './known-value-sources.js';

/** An unchanged set is rewritten after this long, well before hooks see it as stale. */
export const REWRITE_AFTER_MS = STALE_AFTER_MS / 2;

export type KnownValueAuditAction =
  | 'model_redaction_provisioned'
  | 'model_redaction_marker_restored'
  | 'model_redaction_key_replaced';

type LogFn = (line: string) => void;
type Emit = (level: 'info' | 'warn', record: Record<string, unknown>) => void;

export type KnownValueServiceOptions = {
  /** `~/.config/nassaj/redaction` in production. */
  dir: string;
  collectValues: () => readonly string[];
  watchTargets: () => WatchTarget[];
  /** The owner switch as stored in the database, MAC-checked with the host key. */
  readSwitch: (key: Buffer) => { enabled: boolean; macOk: boolean };
  provisioning: { isRecorded: () => boolean; record: (atMs: number) => void };
  audit: (action: KnownValueAuditAction, metadata: Record<string, unknown>) => void;
  now?: () => number;
  /** Sweep period; 0 disables the timer. */
  sweepMs?: number;
  debounceMs?: number;
  maxWatchers?: number;
  logger?: { info: LogFn; warn: LogFn };
  /** The Claude hook library digest pinned in host.fp (ADR-236 §3c); defaults to the generated pin. */
  hookLibDigest?: string;
  /** Runs after every sweep (T-2147: re-verify the deployed hook bundle); a throw is logged, never raised. */
  onSweep?: () => void;
};

export type KnownValueStatus = {
  provisioned: boolean;
  stale: boolean;
  /** The written set read back with a valid MAC, and the stored switch MAC verified. */
  macOk: boolean;
  enabled: boolean;
  /** When `host.fp` was last written. */
  updatedAt: string | null;
  count: number;
  /** Bumped only when the value set or the switch actually changes. */
  generation: number;
  substringIndexBuilt: boolean;
  /** Patterns left to fingerprints because one anchor had too many lengths; null until built. */
  substringDropped: number | null;
  lastError: string | null;
};

export type KnownMatcher = { has: (token: string) => boolean };
export type KnownSubstringMatcher = { size: number; dropped: number; findAll: (text: string) => Array<{ start: number; end: number }> };

export type KnownValueService = {
  start: () => Promise<void>;
  stop: () => Promise<void>;
  refresh: (reason: string) => KnownValueStatus;
  /** Re-arms watchers (dropping removed dirs) and refreshes; what the timer runs. */
  sweep: () => KnownValueStatus;
  notifySecretsChanged: () => void;
  getKnownMatcher: () => KnownMatcher;
  /** In-server only: raw multi-pattern search (review gap I6); run in addition to redactForModel. */
  getKnownSubstringMatcher: () => KnownSubstringMatcher;
  getStatus: () => KnownValueStatus;
  watcherCount: () => number;
};

type Snapshot = {
  digest: string | null;
  fingerprints: string[];
  values: readonly string[];
  matcher: KnownMatcher;
  substrings: KnownSubstringMatcher | null;
  writtenAtMs: number | null;
  fileStamp: string | null;
  count: number;
  enabled: boolean;
  macOk: boolean;
  generation: number;
};

const LOG_TAG = '[model-redaction]';
const EMPTY_SNAPSHOT: Readonly<Snapshot> = Object.freeze({
  digest: null, fingerprints: [], values: [], matcher: Object.freeze({ has: () => false }), substrings: null,
  writtenAtMs: null, fileStamp: null, count: 0, enabled: true, macOk: false, generation: 0,
});

class RefreshError extends Error {
  constructor(readonly code: string, options?: { cause?: unknown }) {
    super(code, options);
  }
}

/** Creates the service; nothing is read, written or watched until start() or refresh(). */
export function createKnownValueService(options: KnownValueServiceOptions): KnownValueService {
  const now = options.now ?? Date.now;
  const emit = createEmitter(options.logger ?? { info: console.info, warn: console.warn });
  const state = { snapshot: { ...EMPTY_SNAPSHOT } as Snapshot, lastError: null as string | null };
  const watch = createDirWatchers(options, () => scheduleRefresh('watch'), emit);
  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let pending: NodeJS.Timeout | undefined;
  let unsubscribe: (() => void) | null = null;

  function refresh(reason: string): KnownValueStatus {
    try {
      state.snapshot = refreshOnce(options, state.snapshot, now(), reason, emit);
      state.lastError = null;
    } catch (error) {
      state.lastError = error instanceof RefreshError ? error.code : 'refresh_failed';
      emit('warn', { event: 'model_redaction_refresh_failed', code: state.lastError, reason });
    }
    return getStatus();
  }

  function scheduleRefresh(reason: string): void {
    if (!running) return;
    clearTimeout(pending);
    pending = setTimeout(() => refresh(reason), options.debounceMs ?? 500);
    pending.unref?.();
  }

  function sweep(): KnownValueStatus {
    watch.attachAll();
    const status = refresh('sweep');
    try {
      options.onSweep?.();
    } catch {
      emit('warn', { event: 'model_redaction_sweep_hook_failed' });
    }
    return status;
  }

  function getStatus(): KnownValueStatus {
    const { writtenAtMs, count, enabled, macOk, generation, substrings } = state.snapshot;
    return {
      // D8: a set this process wrote and verified implies provisioning even without the marker.
      provisioned: hasProvisionedMarker(options.dir) || writtenAtMs !== null,
      stale: writtenAtMs === null || now() - writtenAtMs > STALE_AFTER_MS,
      macOk, enabled, count, generation, substringIndexBuilt: substrings !== null,
      substringDropped: substrings === null ? null : substrings.dropped,
      lastError: state.lastError,
      updatedAt: writtenAtMs === null ? null : new Date(writtenAtMs).toISOString(),
    };
  }

  /** Builds the substring index of the current snapshot on first use (M2-1). */
  function currentSubstrings(): KnownSubstringMatcher {
    const snapshot = state.snapshot;
    if (snapshot.substrings === null) {
      snapshot.substrings = createSubstringMatcher(snapshot.values);
      if (snapshot.substrings.dropped > 0) {
        emit('warn', { event: 'model_redaction_substring_dropped', dropped: snapshot.substrings.dropped });
      }
    }
    return snapshot.substrings;
  }

  const matcher: KnownMatcher = Object.freeze({ has: (token: string) => state.snapshot.matcher.has(token) === true });
  const substrings: KnownSubstringMatcher = Object.freeze({
    get size() { return currentSubstrings().size; },
    get dropped() { return currentSubstrings().dropped; },
    findAll: (text: string) => currentSubstrings().findAll(text),
  });

  return {
    async start() {
      if (running) return;
      running = true;
      unsubscribe = onSecretsChanged(() => scheduleRefresh('secrets_changed'));
      sweep();
      const sweepMs = options.sweepMs ?? 60_000;
      if (sweepMs > 0) {
        timer = setInterval(sweep, sweepMs);
        timer.unref?.();
      }
    },
    async stop() {
      running = false;
      unsubscribe?.();
      unsubscribe = null;
      clearInterval(timer);
      clearTimeout(pending);
      watch.closeAll();
    },
    refresh,
    sweep,
    notifySecretsChanged: () => scheduleRefresh('secrets_changed'),
    getKnownMatcher: () => matcher,
    getKnownSubstringMatcher: () => substrings,
    getStatus,
    watcherCount: watch.count,
  };
}

function createEmitter(logger: { info: LogFn; warn: LogFn }): Emit {
  return (level, record) => {
    try {
      logger[level](`${LOG_TAG} ${JSON.stringify(record)}`);
    } catch {
      // A broken logger must not break redaction.
    }
  };
}

/** The host key; a damaged key file is replaced (audited) so hooks do not withhold forever. */
function loadHostKey(options: KnownValueServiceOptions, reason: string): Buffer {
  try {
    return ensureHostKey(options.dir);
  } catch (error) {
    if ((error as { code?: string })?.code !== HOST_KEY_DAMAGED) throw new RefreshError('key_unavailable', { cause: error });
  }
  const key = replaceHostKey(options.dir);
  options.audit('model_redaction_key_replaced', { reason });
  return key;
}

function readSwitchSafe(options: KnownValueServiceOptions, key: Buffer): { enabled: boolean; macOk: boolean } {
  try {
    const sw = options.readSwitch(key);
    return { enabled: sw.enabled !== false || sw.macOk !== true, macOk: sw.macOk === true };
  } catch {
    return { enabled: true, macOk: false };
  }
}

/** Keyed digest of the sorted unique values and the switch; never a plain hash of a secret. */
function setDigest(key: Buffer, values: readonly string[], enabled: boolean): string {
  const hmac = crypto.createHmac('sha256', key).update(`enabled:${enabled}\u0000`);
  for (const value of [...new Set(values)].sort()) hmac.update(value).update('\u0000');
  return hmac.digest('hex');
}

/** mtime, size and inode of host.fp, to notice an outside rewrite or removal. */
function fileStamp(dir: string): string | null {
  try {
    const stat = fs.statSync(path.join(dir, HOST_FP_FILE));
    return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  } catch {
    return null;
  }
}

/** Writes the marker after a successful set write and keeps the DB record in step (R1). */
function ensureProvisioned(options: KnownValueServiceOptions, atMs: number, reason: string): void {
  const recorded = options.provisioning.isRecorded();
  if (hasProvisionedMarker(options.dir)) {
    if (!recorded) options.provisioning.record(atMs);
    return;
  }
  writeProvisionedMarker(options.dir, atMs);
  if (recorded) {
    options.audit('model_redaction_marker_restored', { reason });
    return;
  }
  options.provisioning.record(atMs);
  options.audit('model_redaction_provisioned', { reason });
}

function collect(options: KnownValueServiceOptions): readonly string[] {
  try {
    return options.collectValues().filter((value) => typeof value === 'string' && value !== '');
  } catch (error) {
    throw new RefreshError('collect_failed', { cause: error });
  }
}

/** True when the last write is recent and host.fp is still exactly what we wrote. */
function writeStillFresh(previous: Snapshot, dir: string, atMs: number): boolean {
  return previous.writtenAtMs !== null && atMs - previous.writtenAtMs < REWRITE_AFTER_MS
    && previous.fileStamp !== null && fileStamp(dir) === previous.fileStamp;
}

/** One refresh. Throws RefreshError; the caller keeps the previous snapshot. */
function refreshOnce(options: KnownValueServiceOptions, previous: Snapshot, atMs: number, reason: string,
  emit: Emit): Snapshot {
  const key = loadHostKey(options, reason);
  const values = collect(options);
  const sw = readSwitchSafe(options, key);
  const digest = setDigest(key, values, sw.enabled);
  const unchanged = digest === previous.digest;
  if (unchanged && writeStillFresh(previous, options.dir, atMs)) {
    ensureProvisioned(options, atMs, reason);
    return { ...previous, macOk: previous.macOk && sw.macOk };
  }
  const fingerprints = unchanged ? previous.fingerprints : fingerprintValues(key, values);
  try {
    writeHostSet(options.dir, buildHostSetDocument({ key, fingerprints, enabled: sw.enabled, now: atMs,
      hookLibDigest: options.hookLibDigest ?? CLAUDE_HOOK_LIB_DIGEST, claudeVerifiedVersions: [...CLAUDE_REDACTION_VERIFIED_VERSIONS] }));
    ensureProvisioned(options, atMs, reason);
  } catch (error) {
    throw new RefreshError('write_failed', { cause: error });
  }
  const verified = readHostSet(options.dir, { now: atMs }).state === 'ok';
  if (!verified) emit('warn', { event: 'model_redaction_readback_failed', reason });
  const base = unchanged ? previous : {
    digest, fingerprints, values, substrings: null, generation: previous.generation + 1,
    matcher: createFingerprintMatcher(key, fingerprints), count: fingerprints.length,
  };
  return {
    ...base, writtenAtMs: atMs, fileStamp: fileStamp(options.dir), enabled: sw.enabled,
    macOk: verified && sw.macOk,
  } as Snapshot;
}

type DirWatchers = { attachAll: () => void; closeAll: () => void; count: () => number };

/**
 * Parent-directory watchers for every credential target; capped. Each attachAll
 * drops watchers whose dir is gone or no longer a target (removed member, M2-5)
 * and arms the ones that appeared, so a recreated dir is watched again.
 */
function createDirWatchers(options: KnownValueServiceOptions, onChange: () => void, emit: Emit): DirWatchers {
  const watchers = new Map<string, fs.FSWatcher>();
  const max = options.maxWatchers ?? 1024;
  let capLogged = false;

  function drop(dir: string): void {
    watchers.get(dir)?.close();
    watchers.delete(dir);
  }

  function attach(target: WatchTarget): void {
    if (watchers.has(target.dir)) return;
    if (watchers.size >= max) {
      if (!capLogged) emit('warn', { event: 'model_redaction_watch_capped', max });
      capLogged = true;
      return;
    }
    try {
      const watcher = fs.watch(target.dir, { persistent: false }, (_event, filename) => {
        if (!filename || target.files.includes(filename.toString())) onChange();
      });
      watcher.on('error', () => {
        drop(target.dir);
        onChange();
      });
      watchers.set(target.dir, watcher);
    } catch {
      // Unwatchable now (permissions, a race with removal); the sweep retries.
    }
  }

  function currentTargets(): WatchTarget[] {
    try {
      return options.watchTargets().filter((target) => fs.existsSync(target.dir));
    } catch {
      return [];
    }
  }

  return {
    attachAll() {
      const targets = currentTargets();
      const wanted = new Set(targets.map((target) => target.dir));
      for (const dir of [...watchers.keys()]) if (!wanted.has(dir)) drop(dir);
      for (const target of targets) attach(target);
    },
    closeAll() {
      for (const dir of [...watchers.keys()]) drop(dir);
    },
    count: () => watchers.size,
  };
}
