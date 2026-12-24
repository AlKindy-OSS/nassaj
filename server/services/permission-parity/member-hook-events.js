/**
 * member-hook-events — which of a member's Claude hooks a chat on another harness must not run without
 * when that harness could not be checked (ADR-275 S13, T-2261), and what the member reads then.
 */

/** Hooks that can refuse a call or a message, send the model back to work or end the turn. */
const DECIDING_EVENTS = ['PreToolUse', 'UserPromptSubmit', 'Stop', 'SubagentStop', 'PostToolUse'];
const OTHER_EVENTS = ['SessionStart', 'PostToolUseFailure', 'StopFailure', 'SessionEnd'];

/**
 * @param {{ watches: (event: string) => boolean }} hooks the member's hooks (claude-hook-runner.js)
 * @returns {{ deciding: string[], other: string[] }} the events he has a hook for
 */
export const memberHookEvents = (hooks) => ({
  deciding: DECIDING_EVENTS.filter((event) => hooks.watches(event)),
  other: OTHER_EVENTS.filter((event) => hooks.watches(event)),
});

/** Added to a refusal: the chat does not start without these hooks. */
export const decidingHooksText = (harness, events) => `لديك في Claude خطّافات قد توقف العمل أو تعيده: ${events.join(', ')}، ولا تعمل في ${harness} دون هذا الفحص`
  + ` / you have Claude hooks that can stop or continue the work: ${events.join(', ')}, and they cannot run in ${harness} without this check`;

/** For a chat that starts all the same: these hooks decide nothing. */
export const hooksNotRunText = (harness, events) => `خطّافات Claude هذه لم تعمل في هذا الرد لأن فحص الأذونات في ${harness} لم يكتمل: ${events.join(', ')}.`
  + ` / These Claude hooks did not run for this reply, because the permission check in ${harness} could not be completed: ${events.join(', ')}.`;

/** Where a harness only reports that a sub-agent ended: a SubagentStop hook wanted it to go on. */
export const subagentNotHeldText = (harness) => `طلب خطّاف SubagentStop أن يواصل الوكيل الفرعي عمله، ولا يمكن إبقاؤه في ${harness}، فانتهى.`
  + ` / A SubagentStop hook wanted the sub-agent to go on; ${harness} cannot hold it, so it ended.`;

/** Where a tool call's end was not reported, or without what the hook needs. */
export const toolEndUnseenText = (harness) => `لم يعمل خطّاف PostToolUseFailure لأداة لم يبلّغ ${harness} نسّاج بنهايتها: ربما فشلت أو ما زالت تعمل.`
  + ` / Your PostToolUseFailure hook did not run for a tool whose end ${harness} did not report to Nassaj: it may have failed or still be running.`;

/** What Claude's PostToolUseFailure hooks get as the error of a command (measured on 2.1.355). */
export const commandErrorText = (text, exit) => (Number.isInteger(exit) ? `Exit code ${exit}\n${text}` : text);

/** Where the end of a sub-agent is not reported at all. */
export const subagentStopNotRunText = (harness) => `لن يعمل خطّاف SubagentStop لهذا الوكيل الفرعي: يعمل في الخلفية، و${harness} لا يبلّغ نسّاج بنهايته.`
  + ` / Your SubagentStop hook will not run for this sub-agent: it works in the background and ${harness} does not tell Nassaj when it ends.`;
