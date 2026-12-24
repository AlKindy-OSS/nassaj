/**
 * ADR-273 §4 — the account part of the composer's model picker: the one in use, who pays for it and
 * why it is this one, then the others with their kind and usage or, for an unusable one, the reason.
 *
 * It sits above the models because the pick decides which models follow, and stays one line until
 * opened so the picker is still a model picker. Outside the models' listbox: it is another choice.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, KeyRound, Loader2, Settings, Share2 } from 'lucide-react';

import { cn } from '../../lib/utils';
import { isolateBidi } from '../quick-settings-panel/subscriptionHelpers';

import {
  accountName, credentialById, credentialName, credentialReasonText, isLost, otherChoices, sentenceCase, type CredentialChoiceView, type PickerCredential,
} from './pickerCredentials';
import type { CredentialChoiceController, CredentialChoiceError } from './useCredentialChoice';
import { useCredentialUsage, type CredentialUsage } from './useCredentialUsage';

// The dot stays at the end of its line when the parts wrap.
const PART_SEPARATOR = '\u00A0· ';

type Translate = (key: string, options?: Record<string, unknown>) => string;

const errorText = (error: CredentialChoiceError, t: Translate): string => (error.kind === 'reason'
  ? `${t('credentialChoice.error.generic')} ${credentialReasonText(error.key, t)}`
  : t(`credentialChoice.error.${error.key}`));

// Plain `text-align`: the picker panel is a `dir=ltr` island, where the RTL plugin's `text-start` reads as left.
const ROW_CLASS = 'flex w-full min-w-0 items-start gap-2 rounded-lg px-2.5 py-1.5 [text-align:start] transition-colors duration-150 '
  + 'motion-reduce:transition-none [@media(pointer:coarse)]:min-h-[var(--control-height-touch)] '
  + 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring';
const ACTION_CLASS = 'inline-flex items-center rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-medium '
  + 'text-foreground hover:bg-accent [@media(pointer:coarse)]:min-h-[var(--control-height-touch)] '
  + 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** Second line of a row: whose, what kind (or why it cannot be used), and its usage. */
function RowDetail({ item, usage }: { item: PickerCredential; usage: CredentialUsage | null }) {
  const { t } = useTranslation('chat');
  const { t: ts } = useTranslation('settings');
  const usable = item.state === 'usable';
  const figures = usable ? usage?.get(item.id) ?? [] : [];
  const parts = [
    item.owner && item.label ? t('credentialChoice.from', { owner: isolateBidi(item.owner.username) }) : null,
    !usable ? credentialReasonText(item.reason, t) : item.kind && t(`credentialChoice.kind.${item.kind}`),
    // Joined by a no-break space: a figure never wraps away from its label.
    ...figures.map(({ label, value, percent }) => `${ts(label, { value })}\u00A0${isolateBidi(`${Math.round(percent)}%`)}`),
  ].filter(Boolean);
  return <span className="block tabular-nums [overflow-wrap:anywhere]">{parts.join(PART_SEPARATOR)}</span>;
}

function CredentialRow({ item, choice, usage }: { item: PickerCredential; choice: CredentialChoiceController; usage: CredentialUsage | null }) {
  const usable = item.state === 'usable';
  return (
    <button type="button" disabled={!usable || choice.switchingId !== null} onClick={() => void choice.select(item)}
      className={cn(ROW_CLASS, 'enabled:hover:bg-accent disabled:cursor-not-allowed')}>
      <span className="flex h-5 w-4 shrink-0 items-center justify-center">
        {choice.switchingId === item.id && <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
      </span>
      <span className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
        <span className={cn('block text-sm font-medium [overflow-wrap:anywhere]', usable && 'text-foreground')}><bdi>{credentialName(item)}</bdi></span>
        <RowDetail item={item} usage={usage} />
      </span>
    </button>
  );
}

function ChoiceList({ choice, view, usage }: { choice: CredentialChoiceController; view: CredentialChoiceView; usage: CredentialUsage | null }) {
  const { t } = useTranslation('chat');
  const id = useId();
  const groups = otherChoices(view);
  const titled = groups.shared.length > 0;
  return (['own', 'shared'] as const).filter((group) => groups[group].length > 0).map((group) => (
    <div key={group} className="mt-1">
      {titled && <p id={`${id}-${group}`} className="px-2.5 pb-0.5 pt-1 text-xs font-medium text-muted-foreground">{t(`credentialChoice.group.${group}`)}</p>}
      <ul aria-labelledby={titled ? `${id}-${group}` : undefined}>
        {groups[group].map((item) => <li key={item.id}><CredentialRow item={item} choice={choice} usage={usage} /></li>)}
      </ul>
    </div>
  ));
}

/** The account in use: its name, who pays for it, and why it is this one. */
function ActiveAccount({ view, active, usage }: { view: CredentialChoiceView; active: PickerCredential | null; usage: CredentialUsage | null }) {
  const { t } = useTranslation('chat');
  const lost = isLost(view);
  const unusable = !lost && active !== null && active.state !== 'usable';
  const payer = active?.owner
    ? t('credentialChoice.pay.shared', { owner: isolateBidi(active.owner.username) })
    : t('credentialChoice.pay.own');
  return (
    <span className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
      <span className="block text-sm font-medium text-foreground [overflow-wrap:anywhere]"><bdi>{active ? sentenceCase(accountName(active, t)) : '—'}</bdi></span>
      <span className={cn('block [overflow-wrap:anywhere]', (lost || unusable) && 'text-warning')}>
        {lost && t('credentialChoice.source.lost')}
        {unusable && credentialReasonText(active.reason, t)}
        {!lost && !unusable && [payer, t(`credentialChoice.source.${view.activeSource}`)].join(PART_SEPARATOR)}
      </span>
      {!lost && active && usage && (usage.get(active.id)?.length ?? 0) > 0 && <RowDetail item={{ ...active, owner: null }} usage={usage} />}
    </span>
  );
}

function NewChatOffer({ choice, item, current }: { choice: CredentialChoiceController; item: PickerCredential; current: string }) {
  const { t } = useTranslation('chat');
  const name = isolateBidi(credentialName(item));
  return (
    <div role="alert" className="mx-1.5 mb-1 rounded-lg bg-muted px-2.5 py-2 text-xs leading-5 text-foreground">
      <p className="[overflow-wrap:anywhere]">{t('credentialChoice.newChat.body', { current: isolateBidi(current), name })}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className={ACTION_CLASS} onClick={choice.startNewChat}>{t('credentialChoice.newChat.start', { name })}</button>
        <button type="button" className={ACTION_CLASS} onClick={choice.dismiss}>{t('credentialChoice.newChat.stay')}</button>
      </div>
    </div>
  );
}

export type CredentialChoiceSectionProps = {
  choice: CredentialChoiceController;
  /** The section opens with its list showing: a notice or a refused message sent the member here. */
  startOpen: boolean;
  onOpenSettings: () => void;
  /** The panel is measured to stay on screen; its height changed. */
  onResize: () => void;
};

export default function CredentialChoiceSection({ choice, startOpen, onOpenSettings, onResize }: CredentialChoiceSectionProps) {
  const { t } = useTranslation('chat');
  const headingId = useId();
  const panelId = useId();
  const [open, setOpen] = useState(startOpen || choice.mustChoose);
  const usage = useCredentialUsage(choice.modelsProvider, open);
  const summaryRef = useRef<HTMLButtonElement>(null);
  const { view, applied, error, newChatOffer } = choice;
  useEffect(onResize, [onResize, open, usage, applied, error, newChatOffer]);
  // The pick is done: back to one line, so the models are in view again.
  useEffect(() => {
    if (!applied) return;
    setOpen(false);
    summaryRef.current?.focus();
  }, [applied]);
  if (!view) return null;

  const active = credentialById(view, view.activeCredentialId);
  const summary = (
    <>
      {active?.owner
        ? <Share2 className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        : <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
      <ActiveAccount view={view} active={active} usage={open ? usage : null} />
    </>
  );
  return (
    <section dir={document.documentElement.dir || undefined} aria-labelledby={headingId} className="border-b border-border p-1">
      <h3 id={headingId} className="px-2.5 pb-0.5 pt-1 text-xs font-semibold text-muted-foreground">{t('credentialChoice.title')}</h3>
      {choice.offered ? (
        <button ref={summaryRef} type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)} className={cn(ROW_CLASS, 'hover:bg-accent')}>
          {summary}
          <ChevronDown className={cn('mt-1 h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none', open && 'rotate-180')} aria-hidden="true" />
        </button>
      ) : <div className={ROW_CLASS}>{summary}</div>}
      {applied && !newChatOffer && <p role="status" className="px-2.5 py-1 text-xs leading-5 text-foreground [overflow-wrap:anywhere]">{t('credentialChoice.applied', { name: isolateBidi(applied) })}</p>}
      {error && <p role="alert" className="px-2.5 py-1 text-xs leading-5 text-danger">{errorText(error, t)}</p>}
      {newChatOffer && <NewChatOffer choice={choice} item={newChatOffer} current={active ? credentialName(active) : ''} />}
      <div id={panelId} hidden={!open}>
        {open && (
          <>
            <ChoiceList choice={choice} view={view} usage={usage} />
            <button type="button" className={cn(ROW_CLASS, 'text-xs text-muted-foreground hover:bg-accent hover:text-foreground')}
              onClick={onOpenSettings}>
              <Settings className="mt-0.5 h-3.5 w-4 shrink-0" aria-hidden="true" />
              {t('credentialChoice.manage')}
            </button>
          </>
        )}
      </div>
    </section>
  );
}
