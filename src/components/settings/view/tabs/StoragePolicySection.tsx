/**
 * StoragePolicySection — عمر المحادثة وحدود صورها وملفاتها المرفقة، في مكان واحد.
 *
 * لماذا الثلاثة معاً: في ذهن المالك سؤالٌ واحد — «كم أحتفظ، وبأي حجم؟». وفصلُ
 * عمر المحادثة عن حدود صورها يجعل نصف الجواب في شاشة ونصفه في أخرى.
 *
 * **الحذف التلقائي لنسّاج وحده، وبالقاعدة نفسها لكل الأدوات (ADR-259).** المدّة
 * تُحفظ في `app_config` ولا تُكتب في إعداد أي محرّك؛ الخادم يكنس مرة يومياً ما
 * تجاوزها، ويستثني ما نجّمه أي عضو. يحلّ هذا محلّ قاعدة «لا كانس موازٍ» في
 * ADR-100 ومحلّ زرّ «التنفيذ الآن» الذي كان يسرد المحادثات ويحذفها من المتصفح.
 *
 * **لا حذف قبل كلمة المالك (D4).** يعرض القسم ما كان سيُحذف الآن مفصّلاً حسب
 * الأداة، وما يُستثنى ولماذا، ولا يبدأ الحذف إلا بعد عبارةٍ مكتوبة مربوطة بالعدد
 * والمدّة. تقصير المدّة أو تجاوز حدّ الأمان يعيدان طلب التأكيد.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, HardDrive, Loader2, ShieldCheck, Trash2 } from 'lucide-react';

import {
  ATTACHMENT_MAX_MB_LIMIT,
  DEFAULT_ATTACHMENT_MAX_MB,
  RetentionSweepRefused,
  confirmRetentionSweep,
  disarmRetentionSweep,
  fetchRetentionSweep,
  fetchStoragePolicy,
  publishStoragePolicy,
  saveStoragePolicy,
  type CountsByProvider,
  type RetentionSweepStatus,
  type StoragePolicy,
} from '../../../../utils/storagePolicy';
import { cn } from '../../../../lib/utils';
import { Button } from '../../../../shared/view/ui';
import SettingsCard from '../SettingsCard';
import SettingsGroup from '../SettingsGroup';
import SettingsRow from '../SettingsRow';
import SettingsSection from '../SettingsSection';
import StatusBadge from '../StatusBadge';
import { typedConfirmDialog } from '../../../../shared/dialogs/dialogService';
import { hardDeleteErrorMessage, phraseForLanguage } from '../../../../shared/dialogs/hardDelete';
import { retentionRunPhrases } from '../../../../../shared/delete-confirm-phrase';

/**
 * نفس صنف المنسدلات في تبويب المظهر (`UiFontPicker`, `AppearanceSettingsTab`)
 * — سطحُ تحكّمٍ واحد عبر الإعدادات كلّها لا ثلاثة أشكال لثلاث شاشات.
 */
const SELECT_CLASS =
  'w-full touch-manipulation rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** مدى مدّة الاحتفاظ بالأيام؛ يطابق تقييد الخادم في `/api/system/storage-policy`. */
const RETENTION_MIN_DAYS = 7;
const RETENTION_MAX_DAYS = 365;
/** حدود الصور؛ تطابق `STORAGE_POLICY_BOUNDS` في `server/routes/system.js` حرفياً. */
const IMAGE_MB_BOUNDS = { min: 1, max: 25 };
const IMAGE_COUNT_BOUNDS = { min: 1, max: 50 };
/** حجم الملف المرفق الواحد؛ يطابق `STORAGE_POLICY_BOUNDS.attachmentMaxMb` في الخادم. */
const ATTACHMENT_MB_BOUNDS = { min: 1, max: ATTACHMENT_MAX_MB_LIMIT };

/** أسماء الأدوات أعلامٌ لا تُترجم؛ معرّفٌ مجهول يُعرض كما هو. */
const HARNESS_LABEL: Record<string, string> = {
  claude: 'Claude', cursor: 'Cursor', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode',
  qwen: 'Qwen', kimi: 'Kimi', deepseek: 'DeepSeek', glm: 'GLM', hermes: 'Hermes', sakana: 'Sakana',
  dsh: 'DeepSeek Harness',
};

/** أسباب الاستثناء بترتيب العرض؛ المنجَّمة أولاً لأنها وعد المالك. */
const KEPT_REASONS = ['starred', 'busy', 'scheduled', 'badDate'] as const;

/** رموزٌ معناها «العدد الذي رأيتَه لم يعد صالحاً»: يُعاد العرض ولا يُحذف شيء. */
const STALE_PREVIEW_CODES = new Set(['RETENTION_PREVIEW_CHANGED', 'INVALID_RETENTION_CUTOFF']);

const MODE_TONE = { dry_run: 'warning', armed: 'success', held: 'warning' } as const;

type BoundedNumberInputProps = {
  value: number;
  min: number;
  max: number;
  label: string;
  unit: string;
  disabled: boolean;
  onCommit: (next: number) => void;
};

/**
 * حقل عدد صحيح بمسودّة محلية: يُحفظ عند المغادرة أو Enter فقط إن كان صحيحاً
 * داخل المدى، وإلا تعود المسودّة للقيمة المحفوظة ولا يُرسل شيء للخادم.
 */
function BoundedNumberInput({ value, min, max, label, unit, disabled, onCommit }: BoundedNumberInputProps) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);

  const commit = () => {
    const parsed = Number(draft);
    const valid = draft.trim() !== '' && Number.isInteger(parsed) && parsed >= min && parsed <= max;
    if (!valid) {
      setDraft(String(value));
      return;
    }
    if (parsed !== value) onCommit(parsed);
  };

  return (
    <div className="flex items-center gap-2 sm:w-56">
      <input
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={1}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
        }}
        aria-label={label}
        disabled={disabled}
        className={cn(SELECT_CLASS, 'min-w-0 flex-1')}
      />
      <span className="shrink-0 text-sm text-muted-foreground" aria-hidden="true">
        {unit}
      </span>
    </div>
  );
}

/** Non-zero entries, largest first, so the busiest tool is read first. */
function nonZero(counts: CountsByProvider | undefined): Array<[string, number]> {
  return Object.entries(counts ?? {})
    .filter(([, count]) => typeof count === 'number' && count > 0)
    .sort((a, b) => b[1] - a[1]);
}

type CountListProps = { title: string; hint?: string; entries: Array<[string, string, number]> };

/** A titled list of `label → count`; renders nothing when every count is zero. */
function CountList({ title, hint, entries }: CountListProps) {
  if (entries.length === 0) return null;
  return (
    <div className="space-y-1">
      <p className="text-[13px] font-medium leading-relaxed text-foreground">{title}</p>
      {hint && <p className="text-[13px] leading-relaxed text-muted-foreground">{hint}</p>}
      {/* عرضٌ محدود: الاسم ورقمه متجاوران لا على طرفَي لوحٍ عريض. */}
      <ul aria-label={title} className="max-w-sm space-y-0.5">
        {entries.map(([key, label, count]) => (
          <li key={key} className="flex items-baseline justify-between gap-4 text-[13px] leading-relaxed">
            <span className="text-foreground">{label}</span>
            <span className="tabular-nums text-muted-foreground">{count}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const harnessEntries = (counts: CountsByProvider | undefined): Array<[string, string, number]> =>
  nonZero(counts).map(([id, count]) => [id, HARNESS_LABEL[id] ?? id, count]);

type SweepPreviewProps = { t: TFunction; preview: NonNullable<RetentionSweepStatus['preview']>; days: number; closedDays?: number | null };

/** What a run would delete now, by tool, and what it keeps and why (counts only). */
function SweepPreview({ t, preview, days, closedDays }: SweepPreviewProps) {
  const kept: Array<[string, string, number]> = KEPT_REASONS
    .map((reason): [string, string, number] => [reason, t(`retentionSweep.kept.${reason}`), preview.skipped?.[reason] ?? 0])
    .filter(([, , count]) => count > 0);
  return (
    <div className="space-y-3">
      <p className="text-[13px] leading-relaxed text-foreground">
        {t(closedDays ? 'retentionSweep.closedPreview' : 'retentionSweep.preview', { count: preview.total, days, closedDays })}
      </p>
      <CountList title={t('retentionSweep.byProvider')} entries={harnessEntries(preview.byProvider)} />
      <CountList title={t('retentionSweep.keptTitle')} entries={kept} />
      <CountList
        title={t('retentionSweep.storeBlocked')}
        hint={t('retentionSweep.storeBlockedHint')}
        entries={harnessEntries(preview.storeBlockedByProvider)}
      />
      <CountList
        title={t('retentionSweep.noStore')}
        hint={t('retentionSweep.noStoreHint')}
        entries={harnessEntries(preview.noStoreByProvider)}
      />
      <CountList
        title={t('retentionSweep.notListed')}
        hint={t('retentionSweep.notListedHint')}
        entries={harnessEntries(preview.notListedByProvider)}
      />
    </div>
  );
}

/** One line for the last run; a run held by the cap names that instead of counts. */
function lastRunLine(t: TFunction, run: NonNullable<RetentionSweepStatus['lastRun']>, language: string | undefined) {
  const time = Date.parse(run.at);
  const at = Number.isFinite(time)
    ? new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }).format(time)
    : run.at;
  // Each outcome says what happened: a dry run or a held run deleted nothing on purpose.
  switch (run.outcome) {
    case 'dry_run': return t('retentionSweep.lastRun.dry_run', { at, count: run.eligible });
    case 'held_cap': return t('retentionSweep.lastRun.held_cap', { at });
    case 'policy_invalid': return t('retentionSweep.lastRun.policy_invalid', { at });
    case 'stopped': return t('retentionSweep.lastRun.stopped', { at, deleted: run.deleted, failed: run.failed });
    default: return t('retentionSweep.lastRun.done', {
      at, deleted: run.deleted, skippedFreshFile: run.skippedFreshFile, failed: run.failed,
    });
  }
}

type SweepPanelProps = {
  t: TFunction;
  language: string | undefined;
  status: RetentionSweepStatus;
  busy: boolean;
  notice: string | null;
  onConfirm: () => void;
  onDisarm: () => void;
};

/** The server sweep: state, dry-run preview, the one-time typed go, and the stop switch. */
function RetentionSweepPanel({ t, language, status, busy, notice, onConfirm, onDisarm }: SweepPanelProps) {
  const { mode, holdReason, preview, retentionDays, lastRun, enginePin } = status;
  const canConfirm = mode !== 'armed' && holdReason !== 'policy_invalid'
    && preview !== null && retentionDays !== null && Boolean(status.cutoff);
  const total = preview?.total ?? 0;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <StatusBadge tone={MODE_TONE[mode] ?? 'warning'}>{t(`retentionSweep.mode.${mode}`)}</StatusBadge>
        {busy && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />}
      </div>
      {holdReason && (
        <p className="text-[13px] leading-relaxed text-foreground">
          {t(`retentionSweep.hold.${holdReason}`, holdReason === 'cap_exceeded' ? { cap: status.cap } : undefined)}
        </p>
      )}
      {preview && retentionDays !== null && <SweepPreview t={t} preview={preview} days={retentionDays} closedDays={status.closedRetentionDays} />}
      {lastRun && (
        <p className="text-[13px] leading-relaxed text-muted-foreground">{lastRunLine(t, lastRun, language)}</p>
      )}
      {enginePin && !enginePin.ok && (
        <p className="flex items-start gap-2 text-[13px] leading-relaxed text-warning">
          <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" aria-hidden="true" />
          <span>{t('retentionSweep.enginePinFailed', enginePin.userFiles)}</span>
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {canConfirm && (
          <Button variant="destructive" size="sm" onClick={onConfirm} disabled={busy}>
            <Trash2 aria-hidden="true" />
            {total > 0 ? t('retentionSweep.confirmButton', { count: total }) : t('retentionSweep.armButton')}
          </Button>
        )}
        {/* Held (cap or invalid period) may still be armed underneath: the stop switch stays. */}
        {mode !== 'dry_run' && (
          <Button variant="outline" size="sm" onClick={onDisarm} disabled={busy}>
            <ShieldCheck aria-hidden="true" />
            {t('retentionSweep.disarmButton')}
          </Button>
        )}
      </div>
      {notice && (
        <p className="text-[13px] leading-relaxed text-muted-foreground" role="status">{notice}</p>
      )}
    </div>
  );
}

/** Maps a refused sweep request to the message the owner acts on. */
function sweepErrorMessage(t: TFunction, err: unknown): string {
  const code = err instanceof RetentionSweepRefused ? err.code : null;
  if (code && STALE_PREVIEW_CODES.has(code)) return t('retentionSweep.previewChanged');
  if (code === 'RETENTION_POLICY_UNAVAILABLE') return t('storagePolicy.retentionInvalid');
  if (err instanceof RetentionSweepRefused && err.status === 403) return t('storagePolicy.saveForbidden');
  return hardDeleteErrorMessage(t, code) ?? t('retentionSweep.actionFailed');
}

/**
 * Asks for the typed phrase bound to the shown N and D; null when cancelled or
 * when the status has no preview to confirm. The server re-checks both at `cutoff`.
 */
async function askForGo(t: TFunction, language: string | undefined, status: RetentionSweepStatus) {
  const { preview, retentionDays: days, closedRetentionDays: closedDays, cutoff } = status;
  if (!preview || typeof days !== 'number' || !cutoff) return null;
  const count = preview.total;
  const typed = await typedConfirmDialog({
    title: t('retentionSweep.confirmTitle'),
    message: t(closedDays ? 'retentionSweep.closedConfirm' : 'retentionSweep.confirmMessage', { count, days, closedDays }),
    phrase: phraseForLanguage(retentionRunPhrases(count, days, closedDays), language),
    counts: { sessions: count, teamMessages: 0, peerMessages: 0, scheduled: 0 },
    confirmLabel: t('hardDelete.confirm', { ns: 'common' }),
  });
  return typed === null ? null : { count, olderThanDays: days, cutoff, confirm: typed, ...(closedDays ? { closedRetentionDays: closedDays } : {}) };
}

/** The sweep's state and its two owner actions; reloads after every request. */
function useRetentionSweep(t: TFunction, language: string | undefined, setError: (message: string | null) => void) {
  const [sweep, setSweep] = useState<RetentionSweepStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setSweep(await fetchRetentionSweep());
      setLoadFailed(false);
    } catch {
      setSweep(null);
      setLoadFailed(true);
    }
  }, []);

  const run = async (action: () => Promise<string | null>) => {
    setBusy(true);
    setNotice(null);
    try {
      const message = await action();
      if (message === null) return;
      setError(null);
      setNotice(message);
    } catch (err) {
      setError(sweepErrorMessage(t, err));
    } finally {
      setBusy(false);
    }
  };

  const confirm = () => run(async () => {
    const request = sweep ? await askForGo(t, language, sweep) : null;
    if (request === null) return null;
    try {
      await confirmRetentionSweep(request);
    } finally {
      await reload();
    }
    return t('retentionSweep.started');
  });

  const disarm = () => run(async () => {
    try {
      await disarmRetentionSweep();
    } finally {
      await reload();
    }
    return t('retentionSweep.disarmed');
  });

  return { sweep, loadFailed, busy, notice, reload, confirm, disarm };
}

/** A separate duration applies to closed sessions until they reopen. */
function ClosedRetentionRow({ policy, disabled, save }: {
  policy: StoragePolicy;
  disabled: boolean;
  save: (patch: Partial<StoragePolicy>) => Promise<StoragePolicy | null>;
}) {
  const { t } = useTranslation('settings');
  const { closedRetentionDays: days, closedRetentionDaysInvalid: corrupt } = policy;
  const enabled = days != null || Boolean(corrupt);
  const [draft, setDraft] = useState(corrupt ? '' : String(days ?? 7));
  useEffect(() => setDraft(corrupt ? '' : String(days ?? 7)), [days, corrupt]);
  const value = Number(draft);
  const invalid = enabled && (!Number.isInteger(value) || value < 1 || value > RETENTION_MAX_DAYS);
  const update = async (next: number | null) => {
    if (!await save({ closedRetentionDays: next })) setDraft(corrupt ? '' : String(days ?? 7));
  };

  return (
    <div className="space-y-1 py-2.5">
      <div className="flex items-center gap-1 text-[13px] text-foreground sm:gap-2 sm:text-sm">
        <label className="flex min-h-11 items-center gap-2 font-medium">
          <input type="checkbox" checked={enabled} disabled={disabled}
            aria-describedby="closed-retention-hint" className="size-4 shrink-0 accent-primary"
            onChange={() => void update(enabled ? null : value)} />
          {t('storagePolicy.closedLabel')}
        </label>
        <input type="number" inputMode="numeric" min={1} max={RETENTION_MAX_DAYS} step={1}
          value={draft} disabled={disabled || !enabled} className={cn(SELECT_CLASS, 'ms-auto w-16 shrink-0 px-1 sm:w-20 sm:px-2 disabled:opacity-60')}
          aria-label={t('storagePolicy.closedDays')} aria-invalid={invalid}
          aria-describedby={invalid ? 'closed-retention-error' : 'closed-retention-hint'}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => { if (!invalid && value !== days) void update(value); }}
          onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
        <span>{t('storagePolicy.daysUnit')}</span>
      </div>
      <p id="closed-retention-hint" className="text-[13px] leading-relaxed text-muted-foreground">
        {t(enabled ? 'storagePolicy.closedHint' : 'storagePolicy.closedOff')}
      </p>
      {invalid && <p role="alert" id="closed-retention-error" className="text-sm text-danger">{t('storagePolicy.closedInvalid')}</p>}
    </div>
  );
}

/** Owner controls for retention and upload limits. */
export default function StoragePolicySection() {
  const { t, i18n } = useTranslation('settings');
  const [policy, setPolicy] = useState<StoragePolicy | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** مسودّة حقل الأيام؛ تُحفظ عند مغادرة الحقل أو Enter لا مع كل ضغطة. */
  const [retentionDraft, setRetentionDraft] = useState('');
  const retentionSave = useRef<Promise<StoragePolicy | null> | null>(null);
  const sweep = useRetentionSweep(t, i18n?.language, setError);
  const reloadSweep = sweep.reload;

  const load = useCallback(async () => {
    try {
      const next = await fetchStoragePolicy();
      publishStoragePolicy(next);
      setPolicy(next);
      setRetentionDraft(next.retentionDays === null ? '' : String(next.retentionDays));
      // B-2032: a corrupt stored period is shown as missing, never as a number.
      setError(next.retentionDaysInvalid ? t('storagePolicy.retentionInvalid') : null);
    } catch {
      setError(t('storagePolicy.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
    void reloadSweep();
  }, [load, reloadSweep]);

  const save = async (patch: Partial<StoragePolicy>) => {
    setSaving(true);
    try {
      const next = await saveStoragePolicy(patch);
      if (patch.retentionDays !== undefined && patch.retentionDays !== next.retentionDays) {
        throw new Error('Retention mismatch');
      }
      if (patch.closedRetentionDays !== undefined && patch.closedRetentionDays !== next.closedRetentionDays) {
        throw new Error('Closed retention mismatch');
      }
      setPolicy(next);
      setError(next.retentionDaysInvalid ? t('storagePolicy.retentionInvalid') : null);
      // A new period changes what the sweep would delete and may ask for a new go.
      if (patch.retentionDays !== undefined || patch.closedRetentionDays !== undefined) await reloadSweep();
      return next;
    } catch (err) {
      // سبب الفشل يغيّر ما يفعله المستخدم: صلاحية ناقصة ≠ عطل خادم.
      const forbidden = err instanceof Error && err.message === '403';
      setError(
        forbidden
          ? t('storagePolicy.saveForbidden')
          : t('storagePolicy.saveFailed'),
      );
      return null;
    } finally {
      setSaving(false);
    }
  };

  /** Shares a pending blur write, and refuses an invalid duration without saving. */
  const commitRetention = async () => {
    if (retentionSave.current) return;
    const days = Number(retentionDraft);
    if (!policy || !Number.isInteger(days) || days < RETENTION_MIN_DAYS || days > RETENTION_MAX_DAYS) {
      setError(t('storagePolicy.invalidDays'));
      return;
    }
    if (days === policy.retentionDays) return;
    retentionSave.current = save({ retentionDays: days });
    try {
      await retentionSave.current;
    } finally {
      retentionSave.current = null;
    }
  };

  const inputsDisabled = saving || sweep.busy || !policy;

  return (
    <SettingsSection
      boxed
      icon={HardDrive}
      title={t('storagePolicy.title')}
      description={t('storagePolicy.description')}
    >
      {loading ? (
        <div className="flex items-center justify-center gap-2 py-6 text-[13px] leading-relaxed text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          {t('commandBoardSettings.loading')}
        </div>
      ) : (
        <div className="space-y-4 py-2">
          <div className="flex items-center justify-between gap-2">
            <StatusBadge>{t('commandBoardSettings.savesImmediately')}</StatusBadge>
            {saving && (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" aria-hidden="true" />
            )}
          </div>

          {error && (
            <SettingsCard tone="danger">
              <p className="text-[13px] leading-relaxed text-danger" role="alert">
                {error}
              </p>
            </SettingsCard>
          )}

          {/* التحذير قبل الحقل لا بعده: الحذف الذي تسمح به المدّة لا رجعة فيه،
              فيُقرأ الأثر قبل أن يُصنع. */}
          <SettingsCard tone="warning">
            <p className="flex items-start gap-2 text-[13px] leading-relaxed text-foreground">
              <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0 text-warning" aria-hidden="true" />
              <span>
                {t('storagePolicy.warning')}
              </span>
            </p>
          </SettingsCard>

          <SettingsGroup>
            <SettingsRow
              label={t('storagePolicy.retentionLabel')}
              description={t('storagePolicy.retentionHint')}
            >
              <input
                type="number"
                inputMode="numeric"
                min={RETENTION_MIN_DAYS}
                max={RETENTION_MAX_DAYS}
                step={1}
                value={retentionDraft}
                onChange={(event) => setRetentionDraft(event.target.value)}
                onBlur={() => void commitRetention()}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.currentTarget.blur();
                }}
                aria-label={t('storagePolicy.retentionLabel')}
                disabled={inputsDisabled}
                className={cn(SELECT_CLASS, 'sm:w-56')}
              />
            </SettingsRow>

            {policy && <ClosedRetentionRow
              policy={policy} disabled={inputsDisabled} save={save} />}

            <SettingsRow
              stacked
              label={t('retentionSweep.label')}
              description={t('retentionSweep.hint')}
            >
              {sweep.sweep ? (
                <RetentionSweepPanel
                  t={t}
                  language={i18n?.language}
                  status={sweep.sweep}
                  busy={sweep.busy || saving}
                  notice={sweep.notice}
                  onConfirm={() => void sweep.confirm()}
                  onDisarm={() => void sweep.disarm()}
                />
              ) : sweep.loadFailed ? (
                <p className="text-[13px] leading-relaxed text-danger">{t('retentionSweep.loadFailed')}</p>
              ) : (
                <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />
              )}
            </SettingsRow>

            <SettingsRow
              label={t('storagePolicy.imageMbLabel')}
            >
              <BoundedNumberInput
                value={policy?.imageMaxMb ?? 5}
                {...IMAGE_MB_BOUNDS}
                label={t('storagePolicy.imageMbLabel')}
                unit={t('storagePolicy.imageMbUnit')}
                disabled={inputsDisabled}
                onCommit={(imageMaxMb) => void save({ imageMaxMb })}
              />
            </SettingsRow>

            <SettingsRow
              label={t('storagePolicy.imageCountLabel')}
              description={t('storagePolicy.imageCountHint')}
            >
              <BoundedNumberInput
                value={policy?.imageMaxCount ?? 15}
                {...IMAGE_COUNT_BOUNDS}
                label={t('storagePolicy.imageCountLabel')}
                unit={t('storagePolicy.imageCountUnit')}
                disabled={inputsDisabled}
                onCommit={(imageMaxCount) => void save({ imageMaxCount })}
              />
            </SettingsRow>

            <SettingsRow
              label={t('storagePolicy.attachmentMbLabel')}
              description={t('storagePolicy.attachmentMbHint')}
            >
              <BoundedNumberInput
                value={policy?.attachmentMaxMb ?? DEFAULT_ATTACHMENT_MAX_MB}
                {...ATTACHMENT_MB_BOUNDS}
                label={t('storagePolicy.attachmentMbLabel')}
                unit={t('storagePolicy.attachmentMbUnit')}
                disabled={inputsDisabled}
                onCommit={(attachmentMaxMb) => void save({ attachmentMaxMb })}
              />
            </SettingsRow>
          </SettingsGroup>
        </div>
      )}
    </SettingsSection>
  );
}
