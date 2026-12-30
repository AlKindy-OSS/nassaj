/**
 * What a prepared update that activates by itself is waiting for (B-2284), as the server's
 * activator last reported it. Only counts: whose terminals or chats they are stays in the dialog.
 */
import type { TFunction } from 'i18next';

import type { AutoActivationStatus, UpdateJobSnapshot } from './updateJobClient';

export interface UpdateWait {
  kind: 'terminals' | 'sessions' | 'scheduled';
  count: number;
  /** The prepared release; a newer one may be on offer meanwhile. */
  targetVersion: string | null;
}

/** The activator checks every 30 s; a verdict older than four checks says nothing about now. */
const VERDICT_MAX_AGE_MS = 120_000;

/** How many of which activity the verdict names; null when it names none the owner can act on. */
function namedWait(status: AutoActivationStatus): Pick<UpdateWait, 'kind'> & { count: number | null | undefined } | null {
  if (status.state === 'waiting_terminals') return { kind: 'terminals', count: status.openTerminals?.count };
  // `waiting_sessions` also carries update-lock and gate deferrals, which are not chats.
  if (status.state === 'waiting_sessions' && status.code === 'live_sessions') {
    return { kind: 'sessions', count: status.liveSessions };
  }
  if (status.state === 'waiting_scheduled' && !status.scheduledOverride) {
    return { kind: 'scheduled', count: status.scheduledDueSoon?.count };
  }
  return null;
}

/** The wait to name for this job, or null when the server reported none, or an outdated one. */
export function resolveUpdateWait(job: UpdateJobSnapshot): UpdateWait | null {
  const status = job.autoActivation;
  if (job.state !== 'restart_queued' || !job.autoActivate || !status) return null;
  const checkedAt = status.checkedAt ?? null;
  // Compared on the server's clock; without that clock a verdict cannot be called outdated.
  if (checkedAt !== null && typeof job.clockOffsetMs === 'number'
    && Date.now() + job.clockOffsetMs - checkedAt > VERDICT_MAX_AGE_MS) return null;
  const wait = namedWait(status);
  if (!wait || !wait.count || wait.count < 1) return null;
  return { kind: wait.kind, count: wait.count, targetVersion: job.targetVersion ?? null };
}

/** "Ready, waiting for 1 terminal to close", in the sidebar's own words. */
export function updateWaitLabel(wait: UpdateWait, t: TFunction): string {
  return t(`sidebar:version.waiting.${wait.kind}`, { count: wait.count });
}
