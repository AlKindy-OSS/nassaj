import { useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, CalendarClock, Loader2, Pencil, RefreshCcw, ShieldAlert, Trash2, X } from 'lucide-react';

import { useHarnessAvailabilitySnapshot } from '../../../../stores/harnessAvailabilityStore';
import { useUiPreferences } from '../../../../hooks/useUiPreferences';
import { Button, Dialog, DialogContent, DialogTitle, PromptInputButton } from '../../../../shared/view/ui';
import { getProviderDisplayName } from '../../constants/providerCapabilities';
import {
  correctedScheduleOptions, scheduledOptionRepairs, type OptionField, type ScheduledMessage,
} from '../../hooks/useScheduledMessages';
import { autoAsksLikeDefault, isUnattendedRiskMode, permissionModeDotClass, permissionModeLabelKey, permissionModeStatusKey } from '../../utils/permissionModeDisplay';

import { COMPOSER_ICON_BUTTON_CLASS } from './composerToolbarStyles';

const MIN_DELAY_MS = 60_000;
const MAX_DELAY_MS = 30 * 24 * 60 * 60 * 1000;

function toLocalFields(date: Date): { date: string; time: string } {
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  const [day, time] = shifted.toISOString().split('T');
  return { date: day, time: time.slice(0, 5) };
}

/** The repair picker's label key for one field. */
const REPAIR_TITLE_KEYS: Record<OptionField, string> = {
  effort: 'effortMode.selector.title',
  coordinationLevel: 'coordinationLevel.selectorTitle',
  permissionMode: 'codex.permissionMode',
};

/** The i18n key naming one value of a repair field (the composer bar's own labels). */
function repairValueKey(field: OptionField, value: string): string {
  if (field === 'effort') return value === 'auto' ? 'scheduled.automatic' : `effortMode.modes.${value}.name`;
  if (field === 'permissionMode') return permissionModeLabelKey(value);
  return `coordinationLevel.levels.${value}.short`;
}

/** Server refusals the dialog names in plain words; anything else is a generic save failure. */
const SAVE_ERROR_KEYS: Readonly<Record<string, string>> = {
  unsupported_permission_mode: 'scheduled.errors.unsupportedPermissionMode',
};

function fromLocalFields(date: string, time: string): Date | null {
  const value = new Date(`${date}T${time}:00`);
  return Number.isNaN(value.getTime()) ? null : value;
}

/**
 * B-2043: the permission mode a scheduled message runs with, unattended, in the
 * composer bar's own label and dot. A mode that will not stop to ask takes the warning tone.
 * `withPrefix` adds a screen-reader-only "Permission mode:" where no visible label sits beside it.
 */
export function ScheduledPermissionMode({ mode, provider, withPrefix = true, className = '' }: {
  mode: unknown;
  provider: string | undefined;
  withPrefix?: boolean;
  className?: string;
}) {
  const { t } = useTranslation('chat');
  const status = permissionModeStatusKey(provider, mode, useHarnessAvailabilitySnapshot());
  const risky = isUnattendedRiskMode(mode, provider);
  const tone = risky ? 'border-warning/30 bg-warning/10 text-warning' : 'border-border/60 bg-muted/60 text-muted-foreground';
  return (
    <span data-scheduled-permission-mode={typeof mode === 'string' && mode ? mode : 'default'} data-unattended-risk={risky ? 'true' : undefined}
      className={`inline-flex max-w-full items-center gap-1.5 rounded-full border font-medium ${tone} ${className}`}>
      <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${permissionModeDotClass(mode)}`} />
      {withPrefix && <span className="sr-only">{t('scheduled.permissionMode.label')}: </span>}
      {t(permissionModeLabelKey(mode))}{status && ` · ${t(status)}`}
    </span>
  );
}

/** The mode a schedule will run with, or null when it is unreadable or still awaiting a replacement. */
function scheduledRunMode(
  message: ScheduledMessage | null,
  composerMode: string | undefined,
  modeChoice: string | undefined,
  awaitingModeChoice: boolean,
): unknown {
  if (!message) return composerMode || null;
  if (message.invalidOptions) return null;
  if (awaitingModeChoice) return modeChoice || null;
  return message.options.permissionMode;
}

export function ScheduledMessagesPanel({
  messages,
  loading,
  busyId,
  error,
  errorKind,
  onEdit,
  onRetry,
  onCancel,
  onRefresh,
}: {
  messages: ScheduledMessage[];
  loading: boolean;
  busyId: string | null;
  error: string | null;
  errorKind?: 'load' | 'action' | null;
  onEdit: (message: ScheduledMessage) => void;
  onRetry: (id: string) => void;
  onCancel: (id: string) => void;
  onRefresh: () => void;
}) {
  const { t, i18n } = useTranslation('chat');
  useHarnessAvailabilitySnapshot(); // Re-evaluate repairs when the server changes transport.
  const language = i18n.language || 'en';
  if (!loading && !error && messages.length === 0) return null;
  return (
    <section className="mb-2 rounded-xl border border-border/70 bg-card/80 p-2.5 shadow-sm" aria-label={t('scheduled.panelTitle')}>
      <div className="flex items-center justify-between gap-2 px-1">
        <div className="flex min-w-0 items-center gap-2 text-xs font-semibold text-foreground">
          <CalendarClock aria-hidden="true" className="size-4 text-primary" />
          <span>{t('scheduled.panelTitle')}</span>
          {messages.length > 0 && <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-primary">{messages.length}</span>}
        </div>
        <button type="button" onClick={onRefresh} disabled={loading} className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={t('scheduled.refresh')}>
          <RefreshCcw aria-hidden="true" className={`size-3.5 ${loading ? 'animate-spin motion-reduce:animate-none' : ''}`} />
        </button>
      </div>
      {error && <div role="alert" className="mt-2 flex items-center gap-2 rounded-lg bg-destructive/10 px-2.5 py-2 text-xs text-destructive"><AlertCircle aria-hidden="true" className="size-4 shrink-0"/><span>{t(errorKind === 'action' ? 'scheduled.errors.save' : 'scheduled.errors.load')}</span></div>}
      <div className="mt-1.5 space-y-1.5">
        {messages.map((message) => {
          const busy = busyId === message.id;
          const needsRepair = scheduledOptionRepairs(message).length > 0;
          return (
            <article key={message.id} className="flex items-start gap-2 rounded-lg border border-border/50 bg-background/70 px-2.5 py-2">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${message.status === 'failed' ? 'bg-destructive/10 text-destructive' : 'bg-amber-500/10 text-amber-700 dark:text-amber-300'}`}>{t(`scheduled.status.${message.status}`)}</span>
                  <time dateTime={message.scheduledFor} className="text-[11px] text-muted-foreground">{new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(message.scheduledFor))}</time>
                  {!message.invalidOptions && <ScheduledPermissionMode mode={message.options.permissionMode} provider={message.provider} className="px-1.5 py-0.5 text-[10px]" />}
                </div>
                <p dir="auto" className={`mt-1 break-words text-start text-xs text-foreground/85 ${message.invalidOptions ? 'whitespace-pre-wrap' : 'line-clamp-2'}`}>{message.content}</p>
                {message.invalidOptions && <p className="mt-1 text-sm text-destructive">{t('scheduled.unreadableOptions')}</p>}
                {needsRepair && <Button type="button" size="sm" variant="outline" className="mt-2" disabled={busy} onClick={() => onEdit(message)}>{t('scheduled.fixOptions')}</Button>}
                {!message.invalidOptions && !needsRepair && message.status === 'failed' && message.lastErrorCode && <p className="mt-1 text-[11px] text-destructive">{t('scheduled.failureMessage')} (<bdi>{message.lastErrorCode}</bdi>)</p>}
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                {busy ? <Loader2 aria-hidden="true" className="m-1.5 size-3.5 animate-spin motion-reduce:animate-none"/> : <>
                  {!message.invalidOptions && !needsRepair && <button type="button" onClick={() => onEdit(message)} className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={t('scheduled.edit')}><Pencil aria-hidden="true" className="size-3.5"/></button>}
                  {!message.invalidOptions && !needsRepair && message.status === 'failed' && <button type="button" onClick={() => onRetry(message.id)} className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={t('scheduled.retry')}><RefreshCcw aria-hidden="true" className="size-3.5"/></button>}
                  <button type="button" onClick={() => onCancel(message.id)} className="rounded-md p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={t('scheduled.cancel')}><Trash2 aria-hidden="true" className="size-3.5"/></button>
                </>}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

export function ScheduleMessageButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  const { t } = useTranslation('chat');
  const { preferences } = useUiPreferences();
  if (preferences.hideSchedulingTools) return null;
  return <PromptInputButton type="button" onClick={onClick} disabled={disabled} className={COMPOSER_ICON_BUTTON_CLASS} tooltip={{ content: t('scheduled.open') }} aria-label={t('scheduled.open')}><CalendarClock /></PromptInputButton>;
}

export function ScheduleMessageDialog({
  open,
  message,
  initialContent,
  provider: composerProvider,
  permissionMode,
  credentialName,
  busy,
  onOpenChange,
  onSave,
}: {
  open: boolean;
  message: ScheduledMessage | null;
  initialContent: string;
  /** The composer's harness, which a new schedule runs on; an edited one keeps its own. */
  provider?: string;
  /** The composer bar's mode, which a new schedule carries (B-2043). */
  permissionMode?: string;
  /** ADR-273: the account the message will run on; absent where the server names none. */
  credentialName?: string;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (content: string, scheduledFor: string | undefined, options?: ScheduledMessage['options']) => Promise<void>;
}) {
  const { t, i18n } = useTranslation('chat');
  useHarnessAvailabilitySnapshot(); // Re-evaluate repairs when the server changes transport.
  const language = i18n.language || 'en';
  const direction = ['ar', 'fa', 'ur'].some((code) => language.toLowerCase().startsWith(code)) ? 'rtl' : 'ltr';
  const contentId = useId();
  const dateId = useId();
  const timeId = useId();
  const titleId = useId();
  const descriptionId = useId();
  const errorId = useId();
  const [choices, setChoices] = useState<Partial<Record<OptionField, string>>>({});
  const repairs = scheduledOptionRepairs(message);
  const repairing = repairs.length > 0;
  const options = repairing && message ? correctedScheduleOptions(message, choices) : undefined;
  const blocked = busy || message?.invalidOptions || options === null;
  const canRetry = repairing && message?.status === 'failed' && Date.parse(message.scheduledFor) <= Date.now();
  const modeRepair = repairs.find(({ field }) => field === 'permissionMode');
  const selectedMode = choices.permissionMode && modeRepair?.choices.includes(choices.permissionMode)
    ? choices.permissionMode : undefined;
  // A transport change can withdraw a pending replacement. If the picker
  // reappears, do not silently resurrect the prior request to bypass.
  useEffect(() => {
    if (choices.permissionMode && !selectedMode) {
      setChoices((current) => ({ ...current, permissionMode: undefined }));
    }
  }, [choices.permissionMode, selectedMode]);
  const runMode = scheduledRunMode(message, permissionMode, selectedMode, !!modeRepair);
  const provider = message?.provider ?? composerProvider;
  const [content, setContent] = useState('');
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [newSession, setNewSession] = useState(false);
  const [timeTouched, setTimeTouched] = useState(false);

  useEffect(() => {
    if (!open) return;
    const initialDate = message ? new Date(message.scheduledFor) : new Date(Date.now() + 60 * 60 * 1000);
    const fields = toLocalFields(initialDate);
    setChoices({});
    setNewSession(message?.options.sessionTarget === 'new');
    setContent(message?.content ?? initialContent);
    setDate(fields.date);
    setTime(fields.time);
    setFormError(null);
    setTimeTouched(false);
  }, [initialContent, message, open]);

  const selected = useMemo(() => fromLocalFields(date, time), [date, time]);
  const validationKey = !content.trim() ? 'scheduled.errors.empty'
    : !selected ? 'scheduled.errors.invalid'
      : selected.getTime() < Date.now() + MIN_DELAY_MS ? 'scheduled.errors.tooSoon'
        : selected.getTime() > Date.now() + MAX_DELAY_MS ? 'scheduled.errors.tooLate' : null;
  const pickPreset = (kind: '15m' | '1h' | 'evening' | 'tomorrow') => {
    const next = new Date();
    if (kind === '15m') next.setMinutes(next.getMinutes() + 15);
    if (kind === '1h') next.setHours(next.getHours() + 1);
    if (kind === 'evening') {
      next.setHours(20, 0, 0, 0);
      if (next.getTime() < Date.now() + MIN_DELAY_MS) next.setDate(next.getDate() + 1);
    }
    if (kind === 'tomorrow') {
      next.setDate(next.getDate() + 1);
      next.setHours(9, 0, 0, 0);
    }
    const fields = toLocalFields(next);
    setDate(fields.date);
    setTime(fields.time);
    setFormError(null);
    setTimeTouched(false);
  };
  const visibleError = formError ?? (timeTouched ? validationKey : null);
  const dateTimeError = visibleError === 'scheduled.errors.invalid'
    || visibleError === 'scheduled.errors.tooSoon'
    || visibleError === 'scheduled.errors.tooLate';
  const submit = async (retryNow = false) => {
    if (blocked || (retryNow && !canRetry)) return;
    if (!content.trim() || (!retryNow && (validationKey || !selected))) {
      setFormError(validationKey);
      return;
    }
    try {
      const scheduledFor = retryNow ? undefined : selected?.toISOString();
      const targetChanged = newSession !== (message?.options.sessionTarget === 'new');
      const updatedOptions = targetChanged
        ? { ...(options ?? message?.options), sessionTarget: newSession ? 'new' : 'current' }
        : options;
      const text = repairing ? content : content.trim();
      if (updatedOptions) await onSave(text, scheduledFor, updatedOptions);
      else await onSave(text, scheduledFor);
      onOpenChange(false);
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : '';
      setFormError(SAVE_ERROR_KEYS[code] ?? 'scheduled.errors.save');
    }
  };

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent
      className={`max-h-[90dvh] w-[calc(100vw-1rem)] max-w-lg overflow-y-auto rounded-2xl p-0 sm:w-full ${repairing ? 'flex flex-col' : ''}`}
      dir={direction}
      onFocus={(event) => {
        if (repairing && event.target === event.currentTarget) event.currentTarget.querySelector('select')?.focus();
      }}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
    >
      <div className="flex shrink-0 items-start justify-between gap-4 border-b border-border/70 px-5 py-4">
        <div>
          <DialogTitle id={titleId} className="not-sr-only text-base font-semibold">
            {t(repairing ? 'scheduled.fixOptions' : message ? 'scheduled.editTitle' : 'scheduled.title')}
          </DialogTitle>
          <p id={descriptionId} className="mt-1 text-sm text-muted-foreground">
            {repairing ? t('scheduled.replaceOptions', { provider: getProviderDisplayName(message?.provider) }) : t('scheduled.description')}
          </p>
        </div>
        <button type="button" onClick={() => onOpenChange(false)} className="rounded-md p-1.5 text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={t('scheduled.close')}><X aria-hidden="true" className="size-4"/></button>
      </div>
      <div className={`space-y-4 px-5 py-4 ${repairing ? 'min-h-32 overflow-y-auto' : ''}`}>
        {message?.invalidOptions && <p role="alert" className="text-sm text-destructive">{t('scheduled.unreadableOptions')}</p>}
        {repairing && message && <div className="grid gap-3 sm:grid-cols-2">
          {repairs.map(({ field, choices: available }) => {
            const id = `${contentId}-${field}`;
            const label = (value: string) => t(repairValueKey(field, value));
            return <div key={field} className="min-w-0 only:col-span-full">
              <label htmlFor={id} className="mb-1.5 block text-sm font-medium">
                {t(REPAIR_TITLE_KEYS[field])}
              </label>
              <select id={id} required disabled={busy} value={choices[field] ?? ''} aria-describedby={descriptionId}
                className="h-11 w-full rounded-lg border border-input bg-background px-2 text-base focus:outline-none focus:ring-2 focus:ring-ring sm:text-sm"
                onChange={(event) => {
                  setChoices({ ...choices, [field]: event.target.value });
                  setFormError(null);
                }}>
                <option value="" disabled>{t('scheduled.replaceValue', { value: label(String(message.options[field])) })}</option>
                {available.map((value) => <option key={value} value={value}>{label(value)}</option>)}
              </select>
            </div>;
          })}
        </div>}
        {runMode !== null && <div className="space-y-2">
          <p className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-medium">{t('scheduled.permissionMode.label')}</span>
            <ScheduledPermissionMode mode={runMode} provider={provider} withPrefix={false} className="px-2 py-0.5 text-xs" />
          </p>
          {autoAsksLikeDefault(runMode, provider) && <p className="text-xs text-muted-foreground">{t('codex.autoAsksLikeDefault')}</p>}
          {isUnattendedRiskMode(runMode, provider) && <p className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
            <ShieldAlert aria-hidden="true" className="mt-px size-4 shrink-0" />
            <span>{t('scheduled.permissionMode.unattendedWarning')}</span>
          </p>}
        </div>}
        <div><label htmlFor={contentId} className="mb-1.5 block text-sm font-medium">{t('scheduled.message')}</label><textarea id={contentId} value={content} onChange={(event) => { setContent(event.target.value); setFormError(event.target.value.trim() ? null : 'scheduled.errors.empty'); }} rows={repairing ? 3 : 5} maxLength={32768} dir="auto" aria-invalid={visibleError === 'scheduled.errors.empty' || undefined} aria-describedby={visibleError === 'scheduled.errors.empty' ? errorId : undefined} className="w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-base sm:text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" /></div>
        <fieldset><legend className="mb-1.5 text-sm font-medium">{t('scheduled.quickTime')}</legend><div className="grid grid-cols-2 gap-2 sm:grid-cols-4">{(['15m', '1h', 'evening', 'tomorrow'] as const).map((preset) => <Button key={preset} type="button" variant="outline" size="sm" onClick={() => pickPreset(preset)}>{t(`scheduled.presets.${preset}`)}</Button>)}</div></fieldset>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2"><div><label htmlFor={dateId} className="mb-1.5 block text-sm font-medium">{t('scheduled.date')}</label><input id={dateId} type="date" value={date} onChange={(event) => { setDate(event.target.value); setFormError(null); setTimeTouched(true); }} aria-invalid={dateTimeError || undefined} aria-describedby={dateTimeError ? errorId : undefined} className="h-10 w-full rounded-lg border border-input bg-background px-3 text-base sm:text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" /></div><div><label htmlFor={timeId} className="mb-1.5 block text-sm font-medium">{t('scheduled.time')}</label><input id={timeId} type="time" value={time} onChange={(event) => { setTime(event.target.value); setFormError(null); setTimeTouched(true); }} aria-invalid={dateTimeError || undefined} aria-describedby={dateTimeError ? errorId : undefined} className="h-10 w-full rounded-lg border border-input bg-background px-3 text-base sm:text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" /></div></div>
        <label className="flex min-h-11 items-center gap-2 text-sm font-medium">
          <input
            type="checkbox"
            className="size-4 shrink-0 rounded border-border bg-card accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            checked={newSession}
            disabled={busy || message?.invalidOptions}
            onChange={(event) => setNewSession(event.target.checked)}
          />
          {t('scheduled.newSession')}
        </label>
        {credentialName && <p className="flex flex-wrap items-center gap-2 text-sm [overflow-wrap:anywhere]">
          <span className="font-medium">{t('credentialChoice.label')}</span>
          <bdi className="text-muted-foreground">{credentialName}</bdi>
        </p>}
        {selected && !validationKey && <p role="status" className="bg-primary/8 rounded-lg px-3 py-2 text-xs text-muted-foreground">{t('scheduled.summary', { value: new Intl.DateTimeFormat(language, { dateStyle: 'full', timeStyle: 'short' }).format(selected) })}</p>}
        {visibleError && <p id={errorId} role="alert" className="flex items-center gap-2 text-xs text-destructive"><AlertCircle aria-hidden="true" className="size-4"/>{t(visibleError)}</p>}
      </div>
      <div className={`flex shrink-0 flex-wrap gap-2 border-t border-border/70 py-4 sm:flex-row sm:justify-end ${repairing ? 'justify-center px-3 sm:px-5 [&>button]:px-3 max-sm:[&>button]:min-h-[var(--control-height-touch)]' : 'flex-col-reverse px-5'}`}>
        <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>{t('scheduled.close')}</Button>
        <Button type="button" onClick={() => void submit()} disabled={blocked || Boolean(validationKey)}>
          {busy && <Loader2 aria-hidden="true" className="animate-spin motion-reduce:animate-none"/>}
          {t(canRetry ? 'scheduled.reschedule' : message ? 'scheduled.saveChanges' : 'scheduled.schedule')}
        </Button>
        {canRetry && <Button type="button" variant="outline" onClick={() => void submit(true)} disabled={blocked || !content.trim()}>
          {t('scheduled.retryNow')}
        </Button>}
      </div>
    </DialogContent>
  </Dialog>;
}
