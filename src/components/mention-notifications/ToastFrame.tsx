import { useEffect, useState, type HTMLAttributes, type ReactNode } from 'react';
import { X, type LucideIcon } from 'lucide-react';

import { cn } from '../../lib/utils';

const FOCUS_CLASS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
export const TOAST_ACTION_CLASS = cn('flex min-h-8 shrink-0 items-center rounded-md px-2 text-sm font-medium text-primary hover:bg-accent [@media(pointer:coarse)]:min-h-11', FOCUS_CLASS);

/** Holds every toast in one column, so two of them never overlap. */
export function ToastStack({ children }: { children: ReactNode }) {
  return (
    <div
      // Top, under the 46px header (plus the safe area), end-aligned; full width
      // on narrow screens. Never at the bottom, where the composer lives.
      className="pointer-events-none fixed top-[calc(env(safe-area-inset-top)+3.25rem)] z-50 flex w-[min(22.5rem,calc(100vw-2rem))] flex-col gap-2 max-md:inset-x-3 max-md:w-auto md:end-4 [&>*]:pointer-events-auto"
    >
      {children}
    </div>
  );
}

type Props = HTMLAttributes<HTMLDivElement> & {
  icon: LucideIcon;
  dismissLabel: string;
  onDismiss: () => void;
  [data: `data-${string}`]: unknown;
};

/** One toast: icon, content, close button. Not a live region; the provider speaks for it. */
export default function ToastFrame({ icon: Icon, dismissLabel, onDismiss, children, ...rest }: Props) {
  const [entered, setEntered] = useState(false);
  useEffect(() => { const frame = requestAnimationFrame(() => setEntered(true)); return () => cancelAnimationFrame(frame); }, []);
  return (
    <div
      {...rest}
      className={cn(
        'flex items-center gap-2.5 rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-xl',
        'transition-[opacity,transform] duration-200 motion-reduce:transition-none',
        entered ? 'translate-y-0 opacity-100' : '-translate-y-2 opacity-0 motion-reduce:translate-y-0 motion-reduce:opacity-100',
      )}
    >
      <Icon className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
      {children}
      <button
        type="button"
        onClick={onDismiss}
        aria-label={dismissLabel}
        className={cn('flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11', FOCUS_CLASS)}
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
