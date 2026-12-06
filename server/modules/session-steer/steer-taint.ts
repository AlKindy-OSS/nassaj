/**
 * Steered-turn gate (T-1903, redesigned by T-2126 / ADR-237 D3).
 *
 * Once another member's text entered a run, every tool except a short
 * read-only allowlist needs the STARTER's say, and the sub-agent launchers
 * (Agent, Task, Workflow) are refused outright — a sub-agent would carry the
 * injected instruction beyond this gate. The gate is an allowlist on purpose:
 * a tool the SDK adds tomorrow is gated by default.
 *
 * The gate runs as an http PreToolUse hook (steer-hook-server.ts) on every
 * steerable run. This module is its pure decision table; the listener turns a
 * decision into the CLI's hook answer.
 */

/**
 * Side-effect-free tools a steered turn may still use without asking:
 * Read/Grep/Glob read files; TodoWrite only edits the run's own task list.
 */
export const STEER_TAINT_FREE_TOOLS: ReadonlySet<string> = new Set(['Read', 'Grep', 'Glob', 'TodoWrite']);

/** Launch sub-agents: refused outright in a steered turn, never offered to the starter. */
export const STEER_TAINT_REFUSED_TOOLS: ReadonlySet<string> = new Set(['Agent', 'Task', 'Workflow']);

/**
 * Tools whose answer is collected by the CLI's own prompt (canUseTool), which
 * already belongs to the starter alone (ADR-173 P5). An `allow` from the hook
 * would skip that prompt and lose the answer, so the hook says `ask` for them.
 */
const STEER_PROMPTED_TOOLS: ReadonlySet<string> = new Set(['AskUserQuestion', 'ExitPlanMode']);

/** Modes in which the CLI itself prompts for a tool not covered by an allow rule. */
const PROMPTING_MODES: ReadonlySet<string> = new Set(['default', 'plan']);

/**
 * G6 (T-2126, real CLI 2.1.325): a PreToolUse hook answering `ask` sends the
 * call to canUseTool even when an allow rule matches, in default, acceptEdits
 * and bypassPermissions alike. Re-check on every CLI bump: the real-CLI guard
 * `npm run test:smoke:steer-hook` (scripts/smoke/steer-hook.smoke.mjs) proves
 * the http hook's deny precedence and control-close survival; this `ask`
 * routing itself is not in that smoke yet and was checked by hand on 2.1.325.
 */
export const STEER_HOOK_ASK_PROVEN = true;

/**
 * How a steered turn's changing tools reach the starter (ADR-237 D4): `forced`
 * when a steerer was admitted only by platform role or open visibility (the
 * listener asks the starter itself), otherwise `off` (the CLI's own prompt in
 * default/plan mode, which a steered turn also puts to the starter alone).
 */
export type SteerApprovalLevel = 'off' | 'forced';

/** `pass` → `{}`; `ask` → the CLI's prompt; `ask_starter` → the listener asks the starter. */
export type SteerToolDecision = 'pass' | 'deny' | 'ask' | 'ask_starter';

export type SteerToolQuery = {
  toolName: unknown;
  steered: boolean;
  approval: SteerApprovalLevel;
  permissionMode: string | null | undefined;
  /** Defaults to STEER_HOOK_ASK_PROVEN. */
  askSupported?: boolean;
};

/** D4: a steerer admitted only by role or open visibility forces approval for the run. */
export function steerApprovalLevel(forced: boolean): SteerApprovalLevel {
  return forced ? 'forced' : 'off';
}

/** The ADR-237 D3 table. Pure; never throws. */
export function decideSteerTool(query: SteerToolQuery): SteerToolDecision {
  if (!query.steered) return 'pass';
  const { toolName } = query;
  if (typeof toolName !== 'string' || !toolName) return 'deny';
  if (STEER_TAINT_FREE_TOOLS.has(toolName)) return 'pass';
  if (STEER_TAINT_REFUSED_TOOLS.has(toolName)) return 'deny';
  if (STEER_PROMPTED_TOOLS.has(toolName)) return 'ask';
  if (toolName.startsWith('mcp__') || query.approval !== 'off') return 'ask_starter';
  const askSupported = query.askSupported ?? STEER_HOOK_ASK_PROVEN;
  return askSupported && PROMPTING_MODES.has(query.permissionMode || 'default') ? 'ask' : 'ask_starter';
}

export type SteerHookOutput = {
  hookSpecificOutput?: { hookEventName: 'PreToolUse'; permissionDecision: 'allow' | 'deny' | 'ask'; permissionDecisionReason?: string };
};

/** The CLI hook answer for a final decision. Only `pass` is `{}`. */
export function steerHookOutput(decision: 'pass' | 'allow' | 'deny' | 'ask', reason?: string): SteerHookOutput {
  if (decision === 'pass') return {};
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision,
    ...(reason ? { permissionDecisionReason: reason } : {}) } };
}

/**
 * CLI hook timeout (seconds) for an approval ceiling in ms. Always larger than
 * the approval wait, so the listener answers (deny on timeout) before the CLI
 * gives up on it; and a CLI-side timeout blocks anyway (onFailure: 'block').
 */
export function steerHookTimeoutSeconds(approvalTimeoutMs: number): number {
  return Math.ceil(approvalTimeoutMs / 1000) + 60;
}

export type StarterVerdict = 'allow' | 'deny' | 'timeout' | 'offline';
