import type { TFunction } from 'i18next';
import { AlertTriangle, Info, PackageCheck } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { batchSkipReason, type HarnessBatchRow, type HarnessUpdateBatch } from '../../../../../shared/harness-update-batch';
import { isInstallableHarness } from '../../../../../shared/harness-install.contract';
import type { HarnessVersionStatus } from '../../../../../shared/harness-update.contract';
import { useHarnessInstallOffers, type HarnessOffersState } from '../../../../hooks/useHarnessInstallOffers';
import { Badge, Button } from '../../../../shared/view/ui';
import { useAuth } from '../../../auth';
import { getIdentityBarrierSnapshot, subscribeIdentityBarrier } from '../../../auth/accountIdentityBarrier';
import { useHarnessBatch } from '../../hooks/useHarnessBatch';
import type { AgentProvider } from '../../types/types';
import SettingsSection from '../SettingsSection';

import HarnessAvailabilitySection from './HarnessAvailabilitySection';
import HarnessVersionSection from './agents-settings/sections/HarnessVersionSection';

const names: Record<string, string> = {
  claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', antigravity: 'Antigravity', dsh: 'DeepSeek Harness',
};
const pending = new Set(['queued', 'checking', 'running']);
/** Shared look of the small one-tap disclosures (row details, section notes). */
const disclosureSummary = 'inline-flex min-h-6 cursor-pointer list-none items-center gap-1 rounded-md hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden';

function BatchSummary({ batch }: { batch: HarnessUpdateBatch }) {
  const { t } = useTranslation('settings');
  const counts = (status: string) => batch.rows.filter(row => row.status === status).length;
  if (batch.status === 'running') {
    // ADR-267: rows run in parallel, so report how many run now, not one name.
    return <p>{t('harnessBatch.progress', {
      done: batch.rows.filter(row => !pending.has(row.status)).length,
      total: batch.rows.length,
      active: counts('running'),
    })}</p>;
  }
  return <p>{t('harnessBatch.result', {
    updated: counts('updated'), unchanged: counts('unchanged'), skipped: counts('skipped'),
    failed: counts('failed'), review: counts('confirmation_required'),
  })}</p>;
}

/** One version token; an unknown version reads as plain text, not monospace. */
function VersionToken({ value }: { value: string | null }) {
  const { t } = useTranslation('settings');
  return value
    ? <bdi dir="ltr" className="font-mono text-foreground">{value}</bdi>
    : <bdi>{t('harnessBatch.unreported')}</bdi>;
}

/** "installed → latest" on the name line, read left to right; labels stay for screen readers. */
function VersionPair({ version }: { version: HarnessVersionStatus }) {
  const { t } = useTranslation('settings');
  const { installedVersion: installed, latestVersion: latest } = version;
  if (version.provider === 'dsh') {
    return (
      <span className="text-[13px] text-muted-foreground">
        <span className="sr-only">{t('harnessBatch.installed')} </span><VersionToken value={installed} />
        {' · '}<span>{t('harnessBatch.lockVersion')}</span> <VersionToken value={latest} />
      </span>
    );
  }
  return (
    <span dir="ltr" className="text-[13px] text-muted-foreground">
      <span className="sr-only">{t('harnessBatch.installed')} </span><VersionToken value={installed} />
      {latest !== installed && <>
        {' → '}<span className="sr-only">{t('harnessBatch.latest')} </span><VersionToken value={latest} />
      </>}
    </span>
  );
}

/** Static caveats (update source, last check, notices) folded behind one tap. */
function RowDetails({ version, enabled }: { version: HarnessVersionStatus; enabled: boolean }) {
  const { t, i18n } = useTranslation('settings');
  const time = new Date(version.checkedAt);
  const checked = Number.isFinite(time.valueOf())
    ? time.toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'short', numberingSystem: 'latn' })
    : t('harnessBatch.unreported');
  const notices = version.notices?.dataNotBackedUp || version.notices?.selfUpdating;
  return (
    <details className="text-[13px] text-muted-foreground open:basis-full">
      <summary className={disclosureSummary}>
        <Info className="h-3.5 w-3.5" aria-hidden="true" />
        {t('harnessBatch.details')}
        {notices && <AlertTriangle className="h-3.5 w-3.5 text-warning" aria-label={t('harnessBatch.hasNotices')} role="img" />}
      </summary>
      <div className="mt-1 space-y-0.5 border-s-2 border-border ps-3 leading-relaxed">
        <p>{t(enabled ? 'harnessAvailability.state.on' : 'harnessAvailability.state.off')}</p>
        <p>{t(version.provider === 'dsh' ? 'harnessBatch.lock' : 'harnessBatch.vendor')} · {t('harnessBatch.checked')} <bdi>{checked}</bdi></p>
        {version.notices?.dataNotBackedUp && <p className="text-warning">{t('harnessVersion.notices.dataNotBackedUp')}</p>}
        {version.notices?.selfUpdating && <p className="text-warning">{t('harnessVersion.notices.selfUpdating')}</p>}
      </div>
    </details>
  );
}

/** True when this computer's offer says that Nassaj itself cannot update the agent (ADR-276 D10 point 8). */
function isUpdatedElsewhere(offers: HarnessOffersState, provider: string): boolean {
  return offers.status === 'ready' && isInstallableHarness(provider)
    && offers.offers.harnesses[provider].update.state !== 'button';
}

type RowProps = {
  updatedElsewhere: boolean;
  viewerRole: string;
  enabled: boolean;
  version: HarnessVersionStatus;
  row?: HarnessBatchRow;
  disabled: boolean;
  expanded: boolean;
  toggle: () => void;
};

/** Batch outcome for this harness, e.g. "نتيجة المجموعة: تعذّر — reason". */
function BatchRowLine({ row }: { row: HarnessBatchRow }) {
  const { t } = useTranslation('settings');
  return (
    <p className={'text-[13px] ' + (row.status === 'failed' ? 'text-danger'
      : row.reason === 'target_not_reached' ? 'text-warning' : 'text-foreground')}>
      {t('harnessBatch.batch')}: {t('harnessBatch.state.' + row.status)}
      {row.reason && row.reason !== row.status && <> — {t('harnessBatch.state.' + row.reason, {
        defaultValue: t('harnessBatch.state.failed'), to: row.toVersion, target: row.targetVersion,
      })}</>}
    </p>
  );
}

function rowControls({ updatedElsewhere, viewerRole, version, enabled, row, disabled, expanded, toggle }: RowProps, t: TFunction<'settings'>) {
  const provider = version.provider;
  const skipped = batchSkipReason(version);
  const status = updatedElsewhere && (skipped === 'not_updatable' || skipped === null) ? 'outside'
    : skipped ?? (provider !== 'dsh' && version.latestVersion ? 'available' : 'native');
  const label = row?.status === 'confirmation_required' ? 'review' : 'options';
  return {
    name: names[provider],
    version: (
      <>
        <Badge variant="secondary" className="font-medium">{t('harnessBatch.state.' + status)}</Badge>
        <VersionPair version={version} />
      </>
    ),
    details: (
      <>
        {row && <BatchRowLine row={row} />}
        <RowDetails version={version} enabled={enabled} />
      </>
    ),
    action: (version.installedVersion || version.reason === 'recovery_failed') && (
      <Button type="button" variant="outline" size="lg" disabled={!expanded && disabled}
        className="col-span-2 sm:col-span-1 sm:col-start-2 sm:row-start-1"
        aria-expanded={expanded} aria-controls={expanded ? 'agent-update-' + provider : undefined}
        onClick={toggle}>
        {t('harnessBatch.' + (expanded ? 'close' : label))}
        <span className="sr-only"> {names[provider]}</span>
      </Button>
    ),
    panel: expanded && <div tabIndex={-1} id={'agent-update-' + provider}>
      <HarnessVersionSection agent={provider as AgentProvider} viewerRole={viewerRole} />
    </div>,
  };
}

function Updates({ owner, viewerRole, initialAgent }: { owner: string; viewerRole: string; initialAgent?: string }) {
  const { t } = useTranslation('settings');
  const info = useHarnessBatch(owner);
  const offers = useHarnessInstallOffers(true);
  const [open, setOpen] = useState<string | null>(initialAgent ?? null);
  const { loading, batch, versions, problem, running, busy } = info;
  useEffect(() => {
    if (!open || loading) return;
    const target = document.getElementById('agent-update-' + open);
    if (!target) { setOpen(null); return; }
    target.scrollIntoView?.({ block: 'nearest' });
    target.focus({ preventScroll: true });
  }, [open, loading]);
  const updatable = versions.filter(status => !isUpdatedElsewhere(offers, status.provider));
  const count = updatable.filter(status => batchSkipReason(status) === null).length;
  /** Nassaj updates no agent on this computer, so there is nothing to start for all of them. */
  const noneHere = versions.length > 0 && updatable.length === 0;
  const checkAll = () => {
    if (offers.status === 'failed') offers.reload();
    void info.refresh();
  };
  const blocked = Boolean(offers.status !== 'ready' || problem || loading || running || busy || open);
  const retry = batch?.status === 'finished' && batch.rows.some(row => row.status === 'failed' && row.retryable);
  return (
    <SettingsSection boxed icon={PackageCheck} title={t('harnessBatch.title')} description={t(noneHere ? 'harnessBatch.noneHere' : 'harnessBatch.description')}>
      <div className="space-y-3 text-sm text-foreground">
        {!noneHere && <details data-testid="harness-batch-notes" className="text-[13px] text-muted-foreground">
          <summary className={disclosureSummary}>
            <Info className="h-3.5 w-3.5" aria-hidden="true" />{t('harnessBatch.notes.summary')}
          </summary>
          <div className="mt-1 space-y-0.5 border-s-2 border-border ps-3 leading-relaxed">
            <p>{t('harnessBatch.notes.reviewEach')}</p>
            <p>{t('harnessBatch.notes.rollback')}</p>
            {viewerRole === 'owner' && <p>{t('harnessAvailability.description')}</p>}
          </div>
        </details>}
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="lg" onClick={checkAll}
            disabled={loading || running && !problem || !!open}>{t(problem ? 'harnessBatch.recheck' : 'harnessBatch.check')}</Button>
          {!noneHere && <Button type="button" size="lg" disabled={blocked || !count}
            onClick={() => void info.start()}>{t('harnessBatch.update', { number: count })}</Button>}
          {retry && !noneHere && <Button type="button" variant="outline" disabled={blocked} size="lg"
            onClick={() => void info.start(batch.batchId)}>{t('harnessBatch.retry')}</Button>}
        </div>
        <div role="status" aria-atomic="true">
          {loading ? t('harnessBatch.loading') : !problem && batch && <BatchSummary batch={batch} />}
          {!loading && !problem && !count && !running && !noneHere && t('harnessBatch.none')}
        </div>
        {offers.status === 'failed' && !problem && !loading && <p role="alert">{t('harnessBatch.offersFailed')}</p>}
        {problem && <div role="alert" className="space-y-2 text-danger">
          <p>{t('harnessBatch.error.' + problem)}</p>
          {problem === 'lost' && <Button variant="outline" type="button" onClick={info.dismissLost}>{t('harnessBatch.dismiss')}</Button>}
        </div>}
        <HarnessAvailabilitySection updatesFor={(id, enabled) => {
          const version = versions.find(entry => entry.provider === id);
          if (!version) return undefined;
          return rowControls({
            version, enabled, viewerRole, updatedElsewhere: isUpdatedElsewhere(offers, id),
            row: !problem ? batch?.rows.find(row => row.provider === id) : undefined,
            expanded: open === id,
            disabled: Boolean(loading || problem || running || busy || (open && open !== id)),
            toggle: () => {
              if (open) void info.refresh();
              setOpen(open ? null : id);
            },
          }, t);
        }} />
      </div>
    </SettingsSection>
  );
}

/** Keep progress isolated by owner, including transitions between two accounts. */
export default function HarnessUpdatesSection({ initialAgent }: { initialAgent?: string }) {
  const { user } = useAuth();
  const identity = useSyncExternalStore(subscribeIdentityBarrier, getIdentityBarrierSnapshot, getIdentityBarrierSnapshot);
  if ((user?.role !== 'owner' && user?.role !== 'admin') || user.id == null || identity.phase !== 'stable') return null;
  return <Updates initialAgent={initialAgent} owner={String(user.id)} viewerRole={user.role} key={user.role + user.id + ':' + identity.version} />;
}
