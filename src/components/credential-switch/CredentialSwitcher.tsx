/**
 * T-2159 m3 — the composer's Claude subscription switcher: whose subscription
 * runs the member's next message (their own, or one a member shared). Each row
 * shows that subscription's session and weekly quota with reset times, a marker
 * when the figure is cached or unreadable, and a check on the one in use.
 *
 * Keyboard: the trigger opens a listbox that takes focus on the active row;
 * ArrowUp/ArrowDown/Home/End move, Enter/Space choose, Escape closes and returns
 * focus to the trigger, Tab closes. Each option's accessible name carries both
 * percentages, so a screen reader hears the quota without opening anything else.
 *
 * Shown only for a Claude session with at least one grant (the composer gates it
 * through `capabilities.credentialSwitch`, pinned to the session's provider).
 */
import { Check, ChevronDown, Share2, UserRound } from 'lucide-react';
import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent, type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { cn } from '../../lib/utils';
import { resolveAnchoredPlacement, type AnchoredPlacement } from '../chat/view/subcomponents/anchoredPopover';
import {
  clampUtilization,
  formatPercent,
  formatResetTime,
  usageBarColorClass,
  usageTextColorClass,
} from '../quick-settings-panel/claudeUsageHelpers';
import type { ClaudeUsageWindow } from '../quick-settings-panel/claudeUsageTypes';
import { CLAUDE_WINDOW_CYCLE_MS } from '../quick-settings-panel/cycleElapsed';
import CycleElapsedMarker from '../quick-settings-panel/view/CycleElapsedMarker';

import {
  grantorName,
  optionKey,
  westernDigitsLocale,
  type ClaudeCredentialOption,
} from './claudeCredentialOptions';
import type { ClaudeCredentialSwitchController } from './useClaudeCredentialSwitch';

type Translate = (key: string, options?: Record<string, unknown>) => string;

type CredentialSwitcherProps = {
  controller: ClaudeCredentialSwitchController;
  className?: string;
};

const PREFIX = 'credentialGrants.switcher';

/** "My subscription" or "<name>'s subscription". */
function optionName(option: ClaudeCredentialOption, t: Translate): string {
  return option.source.kind === 'own'
    ? t(`${PREFIX}.own`)
    : t(`${PREFIX}.grant`, { owner: grantorName(option.source) });
}

/** Why a row has no figures, as a short phrase. */
function unavailableText(option: ClaudeCredentialOption, t: Translate): string {
  if (option.code === 'CLAUDE_NOT_LINKED') return t(`${PREFIX}.notLinked`);
  if (option.code === 'CLAUDE_TOKEN_EXPIRED' || option.code === 'CLAUDE_TOKEN_REJECTED') {
    return t(`${PREFIX}.expired`);
  }
  return t(`${PREFIX}.unknown`);
}

function percentText(win: ClaudeUsageWindow | null | undefined, locale: string, t: Translate): string {
  return win ? formatPercent(win.utilization, locale) : t(`${PREFIX}.noFigure`);
}

/** The option's full spoken name: who, both percentages, cached/unreadable, in use. */
function optionAriaLabel(option: ClaudeCredentialOption, locale: string, t: Translate): string {
  const parts = [optionName(option, t)];
  if (option.usage && option.availability !== 'unknown') {
    parts.push(t(`${PREFIX}.ariaQuota`, {
      session: percentText(option.usage.session, locale, t),
      weekly: percentText(option.usage.weeklyAllModels, locale, t),
    }));
  } else {
    parts.push(unavailableText(option, t));
  }
  if (option.availability === 'stale') parts.push(t(`${PREFIX}.stale`));
  if (option.active) parts.push(t(`${PREFIX}.active`));
  // Arabic reads its own comma; every other shipped locale uses ", ".
  return parts.join(locale.startsWith('ar') ? '، ' : ', ');
}

function QuotaLine({ label, win, cycleMs, locale, t }: {
  label: string; win: ClaudeUsageWindow | null | undefined; cycleMs: number; locale: string; t: Translate;
}) {
  const value = win ? clampUtilization(win.utilization) : null;
  const reset = win ? formatResetTime(win.resetsAt, locale) : null;
  return (
    <div className="flex items-center gap-2 text-[13px] leading-5 text-muted-foreground">
      <span className="w-14 shrink-0 truncate">{label}</span>
      <CycleElapsedMarker inline resetsAt={win?.resetsAt} cycleMs={cycleMs} className="h-1 w-8 shrink-0">
        <span aria-hidden="true" className="block h-full w-full overflow-hidden rounded-full bg-muted">
          {value !== null && (
            <span className={cn('block h-full rounded-full', usageBarColorClass(value))} style={{ width: `${value}%` }} />
          )}
        </span>
      </CycleElapsedMarker>
      <span className={cn('w-10 shrink-0 font-medium tabular-nums', value !== null && usageTextColorClass(value))}>
        {percentText(win, locale, t)}
      </span>
      {reset && <span className="min-w-0 truncate">{t(`${PREFIX}.resets`, { time: reset })}</span>}
    </div>
  );
}

function OptionBody({ option, locale, t }: { option: ClaudeCredentialOption; locale: string; t: Translate }) {
  const hasFigures = option.usage !== null && option.availability !== 'unknown';
  return (
    <>
      <span className="flex h-5 w-4 shrink-0 items-center justify-center">
        {option.active && <Check className="h-4 w-4 text-primary" aria-hidden="true" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          {option.source.kind === 'own'
            ? <UserRound className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            : <Share2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
          <bdi className="min-w-0 truncate text-sm font-medium text-foreground">{optionName(option, t)}</bdi>
          {option.availability === 'stale' && (
            <span className="ms-auto shrink-0 text-[13px] text-muted-foreground">{t(`${PREFIX}.stale`)}</span>
          )}
        </span>
        {hasFigures ? (
          <span className="mt-1 block space-y-0.5">
            <QuotaLine label={t(`${PREFIX}.session`)} win={option.usage?.session} cycleMs={CLAUDE_WINDOW_CYCLE_MS.session} locale={locale} t={t} />
            <QuotaLine label={t(`${PREFIX}.weekly`)} win={option.usage?.weeklyAllModels} cycleMs={CLAUDE_WINDOW_CYCLE_MS.weeklyAllModels} locale={locale} t={t} />
          </span>
        ) : (
          <span className="mt-1 block text-[13px] leading-5 text-warning">{unavailableText(option, t)}</span>
        )}
      </span>
    </>
  );
}

function useAnchoredPlacement(open: boolean, triggerRef: RefObject<HTMLElement>,
  panelRef: RefObject<HTMLElement>) {
  const [placement, setPlacement] = useState<AnchoredPlacement | null>(null);
  useLayoutEffect(() => {
    if (!open) { setPlacement(null); return undefined; }
    const reposition = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      setPlacement(resolveAnchoredPlacement({
        trigger: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        measuredHeight: panelRef.current?.offsetHeight ?? 0,
        preferredWidth: 344,
        isRtl: document.documentElement.dir === 'rtl',
      }));
    };
    reposition();
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [open, triggerRef, panelRef]);
  return placement;
}

const NAV_KEYS: Record<string, (index: number, last: number) => number> = {
  ArrowDown: (index, last) => Math.min(index + 1, last),
  ArrowUp: (index) => Math.max(index - 1, 0),
  Home: () => 0,
  End: (_index, last) => last,
};

type ListboxRefs = {
  trigger: RefObject<HTMLButtonElement>;
  panel: RefObject<HTMLDivElement>;
  list: RefObject<HTMLDivElement>;
};

/** Closes the open list on a pointer press outside the panel and the trigger. */
function useCloseOnOutsidePointer(open: boolean, refs: ListboxRefs, onOutside: () => void) {
  const handler = useRef(onOutside);
  useEffect(() => { handler.current = onOutside; });
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (refs.panel.current?.contains(target) || refs.trigger.current?.contains(target)) return;
      handler.current();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open, refs]);
}

/**
 * Open-list behaviour: start on the row in use and focus the list, close on an
 * outside pointer, and the listbox keys (arrows, Home/End, Enter/Space, Escape,
 * Tab). `onChoose` receives the active index.
 */
function useListboxControls(controller: ClaudeCredentialSwitchController, refs: ListboxRefs) {
  const { open, setOpen, options, select, refresh } = controller;
  const selectedIndex = Math.max(0, options.findIndex((o) => o.active));
  const [activeIndex, setActiveIndex] = useState(selectedIndex);

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) refs.trigger.current?.focus();
  }, [setOpen, refs.trigger]);

  // Opening (from the trigger or from the notice's "choose another") starts on
  // the row in use and moves focus into the list so the arrows work at once.
  useEffect(() => {
    if (!open) return undefined;
    setActiveIndex(selectedIndex);
    void refresh();
    const frame = window.requestAnimationFrame(() => refs.list.current?.focus());
    return () => window.cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once per opening
  }, [open]);

  useCloseOnOutsidePointer(open, refs, () => close(false));

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const move = NAV_KEYS[event.key];
    if (move) {
      event.preventDefault();
      setActiveIndex(move(activeIndex, options.length - 1));
    } else if ((event.key === 'Enter' || event.key === ' ') && options[activeIndex]) {
      event.preventDefault();
      void select(options[activeIndex]);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === 'Tab') {
      close(false);
    }
  };

  return { activeIndex, setActiveIndex, onKeyDown, close };
}

/** List header: the label, or the "applies from the next message" note. */
function PanelHeader({ applied, t }: { applied: boolean; t: Translate }) {
  return (
    <div className={cn('border-b border-border px-3 py-2', applied && 'bg-primary/[0.06]')}>
      {applied ? (
        <p className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
          <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          {t(`${PREFIX}.applied`)}
        </p>
      ) : (
        <p className="text-[13px] font-medium text-foreground/80">{t(`${PREFIX}.label`)}</p>
      )}
    </div>
  );
}

type OptionRowProps = {
  id: string;
  option: ClaudeCredentialOption;
  /** The keyboard/hover position (aria-activedescendant), not the one in use. */
  isActive: boolean;
  busy: boolean;
  onHover: () => void;
  onChoose: () => void;
  locale: string;
  t: Translate;
};

function OptionRow({ id, option, isActive, busy, onHover, onChoose, locale, t }: OptionRowProps) {
  return (
    <div
      id={id}
      role="option"
      aria-selected={option.active}
      aria-label={optionAriaLabel(option, locale, t)}
      onMouseEnter={onHover}
      onClick={onChoose}
      className={cn(
        'flex cursor-pointer select-none items-start gap-2 rounded-lg px-2 py-2',
        isActive && 'bg-accent',
        isActive && 'group-focus-visible:ring-2 group-focus-visible:ring-inset group-focus-visible:ring-primary/60',
        busy && 'opacity-70',
      )}
    >
      <OptionBody option={option} locale={locale} t={t} />
    </div>
  );
}

/**
 * design-ok: portal coordinates are viewport pixels; the edge is chosen by
 * `isRtl` inside resolveAnchoredPlacement (logical insets hit the
 * tailwindcss-rtl trap). Hidden until the first measurement.
 */
function panelStyle(placement: AnchoredPlacement | null): CSSProperties {
  if (!placement) return { position: 'fixed', top: 0, left: 0, visibility: 'hidden', zIndex: 80 };
  return {
    position: 'fixed', top: placement.top, bottom: placement.bottom, left: placement.left,
    right: placement.right, width: placement.width, maxHeight: placement.maxHeight, zIndex: 80,
  };
}

type SwitcherPanelProps = {
  controller: ClaudeCredentialSwitchController;
  refs: ListboxRefs;
  listId: string;
  placement: AnchoredPlacement | null;
  nav: ReturnType<typeof useListboxControls>;
  locale: string;
  t: Translate;
};

/** The portalled list: header (label or the "applies" note), rows, error. */
function SwitcherPanel({ controller, refs, listId, placement, nav, locale, t }: SwitcherPanelProps) {
  const { options, note, error, switchingKey, loading, select } = controller;
  const optionId = (index: number) => `${listId}-opt-${index}`;
  return (
    <div
      ref={refs.panel}
      style={panelStyle(placement)}
      className="flex animate-menu-enter flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-xl"
    >
      <PanelHeader applied={note === 'applied'} t={t} />
      <div
        ref={refs.list}
        id={listId}
        role="listbox"
        tabIndex={0}
        aria-label={t(`${PREFIX}.label`)}
        aria-activedescendant={options[nav.activeIndex] ? optionId(nav.activeIndex) : undefined}
        aria-busy={switchingKey !== null || loading}
        onKeyDown={nav.onKeyDown}
        className="group min-h-0 overflow-y-auto p-1 outline-none"
      >
        {options.map((option, index) => (
          <OptionRow
            key={optionKey(option.source)}
            id={optionId(index)}
            option={option}
            isActive={index === nav.activeIndex}
            busy={switchingKey !== null}
            onHover={() => nav.setActiveIndex(index)}
            onChoose={() => { nav.setActiveIndex(index); void select(option); }}
            locale={locale}
            t={t}
          />
        ))}
      </div>
      {/* Announced once, here; the status region below carries only the note. */}
      {error && (
        <p role="alert" className="border-t border-border px-3 py-2 text-[13px] leading-relaxed text-danger">
          {t(`${PREFIX}.error.${error}`)}
        </p>
      )}
    </div>
  );
}

type SwitcherTriggerProps = {
  current: ClaudeCredentialOption | undefined;
  open: boolean;
  listId: string;
  triggerRef: RefObject<HTMLButtonElement>;
  onToggle: () => void;
  locale: string;
  t: Translate;
};

/** Compact toolbar button: whose subscription, its session %, and a chevron. */
function SwitcherTrigger({ current, open, listId, triggerRef, onToggle, locale, t }: SwitcherTriggerProps) {
  const name = current ? optionName(current, t) : t(`${PREFIX}.own`);
  const session = current?.usage?.session ?? null;
  return (
    <button
      ref={triggerRef}
      type="button"
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-controls={open ? listId : undefined}
      aria-label={t(`${PREFIX}.triggerAria`, { name })}
      title={t(`${PREFIX}.triggerAria`, { name })}
      onClick={onToggle}
      className={cn(
        'flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium transition-colors duration-150',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
        open ? 'bg-muted/65 text-foreground' : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground',
      )}
    >
      {current?.source.kind === 'grant'
        ? <Share2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        : <UserRound className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
      <bdi className="hidden max-w-28 truncate sm:inline">
        {current?.source.kind === 'grant' ? grantorName(current.source) : t(`${PREFIX}.ownShort`)}
      </bdi>
      {session && (
        <span aria-hidden="true" className={cn('tabular-nums', usageTextColorClass(clampUtilization(session.utilization)))}>
          {formatPercent(session.utilization, locale)}
        </span>
      )}
      <ChevronDown className={cn('h-3 w-3 shrink-0 transition-transform duration-150', open && 'rotate-180')} aria-hidden="true" />
    </button>
  );
}

export default function CredentialSwitcher({ controller, className = '' }: CredentialSwitcherProps) {
  const { t, i18n } = useTranslation('settings');
  const locale = westernDigitsLocale(i18n?.language);
  const listId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const refs = useMemo(() => ({ trigger, panel, list }), []);
  const nav = useListboxControls(controller, refs);
  const placement = useAnchoredPlacement(controller.open, trigger, panel);
  const current = controller.options.find((o) => o.active) ?? controller.options[0];

  return (
    <div className={cn('relative', className)}>
      <SwitcherTrigger
        current={current}
        open={controller.open}
        listId={listId}
        triggerRef={trigger}
        onToggle={() => (controller.open ? nav.close(false) : controller.setOpen(true))}
        locale={locale}
        t={t}
      />
      <span role="status" aria-live="polite" className="sr-only">
        {controller.note ? t(`${PREFIX}.applied`) : ''}
      </span>
      {controller.open && createPortal(
        <SwitcherPanel controller={controller} refs={refs} listId={listId} placement={placement} nav={nav} locale={locale} t={t} />,
        document.body,
      )}
    </div>
  );
}
