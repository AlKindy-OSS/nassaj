import type { CSSProperties, ReactNode } from 'react';

import { cn } from '../../../lib/utils';
import { useCycleElapsedResolver } from '../hooks/useCycleElapsed';

type CycleElapsedMarkerProps = {
  resetsAt: string | null | undefined;
  /** Cycle length; unknown (null) renders the bar alone. */
  cycleMs: number | null | undefined;
  /** Full surfaces show the caption under the tick; compact ones carry it in `title`. */
  showCaption?: boolean;
  /** Classes for the positioned wrapper around the bar (size it like the bar). */
  className?: string;
  /** Render spans instead of divs, for bars inside phrasing content (buttons, rows). */
  inline?: boolean;
  /** The usage bar itself. Its fill must grow from the inline-start edge. */
  children: ReactNode;
};

const percent = (fraction: number) => `${+(fraction * 100).toFixed(2)}%`;

/**
 * Wraps a usage bar with a "time elapsed" tick: a thin vertical line at the
 * share of the reset cycle already gone, plus (optionally) a caption such as
 * "Now: day 5 of 7". Positioned with logical insets, so under RTL the tick
 * counts from the right exactly like the bar's fill.
 */
export default function CycleElapsedMarker({
  resetsAt,
  cycleMs,
  showCaption = false,
  className,
  inline = false,
  children,
}: CycleElapsedMarkerProps) {
  const Box = inline ? 'span' : 'div';
  const resolve = useCycleElapsedResolver();
  const elapsed = resolve(resetsAt, cycleMs);
  const tickStyle: CSSProperties | undefined = elapsed
    ? { insetInlineStart: percent(elapsed.fraction), marginInlineStart: '-1px' }
    : undefined;
  // Anchor the caption on the tick, growing toward the roomier side so it never overflows.
  const captionStyle: CSSProperties | undefined = elapsed
    ? elapsed.fraction < 0.5
      ? { insetInlineStart: percent(elapsed.fraction) }
      : { insetInlineEnd: percent(1 - elapsed.fraction) }
    : undefined;

  return (
    <>
      <Box
        className={cn('relative block', className)}
        title={elapsed && !showCaption ? elapsed.caption : undefined}
      >
        {children}
        {elapsed && (
          <span
            aria-hidden="true"
            data-testid="cycle-elapsed-tick"
            className="pointer-events-none absolute -bottom-0.5 -top-0.5 w-0.5 rounded-full bg-foreground/70"
            style={tickStyle}
          />
        )}
      </Box>
      {elapsed && showCaption && (
        <Box className="relative block h-4">
          <span
            data-testid="cycle-elapsed-caption"
            className="absolute top-0 whitespace-nowrap text-[11px] leading-4 tabular-nums text-muted-foreground"
            style={captionStyle}
          >
            {elapsed.caption}
          </span>
        </Box>
      )}
    </>
  );
}
