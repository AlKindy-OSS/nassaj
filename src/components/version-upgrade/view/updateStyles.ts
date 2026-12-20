/**
 * Shared class names of the update dialog (T-2216). Semantic theme tokens
 * only, so the dialog follows whichever preset is active.
 */

const BUTTON_BASE = 'inline-flex min-h-9 items-center justify-center gap-2 rounded-lg text-sm transition-colors '
  + 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 '
  + 'focus-visible:ring-offset-card disabled:cursor-not-allowed disabled:opacity-50';

/** The one solid action of a frame. Pair with `data-keep-fill` (touch hover reset). */
export const PRIMARY_BUTTON = `${BUTTON_BASE} bg-primary px-5 font-semibold text-primary-foreground hover:bg-primary/90`;

/** A plain action beside the primary one, e.g. "Close". */
export const SECONDARY_BUTTON = `${BUTTON_BASE} border border-border bg-muted px-5 font-medium text-foreground hover:bg-accent`;

/** A low-emphasis action, e.g. "Later" or "Cancel update". */
export const QUIET_BUTTON = `${BUTTON_BASE} px-2 font-medium text-muted-foreground hover:text-foreground`;

/** A destructive confirmation inside a step. */
export const DANGER_BUTTON = `${BUTTON_BASE} bg-destructive px-4 font-medium text-destructive-foreground hover:bg-destructive/90`;

/** An inline text action inside a step or a notice. */
export const INLINE_BUTTON = 'inline-flex items-center gap-1.5 rounded text-[13px] leading-6 text-foreground '
  + 'hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring '
  + 'disabled:cursor-not-allowed disabled:opacity-50';

/** Secondary detail text under a step title or in a notice. */
export const DETAIL_TEXT = 'text-[13px] leading-6 text-muted-foreground';

/** A small bordered action inside a step, e.g. "Close 2 terminals and update". */
export const STEP_BUTTON = 'inline-flex min-h-8 items-center gap-2 rounded-md border border-border bg-card px-3 '
  + 'text-[13px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none '
  + 'focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';
