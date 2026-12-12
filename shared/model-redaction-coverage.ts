/**
 * model-redaction-coverage (T-1801 M5, ADR-236 §5): how far each harness can hide
 * secrets from the model, and the one rule that turns the node state and a
 * session's harness into warning codes. Shared so the server audit and the
 * session header cannot disagree. No harness version is ever a warning code
 * (owner 2026-12-12: nassaj works with every harness version).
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
  /** Codex / agy: their PostToolUse redaction hook runs for this session (M7). */
  nativeHookShipped?: boolean;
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
  } else {
    const level = coverageFor(provider, options);
    if (level === 'unenforced') codes.push('harness_unenforced');
    else if (level === 'best_effort') codes.push('harness_best_effort');
  }
  return codes;
}

/**
 * T-2128 qa round 1 item 3 (ADR-236 decision 3): tool input a harness runs with no nassaj guard
 * check. A case no guard can enforce still runs. Measured: on Codex a hook's stderr and
 * systemMessage reach no user, and agy's display of them is unmeasured, so the session header is
 * the channel: since T-2189 (ADR-236 U15) a static gap is a limit (neutral dot and a Settings line),
 * never a badge. Static per harness, and not tied to the redaction switch.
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

/** Keeps only guard-gap codes this build knows (the client filters the server's answer). */
export function knownGuardGapCodes(value: unknown): GuardGapCode[] {
  if (!Array.isArray(value)) return [];
  const known = new Set<string>(GUARD_GAP_CODES);
  return value.filter((code): code is GuardGapCode => typeof code === 'string' && known.has(code));
}

/*
 * T-2189 (ADR-236 U15): four tiers decide how the header shows a session's protection.
 * - fault: protection is really off on this server (warning colour for everyone, not dismissible).
 * - degraded: protection works but the owner has something to fix (a quiet dot).
 * - unknown: not verified yet, or the status could not be read (a quiet dot, never "fine").
 * - limit: what a harness can never hide (a quiet dot; explained in Settings, never a badge).
 */
export type RedactionTier = 'ok' | 'fault' | 'degraded' | 'unknown' | 'limit';

/** Where a Claude hook state comes from: a measured spawn of this member, or the pre-launch check. */
export type HookSource = 'spawn' | 'precheck';

/** A Claude hook reading; without `source` (an old server) the worst case applies. */
export type HookReading = { state: string; source?: HookSource };

export const NODE_REASON_CODES = [
  'unprovisioned', 'integrity', 'claude_hook_inactive', 'claude_hook_drift', 'stale', 'native_hook_missing',
  'codex_core_guards_incomplete', 'events_unreadable', 'status_unreadable',
] as const;

export type NodeReasonCode = (typeof NODE_REASON_CODES)[number];

export const LIMIT_CODES = ['harness_best_effort', 'harness_unenforced', 'agy_unjudged_tools', 'codex_write_stdin'] as const;

export type LimitCode = (typeof LIMIT_CODES)[number];

const CODE_TIER: Readonly<Record<string, RedactionTier>> = Object.freeze({
  unprovisioned: 'fault',
  integrity: 'fault',
  claude_hook_drift: 'fault',
  stale: 'degraded',
  native_hook_missing: 'degraded',
  codex_core_guards_incomplete: 'degraded',
  events_unreadable: 'degraded',
  status_unreadable: 'unknown',
  ...Object.fromEntries(LIMIT_CODES.map((code) => [code, 'limit'])),
});

const TIER_RANK: Readonly<Record<RedactionTier, number>> = Object.freeze({ ok: 0, limit: 1, degraded: 2, unknown: 3, fault: 4 });

/** The tier of one code; an unrecognised value is unknown, never fine. */
function codeTier(code: unknown, hookSource: unknown): RedactionTier {
  if (code === 'claude_hook_inactive') return hookSource === 'precheck' ? 'unknown' : 'fault';
  if (typeof code !== 'string' || !Object.prototype.hasOwnProperty.call(CODE_TIER, code)) return 'unknown';
  return CODE_TIER[code];
}

/**
 * The worst tier of `codes` (node reasons, limits or an old server's warning codes); `ok` when empty.
 * `claude_hook_inactive` is a fault unless `hookSource` says it is a pre-launch guess.
 */
export function tierOf(codes: readonly unknown[], hookSource?: unknown): RedactionTier {
  return codes.reduce<RedactionTier>((worst, code) => {
    const tier = codeTier(code, hookSource);
    return TIER_RANK[tier] > TIER_RANK[worst] ? tier : worst;
  }, 'ok');
}

/** True for a limit code this build knows. */
export function isLimitCode(code: unknown): code is LimitCode {
  return typeof code === 'string' && (LIMIT_CODES as readonly string[]).includes(code);
}

/** Keeps only limit codes this build knows (the client filters the server's answer). */
export function knownLimitCodes(value: unknown): LimitCode[] {
  return Array.isArray(value) ? value.filter(isLimitCode) : [];
}

export type SessionAssessment = {
  node: Exclude<RedactionTier, 'limit'>;
  nodeReasons: NodeReasonCode[];
  limits: LimitCode[];
  hookSource?: HookSource;
};

type AssessOptions = {
  claudeHook?: HookReading | null;
  nativeHookShipped?: boolean;
  /** Fleet lag: this server's nassaj-core lacks some Codex guards. */
  coreGuardsMissing?: boolean;
  /** False when the hook events file exists but cannot be read safely. */
  eventsReadable?: boolean;
};

/** The Claude hook reason, if any: drift is a fault from any source; otherwise provenance decides. */
function claudeHookReason(reading: HookReading | null | undefined): NodeReasonCode | null {
  if (reading?.state === 'ok') return null;
  return reading?.state === 'drift' ? 'claude_hook_drift' : 'claude_hook_inactive';
}

/** The redaction reasons and the harness limit of one run (switch ON). */
function redactionPart(status: RedactionStatusInput, provider: string | null | undefined, options: AssessOptions) {
  if (!status.provisioned) return { reasons: ['unprovisioned'] as NodeReasonCode[], limit: null };
  const reasons: NodeReasonCode[] = [];
  if (status.stale) reasons.push('stale');
  if (!status.macOk) reasons.push('integrity');
  if (options.eventsReadable === false) reasons.push('events_unreadable');
  if (provider === 'claude') {
    const hook = claudeHookReason(options.claudeHook);
    if (hook) reasons.push(hook);
    return { reasons, limit: null };
  }
  const level = coverageFor(provider, { nativeHookShipped: options.nativeHookShipped });
  const hookMissing = NATIVE_HOOK_HARNESSES.has(provider ?? '') && options.nativeHookShipped !== true;
  if (hookMissing) reasons.push('native_hook_missing');
  const limit: LimitCode | null = level === 'best_effort' ? 'harness_best_effort'
    : level === 'unenforced' ? 'harness_unenforced' : null;
  return { reasons, limit };
}

/**
 * The tiered view of one run (T-2189): node tier and its reasons, plus the harness limits (static
 * guard gaps included). The switch OFF is an owner decision: no redaction reason, no harness limit.
 */
export function assessSession(
  status: RedactionStatusInput, provider: string | null | undefined, options: AssessOptions = {},
): SessionAssessment {
  const { reasons, limit } = status.enabled ? redactionPart(status, provider, options) : { reasons: [], limit: null };
  if (options.coreGuardsMissing) reasons.push('codex_core_guards_incomplete');
  const staticGaps = guardGapsFor(provider).flatMap((gap) => (isLimitCode(gap) ? [gap] : []));
  const limits: LimitCode[] = [...(limit ? [limit] : []), ...staticGaps];
  const hookSource = provider === 'claude' ? options.claudeHook?.source : undefined;
  const node = tierOf(reasons, hookSource) as SessionAssessment['node'];
  return { node, nodeReasons: reasons, limits, ...(hookSource ? { hookSource } : {}) };
}

/** Legacy code for a v2 reason an old client must still see as a pill (qa C1: hiding really off). */
const LEGACY_CODE: Readonly<Record<string, SessionWarningCode>> = Object.freeze({
  claude_hook_drift: 'claude_hook_inactive',
  native_hook_missing: 'harness_unenforced',
});

/**
 * The legacy `warnings` field, in the codes an old client knows: the fault codes, and a missing
 * Codex/agy hook (degraded here, but that agent hides nothing, qa C1). An old client keeps its pill
 * for those and loses it for everything else.
 */
export function legacyWarnings({ nodeReasons, hookSource }: Pick<SessionAssessment, 'nodeReasons' | 'hookSource'>):
  SessionWarningCode[] {
  const legacy = nodeReasons.filter((code) => code === 'native_hook_missing' || codeTier(code, hookSource) === 'fault')
    .map((code) => LEGACY_CODE[code] ?? code as SessionWarningCode);
  return [...new Set(legacy)];
}
