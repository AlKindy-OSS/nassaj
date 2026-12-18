/**
 * Shared run-status wording for ClaudeStatus and AgentStatusCard (B-1695).
 *
 * Providers and client hooks emit raw English status words ("Processing",
 * "Working...", "Waiting for permission"); both status surfaces map them to
 * i18n keys so every harness shows the localized label.
 */
type Translate = (key: string, options?: { defaultValue?: string }) => string;

const STATUS_TEXT_KEYS: Record<string, string> = {
  thinking: 'claudeStatus.actions.thinking',
  processing: 'claudeStatus.actions.processing',
  analyzing: 'claudeStatus.actions.analyzing',
  working: 'claudeStatus.actions.working',
  computing: 'claudeStatus.actions.computing',
  reasoning: 'claudeStatus.actions.reasoning',
  'waiting for permission': 'claudeStatus.actions.waitingPermission',
  // T-2113: the server's line while a turn waits on hooks (tool_progress heartbeats).
  'running checks': 'claudeStatus.actions.runningChecks',
};

const TRAILING_ELLIPSIS = /[.…]+$/;

/** Drops trailing dots/ellipsis; the animated dots span supplies them (no stray dots in RTL). */
export function stripTrailingEllipsis(text: string): string {
  return text.replace(TRAILING_ELLIPSIS, '');
}

/** i18n key for a known raw status word, or undefined for unknown text. */
export function statusTranslationKey(text: string): string | undefined {
  const normalized = stripTrailingEllipsis(text.trim()).toLowerCase();
  return Object.prototype.hasOwnProperty.call(STATUS_TEXT_KEYS, normalized)
    ? STATUS_TEXT_KEYS[normalized]
    : undefined;
}

/** Localized status text; unknown text passes through unchanged. */
export function localizeStatusText(text: string, t: Translate): string {
  const key = statusTranslationKey(text);
  return key ? t(key, { defaultValue: text }) : text;
}

/** Elapsed time is not evidence of a particular activity. */
export function activeRunLabel(text: string | null | undefined, t: Translate): string {
  const label = stripTrailingEllipsis(text?.trim() ?? '');
  return localizeStatusText(label || 'Working', t);
}
