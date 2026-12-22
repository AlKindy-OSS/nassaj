/** Process-local orchestration of owner-requested updates. No durable queue or automatic replay. */
import { randomUUID } from 'node:crypto';

import { AppError } from '@/shared/utils.js';

import {
  BATCH_HARNESS_IDS, batchSkipReason, type HarnessBatchRow, type HarnessUpdateBatch,
} from '../../../../shared/harness-update-batch.js';
import type { HarnessUpdateJob, HarnessVersionStatus } from '../../../../shared/harness-update.contract.js';

import { getHarnessDescriptor } from './descriptors.js';
import { uncheckedDetailsOf } from './snapshot/open-handles.js';

export type BatchDeps = {
  owner: (userId: number) => boolean;
  inspect: (id: string) => Promise<HarnessVersionStatus | null>;
  launch: (id: string, userId: number) => Promise<HarnessUpdateJob>;
  settle: (jobId: string) => Promise<HarnessUpdateJob | null>;
  readJob: (jobId: string) => HarnessUpdateJob | null;
  installed: (id: string) => Promise<string | null>;
  /** Validated worker count, an integer >= 1 (1 = one after another); extra workers exit at once. */
  parallel: () => number;
};

/** One row's place in the admission line: wait for the previous row, then let the next one go. */
type Turn = { wait: Promise<void>; done: () => void };

/** Hands out turns in pull order so launches never overlap and follow the fixed list order. */
function admissionLine() {
  let last = Promise.resolve();
  return (): Turn => {
    const wait = last;
    let release!: () => void;
    // A row that leaves early (skipped, failed) still lets the next row go only after its own turn.
    last = new Promise<void>(resolve => { release = () => resolve(wait); });
    return { wait, done: () => release() };
  };
}

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;
const validId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const conflict = (code = 'HARNESS_UPDATE_IN_PROGRESS') =>
  new AppError('Harness update conflict.', { code, statusCode: 409 });

function parseRequest(body: unknown) {
  const { requestId, retryOf } = (body ?? {}) as Record<string, unknown>;
  if (!validId(requestId) || (retryOf !== undefined && !validId(retryOf))
    || Object.keys(body as object).some(key => key !== 'requestId' && key !== 'retryOf')) {
    throw new AppError('Invalid update request.', { code: 'INVALID_BATCH_REQUEST', statusCode: 400 });
  }
  return { requestId, retryOf };
}

function queued(provider: string): HarnessBatchRow {
  return {
    provider, status: 'queued', reason: null, retryable: false, jobId: null,
    phase: null, percent: null, fromVersion: null, toVersion: null, targetVersion: null,
  };
}

function finish(row: HarnessBatchRow, status: HarnessBatchRow['status'], reason: string | null, retryable = false) {
  Object.assign(row, { status, reason, retryable, phase: null, percent: null });
}

/** Keep the batch diagnostic actionable without copying process metadata into the row. */
function failureReason(code: string | undefined, details: unknown) {
  if (code !== 'STORE_ACCESS_UNPROVABLE') return 'failed';
  const count = (details as { uncheckedProcessCount?: unknown } | null)?.uncheckedProcessCount;
  const unchecked = (Number.isSafeInteger(count) && Number(count) > 0) || uncheckedDetailsOf(details);
  return unchecked ? 'store_processes_unchecked' : 'store_access_unprovable';
}

function refused(row: HarnessBatchRow, error: unknown) {
  const code = error instanceof AppError ? error.code : '';
  if (code === 'CONFIRMATION_REQUIRED') return finish(row, 'confirmation_required', 'confirmation_required');
  if (code === 'HARNESS_UPDATE_IN_PROGRESS' || code === 'STORE_IN_USE') return finish(row, 'skipped', 'busy');
  if (code === 'HARNESS_NOT_INSTALLED') return finish(row, 'skipped', 'missing');
  if (code === 'HARNESS_RECOVERY_FAILED') return finish(row, 'skipped', 'recovery_failed');
  if (code === 'OPENCODE_GEN2_UPDATE_PINNED') return finish(row, 'skipped', 'pinned');
  return finish(row, 'failed', failureReason(code, error instanceof AppError ? error.details : null), true);
}

async function verify(row: HarnessBatchRow, job: HarnessUpdateJob | null, deps: BatchDeps) {
  if (!job || job.provider !== row.provider) return finish(row, 'failed', 'verification_failed');
  if (job.status === 'skipped_live_session') return finish(row, 'skipped', 'busy');
  if (job.status === 'refused_pinned') return finish(row, 'skipped', 'pinned');
  if (job.status === 'rollback_failed' || job.error?.code === 'recovery_failed') {
    return finish(row, 'failed', 'rollback_failed');
  }
  if (job.status === 'rolled_back') return finish(row, 'failed', 'rolled_back', true);
  if (job.error?.code === 'update_held') return finish(row, 'failed', 'held');
  if (job.status !== 'succeeded' && job.status !== 'noop') {
    return finish(row, 'failed', failureReason(job.error?.code, job.error), true);
  }
  const observed = await deps.installed(row.provider).catch(() => null);
  row.toVersion = observed;
  const expected = job.status === 'noop' ? row.fromVersion : job.toVersion;
  if (!observed || observed !== expected || (job.status === 'succeeded' && observed === row.fromVersion)) {
    return finish(row, 'failed', 'verification_failed');
  }
  // B-2076: landing below the advertised version is reported, never a plain success.
  const shortOfTarget = row.targetVersion !== null && observed !== row.targetVersion;
  return finish(row, job.status === 'noop' ? 'unchanged' : 'updated', shortOfTarget ? 'target_not_reached' : null);
}

/** Only the owning user can read or retry a batch. Individual updates still use their own leases. */
export class HarnessBatches {
  private active = false;
  private individuals = 0;
  private readonly recent = new Map<string, { userId: number; retryOf?: string; batch: HarnessUpdateBatch }>();

  constructor(private readonly deps: BatchDeps) {}

  private snapshot(batch: HarnessUpdateBatch): HarnessUpdateBatch {
    const copy = structuredClone(batch);
    for (const row of copy.rows) {
      if (row.status !== 'running' || !row.jobId) continue;
      const job = this.deps.readJob(row.jobId);
      if (job) Object.assign(row, { phase: job.phase, percent: job.percent });
    }
    return copy;
  }

  /** Latest results survive a browser refresh. A server restart returns null. */
  current(userId: number): HarnessUpdateBatch | null {
    const record = Array.from(this.recent.values()).reverse().find(entry => entry.userId === userId);
    return record ? this.snapshot(record.batch) : null;
  }

  /** Reserve synchronously through both preflight and background mutation. */
  async individual<T extends object>(start: () => T | Promise<T>): Promise<T> {
    if (this.active) throw conflict();
    this.individuals++;
    const release = () => { this.individuals--; };
    try {
      const job = await start();
      if ('jobId' in job && typeof job.jobId === 'string') {
        void this.deps.settle(job.jobId).then(release, release);
      } else release();
      return job;
    } catch (error) {
      release();
      throw error;
    }
  }

  private targets(userId: number, retryOf?: string) {
    if (!retryOf) return BATCH_HARNESS_IDS;
    const prior = this.current(userId);
    if (!prior || prior.batchId !== retryOf || prior.status !== 'finished') throw conflict('BATCH_RETRY_UNAVAILABLE');
    const ids = BATCH_HARNESS_IDS.filter(id => prior.rows.some(
      row => row.provider === id && row.status === 'failed' && row.retryable,
    ));
    if (!ids.length) throw conflict('BATCH_RETRY_UNAVAILABLE');
    return ids;
  }

  /** The owner supplies a deduplication key, never an executable, a target list or acknowledgements. */
  start(userId: number, body: unknown): HarnessUpdateBatch {
    if (!this.deps.owner(userId)) throw new AppError('Forbidden', { code: 'FORBIDDEN', statusCode: 403 });
    const { requestId, retryOf } = parseRequest(body);
    const key = userId + '/' + requestId;
    const prior = this.recent.get(key);
    if (prior && prior.retryOf !== retryOf) throw conflict('BATCH_RETRY_UNAVAILABLE');
    if (prior) return this.snapshot(prior.batch);
    if (this.active || this.individuals) throw conflict();
    const batch: HarnessUpdateBatch = {
      batchId: randomUUID(), requestId, status: 'running', rows: this.targets(userId, retryOf).map(queued),
    };
    this.active = true;
    this.recent.set(key, { batch, userId, retryOf });
    if (this.recent.size > 64) this.recent.delete(this.recent.keys().next().value!);
    void this.run(batch, userId);
    return this.snapshot(batch);
  }

  /** Rows run in a worker pool; only admission (launch) is serial, in BATCH_HARNESS_IDS order. */
  private async run(batch: HarnessUpdateBatch, userId: number) {
    try {
      const nextTurn = admissionLine();
      let next = 0;
      const worker = async () => {
        while (next < batch.rows.length) {
          const row = batch.rows[next++];
          const turn = nextTurn();
          try { await this.runOne(row, userId, turn); } catch (error) { refused(row, error); } finally { turn.done(); }
        }
      };
      await Promise.all(Array.from({ length: Math.min(this.deps.parallel(), batch.rows.length) }, worker));
    } finally {
      batch.status = 'finished';
      this.active = false;
    }
  }

  private async runOne(row: HarnessBatchRow, userId: number, turn: Turn) {
    if (!this.deps.owner(userId)) return finish(row, 'skipped', 'owner_lost');
    row.status = 'checking';
    const status = await this.deps.inspect(row.provider);
    if (!status || status.provider !== row.provider) return finish(row, 'skipped', 'probe_failed');
    row.fromVersion = status.installedVersion;
    // A latest that is only a reference (dsh's reviewed lock pin) is no install target.
    const targetsLatest = getHarnessDescriptor(row.provider)?.batchTargetsLatest ?? true;
    row.targetVersion = targetsLatest ? status.latestVersion : null;
    const reason = batchSkipReason(status);
    if (reason) return finish(row, reason === 'up_to_date' ? 'unchanged' : 'skipped', reason);
    await turn.wait;
    if (!this.deps.owner(userId)) return finish(row, 'skipped', 'owner_lost');
    const job = await this.deps.launch(row.provider, userId);
    turn.done();
    row.jobId = job.jobId;
    row.status = 'running';
    await verify(row, await this.deps.settle(job.jobId), this.deps);
  }
}
