import { appConfigDb, auditLogDb, getConnection, type AuditAction } from '@/modules/database/index.js';
import { isHarnessTurnedOffByOwner } from '@/modules/harness-availability/index.js';

import { BATCH_HARNESS_IDS } from '../../../../shared/harness-update-batch.js';

import { checkUpdatedHarness } from './post-update-contract.js';
import { onSuccessfulUpdate } from './update-jobs.js';
import { isHarnessLeased } from './lease.js';
import { observeInstalledVersion } from './version-drift.js';
import { getHarnessVersionStatus, readInstalledHarnessVersion } from './version-status.service.js';

const SIX_HOURS = 6 * 60 * 60 * 1000;
type Snapshot = { latest?: string | null; unavailable?: boolean; installed?: boolean; checked?: number };

/** Suppress repeats and preserve the last known offer across an inconclusive probe. */
export function monitorTransition(previous: Snapshot, latest: string | null, unavailable: boolean) {
  const events: AuditAction[] = [];
  if (unavailable && !previous.unavailable) events.push('harness_monitor_unavailable');
  if (!unavailable && previous.unavailable) events.push('harness_monitor_restored');
  if (!unavailable && latest && latest !== previous.latest) events.push('harness_monitor_available');
  return { events, next: { ...previous, latest: unavailable ? previous.latest : latest, unavailable } };
}

function save(provider: string, key: string, result: ReturnType<typeof monitorTransition>) {
  getConnection().transaction(() => {
    for (const action of result.events) auditLogDb.recordStrict(action, { metadata: { provider } });
    appConfigDb.set(key, JSON.stringify(result.next));
  })();
}

/** Local CLI check every six hours, vendor latest check daily using existing status probes. */
async function check(provider: string) {
  const skip = () => isHarnessLeased(provider) || isHarnessTurnedOffByOwner(provider);
  if (skip()) return;
  const key = 'harness_monitor:' + provider;
  const before: Snapshot = JSON.parse(appConfigDb.getStrict(key) ?? '{}');
  if (!before.unavailable && Date.now() - (before.checked ?? 0) < SIX_HOURS * 4) {
    const version = await readInstalledHarnessVersion(provider);
    if (skip()) return;
    if (version) observeInstalledVersion(provider, version);
    if (!version && before.installed) save(provider, key, monitorTransition(before, null, true));
    return;
  }
  const status = await getHarnessVersionStatus(provider);
  if (skip() || !status || status.updating) return;
  const installed = Boolean(status.installedVersion);
  const unavailable = (!installed && before.installed === true) ||
    ['probe-failed', 'latest-stale', 'recovery_failed'].includes(status.reason ?? '');
  const offer = status.updatable && status.upToDate === false ? status.latestVersion : null;
  const result = monitorTransition(before, offer, unavailable);
  result.next.installed = installed || before.installed;
  result.next.checked = Date.now();
  save(provider, key, result);
}

type Diagnostics = (provider: string, afterUpdate: boolean) => Promise<unknown>;

async function scan(runFunctionalChecks: Diagnostics) {
  for (const provider of BATCH_HARNESS_IDS) {
    try {
      if (!isHarnessTurnedOffByOwner(provider) && !isHarnessLeased(provider)) await runFunctionalChecks(provider, false);
      await check(provider);
    }
    catch {
      try {
        const key = 'harness_monitor:' + provider;
        const before: Snapshot = JSON.parse(appConfigDb.getStrict(key) ?? '{}');
        save(provider, key, monitorTransition(before, null, true));
      } catch { console.warn('[maintenance] version check failed', provider); }
    }
  }
}

/** Boot starts a delayed read-only check. No update, paid model call, or chat request is sent. */
export function startMaintenanceMonitor(runFunctionalChecks: Diagnostics) {
  onSuccessfulUpdate(async provider => {
    await runFunctionalChecks(provider, true);
    await checkUpdatedHarness(provider);
  });
  const tick = () => {
    void scan(runFunctionalChecks).finally(() => setTimeout(tick, SIX_HOURS).unref());
  };
  setTimeout(tick, 60_000).unref();
}
