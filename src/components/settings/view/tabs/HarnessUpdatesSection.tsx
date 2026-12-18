import { PackageCheck } from 'lucide-react';
import { useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { batchSkipReason, type HarnessBatchRow, type HarnessUpdateBatch } from '../../../../../shared/harness-update-batch';
import type { HarnessVersionStatus } from '../../../../../shared/harness-update.contract';
import { Button } from '../../../../shared/view/ui';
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

function BatchSummary({ batch }: { batch: HarnessUpdateBatch }) {
  const { t } = useTranslation('settings');
  const counts = (status: string) => batch.rows.filter(row => row.status === status).length;
  const current = batch.rows.find(row => row.status === 'running' || row.status === 'checking');
  if (batch.status === 'running') {
    return <p>{t('harnessBatch.progress', {
      done: batch.rows.filter(row => !pending.has(row.status)).length,
      total: batch.rows.length,
    })} {current && <bdi>{names[current.provider]}</bdi>}</p>;
  }
  return <p>{t('harnessBatch.result', {
    updated: counts('updated'), unchanged: counts('unchanged'), skipped: counts('skipped'),
    failed: counts('failed'), review: counts('confirmation_required'),
  })}</p>;
}

function RowDetails({ version }: { version: HarnessVersionStatus }) {
  const { t, i18n } = useTranslation('settings');
  const unknown = t('harnessBatch.unreported');
  const time = new Date(version.checkedAt);
  const checked = Number.isFinite(time.valueOf())
    ? time.toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'short', numberingSystem: 'latn' }) : unknown;
  return (
    <div className="space-y-1 text-[13px] leading-relaxed text-muted-foreground">
      <p className="flex flex-wrap gap-x-4">
        <span>{t('harnessBatch.installed')} <bdi className="text-foreground" dir="ltr">{version.installedVersion ?? unknown}</bdi></span>
        <span>{t(version.provider === 'dsh' ? 'harnessBatch.lockVersion' : 'harnessBatch.latest')} <bdi className="text-foreground" dir="ltr">{version.latestVersion ?? unknown}</bdi></span>
      </p>
      <p>{t(version.provider === 'dsh' ? 'harnessBatch.lock' : 'harnessBatch.vendor')} · {t('harnessBatch.checked')} <bdi>{checked}</bdi></p>
      {version.notices?.dataNotBackedUp && <p className="text-warning">{t('harnessVersion.notices.dataNotBackedUp')}</p>}
      {version.notices?.selfUpdating && <p className="text-warning">{t('harnessVersion.notices.selfUpdating')}</p>}
    </div>
  );
}

type RowProps = {
  version: HarnessVersionStatus;
  row?: HarnessBatchRow;
  disabled: boolean;
  expanded: boolean;
  toggle: () => void;
};

function HarnessRow({ version, row, disabled, expanded, toggle }: RowProps) {
  const { t } = useTranslation('settings');
  const provider = version.provider;
  const status = batchSkipReason(version) ?? (provider !== 'dsh' && version.latestVersion ? 'available' : 'native');
  const label = row?.status === 'confirmation_required' ? 'review' : 'options';
  return (
    <li className="min-w-0 space-y-3 py-4 last:pb-0">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64 space-y-1 [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-baseline gap-x-3">
            <h4 className="text-base font-semibold text-foreground"><bdi dir="ltr">{names[provider]}</bdi></h4>
            <span className="text-[13px] font-medium">{t('harnessBatch.state.' + status)}</span>
          </div>
          <RowDetails version={version} />
          {row && <p className={row.status === 'failed' ? 'text-danger' : 'text-foreground'}>
            {t('harnessBatch.batch')} · {t('harnessBatch.state.' + row.status)}
            {row.reason && row.reason !== row.status && <> — {t('harnessBatch.state.' + row.reason, {
              defaultValue: t('harnessBatch.state.failed'),
            })}</>}
          </p>}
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
        <p className="text-muted-foreground">{t('harnessBatch.rollback')}</p>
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
          {versions.map(version => <HarnessRow key={version.provider} version={version}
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
