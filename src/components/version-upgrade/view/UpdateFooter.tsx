import type { ReactNode } from 'react';

interface UpdateFooterProps {
  /** A note, a hint or a low-emphasis action at the footer's start. */
  start?: ReactNode;
  /** The frame's buttons, at the footer's end. */
  children: ReactNode;
}

/** The dialog footer: a note or quiet action, then the frame's buttons. */
export function UpdateFooter({ start, children }: UpdateFooterProps) {
  return (
    <footer className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-border px-6 py-3.5">
      {/* Wide enough to wrap the buttons onto their own line on a phone; gone when it holds nothing. */}
      <div className="min-w-48 flex-1 space-y-1 empty:hidden">{start}</div>
      <div className="ms-auto flex shrink-0 flex-wrap items-center justify-end gap-2">{children}</div>
    </footer>
  );
}
