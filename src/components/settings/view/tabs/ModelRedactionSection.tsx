/**
 * ModelRedactionSection — «إخفاء الأسرار عن نماذج الذكاء» (T-1801 M5، ADR-236).
 *
 * مفتاح المالك وحده: مفعَّل افتراضياً، وإطفاؤه يمرّ بتأكيد صريح. يعرض حالة
 * مجموعة البصمات (آخر تحديث، غير مهيّأة، قديمة، فشل التحقق) وعدّادات الخطّاف في
 * آخر 24 ساعة، ومدى الحماية لكل جسد والثغرات المعلنة كما هي. لا قيمة سرّية تصل
 * الواجهة: الخادم يعيد أعداداً ورموزاً فقط.
 * T-2189 (ADR-236 U15): هنا وحده تفاصيل التنبيهات البسيطة مع خطوة الإصلاح، وشرح ما يحميه
 * كل وكيل (حدود الوكيل لا تظهر شارةً في رأس الجلسة).
 */
import { useState } from 'react';
import { AlertTriangle, ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { guardGapsFor, type RedactionCoverage } from '../../../../../shared/model-redaction-coverage';
import { Alert, AlertDescription } from '../../../../shared/view/ui';
import { useAuth } from '../../../auth';
import { useModelRedaction } from '../../hooks/useModelRedaction';
import type { ModelRedactionFailure, ModelRedactionView } from '../../hooks/useModelRedaction';
import SettingsCard from '../SettingsCard';
import SettingsConfirmDialog from '../SettingsConfirmDialog';
import SettingsGroup from '../SettingsGroup';
import SettingsRow from '../SettingsRow';
import SettingsSection from '../SettingsSection';
import SettingsToggle from '../SettingsToggle';
import StatusBadge from '../StatusBadge';

const NOTE_CLASS = 'text-[13px] leading-relaxed text-muted-foreground';

/** Product names: the same in every language. */
const HOOK_STATES = new Set(['ok', 'not_installed', 'drift', 'unknown']);

/** A state this build does not know reads as unknown, never as ok. */
const hookState = (view: ModelRedactionView) =>
  view.claudeHook && HOOK_STATES.has(view.claudeHook.state) ? view.claudeHook.state : 'unknown';

const HARNESS_LABEL: Record<string, string> = {
  claude: 'Claude', opencode: 'OpenCode', glm: 'GLM', kimi: 'Kimi', qwen: 'Qwen',
  dsh: 'DeepSeek Harness', codex: 'Codex', antigravity: 'Antigravity',
};

type DisplayLevel = RedactionCoverage | 'off' | 'uncertain';

const LEVEL_TONE: Record<DisplayLevel, 'success' | 'warning' | 'danger' | 'neutral'> = {
  off: 'neutral', uncertain: 'warning',
  enforced: 'success', best_effort: 'warning', unenforced: 'danger',
};

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** Codex / agy whose redaction hook does not ship here (they are best effort only when it does). */
const NATIVE_HOOK_HARNESSES = ['codex', 'antigravity'];

/** T-2189: owner lines for the degraded reasons the header only marks with a quiet dot. */
function degradedLines(view: ModelRedactionView, t: Translate): string[] {
  const lines: string[] = [];
  const missingHook = (view.coverage ?? [])
    .filter(({ harness, level }) => NATIVE_HOOK_HARNESSES.includes(harness) && level === 'unenforced')
    .map(({ harness }) => HARNESS_LABEL[harness] ?? harness);
  if (view.enabled && missingHook.length > 0) lines.push(t('modelRedaction.warnings.nativeHook', { harnesses: missingHook.join(', ') }));
  if (view.missingGuards?.length) lines.push(t('modelRedaction.warnings.coreGuards', { guards: view.missingGuards.join(', ') }));
  return lines;
}

/** The warning lines for the node state, in reading order. */
function warningLines(view: ModelRedactionView, t: Translate) {
  const lines: string[] = [];
  if (!view.status.provisioned) lines.push(t('modelRedaction.warnings.unprovisioned'));
  else if (view.status.stale) lines.push(t('modelRedaction.warnings.stale'));
  if (view.status.provisioned && !view.status.macOk) lines.push(t('modelRedaction.warnings.integrity'));
  if (!view.switchMacOk) lines.push(t('modelRedaction.warnings.switchMac'));
  const state = hookState(view);
  // T-2273: once enforced, a problem found means that Claude is not started, not that it runs unprotected.
  const refuses = view.enabled && Boolean(view.claudeStart?.armedAt) && Boolean(view.claudeHook?.problems.length);
  if (state !== 'ok') lines.push(t(`modelRedaction.warnings.claudeHook.${refuses ? 'armed' : state}`));
  if (view.events?.readable === false) lines.push(t('modelRedaction.warnings.eventsUnreadable'));
  return [...lines, ...degradedLines(view, t)];
}

function WarningCard({ lines }: { lines: string[] }) {
  if (lines.length === 0) return null;
  return (
    <SettingsCard tone="warning">
      <ul className="space-y-1.5 text-[13px] leading-relaxed text-foreground">
        {lines.map((line) => (
          <li key={line} className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
            <span>{line}</span>
          </li>
        ))}
      </ul>
    </SettingsCard>
  );
}

/** Last refresh, value count and the 24 h hook counts. */
function Facts({ view }: { view: ModelRedactionView }) {
  const { t, i18n } = useTranslation('settings');
  const when = view.status.updatedAt
    ? new Date(view.status.updatedAt).toLocaleString(i18n.language)
    : t('modelRedaction.never');
  const events = view.events;
  return (
    <div className="space-y-1">
      <p className={NOTE_CLASS}>{t('modelRedaction.lastRefresh', { when, count: view.status.count })}</p>
      {events && (
        <ul className={`${NOTE_CLASS} flex flex-wrap gap-x-4 gap-y-1`} aria-label={t('modelRedaction.events.title', { hours: events.windowHours })}>
          <li>{t('modelRedaction.events.redacted', { count: events.redacted })}</li>
          <li>{t('modelRedaction.events.withheld', { count: events.withheld })}</li>
          <li>{t('modelRedaction.events.deadline', { count: events.deadline })}</li>
          <li>{t('modelRedaction.events.writeDenied', { count: events.writeDenied ?? 0 })}</li>
        </ul>
      )}
    </div>
  );
}

/** Which cause and fix explains a problem code (server claude-hook-drift.js, claude-redaction-gate.js). */
const CAUSES: Array<[RegExp, string]> = [
  [/^(redact|guard)_entry_/, 'entries'], [/^bundle_/, 'bundle'], [/^binary_missing:node$/, 'node'], [/^binary_missing:/, 'tools'],
  [/^hooks_disabled$/, 'hooks_disabled'], [/^settings_env$/, 'settings_env'],[/^foreign_output_hook$/, 'foreign_hook'], [/^check_failed:/, 'check'],
  [/^host_set_stale$/, 'stale_list'], [/^host_set_/, 'secret_list'], [/^self_test:deadline$/, 'busy'], [/^self_test:/, 'self_test'],
];
const causeOf = (code: string) => CAUSES.find(([pattern]) => pattern.test(code))?.[1] ?? 'other';

/** T-2273: every cause found once, with how to fix it and the codes behind it for support. */
function ClaudeProblems({ problems }: { problems: string[] }) {
  const { t } = useTranslation('settings');
  if (problems.length === 0) return null;
  return (
    <ul className="list-disc space-y-2 ps-5 text-[13px] leading-relaxed text-foreground" aria-label={t('modelRedaction.claudeHook.problems')}>
      {[...new Set(problems.map(causeOf))].map((cause) => (
        <li key={cause}>
          <p>{t(`modelRedaction.claudeHook.causes.${cause}.cause`)}</p>
          <p className={NOTE_CLASS}>{t(`modelRedaction.claudeHook.causes.${cause}.fix`)}</p>
          <p className={`${NOTE_CLASS} flex flex-wrap gap-x-3`}>
            {problems.filter((code) => causeOf(code) === cause)
              .map((code) => <bdi key={code} dir="ltr" className="break-all font-mono">{code}</bdi>)}
          </p>
        </li>
      ))}
    </ul>
  );
}

/** T-2273: since when Claude is not started without the check, or not yet. */
function ClaudeStart({ view }: { view: ModelRedactionView }) {
  const { t, i18n } = useTranslation('settings');
  if (!view.enabled || !view.claudeStart) return null;
  const { armedAt } = view.claudeStart;
  return (
    <p className={NOTE_CLASS}>
      {armedAt
        ? t('modelRedaction.claudeStart.armed', { when: new Date(armedAt).toLocaleString(i18n.language) })
        : t('modelRedaction.claudeStart.notYet')}
    </p>
  );
}

/** The Claude hook check (M6): state, time, and each problem with its cause and fix. */
function ClaudeHook({ view }: { view: ModelRedactionView }) {
  const { t, i18n } = useTranslation('settings');
  const state = hookState(view);
  const checkedAt = view.claudeHook?.checkedAt;
  const problems = view.claudeHook?.problems ?? [];
  return (
    <div className="space-y-1">
      <p className="flex flex-wrap items-center gap-2 text-[13px] font-medium text-foreground">
        <span>{t('modelRedaction.claudeHook.title')}</span>
        <StatusBadge tone={state === 'ok' ? 'success' : 'danger'}>{t(`modelRedaction.claudeHook.states.${state}`)}</StatusBadge>
      </p>
      {checkedAt && (
        <p className={NOTE_CLASS}>
          {t('modelRedaction.claudeHook.checkedAt', { when: new Date(checkedAt).toLocaleString(i18n.language) })}
        </p>
      )}
      <ClaudeStart view={view} />
      <ClaudeProblems problems={problems} />
    </div>
  );
}

// The API reports harness capability separately from the switch and the active host set.
function displayLevel({ switchMacOk, enabled, status }: ModelRedactionView, level: RedactionCoverage): DisplayLevel {
  if (switchMacOk !== true) return 'uncertain';
  if (enabled === false) return 'off';
  if (enabled !== true || status.enabled !== true || status.provisioned !== true
    || status.macOk !== true || status.stale !== false) return 'uncertain';
  return level;
}

/** One harness: its level, a plain sentence on what it protects, and the tools no guard checks. */
function CoverageRow({ harness, level }: { harness: string; level: DisplayLevel }) {
  const { t } = useTranslation('settings');
  const known = Object.prototype.hasOwnProperty.call(LEVEL_TONE, level) ? level : 'unenforced';
  return (
    <li className="space-y-0.5">
      <p className="flex items-center gap-1.5 text-[13px] text-foreground">
        <span>{HARNESS_LABEL[harness] ?? harness}</span>
        <StatusBadge tone={LEVEL_TONE[known]}>{t(`modelRedaction.coverage.levels.${known}`)}</StatusBadge>
      </p>
      <p className={NOTE_CLASS}>{t(`modelRedaction.coverage.explain.${known}`)}</p>
      {guardGapsFor(harness).map((gap) => <p key={gap} className={NOTE_CLASS}>{t(`modelRedaction.coverage.guardGaps.${gap}`)}</p>)}
    </li>
  );
}

/** Per-harness level and explanation, and the declared gaps (ADR-236 §5, T-2189). */
function Coverage({ view }: { view: ModelRedactionView }) {
  const { t } = useTranslation('settings');
  if (!view.coverage?.length) return null;
  return (
    <div className="space-y-2">
      <p className="text-[13px] font-medium text-foreground">{t('modelRedaction.coverage.title')}</p>
      <ul className="space-y-2">
        {view.coverage.map(({ harness, level }) => <CoverageRow key={harness} harness={harness} level={displayLevel(view, level)} />)}
      </ul>
      {view.gaps && view.gaps.length > 0 && (
        <div>
          <p className={NOTE_CLASS}>{t('modelRedaction.gaps.title')}</p>
          <ul className={`${NOTE_CLASS} list-disc space-y-0.5 ps-5`}>
            {view.gaps.map((gap) => <li key={gap}>{t(`modelRedaction.gaps.${gap}`)}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}

type SwitchRowProps = { view: ModelRedactionView; busy: boolean; onChange: (next: boolean) => void };

function SwitchRow({ view, busy, onChange }: SwitchRowProps) {
  const { t } = useTranslation('settings');
  return (
    <SettingsGroup>
      <SettingsRow
        label={t('modelRedaction.switchLabel')}
        description={t(view.enabled ? 'modelRedaction.stateOn' : 'modelRedaction.stateOff')}
      >
        <SettingsToggle
          checked={view.enabled}
          onChange={onChange}
          ariaLabel={t('modelRedaction.switchLabel')}
          disabled={busy}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}

function LoadedBody({ view, busy, error, onChange }: SwitchRowProps & { error: ModelRedactionFailure | null }) {
  const { t } = useTranslation('settings');
  return (
    <div className="space-y-4">
      <WarningCard lines={warningLines(view, t)} />
      {!view.enabled && (
        <SettingsCard tone="danger">
          <p className="text-[13px] leading-relaxed text-foreground">{t('modelRedaction.offNotice')}</p>
        </SettingsCard>
      )}
      <SwitchRow view={view} busy={busy} onChange={onChange} />
      {error && (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertDescription>{t(`modelRedaction.errors.${error}`)}</AlertDescription>
        </Alert>
      )}
      <Facts view={view} />
      <ClaudeHook view={view} />
      <Coverage view={view} />
    </div>
  );
}

/** Owner-only section of the System tab; renders nothing for anyone else. */
export default function ModelRedactionSection() {
  const { user } = useAuth();
  const isOwner = user?.role === 'owner';
  const { t } = useTranslation('settings');
  const { view, isLoading, loadFailed, save } = useModelRedaction(isOwner);
  const [confirmOff, setConfirmOff] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ModelRedactionFailure | null>(null);

  if (!isOwner) return null;

  const apply = async (enabled: boolean) => {
    setConfirmOff(false);
    setBusy(true);
    setError(await save(enabled));
    setBusy(false);
  };
  const onChange = (next: boolean) => {
    setError(null);
    if (next) void apply(true);
    else setConfirmOff(true);
  };

  return (
    <SettingsSection boxed icon={ShieldCheck} title={t('modelRedaction.title')} description={t('modelRedaction.description')}>
      {view ? (
        <LoadedBody view={view} busy={busy} error={error} onChange={onChange} />
      ) : (
        <p className={NOTE_CLASS}>{t(isLoading && !loadFailed ? 'modelRedaction.loading' : 'modelRedaction.loadFailed')}</p>
      )}
      {confirmOff && (
        <SettingsConfirmDialog
          alert
          destructive
          title={t('modelRedaction.confirmOff.title')}
          confirmLabel={t('modelRedaction.confirmOff.confirm')}
          cancelLabel={t('modelRedaction.confirmOff.cancel')}
          onConfirm={() => void apply(false)}
          onCancel={() => setConfirmOff(false)}
        >
          <p>{t('modelRedaction.confirmOff.message')}</p>
        </SettingsConfirmDialog>
      )}
    </SettingsSection>
  );
}
