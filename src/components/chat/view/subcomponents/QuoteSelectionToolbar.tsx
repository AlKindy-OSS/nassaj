import { useEffect, useLayoutEffect } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { MessageSquarePlus, TextQuote } from 'lucide-react';

import { cn } from '../../../../lib/utils';

import { placeQuoteToolbar } from './quoteSelectionGeometry';
import { useQuoteSelection } from './useQuoteSelection';

type QuoteSelectionToolbarProps = {
  /** The transcript scroll container: only text selected inside it can be quoted. */
  containerRef: RefObject<HTMLElement>;
  onQuoteInReply: (selectedText: string) => void;
  /** Absent when a new session cannot be started from here; hides that action. */
  onQuoteInNewSession?: (selectedText: string) => void;
};

const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';

/** Moves focus across the toolbar's buttons in visual order (Arrow keys follow the reading direction). */
function moveFocus(event: ReactKeyboardEvent<HTMLDivElement>) {
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const isRtl = getComputedStyle(event.currentTarget).direction === 'rtl';
  const forward = isRtl ? 'ArrowLeft' : 'ArrowRight';
  const backward = isRtl ? 'ArrowRight' : 'ArrowLeft';
  let next = -1;
  if (event.key === forward) next = (index + 1) % buttons.length;
  else if (event.key === backward) next = (index - 1 + buttons.length) % buttons.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = buttons.length - 1;
  if (next < 0) return;
  event.preventDefault();
  buttons[next]?.focus();
}

/**
 * T-2201 — the floating "Quote" toolbar for text selected in a message
 * (assistant or user). Mouse: above the first highlighted line at its start
 * edge. Touch: under the highlight, clear of the phone's own selection bar,
 * which is never replaced. Keyboard: ArrowDown moves focus into the toolbar,
 * arrows move inside it, Escape dismisses it for this selection.
 */
export default function QuoteSelectionToolbar({ containerRef, onQuoteInReply, onQuoteInNewSession }: QuoteSelectionToolbarProps) {
  const { t } = useTranslation('chat');
  const { open, toolbarRef, dismiss, close } = useQuoteSelection(containerRef);

  // Placed before paint from the toolbar's real size, so it never flashes in the wrong spot.
  useLayoutEffect(() => {
    const el = toolbarRef.current;
    if (!open || !el) return;
    const { width, height } = el.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    const { x, y } = placeQuoteToolbar(open.anchor, { width, height }, { width: viewportWidth, height: window.innerHeight });
    // Geometry is in viewport x; the element itself is placed by its logical start edge.
    const isRtl = getComputedStyle(el).direction === 'rtl';
    el.style.insetInlineStart = `${Math.round(isRtl ? viewportWidth - x - width : x)}px`;
    el.style.top = `${Math.round(y)}px`;
  }, [open, toolbarRef]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      const inToolbar = toolbarRef.current?.contains(document.activeElement);
      if (event.key === 'Escape') {
        dismiss();
        return;
      }
      const plainArrowDown = event.key === 'ArrowDown' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
      if (!plainArrowDown || inToolbar || (document.activeElement as Element | null)?.closest?.(EDITABLE)) return;
      event.preventDefault();
      toolbarRef.current?.querySelector('button')?.focus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, toolbarRef, dismiss]);

  if (!open || typeof document === 'undefined') return null;

  const run = (action: (text: string) => void) => () => {
    action(open.text);
    // The quote is in the composer now; a lingering highlight would read as still selected.
    window.getSelection()?.removeAllRanges();
    close();
  };
  const actions = [
    // The quote bar sits on the reading-start side, so the icon mirrors in RTL.
    { key: 'reply', label: t('quote.reply', { defaultValue: 'Quote' }), Icon: TextQuote, iconClass: 'rtl:-scale-x-100', onSelect: onQuoteInReply },
    ...(onQuoteInNewSession
      ? [{ key: 'new', label: t('quote.newSession', { defaultValue: 'Quote in new session' }), Icon: MessageSquarePlus, iconClass: '', onSelect: onQuoteInNewSession }]
      : []),
  ];

  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={t('quote.toolbarLabel', { defaultValue: 'Quote the selected text' })}
      data-quote-toolbar=""
      className="fixed z-[9999] flex max-w-[calc(100vw-16px)] flex-wrap items-center gap-0.5 rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      onMouseDown={(event) => event.preventDefault()}
      onKeyDown={moveFocus}
    >
      {actions.map(({ key, label, Icon, iconClass, onSelect }) => (
        <button
          key={key}
          type="button"
          onClick={run(onSelect)}
          className={cn(
            'inline-flex items-center gap-2 whitespace-nowrap rounded-lg px-3 text-sm transition-colors',
            'hover:bg-accent focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            open.anchor.byTouch ? 'min-h-11' : 'min-h-8',
          )}
        >
          <Icon className={cn('h-4 w-4 shrink-0 text-muted-foreground', iconClass)} aria-hidden="true" />
          <span>{label}</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}
