import { AlertTriangle, ChevronDown, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import type { AgentProvider } from '../../../../types/types';
import { useOptionalAuth } from '../../../../../auth/context/AuthContext';
import { isolateBidi } from '../../../../../quick-settings-panel/subscriptionHelpers';
import { isInstallableHarness, type HarnessUpdateOffer } from '../../../../../../../shared/harness-install.contract';
import type { HarnessSnapshotSummary, HarnessStoreHolder } from '../../../../../../../shared/harness-update.contract';
import { mayRetryAfterFreshStatus, normalizeHarnessProvider } from '../../../../../../hooks/harnessVersionMapping';
import { useHarnessInstallOffers, type HarnessOffersState } from '../../../../../../hooks/useHarnessInstallOffers';
import { useHarnessVersion } from '../../../../../../hooks/useHarnessVersion';
import { Button } from '../../../../../../shared/view/ui';
import { useSettingsNavigation } from '../../../SettingsNavigationContext';
import SettingsCard from '../../../SettingsCard';

import HarnessCommandLine from './content/HarnessCommandLine';
import HarnessIntegrationUpdateLine from './HarnessIntegrationUpdateLine';
import HarnessUpdateConfirmDialog from './HarnessUpdateConfirmDialog';

const busy = new Set(['queued', 'running']);
const terminal = new Set(['succeeded', 'failed', 'skipped-live', 'pinned-refused', 'noop', 'rolled-back', 'rollback-failed']);

/** Fallback text per refusal code; STORE_IN_USE names the programs when the server sent them (`storeInUseText`). */
const ACTION_ERROR_DEFAULTS: Record<string, string> = {
  STORE_IN_USE: 'الأداة تستخدم ملفات بياناتها الآن؛ أغلقها ثم أعد المحاولة.',
  INSUFFICIENT_STORAGE: 'المساحة المتاحة لا تكفي لتحديث آمن.',
  CROSSING_UNAVAILABLE: 'الانتقال إلى OpenCode 2 غير متاح الآن.',
  CROSSING_ROLLBACK_NEEDS_DATA: 'رُحِّلت بيانات عضو إلى OpenCode 2؛ اختر «مع البيانات».',
  RESTORE_COMPATIBLE_CROSSED: 'OpenCode 2 مثبّت بالفعل. اختر نسخة احتياطية متوافقة معه.',
  ROLLBACK_GENERATION_CHANGED: 'هذه النسخة من جيل آخر من OpenCode، فلا يمكن الرجوع إليها الآن. اختر نسخة احتياطية متوافقة مع OpenCode 2.',
};

/** ADR-268: why the OpenCode 2 crossing is shown but not offered (other reasons show nothing). */
const CROSSING_REASON_DEFAULTS: Record<string, string> = {
  release_unsupported: 'هذا الإصدار من نسّاج لا يشغّله بعد.',
  bridge_missing: 'ينتظر تحديث nassaj-core.',
  platform_unsupported: 'لا توجد نسخة مثبّتة لهذا الجهاز.',
  data_home_override: 'يضبط الخادم XDG_DATA_HOME خاصاً به؛ أزِله أولاً.',
};

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** STORE_IN_USE with the programs to close (bidi-isolated LTR tokens), shared by the 423 refusal and a failed job. */
function storeInUseText(t: Translate, holders: HarnessStoreHolder[] | undefined): string {
  if (!holders) return t('harnessVersion.actionError.STORE_IN_USE', { defaultValue: ACTION_ERROR_DEFAULTS.STORE_IN_USE });
  const programs = holders.map(({ pid, comm }) => isolateBidi(`${comm} (pid ${pid})`)).join(t('vendors.listSeparator', { defaultValue: ' · ' }));
  return t('harnessVersion.actionError.STORE_IN_USE_BY', {
    programs, defaultValue: 'ملفات بيانات الأداة مفتوحة الآن في: {{programs}}. أغلق ما ذُكر ثم أعد المحاولة.',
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

/** How this computer updates the agent, where the answer is not Nassaj's own button (ADR-276 D10 point 8). */
function UpdateOfferLine({ offers, offer }: { offers: HarnessOffersState & { reload: () => void }; offer: HarnessUpdateOffer | undefined }) {
  const { t } = useTranslation('settings');
  if (offers.status === 'failed') {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p role="alert" className="text-[13px] leading-relaxed text-foreground">{t('harnessVersion.offer.failed')}</p>
        <Button type="button" size="sm" variant="outline" onClick={offers.reload}>
          <RefreshCw className="me-2 h-4 w-4" aria-hidden />{t('harnessInstall.retry')}
        </Button>
      </div>
    );
  }
  if (!offer || offer.state === 'button') return null;
  return (
    <div className="space-y-2">
      <p className="text-[13px] leading-relaxed text-foreground">{t(`harnessVersion.offer.${offer.state}`)}</p>
      {offer.state === 'terminal' && <HarnessCommandLine command={offer.command} />}
    </div>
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
  const carrierOnly = agent === 'glm';
  const provider = normalizeHarnessProvider(agent);
  const offeredId = !carrierOnly && isInstallableHarness(provider) ? provider : null;
  const offers = useHarnessInstallOffers(canMaintain && offeredId !== null);
  const updateOffer = offeredId ? offers.offers?.harnesses[offeredId].update : undefined;
  const isUpdatedElsewhere = updateOffer !== undefined && updateOffer.state !== 'button';
  const centerLink = canMaintain && !viewerRole ? navigation?.openHarnessUpdates : undefined;
  const openCenter = isUpdatedElsewhere ? undefined : centerLink;
  const isOwner = canMaintain && !centerLink;
  /** Update, restore, rollback and the OpenCode 2 move all need the update capability of this computer. */
  const canAct = isOwner && (offeredId === null || updateOffer?.state === 'button');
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

  const lockReference = agent === 'dsh' && (state.status === 'current' || state.status === 'update-available');
  const canStart = !carrierOnly && canAct && (lockReference || state.status === 'update-available' || state.status === 'unverified' || mayRetryAfterFreshStatus(state));
  const newGeneration = state.reason === 'new-generation' && (state.status === 'unverified' || state.status === 'new-generation');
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

  const crossing = canAct && !carrierOnly ? state.crossing : undefined;
  const crossingWaitReason = crossing && !crossing.available && crossing.reason ? CROSSING_REASON_DEFAULTS[crossing.reason] : undefined;

  // ADR-275 I2: a failed move's copy is its own choice. The oldest one is offered: a later copy may hold converted data.
  const crossingOffer = snapshots?.filter((entry) => entry.crossingDataOffer)
    .reduce<HarnessSnapshotSummary | null>((oldest, entry) => (oldest && oldest.createdAt <= entry.createdAt ? oldest : entry), null) ?? null;
  const latestSnapshot = snapshots?.filter((entry) => !entry.crossingDataOffer)
    .reduce<HarnessSnapshotSummary | null>((newest, entry) => (newest && newest.createdAt > entry.createdAt ? newest : entry), null) ?? null;
  // ADR-275: the server says which snapshots can return data (the OpenCode 2 crossing, or one of an older version).
  const dataRestorable = latestSnapshot?.dataRestorable === true;
  const rollbackScope = dataRestorable && rollbackWithData ? 'binary+data' : 'binary';
  const actionErrorText = actionError
    ? (actionError.code === 'STORE_IN_USE'
        ? storeInUseText(t, actionError.holders)
        : t(`harnessVersion.actionError.${actionError.code}`, {
            defaultValue: ACTION_ERROR_DEFAULTS[actionError.code] ?? t('harnessVersion.actionError.generic', { defaultValue: 'تعذّر تنفيذ الإجراء.' }),
          }))
    : '';
  // A job refused under the lease carries the same names in `job.error`; the 423 path above already says it.
  const jobErrorText = !actionError && state.status === 'failed' && state.reason === 'STORE_IN_USE'
    ? storeInUseText(t, state.holders)
    : '';
  // ADR-275 I2: the move failed, but a member's data was already converted. Its copy goes back only on the owner's word.
  const crossingDataOffered = canAct && state.status === 'rolled-back' && state.reason === 'CROSSING_DATA_RESTORE_OFFERED';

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
              {state.status === 'managed-external' && !isUpdatedElsewhere && (noRollback
                ? t('harnessVersion.rollbackUnavailableStatus', { defaultValue: 'التحديث غير متاح لأن الأداة لا تدعم الاسترجاع الآمن.' })
                : t('harnessVersion.managedExternal', { defaultValue: 'تُدار هذه الأداة من خارج نسّاج.' }))}
              {lockReference && t('harnessBatch.state.native')}
              {!lockReference && state.status === 'current' && t('harnessVersion.current', { defaultValue: 'تعمل بأحدث إصدار.' })}
              {newGeneration && t('harnessVersion.newGeneration', { defaultValue: 'صدر جيل جديد من هذه الأداة، ولا يُثبَّت تلقائياً.' })}
              {state.status === 'unverified' && !newGeneration && t('harnessVersion.unverified', { defaultValue: 'تعذّر التحقق من أحدث إصدار.' })}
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
          {/* "old → new" is one left-to-right run; the lock reference has an Arabic label instead. */}
          <div dir={lockReference ? undefined : 'ltr'} className="flex items-center gap-2">
            {state.version && <bdi dir="ltr" className="rounded-md bg-muted px-2 py-1 font-mono text-[13px] text-foreground">{state.version}</bdi>}
            {lockReference && state.latestVersion && <span className="text-[13px]">{t('harnessBatch.lockVersion')} <bdi dir="ltr">{state.latestVersion}</bdi></span>}
            {agent !== 'dsh' && state.latestVersion && state.latestVersion !== state.version && <bdi dir="ltr" className="font-mono text-[13px] text-foreground">→ {state.latestVersion}</bdi>}
          </div>
        </div>

        {canMaintain && <UpdateOfferLine offers={offers} offer={state.version ? updateOffer : undefined} />}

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
        {canAct && !carrierOnly && state.notices?.dataNotBackedUp && (
          <HarnessWarningLine testId="harness-notice-dataNotBackedUp">
            {t('harnessVersion.notices.dataNotBackedUp', { defaultValue: 'لا تُنسخ بيانات هذه الأداة احتياطياً قبل التحديث.' })}
          </HarnessWarningLine>
        )}
        {isOwner && !carrierOnly && state.notices?.selfUpdating && (
          <HarnessWarningLine testId="harness-notice-selfUpdating">
            {t('harnessVersion.notices.selfUpdating', { defaultValue: 'قد تُحدِّث الأداة نفسها خارج نسّاج.' })}
          </HarnessWarningLine>
        )}

        {crossingDataOffered && (
          <HarnessWarningLine testId="harness-crossing-data-offered">
            {t('harnessVersion.crossing.dataRestoreOffered', { defaultValue: 'حُوّلت بيانات عضو إلى صيغة OpenCode 2 قبل فشل الانتقال، ولم نستبدلها. لإعادة نسختها السابقة افتح «خيارات الاسترجاع». وتُحفظ البيانات المستبدلة جانباً 7 أيام.' })}
          </HarnessWarningLine>
        )}

        <div className="flex flex-wrap gap-2">
          {(state.status === 'unknown' || state.status === 'unverified' || newGeneration || needsFreshCheck) && <Button type="button" size="sm" variant="outline" onClick={checkNow}><RefreshCw className="me-2 h-4 w-4" aria-hidden />{t('harnessVersion.recheck', { defaultValue: 'إعادة التحقق' })}</Button>}
          {openCenter && <Button type="button" onClick={() => openCenter(agent)}>{t('maintenance.openUpdates')}</Button>}
          {canStart && <Button type="button" size="sm" onClick={() => void startUpdate()} disabled={submitting}>{t(mayRetryAfterFreshStatus(state) ? 'harnessVersion.retry' : 'harnessVersion.update', { defaultValue: mayRetryAfterFreshStatus(state) ? 'إعادة المحاولة' : 'تحديث' })}</Button>}
          {canAct && !carrierOnly && state.restoreCompatible && (
            <Button type="button" size="sm" variant="outline" onClick={() => void startRestoreCompatible()} disabled={submitting}>
              {t('harnessVersion.restoreCompatible.button', { defaultValue: `استرجاع الإصدار ${state.restoreCompatible.version}`, version: state.restoreCompatible.version })}
            </Button>
          )}
          {crossing?.available && (
            <Button type="button" size="sm" variant="outline" onClick={() => void startCrossing()} disabled={submitting}>
              {t('harnessVersion.crossing.button', { defaultValue: `الانتقال إلى OpenCode ${crossing.toVersion}`, version: crossing.toVersion })}
            </Button>
          )}
          {canAct && !carrierOnly && (state.status === 'rollback-failed' || needsOperator) && (
            <>
              <Button type="button" size="sm" variant="outline" onClick={() => void startRecovery('retry')} disabled={submitting}>
                {t('harnessVersion.recovery.retry', { defaultValue: 'إعادة محاولة الاسترجاع' })}
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => void startRecovery('acknowledge')} disabled={submitting}>
                {t('harnessVersion.recovery.acknowledge', { defaultValue: 'تأكيد' })}
              </Button>
            </>
          )}
          {canAct && !carrierOnly && (
            <Button type="button" size="sm" variant="ghost" aria-expanded={rollbackPanelOpen} onClick={toggleRollbackPanel}>
              {t('harnessVersion.rollback.panelToggle', { defaultValue: 'خيارات الاسترجاع' })}
            </Button>
          )}
        </div>

        {canAct && !carrierOnly && state.restoreCompatible && !state.restoreCompatible.verified && (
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

        {canAct && !carrierOnly && rollbackPanelOpen && (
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
                    onClick={() => void startRollback(latestSnapshot.jobId, rollbackScope)}
                  >
                    {t('harnessVersion.rollback.button', { defaultValue: 'الرجوع إلى ما قبل آخر تحديث' })}
                  </Button>
                  {dataRestorable && (
                    <label className="flex min-h-11 items-center gap-1.5 text-[13px] text-foreground">
                      <input type="checkbox" checked={rollbackWithData} onChange={(event) => setRollbackWithData(event.target.checked)} disabled={submitting} />
                      {t('harnessVersion.rollback.withData', { defaultValue: 'مع البيانات' })}
                    </label>
                  )}
                  {rollbackScope === 'binary' && (
                    <p className="basis-full text-[12px] leading-snug text-muted-foreground" data-testid="harness-rollback-program-only">
                      {t('harnessVersion.rollback.programOnly', { defaultValue: 'يعود البرنامج وحده إلى إصداره السابق. تبقى محادثاتك كما هي. وقد يتعذّر الإرسال في بعضها بالإصدار الأقدم حتى تُحدِّث الأداة مرة أخرى.' })}
                    </p>
                  )}
                </div>
                )
              : !crossingOffer && <p className="text-[13px] text-muted-foreground">{t('harnessVersion.rollback.none', { defaultValue: 'لا توجد نسخة استرجاع لهذه الأداة.' })}</p>
        )}

        {canAct && !carrierOnly && rollbackPanelOpen && crossingOffer && (
          <div className="flex flex-wrap items-center gap-2" data-testid="harness-crossing-offer">
            <Button
              type="button"
              size="smWrap"
              variant="outline"
              disabled={submitting}
              onClick={() => void startRollback(crossingOffer.jobId, 'binary+data')}
            >
              {t('harnessVersion.crossing.dataRestoreButton', { defaultValue: 'استرجاع محادثات ما قبل الانتقال إلى OpenCode 2' })}
            </Button>
            <p className="basis-full text-[12px] leading-snug text-muted-foreground">
              {t('harnessVersion.crossing.dataRestoreNote', {
                version: isolateBidi(crossingOffer.fromVersion ?? '1'),
                date: isolateBidi(new Date(crossingOffer.createdAt).toISOString().slice(0, 10)),
                expires: isolateBidi(new Date(crossingOffer.expiresAt).toISOString().slice(0, 10)),
                defaultValue: 'نسخة محفوظة بتاريخ {{date}} قبل انتقال لم يكتمل، وتبقى محفوظة حتى {{expires}}. يعود OpenCode إلى الإصدار {{version}}، ولا تتغيّر إلا البيانات التالفة أو التي حوّلها OpenCode 2. وسترى العدد قبل التأكيد.',
              })}
            </p>
          </div>
        )}

        {actionError && <p role="alert" className="text-[13px] text-destructive">{actionErrorText}</p>}
        {jobErrorText && <p role="alert" className="text-[13px] text-destructive">{jobErrorText}</p>}

        {state.log && state.log.length > 0 && <details className="rounded-md border border-border"><summary className="flex min-h-11 cursor-pointer items-center gap-2 px-3 py-2 text-[13px] font-medium text-foreground"><ChevronDown className="h-4 w-4" aria-hidden />{t('harnessVersion.logs', { defaultValue: 'سجلّ التحديث' })}</summary><pre dir="ltr" aria-live="off" className="max-h-48 overflow-auto border-t border-border bg-muted p-3 text-start font-mono text-[13px] text-foreground">{state.log.slice(-200).join('\n')}</pre></details>}
        <span className="sr-only" aria-live="polite" aria-atomic="true">{announcement !== previousAnnouncement.current ? announcement : ''}</span>
        {carrierOnly && <p className="text-[13px] leading-relaxed text-foreground">{t('harnessVersion.glmManagedNote', { defaultValue: 'يعمل GLM عبر OpenCode ويُحدَّث معه.' })}</p>}
        {!canMaintain && <p className="text-[13px] text-foreground">{t('harnessVersion.ownerOnly', { defaultValue: 'التحديث متاح للمالك ومدير النظام.' })}</p>}
        {canAct && state.manualOnly && <p className="text-[13px] text-muted-foreground">{t('harnessVersion.manualOnlyNote', { defaultValue: 'لا يشملها التحديث التلقائي؛ تُحدَّث يدوياً.' })}</p>}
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
