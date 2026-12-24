import type { HarnessCrossingOffer, HarnessIntegrationUpdate, HarnessRestoreCompatibleOffer, HarnessStoreHolder, HarnessUpdateJob, HarnessUpdateNotices, HarnessVersionDrift, HarnessVersionStatus as WireStatus } from '../../shared/harness-update.contract';

export type HarnessVersionStatus = 'checking' | 'current' | 'unverified' | 'new-generation' | 'update-available' | 'unknown' | 'managed-external' | 'no-cli' | 'queued' | 'running' | 'succeeded' | 'failed' | 'skipped-live' | 'pinned-refused' | 'noop' | 'rolled-back' | 'rollback-failed';
export type HarnessVersionState = {
  status: HarnessVersionStatus; version?: string; latestVersion?: string; reason?: string;
  checkedAt?: string; jobId?: string; phase?: HarnessUpdateJob['phase']; progressPercent?: number;
  log?: string[]; errorMessage?: string; retryReady?: boolean;
  /** ADR-275 C1: the programs that stopped a failed job (STORE_IN_USE). */
  holders?: HarnessStoreHolder[];
  /** T-1871 stage 2, display-only: out-of-band version change. */
  drift?: HarnessVersionDrift;
  /** T-1871 stage 4: dialog facts, restore-compatible offer, scheduler-skip flag. */
  notices?: HarnessUpdateNotices; restoreCompatible?: HarnessRestoreCompatibleOffer; manualOnly?: boolean;
  /** ADR-268 §6: the OpenCode 2 crossing offer (opencode only). */
  crossing?: HarnessCrossingOffer;
  /** T-2091: the dsh staged-update pipeline status (display-only). */
  integrationUpdate?: HarnessIntegrationUpdate;
};

/** The programs a STORE_IN_USE body or job error names (ADR-275 C1); malformed entries are dropped, none → undefined. */
export function parseStoreHolders(source: unknown): HarnessStoreHolder[] | undefined {
  const raw = (source as { storeHolders?: unknown } | null | undefined)?.storeHolders;
  if (!Array.isArray(raw)) return undefined;
  const holders = raw.filter((entry): entry is HarnessStoreHolder => Number.isInteger(entry?.pid) && typeof entry?.comm === 'string')
    .map(({ pid, comm }) => ({ pid, comm }));
  return holders.length > 0 ? holders : undefined;
}

export function normalizeHarnessProvider(provider: string): string {
  if (provider === 'agy') return 'antigravity';
  if (provider === 'glm') return 'opencode';
  return provider;
}

export function mapVersionStatus(wire: WireStatus): HarnessVersionState {
  const common = {
    version: wire.installedVersion ?? undefined, latestVersion: wire.latestVersion ?? undefined, reason: wire.reason ?? undefined, checkedAt: wire.checkedAt,
    drift: wire.drift,
    notices: wire.notices, restoreCompatible: wire.restoreCompatible, manualOnly: wire.manualOnly,
    crossing: wire.crossing,
    integrationUpdate: wire.integrationUpdate,
  };
  if (wire.updating) return { ...common, status: 'running', jobId: wire.activeJobId ?? undefined };
  if (wire.reason === 'recovery_failed') return { ...common, status: 'failed', retryReady: false };
  if (wire.state !== 'updatable') return { ...common, status: wire.state };
  if (wire.reason === 'pinned') return { ...common, status: 'pinned-refused' };
  if (wire.reason === 'new-generation') return { ...common, status: wire.updatable ? 'unverified' : 'new-generation' };
  if (!wire.updatable) return { ...common, status: 'managed-external' };
  if (wire.upToDate === false) return { ...common, status: 'update-available' };
  if (wire.upToDate === true) return { ...common, status: 'current' };
  return { ...common, status: 'unverified' };
}

export const isTerminalJob = (status: HarnessUpdateJob['status']): boolean => status !== 'queued' && status !== 'running';

export function mapUpdateJob(job: HarnessUpdateJob): HarnessVersionState {
  const common = { jobId: job.jobId, version: job.fromVersion ?? undefined, latestVersion: job.toVersion ?? undefined, phase: job.phase, progressPercent: job.percent, log: job.log, reason: job.error?.code, errorMessage: job.error?.message, holders: parseStoreHolders(job.error) };
  if (job.status === 'queued' || job.status === 'running') return { ...common, status: job.status };
  if (job.status === 'succeeded') return { ...common, status: 'succeeded', version: job.toVersion ?? job.fromVersion ?? undefined };
  if (job.status === 'skipped_live_session') return { ...common, status: 'skipped-live' };
  if (job.status === 'refused_pinned') return { ...common, status: 'pinned-refused' };
  if (job.status === 'noop') return { ...common, status: 'noop', version: job.fromVersion ?? undefined };
  if (job.status === 'rolled_back') return { ...common, status: 'rolled-back', version: job.fromVersion ?? undefined };
  if (job.status === 'rollback_failed') return { ...common, status: 'rollback-failed', retryReady: false };
  return { ...common, status: 'failed', retryReady: false };
}

/** True when the harness is stuck out of a failed automatic restore and needs the owner-only recovery action (spec §9, qa condition 1). */
export function needsRecovery(state: HarnessVersionState): boolean {
  return state.status === 'rollback-failed';
}

export function mayRetryAfterFreshStatus(state: HarnessVersionState): boolean {
  return state.status === 'failed' && state.reason !== 'recovery_failed' && state.reason !== 'rollback-unavailable' && state.reason !== 'rollback_unavailable' && state.retryReady === true;
}
