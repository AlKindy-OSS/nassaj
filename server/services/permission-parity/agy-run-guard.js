/**
 * agy-run-guard — the checks around one guarded agy process (ADR-275 S7b, T-2261).
 *
 * agy asks twice: its PreToolUse hook asks the policy server, then (for reads, writes, commands and
 * MCP calls) agy asks its ACP client. The client says yes only to a call the server allowed. It
 * sees the arguments the model wrote; a change by another hook after the check is caught by the
 * last hook only (agy-policy-files.js). A tool call agy reports as done without a recorded allow
 * means the hooks did not work: the process must be stopped (`observe` answers false).
 */
import { createAgyPolicyFolder } from './agy-policy-files.js';
import { startCodexPolicyServer } from './codex-policy-server.js';
import { canonicalJson } from './parity-broker.js';

const CANCELLED = Object.freeze({ outcome: Object.freeze({ outcome: 'cancelled' }) });

/** The option of this kind, else a cancelled request (agy treats it as a refusal). */
function choose(options, kind) {
  const option = Array.isArray(options) ? options.find((item) => item?.kind === kind) : undefined;
  return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : CANCELLED;
}

/** The id the ACP client sees: a sub-agent's call carries its conversation id in front. */
const acpCallId = (payload) => (payload.conversationId === payload.rootConversationId
  ? payload.toolCall?.id : `${payload.conversationId}:${payload.toolCall?.id}`);

/**
 * agy's hook payload in the shape the shared turn policy decides (Codex's own).
 * @param {any} payload
 */
const hookCall = (payload) => ({
  hook_event_name: payload.hookEventName,
  tool_name: payload.toolCall?.name,
  tool_use_id: payload.toolCall?.id,
  tool_input: { args: payload.toolCall?.args ?? {}, artifactDir: payload.artifactDirectoryPath },
  cwd: payload.cwd,
  ...(payload.conversationId === payload.rootConversationId ? {} : { agent_id: payload.conversationId }),
});

/**
 * @param {{ home: string, times: { innerMs: number, outerSec: number },
 *   decide: (call: object, signal: AbortSignal) => Promise<{ decision: 'allow'|'deny', reason?: string }>,
 *   events?: string[], onEvent?: (payload: any) => Promise<{ output: object }>,
 *   wrapScript?: (name: 'ask'|'guard', script: string) => string }} input
 *   `onEvent` answers agy's hooks named in `events`; a PostToolUse only for a call that was allowed
 */
export async function startAgyRunGuard({ home, times, decide, events = [], onEvent, wrapScript }) {
  /** ACP call id → what the server allowed. */
  const allowed = new Map();
  let folder = null;
  const server = await startCodexPolicyServer({
    async decide(payload, signal, text) {
      const id = acpCallId(payload);
      if (payload.hookEventName !== 'PreToolUse' && events.includes(payload.hookEventName)) {
        return payload.toolCall && !allowed.has(id) ? { output: {} } : onEvent(payload);
      }
      allowed.delete(id);
      const verdict = await decide(hookCall(payload), signal);
      if (verdict.decision === 'allow') {
        folder.allow(text);
        allowed.set(id, { name: payload.toolCall.name, args: canonicalJson(payload.toolCall.args ?? {}) });
      }
      return verdict;
    },
  });
  try {
    folder = createAgyPolicyFolder({ home, socketPath: server.socketPath, innerMs: times.innerMs, askTimeoutSec: times.outerSec, events, wrapScript });
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    /** What follows `agy acp`. */
    args: folder.args,
    /** What its environment must hold: its hooks find this run by it. */
    env: folder.env,
    /** The ACP answer to one permission request. */
    answer({ toolCall, options }) {
      const known = allowed.get(toolCall?.toolCallId);
      const same = known !== undefined && known.name === toolCall.name && known.args === canonicalJson(toolCall.args ?? {});
      if (!same) console.warn('[policy] agy asked about a call that was not allowed', { tool: toolCall?.name, decided: known !== undefined });
      return choose(options, same ? 'allow_once' : 'reject_once');
    },
    /** False when agy reports a call as run without a recorded allow (`in_progress` comes before the hook). */
    observe: ({ toolCallId, status }) => status !== 'completed' || allowed.has(toolCallId),
    close() { server.close(); folder.remove(); },
  };
}
