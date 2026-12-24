/**
 * agy-run-policy (ADR-275 S7a/S7b, T-2261): Claude's mode, rules, hooks and cards on every agy turn
 * that runs over ACP (ADR-232). It resolves what Claude would use for the same member and request,
 * proves once per binary that a guarded launch holds, starts the run's checks and returns what the
 * process must be started with.
 *
 * A run is refused here, before any process exists, when Claude's policy cannot be built, when this
 * agy does not obey a guarded launch, or when that could not be checked. Only a run in which Claude
 * would stop and ask for nothing (bypass, no deny or ask rule) and run no hook starts unguarded.
 * Where the check failed, such a chat with hooks still starts when none of them decides anything
 * (SessionStart, SessionEnd …): the member is told they did not run. One with a UserPromptSubmit, Stop,
 * SubagentStop or PostToolUse hook is refused.
 */
import { claudeSpawnEnvFor } from '@/services/isolation/claude-spawn-env.js';
import { resolveCredentialChoice } from '@/services/isolation/credential-choice.js';
import { resolveClaudeEffectivePermissionMode, resolveClaudeRequestedPermissionMode }
  from '@/services/isolation/claude-permission-mode.js';
import { agyParityAdapter, uncheckableAgyCall } from '@/services/permission-parity/agy-claude-tools.js';
import { createAgyMemberHooks } from '@/services/permission-parity/agy-member-hooks.js';
import { startAgyRunGuard } from '@/services/permission-parity/agy-run-guard.js';
import { createClaudeParityEngine } from '@/services/permission-parity/claude-parity-engine.js';
import { codexPolicyTimes } from '@/services/permission-parity/codex-policy-flags.js';
import { createCodexTurnPolicy } from '@/services/permission-parity/codex-turn-policy.js';
import { decidingHooksText, hooksNotRunText, memberHookEvents } from '@/services/permission-parity/member-hook-events.js';
import { relayToolName, withRelayTools } from '@/services/permission-parity/relay-tool-allowance.js';

import { readAgyHookReply } from './agy-hook-transcript.js';
import { AGY_POLICY_CODES, AgyPolicyRefusal } from './agy-policy-refusal.js';
import { probeAgyPolicy } from './agy-policy-probe.js';
import { isCheckedAgyRecipient, isUncheckedAgySubagent, UNCHECKED_SUBAGENT } from './agy-woken-subagent.js';

type Request = Parameters<typeof resolveClaudeEffectivePermissionMode>[0]
  & { toolsSettings?: { skipPermissions?: unknown; disallowedTools?: unknown } | null };
type EngineInput = Parameters<typeof createClaudeParityEngine>[0];
type HookCall = { tool_name?: string; tool_use_id?: string; agent_id?: string; tool_input?: { args: Record<string, unknown> } };
type Guard = Awaited<ReturnType<typeof startAgyRunGuard>>;

export type AgyRunPolicyInput = {
  userId: string | number;
  cwd: string;
  /** The agy child's env. */
  env: NodeJS.ProcessEnv;
  /** The agy binary, and the identity a replaced binary changes. */
  command: string;
  binaryId: string;
  /** The turn's options (permissionMode, toolsSettings, permissionExecution). */
  request: Request;
  /** The conversation this turn continues; null for a new one. */
  conversationId?: string | null;
  /** The conversation existed before this turn. */
  resumed?: boolean;
  /** Tells the member something about a chat that starts all the same. */
  notice?: (text: string) => void;
  /** Where cards go. */
  writer: unknown;
  /** ADR-280: the relay server of this run as agy names it, and its tools; they run without a card. */
  relay?: { readonly server: string; readonly toolNames: readonly string[] } | null;
};

export type AgyRunPolicy = Pick<Guard, 'args' | 'env' | 'answer' | 'observe'> & {
  /** Claude's own mode for this run. */
  mode: string;
  /** The id cards name: the conversation as it is on the member's screen. */
  setSession(sessionId: string): void;
  /** The member's SessionStart and UserPromptSubmit hooks; a blocked prompt must not be sent. `cancel` ends agy's turn. */
  open(input: { conversationId: string; prompt: string; cancel: () => void }): Promise<{ blocked: boolean; reason?: string }>;
  /** Whether one of the member's hooks ended the turn, which then counts as finished. */
  endedByHook(): boolean;
  /** Closes open cards and denies everything from now on. */
  end(): void;
  /** The turn is over: its last hooks run (StopFailure for a `failure`, SessionEnd), waited for by nobody. */
  finish(failure: string | null): void;
  /** `end`, and removes the run's files; called once the process is gone. */
  dispose(): void;
};

type Deps = {
  claudeEnv?: (userId: string | number) => NodeJS.ProcessEnv | null;
  managedSettingsDir?: string;
  probe?: typeof probeAgyPolicy;
};

/** The env this member's Claude runs with now, a grant included: agy obeys the same rules and hooks. */
const currentClaudeEnv = (userId: string | number): NodeJS.ProcessEnv =>
  claudeSpawnEnvFor(userId, process.env, { credential: resolveCredentialChoice({ user: userId, unit: 'claude' }) });

/**
 * The relay's tool behind an agy call, or null. The server name is compared as agy was given it,
 * not as it reads after cleaning. It holds a digest that changes with releases, so rules and
 * hooks read the relay's name on the other harnesses instead.
 */
const relayCallName = (relay: AgyRunPolicyInput['relay']) => ({ tool, args }: { tool: string; args: any }): string | null => {
  const call = args.input?.args;
  return relay && tool === 'call_mcp_tool' && call.ServerName === relay.server && relay.toolNames.includes(call.ToolName)
    ? relayToolName(call.ToolName) : null;
};

/** Claude's decision engine for this member and request; work no rule can see is denied under rules or plan mode. */
function createEngine({ userId, cwd, env, request, relay }: AgyRunPolicyInput, deps: Deps) {
  const claudeEnv = (deps.claudeEnv ?? currentClaudeEnv)(userId);
  if (!claudeEnv) throw new Error('no Claude environment');
  if (!env.HOME) throw new Error('no Antigravity home');
  const requested = request?.toolsSettings?.disallowedTools;
  const { parityEnforced } = resolveClaudeRequestedPermissionMode(request);
  const engine = createClaudeParityEngine({
    userId, cwd, home: env.HOME, sessionId: 'pending', transcriptPath: '/dev/null',
    permissionMode: resolveClaudeEffectivePermissionMode(request, { env: claudeEnv, cwd, managedSettingsDir: deps.managedSettingsDir }),
    managedSettingsDir: deps.managedSettingsDir, claudeEnv: () => claudeEnv, requireClaudeEnv: true,
    // Under parity enforce Claude blocks Task/Agent (mapCliOptionsToSDK); so does agy.
    disallowedTools: [...(Array.isArray(requested) ? requested : []), ...(parityEnforced ? ['Task', 'Agent'] : [])],
    adapter: withRelayTools(agyParityAdapter, relayCallName(relay)) as unknown as EngineInput['adapter'], harnessEnv: env,
  });
  const strict = engine.mode === 'plan' || engine.hasRestrictingRules;
  return { ...engine, async decideTool(call: Parameters<typeof engine.decideTool>[0]) {
    const reason = strict ? uncheckableAgyCall(call as Parameters<typeof uncheckableAgyCall>[0]) : null;
    return reason ? { decision: 'deny' as const, reason, claude: null } : engine.decideTool(call);
  } };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Starts the checks of one run whose binary was just proved to obey them. */
async function guardRun(input: AgyRunPolicyInput, engine: ReturnType<typeof createEngine>, member: ReturnType<typeof createAgyMemberHooks>): Promise<AgyRunPolicy> {
  const times = codexPolicyTimes();
  let root = '';
  const turn = createCodexTurnPolicy({
    engine, provider: agyParityAdapter.name, ownerUserId: input.userId, writer: input.writer, cardMs: times.cardMs,
    stopsAgents: true, onTurnStop: (reason: string, callId: string) => member.endFor(reason, callId, root),
  });
  const guard = await startAgyRunGuard({
    home: String(input.env.HOME), times, events: member.events,
    async decide(call: HookCall, signal) {
      if (call.tool_name === 'send_message' && !await isCheckedAgyRecipient(String(input.env.HOME), root, call.tool_input?.args.Recipient)) {
        return { decision: 'deny' as const, reason: UNCHECKED_SUBAGENT };
      }
      member.started(call.tool_use_id, call.agent_id ?? root);
      return turn.decide(call, signal);
    },
    async onEvent(payload) {
      const answer = await member.answer(payload);
      if (payload.hookEventName === 'PostToolUse') turn.toolDone(payload.toolCall.id);
      return answer;
    },
  }).catch((error: unknown) => {
    throw new AgyPolicyRefusal(error instanceof SyntaxError ? AGY_POLICY_CODES.rules : AGY_POLICY_CODES.retry, messageOf(error), { cause: error });
  });
  if (input.conversationId && await isUncheckedAgySubagent(String(input.env.HOME), input.conversationId)) {
    guard.close();
    throw new AgyPolicyRefusal(AGY_POLICY_CODES.subagent);
  }
  turn.confirm();
  const end = () => { member.close(); turn.end(); };
  return {
    mode: engine.mode, args: guard.args, env: guard.env, answer: guard.answer, observe: guard.observe,
    setSession: (sessionId) => { turn.setSession(sessionId); member.setShownSession(sessionId); },
    open: (session) => { root = session.conversationId; return member.open(session); },
    endedByHook: member.endedTurn,
    end,
    finish: (failure) => { end(); void member.finish(failure); },
    dispose: () => { end(); guard.close(); },
  };
}

/**
 * Prepares the policy of one agy process.
 * @returns null only for a run Claude would neither stop nor ask about
 * @throws {AgyPolicyRefusal} before any process exists
 */
export async function openAgyRunPolicy(input: AgyRunPolicyInput, deps: Deps = {}): Promise<AgyRunPolicy | null> {
  let engine: ReturnType<typeof createEngine>;
  try { engine = createEngine(input, deps); } catch (error) {
    throw new AgyPolicyRefusal(AGY_POLICY_CODES.rules, messageOf(error), { cause: error });
  }
  const member = createAgyMemberHooks({
    engine, writer: input.writer as { send?: () => void } | undefined, cwd: input.cwd, home: String(input.env.HOME), resumed: input.resumed === true,
    readReply: readAgyHookReply,
  });
  const { deciding, other } = memberHookEvents(engine.hooks);
  if (engine.unrestricted && deciding.length + other.length === 0) return null;
  const { outcome } = await (deps.probe ?? probeAgyPolicy)({ command: input.command, binaryId: input.binaryId });
  if (outcome !== 'pass' && engine.unrestricted && deciding.length === 0) {
    input.notice?.(hooksNotRunText('Antigravity', other));
    return null;
  }
  if (outcome !== 'pass') {
    const code = outcome === 'fail' ? AGY_POLICY_CODES.update : AGY_POLICY_CODES.retry;
    throw new AgyPolicyRefusal(code, deciding.length > 0 ? decidingHooksText('Antigravity', deciding) : undefined);
  }
  return guardRun(input, engine, member);
}

/** Boot: the check runs once before the first chat needs it. Never throws. */
export function prewarmAgyRunPolicy(identity: () => { command: string; binaryId: string }): Promise<void> {
  return Promise.resolve().then(() => probeAgyPolicy(identity())).then(() => {}, () => {});
}
