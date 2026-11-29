import { useEffect } from 'react';
import type { ReactNode, RefObject } from 'react';

/** Round icon control, same look as the lightbox toolbar. */
export const EDIT_CONTROL_CLASS = 'inline-flex min-h-10 min-w-10 items-center justify-center rounded-full p-2 '
  + 'text-white transition-colors hover:bg-white/15 focus:outline-none focus-visible:ring-2 '
  + 'focus-visible:ring-white disabled:cursor-not-allowed disabled:opacity-40';

/** Text action in the editor footer. */
export const EDIT_ACTION_CLASS = 'inline-flex min-h-10 items-center gap-2 rounded-full px-4 py-2 text-sm '
  + 'font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-white '
  + 'focus-visible:ring-offset-2 focus-visible:ring-offset-black disabled:cursor-not-allowed disabled:opacity-40';

export const EDIT_PRIMARY_CLASS = `${EDIT_ACTION_CLASS} bg-primary text-primary-foreground hover:bg-primary/90`;
export const EDIT_SECONDARY_CLASS = `${EDIT_ACTION_CLASS} bg-white/10 text-white hover:bg-white/20`;

interface EditorLayerProps {
  label: string;
  layerRef: RefObject<HTMLDivElement>;
  children: ReactNode;
}

/**
 * Full-screen modal layer above the lightbox for one editing step. It sits
 * outside the lightbox overlay so the zoom/pan gestures there never see the
 * pen. The lightbox keeps Escape and the Tab trap; this layer only takes
 * initial focus.
 */
export const EditorLayer = ({ label, layerRef, children }: EditorLayerProps) => {
  useEffect(() => {
    layerRef.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus();
  }, [layerRef]);

  return (
    <div
      ref={layerRef}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      className="fixed inset-0 z-[105] flex select-none flex-col bg-black text-white"
    >
      {children}
    </div>
  );
};
