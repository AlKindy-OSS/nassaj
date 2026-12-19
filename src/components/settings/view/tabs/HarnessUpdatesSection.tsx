import { AlertTriangle, Info, PackageCheck } from 'lucide-react';
import { useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { batchSkipReason, type HarnessBatchRow, type HarnessUpdateBatch } from '../../../../../shared/harness-update-batch';
import type { HarnessVersionStatus } from '../../../../../shared/harness-update.contract';
import { sortByHarnessOrder } from '../../../../../shared/harnessOrder';
import { Badge, Button } from '../../../../shared/view/ui';
import { useAuth } from '../../../auth';
import { getIdentityBarrierSnapshot, subscribeIdentityBarrier } from '../../../auth/accountIdentityBarrier';
import { useHarnessBatch } from '../../hooks/useHarnessBatch';
import type { AgentProvider } from '../../types/types';
import SettingsSection from '../SettingsSection';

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
function RowDetails({ version }: { version: HarnessVersionStatus }) {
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
        <p>{t(version.provider === 'dsh' ? 'harnessBatch.lock' : 'harnessBatch.vendor')} · {t('harnessBatch.checked')} <bdi>{checked}</bdi></p>
        {version.notices?.dataNotBackedUp && <p className="text-warning">{t('harnessVersion.notices.dataNotBackedUp')}</p>}
        {version.notices?.selfUpdating && <p className="text-warning">{t('harnessVersion.notices.selfUpdating')}</p>}
      </div>
    </details>
  );
}

type RowProps = {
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

function HarnessRow({ version, row, disabled, expanded, toggle }: RowProps) {
  const { t } = useTranslation('settings');
  const provider = version.provider;
  const status = batchSkipReason(version) ?? (provider !== 'dsh' && version.latestVersion ? 'available' : 'native');
  const label = row?.status === 'confirmation_required' ? 'review' : 'options';
  return (
    <li className="min-w-0 space-y-2 py-3 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-64 space-y-1 [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h4 className="text-base font-semibold text-foreground"><bdi dir="ltr">{names[provider]}</bdi></h4>
            <Badge variant="secondary" className="font-medium">{t('harnessBatch.state.' + status)}</Badge>
            <VersionPair version={version} />
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {row && <BatchRowLine row={row} />}
            <RowDetails version={version} />
          </div>
        </div>
        {(version.installedVersion || version.reason === 'recovery_failed') && (
          <Button type="button" variant="outline" size="lg" disabled={!expanded && disabled}
            aria-expanded={expanded} aria-controls={expanded ? 'agent-update-' + provider : undefined}
            onClick={toggle}>
            {t('harnessBatch.' + (expanded ? 'close' : label))}
            <span className="sr-only"> {names[provider]}</span>
          </Button>
        )}
      </div>
      {expanded && <div id={'agent-update-' + provider}>
        <HarnessVersionSection agent={provider as AgentProvider} viewerRole="owner" />
      </div>}
    </li>
  );
}

function Updates({ owner }: { owner: string }) {
  const { t } = useTranslation('settings');
  const info = useHarnessBatch(owner);
  const [open, setOpen] = useState<string | null>(null);
  const { loading, batch, versions, problem, running, busy } = info;
  const count = versions.filter(status => batchSkipReason(status) === null).length;
  const blocked = Boolean(problem || loading || running || busy || open);
  const retry = batch?.status === 'finished' && batch.rows.some(row => row.status === 'failed' && row.retryable);
  return (
    <SettingsSection boxed icon={PackageCheck} title={t('harnessBatch.title')} description={t('harnessBatch.description')}>
      <div className="space-y-3 text-sm text-foreground">
        <details data-testid="harness-batch-notes" className="text-[13px] text-muted-foreground">
          <summary className={disclosureSummary}>
            <Info className="h-3.5 w-3.5" aria-hidden="true" />{t('harnessBatch.notes.summary')}
          </summary>
          <div className="mt-1 space-y-0.5 border-s-2 border-border ps-3 leading-relaxed">
            <p>{t('harnessBatch.notes.reviewEach')}</p>
            <p>{t('harnessBatch.notes.rollback')}</p>
          </div>
        </details>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="lg" onClick={() => void info.refresh()}
            disabled={loading || running && !problem || !!open}>{t(problem ? 'harnessBatch.recheck' : 'harnessBatch.check')}</Button>
          <Button type="button" size="lg" disabled={blocked || !count}
            onClick={() => void info.start()}>{t('harnessBatch.update', { number: count })}</Button>
          {retry && <Button type="button" variant="outline" disabled={blocked} size="lg"
            onClick={() => void info.start(batch.batchId)}>{t('harnessBatch.retry')}</Button>}
        </div>
        <div role="status" aria-atomic="true">
          {loading ? t('harnessBatch.loading') : !problem && batch && <BatchSummary batch={batch} />}
          {!loading && !problem && !count && !running && t('harnessBatch.none')}
        </div>
        {problem && <div role="alert" className="space-y-2 text-danger">
          <p>{t('harnessBatch.error.' + problem)}</p>
          {problem === 'lost' && <Button variant="outline" type="button" onClick={info.dismissLost}>{t('harnessBatch.dismiss')}</Button>}
        </div>}
        <ul className="space-y-2">
          {sortByHarnessOrder(versions, version => version.provider).map(version => <HarnessRow key={version.provider} version={version}
            row={!problem ? batch?.rows.find(row => row.provider === version.provider) : undefined}
            expanded={open === version.provider} disabled={Boolean(loading || problem || running || busy || (open && open !== version.provider))}
            toggle={() => {
              if (open) void info.refresh();
              setOpen(open ? null : version.provider);
            }} />)}
        </ul>
      </div>
    </SettingsSection>
  );
}

/** Keep progress isolated by owner, including transitions between two accounts. */
export default function HarnessUpdatesSection() {
  const { user } = useAuth();
  const identity = useSyncExternalStore(subscribeIdentityBarrier, getIdentityBarrierSnapshot, getIdentityBarrierSnapshot);
  if (user?.role !== 'owner' || user.id == null || identity.phase !== 'stable') return null;
  return <Updates owner={String(user.id)} key={user.id + ':' + identity.version} />;
}
