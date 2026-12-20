import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

import { isSameAnchor, readQuotableSelection, readSelectionAnchor } from './quoteSelectionGeometry';
import type { SelectionAnchor } from './quoteSelectionGeometry';

/** How long a selection must stay unchanged before its toolbar shows, when no mouse release ends it (touch handles, keyboard). */
const SELECTION_SETTLE_MS = 250;
/** After a press on the toolbar, how long the selection may vanish without taking the toolbar (a phone tap clears it before the click). */
const TOOLBAR_PRESS_GRACE_MS = 400;

export type OpenQuoteToolbar = { text: string; anchor: SelectionAnchor };

type QuoteSelectionState = {
  open: OpenQuoteToolbar | null;
  toolbarRef: RefObject<HTMLDivElement>;
  /** Closes the toolbar and keeps it closed for this same selection (Escape). */
  dismiss: () => void;
  /** Closes the toolbar after an action ran. */
  close: () => void;
};

/**
 * T-2201 — tracks a quotable selection inside `containerRef` (adapted from
 * upstream claudecodeui PR #1966). The toolbar appears after a mouse release,
 * or once a touch/keyboard selection settles; it follows the text on scroll
 * and leaves when the text is deselected or scrolled out. It never acts on
 * clicks itself, so the transcript's own drag-selection click suppression
 * (Markdown CopyChip, AgentStatusCard header) is unaffected.
 */
export function useQuoteSelection(containerRef: RefObject<HTMLElement>): QuoteSelectionState {
  const [open, setOpen] = useState<OpenQuoteToolbar | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const pointerTypeRef = useRef('mouse');
  const mouseSelectingRef = useRef(false);
  const pressingToolbarRef = useRef(false);
  const dismissedTextRef = useRef<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sync = useCallback(() => {
    const container = containerRef.current;
    if (!container || mouseSelectingRef.current || pressingToolbarRef.current) return;
    const selected = readQuotableSelection(container);
    if (selected?.text !== dismissedTextRef.current) dismissedTextRef.current = null;
    const anchor = selected && selected.text !== dismissedTextRef.current
      ? readSelectionAnchor(selected.range, container, pointerTypeRef.current !== 'mouse')
      : null;
    setOpen((current) => {
      if (!selected || !anchor) return null;
      if (current && current.text === selected.text && isSameAnchor(current.anchor, anchor)) return current;
      return { text: selected.text, anchor };
    });
  }, [containerRef]);

  const schedule = useCallback((delayMs: number) => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      sync();
    }, delayMs);
  }, [sync]);

  // A toolbar for text that is no longer selected goes at once; the next one waits to settle.
  const dropStale = useCallback(() => {
    const container = containerRef.current;
    const text = container ? readQuotableSelection(container)?.text : undefined;
    setOpen((current) => (current && current.text !== text ? null : current));
  }, [containerRef]);

  useSelectionListeners(
    containerRef,
    { toolbarRef, pointerTypeRef, mouseSelectingRef, pressingToolbarRef },
    { sync, schedule, onSelectionChange: dropStale },
  );

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);

  const close = useCallback(() => {
    pressingToolbarRef.current = false;
    setOpen(null);
  }, []);
  const dismiss = useCallback(() => {
    dismissedTextRef.current = open?.text ?? null;
    setOpen(null);
  }, [open]);

  return { open, toolbarRef, dismiss, close };
}

type ListenerRefs = {
  toolbarRef: RefObject<HTMLDivElement>;
  pointerTypeRef: { current: string };
  mouseSelectingRef: { current: boolean };
  pressingToolbarRef: { current: boolean };
};
type ListenerActions = { sync: () => void; schedule: (delayMs: number) => void; onSelectionChange: () => void };

/** Document/container listeners that feed `useQuoteSelection`. */
function useSelectionListeners(containerRef: RefObject<HTMLElement>, refs: ListenerRefs, actions: ListenerActions) {
  const { toolbarRef, pointerTypeRef, mouseSelectingRef, pressingToolbarRef } = refs;
  const { sync, schedule, onSelectionChange } = actions;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;

    const onPointerDown = (event: PointerEvent) => {
      if (toolbarRef.current?.contains(event.target as Node)) {
        pressingToolbarRef.current = true;
        return;
      }
      pointerTypeRef.current = event.pointerType || 'mouse';
      mouseSelectingRef.current = pointerTypeRef.current === 'mouse';
    };
    const onPointerEnd = () => {
      if (pressingToolbarRef.current) {
        setTimeout(() => {
          pressingToolbarRef.current = false;
          sync();
        }, TOOLBAR_PRESS_GRACE_MS);
        return;
      }
      if (!mouseSelectingRef.current) return;
      mouseSelectingRef.current = false;
      schedule(0); // after the release has been applied to the selection
    };
    const onSelection = () => {
      if (pressingToolbarRef.current) return;
      onSelectionChange();
      if (!mouseSelectingRef.current) schedule(SELECTION_SETTLE_MS);
    };
    let frame: number | null = null;
    const onReposition = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        sync();
      });
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('pointerup', onPointerEnd, true);
    document.addEventListener('pointercancel', onPointerEnd, true);
    document.addEventListener('selectionchange', onSelection);
    container.addEventListener('scroll', onReposition, { passive: true });
    window.addEventListener('resize', onReposition);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointerup', onPointerEnd, true);
      document.removeEventListener('pointercancel', onPointerEnd, true);
      document.removeEventListener('selectionchange', onSelection);
      container.removeEventListener('scroll', onReposition);
      window.removeEventListener('resize', onReposition);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [containerRef, toolbarRef, pointerTypeRef, mouseSelectingRef, pressingToolbarRef, sync, schedule, onSelectionChange]);
}
