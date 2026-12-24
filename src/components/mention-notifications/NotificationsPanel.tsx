import {
  useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';

import { cn } from '../../lib/utils';
import { formatLastSeen } from '../participants/utils';
import ReminderGroup, { GROUP_HEADING_CLASS } from '../reminders/ReminderGroup';
import { resolveTextDirection } from '../../utils/textDirection';

import NotificationLink from './NotificationLink';
import { notificationHref, type MentionNotification } from './notificationsApi';
import { useNotifications, type NotificationsContextValue } from './NotificationsProvider';
import { serverTimeIso } from '../internal-session-chat/serverTime';
import MentionText from '../internal-session-chat/MentionText';

const NARROW_QUERY = '(max-width: 767.98px)';
const GAP = 8;
const FOCUSABLE = 'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])';

const isNarrow = () => typeof window.matchMedia === 'function' && window.matchMedia(NARROW_QUERY).matches;

const PANEL_MAX_WIDTH = 360; // w-[min(22.5rem,calc(100vw-1rem))]

/** Fixed coordinates below the trigger, inline-end aligned and clamped to the viewport. */
function anchoredStyle(trigger: HTMLElement): CSSProperties {
  const rect = trigger.getBoundingClientRect();
  const width = Math.min(PANEL_MAX_WIDTH, window.innerWidth - 16);
  const rtl = document.documentElement.dir === 'rtl';
  // DOMRect is physical: inline-end is the trigger's left edge in RTL, right in LTR.
  const preferred = rtl ? rect.left : rect.right - width;
  const left = Math.max(GAP, Math.min(preferred, window.innerWidth - width - GAP));
  return { position: 'fixed', top: rect.bottom + GAP, left };
}

/** A notification row: a link to the deep link; reading never waits for the server. */
function NotificationRow({ item, onActivate }: { item: MentionNotification; onActivate: (item: MentionNotification) => void }) {
  const { t, i18n } = useTranslation(['chat', 'common']);
  const unread = !item.readAt;
  const createdAt = serverTimeIso(item.createdAt);
  const title = item.sessionTitle || t('mentionNotifications.untitledSession');
  // Keep the translator's word order while isolating the title in its own <bdi>.
  // ADR-243: a chat_note row is a note left for the reader, not a mention.
  const labelKey = item.kind === 'chat_note' ? 'mentionNotifications.notedYouIn' : 'mentionNotifications.mentionedYouIn';
  const [before, after = ''] = t(labelKey, { title: '\u0000' }).split('\u0000');
  return (
    <li>
      <NotificationLink to={notificationHref(item)} unread={unread} onClick={() => onActivate(item)}>
        <span className={cn('block text-sm leading-5 text-foreground', unread ? 'font-semibold' : 'font-normal')}>
          {unread && <span className="sr-only">{t('notificationCenter.unread', { ns: 'common' })}</span>}
          <bdi>{item.actor?.username ?? t('mentionNotifications.unknownActor')}</bdi>{' '}
          <span>{before}<bdi>{title}</bdi>{after}</span>
        </span>
        {item.excerpt && (
          // One base direction by majority (as in the bubble): a leading Latin
          // @mention must not turn an Arabic excerpt LTR.
          <bdi
            dir={resolveTextDirection(item.excerpt) ?? 'auto'}
            className="mt-0.5 line-clamp-2 block break-words text-start text-xs leading-5 text-muted-foreground"
          >
            <MentionText text={item.excerpt} />
          </bdi>
        )}
        <time dateTime={createdAt} className="mt-0.5 block text-[11px] text-muted-foreground">
          {formatLastSeen(createdAt, i18n.language)}
        </time>
      </NotificationLink>
    </li>
  );
}

const ROW_FOCUS_CLASS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

function LoadingRows() {
  const { t } = useTranslation('common');
  return (
    <div aria-busy="true" className="space-y-1 p-1">
      <span className="sr-only">{t('notificationCenter.loading')}</span>
      {[0, 1, 2].map((key) => (
        <div key={key} aria-hidden="true" className="flex gap-2.5 px-2 py-2">
          <span className="mt-1.5 h-2 w-2 rounded-full bg-muted" />
          <span className="flex-1 space-y-1.5">
            <span className="block h-3.5 w-3/4 animate-pulse rounded bg-muted motion-reduce:animate-none" />
            <span className="block h-3 w-full animate-pulse rounded bg-muted motion-reduce:animate-none" />
          </span>
        </div>
      ))}
    </div>
  );
}

function ErrorState({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation('common');
  return (
    <div className="flex flex-col items-start gap-2 px-3 py-3 text-sm">
      <p className="text-danger">{t('notificationCenter.error')}</p>
      <button
        type="button"
        onClick={onRetry}
        className={cn('min-h-[var(--control-height-touch)] rounded-md px-3 text-sm font-medium text-foreground hover:bg-accent', ROW_FOCUS_CLASS)}
      >
        {t('notificationCenter.retry')}
      </button>
    </div>
  );
}

/**
 * "Load more": focus goes to the first appended row once rendered. When nothing
 * was appended it moves to the last row only if the list ended (the button is
 * gone; qa L2); on a failure or a further cursor it stays on the button.
 */
function useLoadMoreFocus(ctx: NotificationsContextValue) {
  const listRef = useRef<HTMLUListElement>(null);
  const focusIndexRef = useRef<number | null>(null);
  const count = ctx.list.items.length;
  const rows = () => listRef.current?.querySelectorAll<HTMLElement>('a[href]') ?? [];
  useEffect(() => {
    const index = focusIndexRef.current;
    if (index === null || count <= index) return;
    focusIndexRef.current = null;
    rows()[index]?.focus();
  }, [count]);
  const more = async () => {
    focusIndexRef.current = count;
    const { appended, exhausted } = await ctx.loadMore();
    if (appended > 0) return;
    focusIndexRef.current = null;
    if (!exhausted) return;
    // The rows did not change, so they are already in the DOM.
    const all = rows();
    all[all.length - 1]?.focus();
  };
  return { listRef, more };
}

type MentionListProps = {
  ctx: NotificationsContextValue;
  onActivate: (item: MentionNotification) => void;
  /** Named only when the reminders group stands above it. */
  withHeading: boolean;
};

function MentionList({ ctx, onActivate, withHeading }: MentionListProps) {
  const { t } = useTranslation(['chat', 'common']);
  const { listRef, more } = useLoadMoreFocus(ctx);
  const { list } = ctx;
  return (
    <>
      {withHeading && <h3 className={GROUP_HEADING_CLASS}>{t('notificationCenter.mentions', { ns: 'common' })}</h3>}
      <ul ref={listRef} className="space-y-0.5 p-1">
        {list.items.map((item) => <NotificationRow key={item.id} item={item} onActivate={onActivate} />)}
      </ul>
      {list.moreFailed && <p className="px-3 pb-1 text-xs text-danger">{t('mentionNotifications.moreError')}</p>}
      {list.nextCursor !== null && (
        <div className="px-1 pb-1">
          <button
            type="button"
            onClick={() => { void more(); }}
            disabled={list.loadingMore}
            aria-busy={list.loadingMore || undefined}
            className={cn('flex min-h-[var(--control-height-touch)] w-full items-center justify-center rounded-md text-sm font-medium text-foreground hover:bg-accent disabled:opacity-60', ROW_FOCUS_CLASS)}
          >
            {t('mentionNotifications.more')}
          </button>
        </div>
      )}
    </>
  );
}

/** Reminders above mentions; one shared loading, error and empty state for both. */
function PanelBody({ ctx, onActivate }: { ctx: NotificationsContextValue; onActivate: (item: MentionNotification) => void }) {
  const { t } = useTranslation('common');
  const { list, reminders, available } = ctx;
  const mentions = available ? list.status : 'ready';
  const hasReminders = reminders.items.length > 0;
  const failed = mentions === 'error' || reminders.status === 'error';
  const loading = mentions === 'loading' || mentions === 'idle' || reminders.status === 'loading';
  const hasMentions = available && list.items.length > 0;
  return (
    <>
      {hasReminders && <ReminderGroup items={reminders.items} onActivate={() => ctx.close(false)} />}
      {failed && <ErrorState onRetry={ctx.retry} />}
      {loading && !failed && <LoadingRows />}
      {!failed && !loading && !hasReminders && !hasMentions && (
        <p className="px-3 py-4 text-sm text-muted-foreground">{t('notificationCenter.empty')}</p>
      )}
      {hasMentions && <MentionList ctx={ctx} onActivate={onActivate} withHeading={hasReminders} />}
    </>
  );
}

/** Keeps Tab inside the modal sheet (narrow screens only). */
function trapTab(event: KeyboardEvent<HTMLDivElement>) {
  const focusables = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE));
  if (focusables.length === 0) { event.preventDefault(); return; }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (event.shiftKey && (active === first || active === event.currentTarget)) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
}

function PanelHeader({ titleId, modal, ctx }: { titleId: string; modal: boolean; ctx: NotificationsContextValue }) {
  const { t } = useTranslation('common');
  return (
    <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
      <h2 id={titleId} className="text-sm font-semibold">{t('notificationCenter.title')}</h2>
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={ctx.markAllRead}
          disabled={ctx.unreadCount === 0}
          className={cn('min-h-8 rounded-md px-2 text-xs font-medium text-primary hover:bg-accent disabled:text-muted-foreground disabled:hover:bg-transparent [@media(pointer:coarse)]:min-h-11', ROW_FOCUS_CLASS)}
        >
          {t('notificationCenter.markAllRead')}
        </button>
        {modal && (
          <button
            type="button"
            onClick={() => ctx.close(true)}
            aria-label={t('notificationCenter.close')}
            className={cn('flex h-11 w-11 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground', ROW_FOCUS_CLASS)}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}

/** Placement below the bell (desktop) kept in sync with resize and scroll. */
function useAnchoredStyle(opener: HTMLElement | null, modal: boolean) {
  // Placed from the first render: focus cannot land in a panel still hidden.
  const [style, setStyle] = useState<CSSProperties | undefined>(() => (opener && !modal ? anchoredStyle(opener) : undefined));
  useLayoutEffect(() => {
    if (modal || !opener) return undefined;
    const place = () => setStyle(anchoredStyle(opener));
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [modal, opener]);
  return modal ? undefined : style;
}

/**
 * Focus into the panel on open; Esc from anywhere closes and returns focus to
 * the bell; on desktop a press outside panel and bell closes without moving focus.
 */
function usePanelDismiss(ctx: NotificationsContextValue | null, panelRef: RefObject<HTMLDivElement | null>, modal: boolean) {
  const close = ctx?.close;
  const opener = ctx?.opener ?? null;
  useEffect(() => { panelRef.current?.focus(); }, [panelRef]);
  useEffect(() => {
    if (!close) return undefined;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      close(true);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [close]);
  useEffect(() => {
    if (modal || !close) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || panelRef.current?.contains(target) || opener?.contains(target)) return;
      close(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [close, modal, opener, panelRef]);
}

/**
 * ADR-238 §7: one panel through a portal. Desktop: non-modal dialog below the
 * bell, inline-end anchored. Narrow screens: full-width modal sheet with a
 * focus trap. Esc closes and returns focus to the bell that opened it.
 */
export default function NotificationsPanel() {
  const ctx = useNotifications();
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [modal] = useState(isNarrow);
  const style = useAnchoredStyle(ctx?.opener ?? null, modal);
  usePanelDismiss(ctx, panelRef, modal);
  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab' && modal) trapTab(event);
  }, [modal]);
  const onActivate = useCallback((item: MentionNotification) => {
    ctx?.markRead(item);
    ctx?.close(false);
  }, [ctx]);
  if (!ctx) return null;
  const dialog = (
    <div
      ref={panelRef}
      id={ctx.panelId}
      role="dialog"
      aria-labelledby={titleId}
      aria-modal={modal ? true : undefined}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      style={style}
      className={cn(
        'z-50 flex flex-col overflow-hidden border border-border bg-popover text-popover-foreground shadow-xl focus:outline-none',
        modal
          ? 'fixed inset-x-0 bottom-0 max-h-[85dvh] rounded-t-2xl pb-[env(safe-area-inset-bottom)]'
          : 'max-h-[min(32rem,calc(100dvh-5rem))] w-[min(22.5rem,calc(100vw-1rem))] rounded-xl',
      )}
    >
      <PanelHeader titleId={titleId} modal={modal} ctx={ctx} />
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <PanelBody ctx={ctx} onActivate={onActivate} />
      </div>
    </div>
  );
  const backdrop = <div aria-hidden="true" className="fixed inset-0 z-50 bg-black/40" onClick={() => ctx.close(true)} />;
  return createPortal(modal ? <>{backdrop}{dialog}</> : dialog, document.body);
}
