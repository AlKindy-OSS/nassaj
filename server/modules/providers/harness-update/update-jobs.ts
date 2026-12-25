/**
 * In-memory harness job store shared by the update, restore-compatible,
 * rollback and recovery flows (T-1749 item 10, T-1871 stage 3). Jobs are the
 * poll surface of `GET /update-jobs/:jobId`; the durable record of a snapshot
 * job is its manifest, never this map.
 *
 * Log lines are sanitized (tokens, query secrets and absolute paths redacted)
 * and capped, so no path or member id reaches the client.
 */

import type {
  HarnessStoreHolder,
  HarnessUpdateJob,
  HarnessUpdateJobPhase,
  HarnessUpdateJobStatus,
} from '../../../../shared/harness-update.contract.js';

/** Max stored log lines (append-only, oldest dropped). */
const MAX_LOG_LINES = 500;
/** Max characters kept per log line. */
const MAX_LOG_LINE_LEN = 2_000;
/** Finished jobs expire, and the map is capped. */
const JOB_RETENTION_MS = 60 * 60 * 1000;
const MAX_JOBS = 50;

export type UpdateTrigger = 'manual' | 'scheduler' | 'recovery';

/** Audit sink of every harness job (action names are AuditAction values). */
export type HarnessAuditFn = (
  action: HarnessAuditAction,
  metadata: Record<string, unknown>,
  userId: number | null,
) => void;

export type HarnessAuditAction =
  | 'harness_update_started'
  | 'harness_update_succeeded'
  | 'harness_update_failed'
  | 'harness_update_noop'
  // B-1474: a manual run refused by the live-session gate. Metadata: provider,
  // kind, leg, cause (short codes only).
  | 'harness_update_skipped'
  | 'harness_update_rolled_back'
  | 'harness_update_rollback_failed'
  | 'harness_snapshot_pruned'
  | 'harness_snapshot_aside_pruned'
  | 'harness_store_set_aside'
  | 'harness_recovery_acknowledged'
  | 'harness_reconcile_resolved'
  // T-2062 owner CLI install. Metadata: provider, sha256, exitCode, cause.
  | 'harness_install_started'
  | 'harness_install_succeeded'
  | 'harness_install_failed';

/** Output of one bounded child run. */
export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** False only when a timed-out POSIX process group could not be proven dead. */
  quiesced?: boolean;
  /** Why the system did not start the program (`EACCES`, `ENOENT` …); absent once it started. */
  spawnError?: string;
}

export interface InternalJob extends HarnessUpdateJob {
  userId: number | null;
  trigger: UpdateTrigger;
  finished: boolean;
  /** Epoch ms the job reached a terminal state (null while running). */
  finishedAt: number | null;
  /** Keep the lease held after an unverifiable rollback. */
  retainLease: boolean;
  /** Promise that settles after the job releases its lease or records a recovery hold. */
  done: Promise<void>;
  /** T-2062: 'install' jobs are fresh CLI installs; absent = update. */
  kind?: 'update' | 'install';
}

const jobs = new Map<string, InternalJob>();

/** Test hook: clear the job store. */
export function _resetHarnessJobs(): void {
  jobs.clear();
}

/** Wait for the existing manual pipeline, including lease settlement, without polling. */
export async function waitForHarnessUpdateJob(jobId: string): Promise<HarnessUpdateJob | null> {
  const job = jobs.get(jobId);
  if (!job) return null;
  await job.done;
  return toPublic(job);
}

/** Test hook: resolves when the given job's async run has settled. */
export function _awaitHarnessJob(jobId: string): Promise<void> {
  return jobs.get(jobId)?.done ?? Promise.resolve();
}

/** Public (wire) view of a job. */
export function toPublic(job: InternalJob): HarnessUpdateJob {
  return {
    jobId: job.jobId,
    provider: job.provider,
    status: job.status,
    phase: job.phase,
    percent: job.percent,
    log: [...job.log],
    fromVersion: job.fromVersion,
    toVersion: job.toVersion,
    error: job.error ? structuredClone(job.error) : null,
    ...(job.kind ? { kind: job.kind } : {}),
  };
}

/** Returns the public view of a job, or null when unknown. */
export function getHarnessUpdateJob(jobId: string): HarnessUpdateJob | null {
  const job = jobs.get(jobId);
  return job ? toPublic(job) : null;
}

let postUpdate: ((provider: string) => Promise<void>) | undefined;

/** Register the diagnostic once at boot, outside isolated update workers. */
export function onSuccessfulUpdate(check: (provider: string) => Promise<void>): void {
  postUpdate = check;
}

/** Applies `patch` to a job. */
export function setJob(job: InternalJob, patch: Partial<InternalJob>): void {
  const check = postUpdate;
  const completed = patch.status === 'succeeded' && job.status !== 'succeeded' && job.kind !== 'install';
  Object.assign(job, patch);
  if (completed && check) {
    void job.done.then(() => check(job.provider)).catch(() => console.warn('[maintenance] interface check unavailable'));
  }
}

/** Appends one sanitized, length-capped log line. */
export function appendLog(job: InternalJob, line: string): void {
  const trimmed = String(line)
    .replace(/\b(?:Bearer\s+)?[A-Za-z0-9_-]{24,}\b/giu, '[redacted]')
    .replace(/([?&](?:token|key|secret)=)[^&\s]+/giu, '$1[redacted]')
    .replace(/(^|\s)(?:\/[\w.@~+-]+)+(?:\/[\w.@~+:-]+)*/gu, '$1[path]')
    .replace(/(^|\s)[A-Za-z]:[\\/][^\s]*/gu, '$1[path]')
    .slice(0, MAX_LOG_LINE_LEN);
  job.log.push(trimmed);
  if (job.log.length > MAX_LOG_LINES) job.log.splice(0, job.log.length - MAX_LOG_LINES);
}

/**
 * Appends the full sha256 of a downloaded installer (owner decision ADR-215
 * Q1). appendLog would redact 64 hex chars as a token, so a strictly
 * validated digest is pushed verbatim behind a fixed label; anything else is
 * logged as invalid.
 */
export function appendDigestLog(job: InternalJob, label: string, sha256: string): void {
  if (!/^[0-9a-f]{64}$/u.test(sha256)) {
    appendLog(job, `${label} sha256 [invalid]`);
    return;
  }
  appendLog(job, label);
  job.log[job.log.length - 1] = `${job.log[job.log.length - 1]} sha256 ${sha256}`;
}

/** Appends every non-empty stdout/stderr line of a child run. */
export function appendOutput(job: InternalJob, result: RunResult): void {
  for (const stream of [result.stdout, result.stderr]) {
    for (const raw of stream.split('\n')) {
      const line = raw.trimEnd();
      if (line !== '') appendLog(job, line);
    }
  }
}

/** Builds a job record (not yet stored). */
export function makeJob(
  jobId: string,
  provider: string,
  userId: number | null,
  trigger: UpdateTrigger,
  status: HarnessUpdateJobStatus,
  phase: HarnessUpdateJobPhase,
  percent: number,
): InternalJob {
  return {
    jobId, provider, status, phase, percent,
    log: [], fromVersion: null, toVersion: null, error: null,
    userId, trigger, finished: false, finishedAt: null, retainLease: false,
    done: Promise.resolve(),
  };
}

/** Stores a running job. */
export function storeJob(job: InternalJob, nowMs: number): void {
  jobs.set(job.jobId, job);
  pruneJobs(nowMs);
}

/** Stores an already-terminal job (pin refusal / live-session skip). */
export function finishNow(job: InternalJob, now: () => number): void {
  job.finished = true;
  job.finishedAt = now();
  job.done = Promise.resolve();
  storeJob(job, now());
}

/**
 * Bounds the job store: finished jobs older than JOB_RETENTION_MS are dropped,
 * then the map is capped at MAX_JOBS by dropping the OLDEST finished entries
 * (a running job is never evicted, so an active poll can always find it).
 */
function pruneJobs(nowMs: number): void {
  for (const [id, job] of jobs) {
    if (job.finished && job.finishedAt !== null && nowMs - job.finishedAt > JOB_RETENTION_MS) {
      jobs.delete(id);
    }
  }
  if (jobs.size <= MAX_JOBS) return;
  for (const [id, job] of jobs) {
    if (jobs.size <= MAX_JOBS) break;
    if (job.finished) jobs.delete(id);
  }
}

/** Arabic renderings of the machine failure codes (UI is ar-first). */
const FAILURE_MESSAGES_AR: Readonly<Record<string, string>> = Object.freeze({
  update_failed: 'فشل تنفيذ أمر التحديث.',
  update_timeout: 'تجاوز التحديث المهلة المحدّدة فأُوقف.',
  verify_failed: 'تعذّر التحقّق بعد التحديث: لا إصدار مقروء.',
  no_update_argv: 'لا أمر تحديث معرَّفاً لهذه الواجهة.',
  update_exception: 'خطأ غير متوقّع أثناء التحديث.',
  installation_unrecognized: 'تعذّر التحقق من طريقة تثبيت أداة التشغيل.',
  dirty_installation: 'يحوي تثبيت Git تعديلات محلية، لذلك رُفض التحديث.',
  update_unverified: 'انتهى أمر التحديث دون إثبات انتقال إلى إصدار أحدث.',
  recovery_intent_failed: 'تعذّر تثبيت حاجز الاسترجاع قبل بدء التحديث.',
  recovery_failed: 'تعذّر استرجاع هوية أداة التشغيل السابقة؛ أُوقفت التشغيلات حتى الإصلاح.',
  rollback_failed: 'تعذّر التحقق من الاسترجاع؛ أُوقفت تشغيلات هذه الأداة وحدها حتى يعالجها المالك.',
  rolled_back: 'فشل التحديث وأُعيدت النسخة السابقة وتُحقِّق منها.',
  PREFLIGHT_CHANGED: 'تغيّر التثبيت بين الفحص والتحديث، فأُلغي التحديث دون تغيير.',
  SNAPSHOT_TAMPERED: 'النسخة الاحتياطية لا تطابق بصمتها، فلم يُمسّ التثبيت.',
  STORE_IN_USE: 'مخزن بيانات مفتوح لدى عملية أخرى، فأُلغي التحديث.',
  CROSSING_DATA_RESTORE_OFFERED: 'فشل الانتقال وعاد OpenCode 1، لكن بيانات عضو حُوّلت. لإعادة نسختها السابقة افتح «خيارات الاسترجاع».',
  SNAPSHOT_LAYOUT_MISMATCH: 'بنية التثبيت لا تطابق المتوقَّع، فرُفض التحديث.',
  install_failed: 'فشل تثبيت أداة التشغيل.',
  install_timeout: 'تجاوز التثبيت المهلة المحدّدة فأُوقف.',
  HARNESS_ALREADY_INSTALLED: 'ثُبّتت الأداة بطريقة أخرى أثناء التنزيل، فلم نغيّرها.',
  script_rejected: 'رُفض ملف التثبيت المنزَّل فلم يُشغَّل.',
  insufficient_space: 'المساحة الحرّة في مجلد المستخدم لا تكفي للتثبيت.',
  verifier_unavailable: 'أداة التحقق من التوقيع (gpgv) غير مثبّتة على الخادم، فلم يُثبَّت شيء.',
  node_unsupported: 'إصدار Node على الخادم أقدم من الحدّ الأدنى لهذه الأداة (24.9)، فلم يُثبَّت شيء.',
  pin_invalid: 'ملفات الإصدار المراجَع ناقصة أو غير متّسقة، فلم يُثبَّت شيء.',
  no_previous_version: 'لا توجد نسخة سابقة محفوظة للرجوع إليها.',
});

/**
 * Marks `job` failed with `code` and writes the failure audit row.
 * `storeHolders` (STORE_IN_USE) reaches the wire only; it is not audited.
 */
export function failJob(
  job: InternalJob,
  code: string,
  message: string,
  audit: HarnessAuditFn,
  exitCode: number | null = null,
  storeHolders: HarnessStoreHolder[] = [],
): void {
  setJob(job, {
    status: 'failed',
    phase: 'done',
    percent: 100,
    error: { code, message, messageAr: FAILURE_MESSAGES_AR[code] ?? 'فشل تحديث الواجهة.', ...(storeHolders.length > 0 ? { storeHolders } : {}) },
    finished: true,
    finishedAt: Date.now(),
  });
  if (job.kind === 'install') {
    audit('harness_install_failed', { provider: job.provider, exitCode, cause: code }, job.userId);
    return;
  }
  audit('harness_update_failed', {
    provider: job.provider,
    fromVersion: job.fromVersion,
    toVersion: job.toVersion,
    exitCode,
    trigger: job.trigger,
    code,
  }, job.userId);
}

/** Marks `job` terminal with a non-failure status (noop, rolled_back, …). */
export function finishJob(
  job: InternalJob,
  status: HarnessUpdateJobStatus,
  error: { code: string; message: string } | null = null,
): void {
  setJob(job, {
    status,
    phase: 'done',
    percent: 100,
    error: error ? { ...error, messageAr: FAILURE_MESSAGES_AR[error.code] ?? 'فشل تحديث الواجهة.' } : null,
    finished: true,
    finishedAt: Date.now(),
  });
}
