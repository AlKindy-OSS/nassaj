/**
 * model-redaction-coverage (T-1801 M5, ADR-236 §5): how far each harness can hide
 * secrets from the model, and the one rule that turns the node state and a
 * session's harness into warning codes. Shared so the server audit and the
 * session header cannot disagree.
 *
 * - enforced: every tool output passes the redactor before the model reads it.
 * - best_effort: the redaction hook rewrites most tool output, but the harness has
 *   paths no hook sees (T-1801 M7, measured on the wire): Codex 0.169.0 runs no
 *   PostToolUse for a command still running at yield time, write_stdin or an MCP
 *   error; agy 1.5.24 (-p and ACP alike) cannot replace a tool error or the first
 *   answer of a run_command that goes to the background. An agent can steer output
 *   into those paths, so these harnesses are never "enforced".
 * - unenforced: nothing hides secrets from this harness's model; any harness not
 *   listed is unenforced.
 * Claude depends on its PostToolUse hook: enforced only while the hook check
 * (M6 `claudeHook.state`) is `ok`; not installed, drifted or unknown is unenforced.
 * Codex and agy are best_effort only while the node's nassaj-core ships their hook
 * (`nativeHookShipped`); otherwise, or when unknown, unenforced.
 */

export type RedactionCoverage = 'enforced' | 'best_effort' | 'unenforced';

/** The M6 hook check states; anything else (or a missing value) reads as unknown. */
export type ClaudeHookState = 'ok' | 'not_installed' | 'drift' | 'unknown';

/** Harness ids as in `shared/sessionBuckets.ts`. Local models run through OpenCode. */
export const REDACTION_COVERAGE: Readonly<Record<string, RedactionCoverage>> = Object.freeze({
  claude: 'enforced',
  opencode: 'enforced',
  glm: 'enforced',
  kimi: 'enforced',
  qwen: 'enforced',
  dsh: 'enforced',
  codex: 'best_effort',
  antigravity: 'best_effort',
});

/** Harnesses whose level depends on the node's nassaj-core shipping their redaction hook (M7). */
const NATIVE_HOOK_HARNESSES = new Set(['codex', 'antigravity']);

/** Known holes named by ADR-236, shown to the owner as they are. */
export const DECLARED_GAPS = [
  'claude_failed_bash',
  'mcp_errors',
  'claude_monitor',
  'opencode_pure',
  'codex_unhooked_output',
  'agy_unhooked_output',
] as const;

export type DeclaredGap = (typeof DECLARED_GAPS)[number];

export const SESSION_WARNING_CODES = [
  'unprovisioned',
  'stale',
  'integrity',
  'claude_hook_inactive',
  'harness_unenforced',
  'harness_best_effort',
  'harness_unverified',
  'claude_unverified',
] as const;

export type SessionWarningCode = (typeof SESSION_WARNING_CODES)[number];

/** The node state the rule needs (a subset of the server's KnownValueStatus). */
export type RedactionStatusInput = {
  enabled: boolean;
  provisioned: boolean;
  stale: boolean;
  macOk: boolean;
};

type RuleOptions = {
  claudeHookState?: string | null;
  claudeUnverified?: boolean;
  /** Codex / agy: their PostToolUse redaction hook runs for this session (M7). */
  nativeHookShipped?: boolean;
  /** Codex / agy: the installed CLI is not a version the hook's channel was verified on (M7 qa H2). */
  nativeUnverified?: boolean;
};

/**
 * Coverage level of a harness; an unknown or missing id is not enforced, and
 * Claude is enforced only while its hook state is `ok`.
 */
export function coverageFor(
  provider: string | null | undefined,
  { claudeHookState, nativeHookShipped }: RuleOptions = {},
): RedactionCoverage {
  if (!provider || !Object.prototype.hasOwnProperty.call(REDACTION_COVERAGE, provider)) return 'unenforced';
  if (provider === 'claude' && claudeHookState !== 'ok') return 'unenforced';
  if (NATIVE_HOOK_HARNESSES.has(provider) && nativeHookShipped !== true) return 'unenforced';
  return REDACTION_COVERAGE[provider];
}

/**
 * Warning codes for one session. Empty when the owner turned the switch OFF:
 * that is an owner decision, shown in Settings, not a fault in the session.
 * An unprovisioned node hides nothing anywhere, so it is the only code then.
 */
export function sessionWarnings(
  status: RedactionStatusInput,
  provider: string | null | undefined,
  options: RuleOptions = {},
): SessionWarningCode[] {
  if (!status.enabled) return [];
  if (!status.provisioned) return ['unprovisioned'];
  const codes: SessionWarningCode[] = [];
  if (status.stale) codes.push('stale');
  if (!status.macOk) codes.push('integrity');
  if (provider === 'claude') {
    if (options.claudeHookState !== 'ok') codes.push('claude_hook_inactive');
    if (options.claudeUnverified) codes.push('claude_unverified');
  } else {
    const level = coverageFor(provider, options);
    if (level === 'unenforced') codes.push('harness_unenforced');
    else if (level === 'best_effort') codes.push('harness_best_effort');
    if (level === 'best_effort' && options.nativeUnverified) codes.push('harness_unverified');
  }
  return codes;
}

/** Keeps only codes this build knows (the client filters the server's answer). */
export function knownWarningCodes(value: unknown): SessionWarningCode[] {
  if (!Array.isArray(value)) return [];
  const known = new Set<string>(SESSION_WARNING_CODES);
  return value.filter((code): code is SessionWarningCode => typeof code === 'string' && known.has(code));
}

/**
 * T-2128 qa round 1 item 3 (ADR-236 decision 3): tool input a harness runs with no nassaj guard
 * check. Owner rule: a case no guard can enforce runs, with a VISIBLE warning. Measured: on Codex
 * a hook's stderr and systemMessage reach no user, and agy's display of them is unmeasured, so the
 * session badge is the channel. Static per harness, and not tied to the redaction switch.
 * - agy_unjudged_tools: agy run_workflow, swarm and manage_task send_input run with a warning only.
 * - codex_write_stdin: Codex write_stdin (input to an interactive shell) fires no hook at all.
 * - codex_core_guards_incomplete (fleet lag): this server's nassaj-core lacks some Codex guards
 *   (nodes sync nassaj-core on their own schedule); the server adds it with the guard names.
 */
export const GUARD_GAP_CODES = ['agy_unjudged_tools', 'codex_write_stdin', 'codex_core_guards_incomplete'] as const;

export type GuardGapCode = (typeof GUARD_GAP_CODES)[number];

const GUARD_GAPS: Readonly<Record<string, readonly GuardGapCode[]>> = Object.freeze({
  antigravity: Object.freeze(['agy_unjudged_tools'] as const),
  codex: Object.freeze(['codex_write_stdin'] as const),
});

/** The guard gaps of a harness; none for an unknown or missing id. */
export function guardGapsFor(provider: string | null | undefined): GuardGapCode[] {
  if (!provider || !Object.prototype.hasOwnProperty.call(GUARD_GAPS, provider)) return [];
  return [...GUARD_GAPS[provider]];
}

/** Keeps only plausible guard engine names (lowercase, dashes), at most 16 (the client filters the server's answer). */
export function knownGuardNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((name): name is string => typeof name === 'string' && /^[a-z][a-z-]{0,39}$/u.test(name)).slice(0, 16);
}

/** Keeps only guard-gap codes this build knows (the client filters the server's answer). */
export function knownGuardGapCodes(value: unknown): GuardGapCode[] {
  if (!Array.isArray(value)) return [];
  const known = new Set<string>(GUARD_GAP_CODES);
  return value.filter((code): code is GuardGapCode => typeof code === 'string' && known.has(code));
}
