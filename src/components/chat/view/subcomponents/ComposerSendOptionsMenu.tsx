import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { SlidersHorizontal } from 'lucide-react';

import { cn } from '../../../../lib/utils';
import { PromptInputButton } from '../../../../shared/view/ui';

import { resolveAnchoredPlacement } from './anchoredPopover';
import type { AnchoredPlacement } from './anchoredPopover';
import { COMPOSER_ICON_BUTTON_CLASS } from './composerToolbarStyles';

export type SendOptionItem = {
  key: string;
  label: string;
  description?: string;
  /** A leading glyph or state dot; decorative, the label carries the meaning. */
  leading?: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  /** Cycling toggles (permission mode, chat/agent) keep the menu open so the new state reads in place. */
  keepOpen?: boolean;
};

type ComposerSendOptionsMenuProps = {
  items: SendOptionItem[];
  triggerLabel: string;
  menuLabel: string;
  /** Colour class of a small state dot on the trigger; null = nothing worth flagging. */
  triggerDotClass?: string | null;
  className?: string;
};

const PREFERRED_WIDTH = 256;

/**
 * T-2203: below `sm` the composer row keeps only the input tools and the send
 * cluster; the secondary controls it used to squeeze in (permission mode,
 * chat/agent mode, schedule, clear) live here instead. Portalled to the body
 * because the composer box clips (`overflow-hidden`) and the tools row scrolls.
 */
export default function ComposerSendOptionsMenu({
  items,
  triggerLabel,
  menuLabel,
  triggerDotClass = null,
  className,
}: ComposerSendOptionsMenuProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  if (items.length === 0) return null;

  return (
    <>
      <PromptInputButton
        ref={triggerRef}
        className={cn(COMPOSER_ICON_BUTTON_CLASS, 'relative', className)}
        aria-label={triggerLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <SlidersHorizontal aria-hidden="true" />
        {triggerDotClass && (
          <span
            aria-hidden="true"
            className={cn('pointer-events-none absolute end-1 top-1 h-2 w-2 rounded-full ring-2 ring-background', triggerDotClass)}
          />
        )}
      </PromptInputButton>
      {open && (
        <SendOptionsPopover
          id={menuId}
          items={items}
          label={menuLabel}
          anchorRef={triggerRef}
          onClose={close}
        />
      )}
    </>
  );
}

function SendOptionsPopover({
  id,
  items,
  label,
  anchorRef,
  onClose,
}: {
  id: string;
  items: SendOptionItem[];
  label: string;
  anchorRef: React.RefObject<HTMLButtonElement>;
  onClose: (restoreFocus: boolean) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [placement, setPlacement] = useState<AnchoredPlacement | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const isRtl = document.documentElement.dir === 'rtl' || document.body.dir === 'rtl';

  useLayoutEffect(() => {
    const reposition = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (!rect) return;
      setPlacement(resolveAnchoredPlacement({
        trigger: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        measuredHeight: menuRef.current?.offsetHeight ?? 0,
        preferredWidth: PREFERRED_WIDTH,
        isRtl,
      }));
    };
    reposition();
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [anchorRef, isRtl, items.length]);

  // The first paint is `visibility: hidden` until placed, and a hidden item
  // refuses focus, so focus moves in once the menu is actually placed.
  const isPlaced = placement !== null;
  useEffect(() => {
    if (isPlaced) itemRefs.current[activeIndex]?.focus();
  }, [activeIndex, isPlaced]);

  // Outside press closes (the trigger toggles itself); Escape closes from anywhere.
  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (menuRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      onClose(false);
    };
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') onClose(true);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [anchorRef, onClose]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const last = items.length - 1;
    const moves: Record<string, () => number> = {
      ArrowDown: () => (activeIndex >= last ? 0 : activeIndex + 1),
      ArrowUp: () => (activeIndex <= 0 ? last : activeIndex - 1),
      Home: () => 0,
      End: () => last,
    };
    if (event.key === 'Tab') {
      event.preventDefault();
      onClose(true);
      return;
    }
    const move = moves[event.key];
    if (!move) return;
    event.preventDefault();
    setActiveIndex(move());
  };

  const runItem = (item: SendOptionItem) => {
    if (item.disabled) return;
    item.onSelect();
    if (!item.keepOpen) onClose(true);
  };

  return createPortal(
    <div
      ref={menuRef}
      id={id}
      role="menu"
      aria-label={label}
      aria-orientation="vertical"
      onKeyDown={handleKeyDown}
      // design-ok: portal coordinates are physical by necessity; direction is
      // resolved in resolveAnchoredPlacement through `isRtl` (same as the voice menu).
      style={placement
        ? {
            position: 'fixed',
            top: placement.top,
            bottom: placement.bottom,
            left: placement.left,
            right: placement.right,
            width: placement.width,
            maxHeight: placement.maxHeight,
            zIndex: 80,
          }
        : { position: 'fixed', top: 0, left: 0, visibility: 'hidden', zIndex: 80 }}
      className="overflow-y-auto rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-xl outline-none"
    >
      {items.map((item, index) => (
        <button
          key={item.key}
          ref={(node) => { itemRefs.current[index] = node; }}
          type="button"
          role="menuitem"
          tabIndex={index === activeIndex ? 0 : -1}
          aria-disabled={item.disabled || undefined}
          onClick={() => runItem(item)}
          onMouseEnter={() => setActiveIndex(index)}
          className={cn(
            'flex min-h-11 w-full select-none items-center gap-3 rounded-lg px-3 py-2 text-start text-sm outline-none',
            'transition-colors duration-150 motion-reduce:transition-none',
            item.disabled
              ? 'cursor-not-allowed opacity-50'
              : 'hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground',
          )}
        >
          {item.leading && (
            <span aria-hidden="true" className="grid h-5 w-5 shrink-0 place-items-center text-muted-foreground [&_svg]:size-4">
              {item.leading}
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span className="block font-medium leading-5">{item.label}</span>
            {item.description && (
              <span className="mt-0.5 block text-xs leading-4 text-muted-foreground">{item.description}</span>
            )}
          </span>
        </button>
      ))}
    </div>,
    document.body,
  );
}
