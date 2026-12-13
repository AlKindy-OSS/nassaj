/**
 * ADR-253 (T-2195): the dialog side of "replace a stale pending update with
 * the latest release". Pure helpers; the modal owns the fetch and the state.
 */
import { compareVersions } from '../../utils/versionCompare';
import {
  isTerminalUpdateState,
  releaseVersionOrNull,
  type ReplaceableHint,
  type UpdateJobSnapshot,
} from './updateJobClient';

/** What the stale-target notice shows: the pending version, the newer one, and whether to offer it. */
export interface StaleTarget {
  pendingVersion: string;
  latestVersion: string;
  replaceable: ReplaceableHint;
}

/**
 * A refusal the dialog remembers for one job and one latest version, so a
 * button the server just refused is not offered again until something changes.
 */
export interface ReplaceBlock {
  statusUrl: string;
  latestVersion: string;
  reason: string;
}

/**
 * The stale target of a running job, or null when there is none. Only a server
 * that publishes `replaceable` takes part (an older server keeps the old
 * dialog). The latest version is the newest of the server's discovery, the
 * dialog's own release check and a newer version a refusal just named.
 */
export function staleUpdateTarget(
  job: UpdateJobSnapshot | null,
  candidates: ReadonlyArray<string | null | undefined>,
  block: ReplaceBlock | null,
): StaleTarget | null {
  if (!job || !job.replaceable || !job.targetVersion || isTerminalUpdateState(job.state)) return null;
  const pendingVersion = job.targetVersion;
  const latestVersion = [job.latestVersion, ...candidates]
    .map(releaseVersionOrNull)
    .filter((version): version is string => version !== null)
    .reduce<string | null>((best, version) => (!best || compareVersions(version, best) > 0 ? version : best), null);
  if (!latestVersion || compareVersions(latestVersion, pendingVersion) <= 0) return null;
  const blocked = block && block.statusUrl === job.statusUrl && block.latestVersion === latestVersion;
  // The server judged `replaceable` against its own latest; a newer one it has
  // not seen yet is re-checked by the POST, so its hint still applies.
  const replaceable: ReplaceableHint = blocked ? { ok: false, reason: block.reason } : job.replaceable;
  return { pendingVersion, latestVersion, replaceable };
}

/** The `POST /api/system/update/jobs` body for a replacement: the click is consent for `latestVersion`. */
export function replaceRequestBody(replaceJobId: string, latestVersion: string): Record<string, unknown> {
  return {
    expectedVersion: latestVersion,
    replaceJobId,
    consent: { version: latestVersion },
    activateWhenIdle: true,
    deferUntilIdle: true,
  };
}

/** How the dialog answers a refused replacement. */
export interface ReplaceRefusal {
  /** i18n key of the message to show; null when the reason text says it all. */
  messageKey: string | null;
  /** Reason to stop offering "update to latest" for this job and version; null keeps it. */
  blockReason: string | null;
  /** A newer release the server named (`update_target_not_latest`). */
  newerLatest: string | null;
}

const STALE = 'versionUpdate.staleTarget.errors';

/** Map a refused replacement (status + body) to the dialog's answer. Never throws. */
export function replaceRefusal(status: number, body: Record<string, unknown>): ReplaceRefusal {
  const answer = (messageKey: string | null, blockReason: string | null = null, newerLatest: string | null = null) =>
    ({ messageKey, blockReason, newerLatest });
  if (status === 401 || status === 403) return answer('versionUpdate.errors.authorization');
  if (status === 429) return answer('versionUpdate.errors.rateLimited');
  const code = typeof body.code === 'string' ? body.code : '';
  if (status === 404 || code === 'update_job_not_found') return answer(`${STALE}.notFound`, 'changed');
  switch (code) {
  case 'update_target_not_latest': {
    const newer = releaseVersionOrNull(body.latestVersion);
    return newer ? answer(`${STALE}.notLatest`, 'latest_unknown', newer) : answer(`${STALE}.discoveryUnavailable`, 'latest_unknown');
  }
  case 'update_not_replaceable':
    return answer(null, typeof body.reason === 'string' && /^[a-z_]{1,64}$/.test(body.reason) ? body.reason : 'changed');
  case 'update_consent_mismatch': return answer(`${STALE}.consentMismatch`);
  case 'idempotency_mismatch': return answer(`${STALE}.idempotencyMismatch`);
  case 'update_replace_target_not_active': return answer(`${STALE}.notActive`, 'changed');
  case 'update_target_not_newer': return answer(`${STALE}.notNewer`, 'not_newer');
  default: return answer(`${STALE}.failed`);
  }
}
