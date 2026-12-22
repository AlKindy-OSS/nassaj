import { AlertTriangle, ChevronDown, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import type { AgentProvider } from '../../../../types/types';
import { useOptionalAuth } from '../../../../../auth/context/AuthContext';
import { isolateBidi } from '../../../../../quick-settings-panel/subscriptionHelpers';
import type { HarnessUncheckedProcess, HarnessUncheckedReason } from '../../../../../../../shared/harness-update.contract';
import { mayRetryAfterFreshStatus, type HarnessUncheckedDetails } from '../../../../../../hooks/harnessVersionMapping';
import { useHarnessVersion } from '../../../../../../hooks/useHarnessVersion';
import { Button } from '../../../../../../shared/view/ui';
import { useSettingsNavigation } from '../../../SettingsNavigationContext';
import SettingsCard from '../../../SettingsCard';

import HarnessIntegrationUpdateLine from './HarnessIntegrationUpdateLine';
import HarnessUpdateConfirmDialog from './HarnessUpdateConfirmDialog';

const busy = new Set(['queued', 'running']);
const terminal = new Set(['succeeded', 'failed', 'skipped-live', 'pinned-refused', 'noop', 'rolled-back', 'rollback-failed']);

/**
 * B-1468: STORE_IN_USE (a process really holds the data files) and
 * STORE_ACCESS_UNPROVABLE (Nassaj could not *verify* that no process does)
 * are different facts and must not share one string. The latter also needs
 * `uncheckedProcesses` named when the server sent them — handled separately
 * below via `actionErrorText`, not through this flat per-code map.
 */
const ACTION_ERROR_DEFAULTS: Record<string, string> = {
  STORE_IN_USE: 'الأداة تستخدم ملفات بياناتها الآن؛ أغلقها ثم أعد المحاولة.',
  INSUFFICIENT_STORAGE: 'المساحة المتاحة لا تكفي لتحديث آمن.',
  CROSSING_UNAVAILABLE: 'الانتقال إلى OpenCode 2 غير متاح الآن.',
  CROSSING_ROLLBACK_NEEDS_DATA: 'رُحِّلت بيانات عضو إلى OpenCode 2؛ اختر «مع البيانات».',
  OPENCODE_GEN2_UPDATE_PINNED: 'OpenCode 2 مثبّت على نسخة مراجَعة، ويُحدَّث مع إصدار نسّاج.',
  RESTORE_COMPATIBLE_CROSSED: 'OpenCode 2 مثبّت؛ للعودة إلى OpenCode 1 استرجع الانتقال إلى OpenCode 2.',
};

/** ADR-268: why the OpenCode 2 crossing is shown but not offered (other reasons show nothing). */
const CROSSING_REASON_DEFAULTS: Record<string, string> = {
  release_unsupported: 'هذا الإصدار من نسّاج لا يشغّله بعد.',
  bridge_missing: 'ينتظر تحديث nassaj-core.',
  platform_unsupported: 'لا توجد نسخة مثبّتة لهذا الجهاز.',
  data_home_override: 'يضبط الخادم XDG_DATA_HOME خاصاً به؛ أزِله أولاً.',
};

type Translate = (key: string, options?: Record<string, unknown>) => string;

const UNCHECKED_REASON_DEFAULTS: Record<HarnessUncheckedReason, string> = {
  fd_unreadable: 'ملفاتها المفتوحة غير مقروءة',
  identity_unverified: 'تعذّر تأكيد هويتها',
};

/** "comm (pid N)", bidi-isolated (LTR token inside an Arabic sentence), plus the reason when known. */
function formatUncheckedProcess(t: Translate, process: HarnessUncheckedProcess): string {
  const token = isolateBidi(`${process.comm} (pid ${process.pid})`);
  if (!process.reason) return token;
  const reason = t(`harnessVersion.uncheckedReason.${process.reason}`, { defaultValue: UNCHECKED_REASON_DEFAULTS[process.reason] });
  return `${token} (${reason})`;
}

/** Locale-aware list of the shown processes, then "+N more" when the server capped the list (B-1468). */
function formatUncheckedProcesses(t: Translate, details: HarnessUncheckedDetails): string {
  const separator = t('vendors.listSeparator', { defaultValue: ' · ' });
  const entries = details.processes.map((process) => formatUncheckedProcess(t, process));
  const hidden = details.total - details.processes.length;
  if (hidden > 0) {
    entries.push(t('harnessVersion.uncheckedMore', { count: hidden, defaultValue: '+{{count}} أخرى' }));
  }
  return entries.join(separator);
}

/**
 * STORE_ACCESS_UNPROVABLE reads honestly: named processes when known, an
 * honest "could not verify" otherwise. Shared by the synchronous 423 refusal
 * and a job that failed with the same code, so both read the same (B-1468).
 */
function storeAccessUnprovableText(t: Translate, details: HarnessUncheckedDetails | undefined): string {
  if (!details) {
    return t('harnessVersion.actionError.STORE_ACCESS_UNPROVABLE_UNKNOWN', {
      defaultValue: 'تعذّر التأكد من أن ملفات بيانات الأداة محمية من المستخدمين الآخرين على هذا الجهاز؛ لم يُنفَّذ التحديث.',
    });
  }
  return t('harnessVersion.actionError.STORE_ACCESS_UNPROVABLE_PROCESSES', {
    count: details.total,
    processes: formatUncheckedProcesses(t, details),
    defaultValue: 'تعذّر التأكد من أن الأداة لا تستخدم ملفات بياناتها: لم يُسمح بفحص: {{processes}}. أغلقها أو أعد المحاولة لاحقاً.',
  });
}

/** The one warning-line presentation of this tab: amber text with a leading triangle, no box. */
function HarnessWarningLine({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <p data-testid={testId} className="flex flex-wrap items-start gap-1.5 text-[13px] leading-relaxed text-warning">
      <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

export default function HarnessVersionSection({ agent, viewerRole }: {
  agent: AgentProvider; viewerRole?: string;
}) {
  const { t } = useTranslation('settings');
  const auth = useOptionalAuth();
  const role = viewerRole ?? auth?.user?.role;
  const canMaintain = role === 'owner' || role === 'admin';
  const navigation = useSettingsNavigation();
  const openCenter = canMaintain && !viewerRole ? navigation?.openHarnessUpdates : undefined;
  const isOwner = canMaintain && !openCenter;
  const {
    state, checkNow, startUpdate,
    confirmation, confirmPending, refreshConfirmation, cancelConfirmation,
    actionError, submitting,
    startRestoreCompatible, startCrossing, startRollback, startRecovery,
    snapshots, loadSnapshots,
  } = useHarnessVersion(agent, isOwner);
  const previousAnnouncement = useRef('');
  const [rollbackWithData, setRollbackWithData] = useState(false);
  const [rollbackPanelOpen, setRollbackPanelOpen] = useState(false);
  const announcement = terminal.has(state.status)
    ? t(`harnessVersion.outcome.${state.status}`, { defaultValue: state.status === 'succeeded' ? 'اكتمل تحديث الأداة.' : 'انتهت محاولة التحديث.' })
    : busy.has(state.status) && state.phase
      ? t(`harnessVersion.phase.${state.phase}`, { defaultValue: `مرحلة التحديث: ${state.phase}` }) : '';
  useEffect(() => { previousAnnouncement.current = announcement; }, [announcement]);

  const carrierOnly = agent === 'glm';
  const lockReference = agent === 'dsh' && (state.status === 'current' || state.status === 'update-available');
  const canStart = !carrierOnly && isOwner && (lockReference || state.status === 'update-available' || state.status === 'unverified' || mayRetryAfterFreshStatus(state));
  const needsOperator = state.reason === 'recovery_failed';
  const noRollback = state.reason === 'rollback-unavailable' || state.reason === 'rollback_unavailable';
  const needsFreshCheck = state.status === 'skipped-live' || (state.status === 'failed' && !noRollback && (needsOperator || !state.retryReady));

  /**
   * Snapshot listing hashes every data store on the server (can be ~1GB, stalls
   * the event loop) and shares the owner-action rate limit — it must only run
   * on an explicit owner gesture, never on mount / never polled (qa release
   * condition on 01c31f990). Toggling the panel closed does not clear the
   * cached list; reopening re-fetches so a completed rollback/update is reflected.
   */
  const toggleRollbackPanel = () => {
    setRollbackPanelOpen((open) => {
      const next = !open;
      if (next) void loadSnapshots();
      return next;
    });
  };

  const crossing = isOwner && !carrierOnly ? state.crossing : undefined;
  const crossingWaitReason = crossing && !crossing.available && crossing.reason ? CROSSING_REASON_DEFAULTS[crossing.reason] : undefined;

  const latestSnapshot = snapshots && snapshots.length > 0
    ? snapshots.reduce((newest, entry) => (entry.createdAt >= newest.createdAt ? entry : newest))
    : null;
  const actionErrorText = actionError
    ? (actionError.code === 'STORE_ACCESS_UNPROVABLE'
        ? storeAccessUnprovableText(t, actionError.unchecked)
        : t(`harnessVersion.actionError.${actionError.code}`, {
            defaultValue: ACTION_ERROR_DEFAULTS[actionError.code] ?? t('harnessVersion.actionError.generic', { defaultValue: 'تعذّر تنفيذ الإجراء.' }),
          }))
    : '';
  // B-1468: a job that failed with STORE_ACCESS_UNPROVABLE carries the same
  // details in `job.error`; the 423 path above already says it, so no repeat.
  const jobErrorText = !actionError && state.status === 'failed' && state.reason === 'STORE_ACCESS_UNPROVABLE'
    ? storeAccessUnprovableText(t, state.unchecked)
    : '';

  return (
    <SettingsCard>
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-[15px] font-medium text-foreground">{t('harnessVersion.title', { defaultValue: 'إصدار الوكيل البرمجي' })}</h4>
            <p className="mt-1 text-[13px] leading-relaxed text-foreground">
              {state.status === 'checking' && t('harnessVersion.checking', { defaultValue: 'جارٍ التحقق من الإصدار…' })}
              {state.status === 'unknown' && t('harnessVersion.unknown', { defaultValue: 'تعذّر التحقق من الإصدار.' })}
              {state.status === 'no-cli' && t('harnessVersion.noCli', { defaultValue: 'لا توجد أداة سطر أوامر لهذا الوكيل البرمجي.' })}
              {state.status === 'managed-external' && (noRollback
                ? t('harnessVersion.rollbackUnavailableStatus', { defaultValue: 'التحديث غير متاح لأن الأداة لا تدعم الاسترجاع الآمن.' })
                : t('harnessVersion.managedExternal', { defaultValue: 'تُدار هذه الأداة من خارج نسّاج.' }))}
              {lockReference && t('harnessBatch.state.native')}
              {!lockReference && state.status === 'current' && t('harnessVersion.current', { defaultValue: 'تعمل بأحدث إصدار.' })}
              {state.status === 'unverified' && t('harnessVersion.unverified', { defaultValue: 'تعذّر التحقق من أحدث إصدار.' })}
              {!lockReference && state.status === 'update-available' && t('harnessVersion.available', { defaultValue: 'يتوفر إصدار أحدث.' })}
              {state.status === 'pinned-refused' && t('harnessVersion.pinned', { defaultValue: 'قفل الإصدار المفعَّل يمنع التحديث.' })}
              {state.status === 'skipped-live' && (state.reason === 'live_gate_unverifiable'
                ? t('harnessVersion.liveGateUnverifiable', { defaultValue: 'تعذّر التحقق من خلوّ الأداة من جلسات نشطة؛ أعد المحاولة لاحقاً.' })
                : t('harnessVersion.liveBusy', { defaultValue: 'توجد جلسة نشطة؛ أعد التحقق بعد انتهائها.' }))}
              {state.status === 'failed' && (needsOperator ? t('harnessVersion.recoveryFailed', { defaultValue: 'تعذّر الاسترجاع الآمن؛ يلزم تدخّل يدوي.' }) : noRollback ? t('harnessVersion.rollbackUnavailable', { defaultValue: 'فشل التحديث ولا يتوفر استرجاع تلقائي.' }) : t('harnessVersion.failed', { defaultValue: 'فشل التحديث.' }))}
              {state.status === 'succeeded' && t('harnessVersion.succeeded', { defaultValue: 'اكتمل التحديث.' })}
              {state.status === 'noop' && t('harnessVersion.noop', { defaultValue: 'تعمل بأحدث إصدار.' })}
              {state.status === 'rolled-back' && t('harnessVersion.rolledBack', { defaultValue: 'فشل التحديث وأُعيدت النسخة السابقة تلقائياً.' })}
              {state.status === 'rollback-failed' && t('harnessVersion.rollbackFailed', { defaultValue: 'فشل الاسترجاع التلقائي؛ يلزم تدخّل المالك.' })}
              {busy.has(state.status) && t(`harnessVersion.phase.${state.phase ?? 'queued'}`, { defaultValue: state.phase ?? 'queued' })}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {state.version && <bdi dir="ltr" className="rounded-md bg-muted px-2 py-1 font-mono text-[13px] text-foreground">{state.version}</bdi>}
            {lockReference && state.latestVersion && <span className="text-[13px]">{t('harnessBatch.lockVersion')} <bdi dir="ltr">{state.latestVersion}</bdi></span>}
            {agent !== 'dsh' && state.latestVersion && state.latestVersion !== state.version && <bdi dir="ltr" className="font-mono text-[13px] text-foreground">→ {state.latestVersion}</bdi>}
          </div>
        </div>

        <HarnessIntegrationUpdateLine update={state.integrationUpdate} isOwner={isOwner} onCleared={checkNow} />

        {busy.has(state.status) && <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={state.progressPercent ?? 0} aria-label={t('harnessVersion.progress', { defaultValue: 'تقدّم التحديث' })} className="h-2 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-primary transition-[width] motion-reduce:transition-none" style={{ width: `${state.progressPercent ?? 0}%` }} /></div>}

        {state.drift?.detected && (
          <HarnessWarningLine testId="harness-drift">
            {t('harnessVersion.drift.from', { defaultValue: 'تغيّر الإصدار من' })}{' '}
            <bdi dir="ltr" className="font-mono">{state.drift.from}</bdi>{' '}
            {t('harnessVersion.drift.to', { defaultValue: 'إلى' })}{' '}
            <bdi dir="ltr" className="font-mono">{state.drift.to}</bdi>{' '}
            {t('harnessVersion.drift.outside', { defaultValue: 'خارج نسّاج' })}
            {state.drift.at && <>{' · '}{t('harnessVersion.drift.date', { defaultValue: `في ${state.drift.at.slice(0, 10)}`, date: state.drift.at.slice(0, 10) })}</>}
          </HarnessWarningLine>
        )}

        {/* Same warning-line pattern as drift above (no separate boxed callout). */}
        {isOwner && !carrierOnly && state.notices?.dataNotBackedUp && (
          <HarnessWarningLine testId="harness-notice-dataNotBackedUp">
            {t('harnessVersion.notices.dataNotBackedUp', { defaultValue: 'لا تُنسخ بيانات هذه الأداة احتياطياً قبل التحديث.' })}
          </HarnessWarningLine>
        )}
        {isOwner && !carrierOnly && state.notices?.selfUpdating && (
          <HarnessWarningLine testId="harness-notice-selfUpdating">
            {t('harnessVersion.notices.selfUpdating', { defaultValue: 'قد تُحدِّث الأداة نفسها خارج نسّاج.' })}
          </HarnessWarningLine>
        )}

        <div className="flex flex-wrap gap-2">
          {(state.status === 'unknown' || state.status === 'unverified' || needsFreshCheck) && <Button type="button" size="sm" variant="outline" onClick={checkNow}><RefreshCw className="me-2 h-4 w-4" aria-hidden />{t('harnessVersion.recheck', { defaultValue: 'إعادة التحقق' })}</Button>}
          {openCenter && <Button type="button" onClick={() => openCenter(agent)}>{t('maintenance.openUpdates')}</Button>}
          {canStart && <Button type="button" size="sm" onClick={() => void startUpdate()} disabled={submitting}>{t(mayRetryAfterFreshStatus(state) ? 'harnessVersion.retry' : 'harnessVersion.update', { defaultValue: mayRetryAfterFreshStatus(state) ? 'إعادة المحاولة' : 'تحديث' })}</Button>}
          {isOwner && !carrierOnly && state.restoreCompatible && (
            <Button type="button" size="sm" variant="outline" onClick={() => void startRestoreCompatible()} disabled={submitting}>
              {t('harnessVersion.restoreCompatible.button', { defaultValue: `استرجاع الإصدار ${state.restoreCompatible.version}`, version: state.restoreCompatible.version })}
            </Button>
          )}
          {crossing?.available && (
            <Button type="button" size="sm" variant="outline" onClick={() => void startCrossing()} disabled={submitting}>
              {t('harnessVersion.crossing.button', { defaultValue: `الانتقال إلى OpenCode ${crossing.toVersion}`, version: crossing.toVersion })}
            </Button>
          )}
          {isOwner && !carrierOnly && (state.status === 'rollback-failed' || needsOperator) && (
            <>
              <Button type="button" size="sm" variant="outline" onClick={() => void startRecovery('retry')} disabled={submitting}>
                {t('harnessVersion.recovery.retry', { defaultValue: 'إعادة محاولة الاسترجاع' })}
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => void startRecovery('acknowledge')} disabled={submitting}>
                {t('harnessVersion.recovery.acknowledge', { defaultValue: 'تأكيد' })}
              </Button>
            </>
          )}
          {isOwner && !carrierOnly && (
            <Button type="button" size="sm" variant="ghost" aria-expanded={rollbackPanelOpen} onClick={toggleRollbackPanel}>
              {t('harnessVersion.rollback.panelToggle', { defaultValue: 'خيارات الاسترجاع' })}
            </Button>
          )}
        </div>

        {isOwner && !carrierOnly && state.restoreCompatible && !state.restoreCompatible.verified && (
          <p className="text-[12px] leading-snug text-muted-foreground">
            {t('harnessVersion.restoreCompatible.unverified', { defaultValue: 'لم يُجرَّب هذا الاسترجاع على هذا الخادم بعد.' })}
          </p>
        )}

        {crossingWaitReason && (
          <p className="text-[12px] leading-snug text-muted-foreground" data-testid="harness-crossing-wait">
            {t('harnessVersion.crossing.available', { defaultValue: `OpenCode ${crossing!.toVersion} متاح.`, version: crossing!.toVersion })}{' '}
            {t(`harnessVersion.crossing.reason.${crossing!.reason}`, { defaultValue: crossingWaitReason })}
          </p>
        )}

        {isOwner && !carrierOnly && rollbackPanelOpen && (
          snapshots === null
            ? <p className="text-[13px] text-muted-foreground">{t('harnessVersion.rollback.loading', { defaultValue: 'جارٍ تحميل نسخ الاسترجاع…' })}</p>
            : latestSnapshot
              ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={submitting}
                    onClick={() => void startRollback(latestSnapshot.jobId, rollbackWithData ? 'binary+data' : 'binary')}
                  >
                    {t('harnessVersion.rollback.button', { defaultValue: 'الرجوع إلى ما قبل آخر تحديث' })}
                  </Button>
                  <label className="flex min-h-11 items-center gap-1.5 text-[13px] text-foreground">
                    <input type="checkbox" checked={rollbackWithData} onChange={(event) => setRollbackWithData(event.target.checked)} disabled={submitting} />
                    {t('harnessVersion.rollback.withData', { defaultValue: 'مع البيانات' })}
                  </label>
                </div>
                )
              : <p className="text-[13px] text-muted-foreground">{t('harnessVersion.rollback.none', { defaultValue: 'لا توجد نسخة استرجاع لهذه الأداة.' })}</p>
        )}

        {actionError && <p role="alert" className="text-[13px] text-destructive">{actionErrorText}</p>}
        {jobErrorText && <p role="alert" className="text-[13px] text-destructive">{jobErrorText}</p>}

        {state.log && state.log.length > 0 && <details className="rounded-md border border-border"><summary className="flex min-h-11 cursor-pointer items-center gap-2 px-3 py-2 text-[13px] font-medium text-foreground"><ChevronDown className="h-4 w-4" aria-hidden />{t('harnessVersion.logs', { defaultValue: 'سجلّ التحديث' })}</summary><pre dir="ltr" aria-live="off" className="max-h-48 overflow-auto border-t border-border bg-muted p-3 text-start font-mono text-[13px] text-foreground">{state.log.slice(-200).join('\n')}</pre></details>}
        <span className="sr-only" aria-live="polite" aria-atomic="true">{announcement !== previousAnnouncement.current ? announcement : ''}</span>
        {carrierOnly && <p className="text-[13px] leading-relaxed text-foreground">{t('harnessVersion.glmManagedNote', { defaultValue: 'يعمل GLM عبر OpenCode ويُحدَّث معه.' })}</p>}
        {!canMaintain && <p className="text-[13px] text-foreground">{t('harnessVersion.ownerOnly', { defaultValue: 'التحديث متاح للمالك ومدير النظام.' })}</p>}
        {isOwner && state.manualOnly && <p className="text-[13px] text-muted-foreground">{t('harnessVersion.manualOnlyNote', { defaultValue: 'لا يشملها التحديث التلقائي؛ تُحدَّث يدوياً.' })}</p>}
      </div>
      {confirmation && (
        <HarnessUpdateConfirmDialog
          confirmation={confirmation}
          submitting={submitting}
          onConfirm={(acks) => void confirmPending(acks)}
          onCancel={cancelConfirmation}
          onRefresh={() => void refreshConfirmation()}
        />
      )}
    </SettingsCard>
  );
}
