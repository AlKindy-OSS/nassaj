/**
 * theme-mode.ts — shared theme-mode resolution logic.
 *
 * Single source of truth for mapping a stored theme mode value
 * ('light' | 'dark' | 'system' | null/unknown) to a boolean isDark flag.
 *
 * Consumed by:
 *  - ThemeContext.jsx (React runtime)
 *  - theme-presets.ts → applyStoredThemePreset() (pre-React boot)
 *
 * Keeping this in one place prevents the two call-sites from diverging
 * (which previously caused a visible flash when 'system' was stored).
 */

/** All valid values that may be written to localStorage under key 'theme'. */
export const THEME_MODES = ['light', 'dark', 'system'] as const;
export type ThemeMode = (typeof THEME_MODES)[number];

/**
 * Resolve whether dark mode is active for a given theme mode string.
 *
 * - 'dark'   → true
 * - 'light'  → false
 * - 'system' → follow window.matchMedia('(prefers-color-scheme: dark)')
 * - null / unknown value → treat as 'system' (safe default for new users
 *   and for any value written by a future version we haven't seen yet)
 */
export function resolveIsDark(mode: string | null | undefined): boolean {
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  // 'system', null, or any unrecognised value → defer to OS preference
  return typeof window !== 'undefined' && window.matchMedia
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : false;
}

/**
 * The CSS `color-scheme` the root declares for a stored mode, so native
 * scrollbars, form controls and the canvas match the theme (Gecko otherwise
 * paints them light; Chrome's "Darken websites" would re-darken a dark page).
 * 'system' / unknown declares both: the UA then follows the same user preference
 * that resolveIsDark() reads, and a single value can never pin
 * `prefers-color-scheme` (the CSSWG lets a page's color-scheme feed that query;
 * Firefox Nightly already does this for <meta name="color-scheme">).
 */
export function colorSchemeFor(mode: string | null | undefined): 'light' | 'dark' | 'light dark' {
  if (mode === 'dark') return 'dark';
  if (mode === 'light') return 'light';
  return 'light dark';
}

/**
 * Quick-toggle order: light → system → dark → light. It follows the toggle's
 * knob positions (start, middle, end), so a press steps to the neighbour
 * instead of jumping over the middle (B-1977).
 */
const CYCLE_NEXT: Record<ThemeMode, ThemeMode> = {
  light: 'system',
  system: 'dark',
  dark: 'light',
};

/**
 * The mode a quick toggle moves to from `mode`. Unknown values start the cycle
 * at 'light', matching resolveIsDark's treatment of them as 'system'.
 */
export function nextThemeMode(mode: string | null | undefined): ThemeMode {
  return CYCLE_NEXT[mode as ThemeMode] ?? 'light';
}
