/**
 * codex-run-policy (ADR-275 S6a-S6c, T-2261): Claude's rules on every tool-capable Codex process
 * Nassaj starts: the chat turn (new, resumed, shared or local model), `/btw` and the supervisor
 * role. It resolves the mode, rules and hooks Claude would use for the same member, starts the
 * run's policy server and returns what the process must be started with.
 *
 * A run is refused here, before any process exists, when Claude's policy cannot be built, when this
 * Codex runs a tool whose hook failed (it must be updated), or when that check could not run (try
 * again). Only a run in which Claude would stop and ask for nothing (bypass, with no deny or ask
 * rule and, in a chat, no hook that decides anything: member-hook-events.js) may start without the
 * hook; the member is then told which of his other hooks did not run.
 */

import { CREATION_DEFINITIONS } from '@/modules/session-control/index.js';
import { claudeSpawnEnvFor } from '@/services/isolation/claude-spawn-env.js';
import { resolveCredentialChoice } from '@/services/isolation/credential-choice.js';
import { resolveClaudeEffectivePermissionMode, resolveClaudeRequestedPermissionMode }
  from '@/services/isolation/claude-permission-mode.js';
import { createClaudeParityEngine, type UnaskedVerdict } from '@/services/permission-parity/claude-parity-engine.js';
import { codexParityAdapter } from '@/services/permission-parity/codex-claude-tools.js';
import { CODEX_MEMBER_EVENTS, createCodexMemberHooks } from '@/services/permission-parity/codex-member-hooks.js';
import {
  CODEX_POLICY_SOCKET_ENV, codexEventHookKey, codexPolicyConfigLines, codexPolicyHookCommand, codexPolicyHookGroup, codexPolicyTimes, tomlInline,
} from '@/services/permission-parity/codex-policy-flags.js';
import { codexPolicyTrustHolds, probeCodexPolicyHook } from '@/services/permission-parity/codex-policy-probe.js';
import { startCodexPolicyServer } from '@/services/permission-parity/codex-policy-server.js';
import { createCodexTurnPolicy } from '@/services/permission-parity/codex-turn-policy.js';
import { decidingHooksText, hooksNotRunText, memberHookEvents } from '@/services/permission-parity/member-hook-events.js';
import { withRelayTools } from '@/services/permission-parity/relay-tool-allowance.js';

import type { CodexHookTrustEntry } from './codex-app-server-launch.js';
import { classifyPeerClose, creationAllowed, type CodexMemberOrigin, type MemberHook } from './codex-member-tools.js';
import { CODEX_WEB_TOOLS } from './codex-web-search.js';

export const CODEX_POLICY_CODES = Object.freeze({
  /** This Codex runs a tool whose hook failed. */
  update: 'codex_policy_update_required',
  /** The check could not run; the next message tries again. */
  retry: 'codex_policy_check_unavailable',
  /** The owner's setting runs Codex the earlier way, which cannot prove the hook. */
  transport: 'codex_policy_transport',
  /** Claude's own policy for this member cannot be built. */
  rules: 'codex_policy_rules_unavailable',
});

const TEXT: Readonly<Record<string, string>> = Object.freeze({
  [CODEX_POLICY_CODES.update]: 'هذه النسخة من Codex تنفّذ الأمر حتى لو تعطّل فحص الأذونات، فلم تبدأ المحادثة. حدّث Codex من الإعدادات ثم أعد المحاولة.'
    + ' / This Codex runs a command even when the permission check fails, so the chat did not start. Update Codex in Settings, then try again.',
  [CODEX_POLICY_CODES.retry]: 'تعذّر الآن التأكد من عمل فحص الأذونات في Codex، فلم تبدأ المحادثة. أعد المحاولة بعد قليل.'
    + ' / The Codex permission check could not be verified right now, so the chat did not start. Try again in a moment.',
  [CODEX_POLICY_CODES.transport]: 'إعداد «تشغيل Codex عبر خادم التطبيق» مطفأ، ولا يمكن تطبيق قواعد Claude بالطريقة السابقة، فلم تبدأ المحادثة. يفعّله المالك من الإعدادات.'
    + ' / "Run Codex through the App Server" is off, and Claude\'s rules cannot be applied the earlier way, so the chat did not start. The owner can turn it on in Settings.',
  [CODEX_POLICY_CODES.rules]: 'تعذّرت قراءة قواعد أذونات Claude لهذا العضو، فلم تبدأ محادثة Codex.'
    + ' / Claude\'s permission rules for this member could not be read, so the Codex chat did not start.',
});

/** A refusal before any Codex process exists; the message is ready for the member. */
export class CodexPolicyRefusal extends Error {
  constructor(readonly code: string, detail?: string, options?: ErrorOptions) {
    super(detail ? `${TEXT[code]} (${detail})` : TEXT[code], options);
    this.name = 'CodexPolicyRefusal';
  }
}

export const isCodexPolicyRefusal = (error: unknown): error is CodexPolicyRefusal => error instanceof CodexPolicyRefusal;

type Request = Parameters<typeof resolveClaudeEffectivePermissionMode>[0]
  & { toolsSettings?: { skipPermissions?: unknown; disallowedTools?: unknown } | null };

export type CodexRunPolicyInput = {
  identity: { executablePath: string; treeDigest?: string };
  userId: string | number | null;
  cwd: string;
  /** The Codex child's env, before this policy's additions. */
  env: Record<string, string | undefined>;
  codexHome: string;
  /** The turn's options (permissionMode, toolsSettings, permissionExecution). */
  request: Request;
  /** Where cards go; absent when nobody can be asked, so an ask is a denial. */
  writer?: unknown;
  /** Only an interactive, server-marked App Server launch provides this live origin. */
  memberOrigin?: CodexMemberOrigin;
  /** Tells the member something about a chat that starts all the same. */
  notice?: (text: string) => void;
  /** Runs nobody can answer (`/btw`, a supervised role) use Claude's own "deny what would ask". */
  unattended?: boolean;
  /** The process cannot list its own hooks (`codex exec`): the binary is asked here whether it trusts this one. */
  proveTrust?: boolean;
  transport?: 'app-server' | 'sdk';
  transportReason?: 'owner_setting' | 'release_unverified' | 'member_relay';
};

export type CodexRunPolicy = {
  /** `-c` values that install, trust and pin the hook. */
  configLines: string[];
  /** Added to the child's env: the run marker and the shell hooks start with. */
  env: Record<string, string>;
  /** The hook this run's own process must list as trusted before a thread exists. */
  expectedHook: CodexHookTrustEntry;
  /** Claude's own mode for this run, whatever Codex's sandbox and approval values say. */
  mode: string;
  /** ADR-280: this run's relay server and its tools, known once the thread is open; they run without a card. */
  allowRelay?(server: string, toolNames: readonly string[]): void;
  /** Whether the hook allowed exactly this call of a member tool; true once per allowed call (T-2281). */
  consumeMemberApproval?(tool: string, turnId: string, input: unknown): boolean;
  consumePeerClose?(run: NonNullable<ReturnType<CodexMemberOrigin['peerRun']>>, turnId: string, input: unknown): boolean;
  bindMemberTools?(server: string, toolNames: readonly string[]): void;
  /** Claude would stop nothing in this run, so it may fall back to the SDK before the turn. */
  unrestricted: boolean;
  /** The run could not be started under its hooks: the refusal, naming what cannot run without them. */
  lateRefusal(cause: unknown): CodexPolicyRefusal;
  /** The run moved to the SDK before its turn, without its hooks. */
  ranUnguarded(): void;
  /** Whether Claude would search the web in this run without asking (ADR-275 S9a). */
  webSearch(): UnaskedVerdict;
  /** Who ends the turn when a tool hook says `continue: false` (S13). */
  onTurnStop?(stop: () => Promise<void>): void;
  /** An item of Codex's turn is over: a PreToolUse `continue: false` waits for its call. */
  toolDone?(itemId: unknown, failure?: ToolFailure): void;
  /** This run's own process trusts the hook; `list` is its `hooks/list` answer. */
  confirm(list?: object | null): void;
  setSession(threadId: string): void;
  /** `failure` is what the turn failed with, for the member's StopFailure hooks (S13c); `completed`: neither failed nor cut short. */
  endTurn(turnId: string | null, failure?: string | null, completed?: boolean): void;
  end(failure?: string | null): void;
};

/** Codex reported a call as failed. */
type ToolFailure = { exitCode?: number };

type LaunchDeps = {
  claudeEnv?: (userId: string | number | null) => NodeJS.ProcessEnv | null;
  managedSettingsDir?: string;
  probe?: typeof probeCodexPolicyHook;
};
type EngineInput = Parameters<typeof createClaudeParityEngine>[0];

/** The env this member's Claude runs with now, a grant included: Codex obeys the same rules and hooks. */
const currentClaudeEnv = (userId: string | number | null): NodeJS.ProcessEnv =>
  claudeSpawnEnvFor(userId, process.env, { credential: resolveCredentialChoice({ user: userId, unit: 'claude' }) });

// A deny or ask rule on either the actual relay name or the member's Claude tool
// applies. Both names are ordinary tools; neither is in the relay exemption set.
function memberAdapter(names: ReadonlyMap<string, string>) {
  return { ...codexParityAdapter, toClaudeCalls: (...args: Parameters<typeof codexParityAdapter.toClaudeCalls>) => {
    const calls = codexParityAdapter.toClaudeCalls(...args);
    const name = names.get(args[0].tool);
    return name ? [...calls, ...calls.map(call => ({ ...call, tool_name: name }))] : calls;
  } };
}

/** Claude's decision engine for this member and request; `relayTools` are the relay's, as Codex's hooks name them. */
function createEngine(input: CodexRunPolicyInput, deps: LaunchDeps, relayTools: ReadonlySet<string>, memberNames: ReadonlyMap<string, string>) {
  const { userId, cwd, request } = input;
  try {
    const env = (deps.claudeEnv ?? currentClaudeEnv)(userId);
    if (!env) throw new Error('no Claude environment');
    const claudeMode = resolveClaudeEffectivePermissionMode(request, { env, cwd, managedSettingsDir: deps.managedSettingsDir });
    const { parityEnforced } = resolveClaudeRequestedPermissionMode(request);
    const requested = request?.toolsSettings?.disallowedTools;
    return createClaudeParityEngine({
      userId, cwd, home: input.env.HOME ?? cwd, sessionId: 'pending', transcriptPath: '/dev/null',
      permissionMode: input.unattended ? 'dontAsk' : claudeMode, managedSettingsDir: deps.managedSettingsDir,
      claudeEnv: () => env, requireClaudeEnv: true,
      // Under parity enforce Claude blocks Task/Agent (mapCliOptionsToSDK); so does Codex.
      disallowedTools: [...(Array.isArray(requested) ? requested : []), ...(parityEnforced ? ['Task', 'Agent'] : [])],
      adapter: withRelayTools(memberAdapter(memberNames), ({ tool }) => (relayTools.has(tool) ? tool : null)) as unknown as EngineInput['adapter'],
      harnessEnv: { ...input.env, CODEX_HOME: input.codexHome } as NodeJS.ProcessEnv,
    });
  } catch (error) {
    throw new CodexPolicyRefusal(CODEX_POLICY_CODES.rules, error instanceof Error ? error.message : String(error), { cause: error });
  }
}

/** The member's own shell for the model's commands: SHELL in the child's env is the hook shell. */
const memberShellLine = (shell: string) => `shell_environment_policy.set.SHELL=${tomlInline(shell)}`;

/** The proven hook for this binary, null when the run may start without it, or a refusal. */
async function provenHook(input: CodexRunPolicyInput, { unrestricted, deciding }: { unrestricted: boolean; deciding: string[] }, deps: LaunchDeps) {
  const why = deciding.length > 0 ? decidingHooksText('Codex', deciding) : undefined;
  if (input.transport === 'sdk') {
    if (unrestricted) return null;
    throw new CodexPolicyRefusal(input.transportReason === 'release_unverified' ? CODEX_POLICY_CODES.update : CODEX_POLICY_CODES.transport, why);
  }
  const times = codexPolicyTimes();
  const command = codexPolicyHookCommand(times);
  const result = await (deps.probe ?? probeCodexPolicyHook)({ identity: input.identity, command, timeoutSec: times.outerSec });
  if (result.outcome === 'pass') {
    if (input.proveTrust && !await codexPolicyTrustHolds({ identity: input.identity, command, timeoutSec: times.outerSec, trust: result.trust })) {
      throw new CodexPolicyRefusal(CODEX_POLICY_CODES.retry);
    }
    // A hook this Codex does not install is a check that would silently not run.
    if (deciding.some((event) => CODEX_MEMBER_EVENTS.includes(event) && !result.trust.some(({ key }) => key === codexEventHookKey(event)))) {
      throw new CodexPolicyRefusal(CODEX_POLICY_CODES.update, why);
    }
    return { times, command, trust: result.trust };
  }
  if (unrestricted) return null;
  throw new CodexPolicyRefusal(result.outcome === 'fail' ? CODEX_POLICY_CODES.update : CODEX_POLICY_CODES.retry, why);
}

type OpenOverride = (input: CodexRunPolicyInput, real: (deps: LaunchDeps) => Promise<CodexRunPolicy | null>) => Promise<CodexRunPolicy | null>;
let openOverride: OpenOverride | null = null;

/**
 * Test seam (the twin of setCodexRuntimeEvaluatorForTests): a hand-built fixture release cannot
 * answer the real check, and a test with a real one must not read this host's managed Claude
 * settings. `real(deps)` opens the real policy. Pass null to restore the real one.
 */
export function setCodexRunPolicyForTests(open: OpenOverride | null): void {
  openOverride = open;
}

/**
 * Prepares the policy of one Codex process.
 * @returns null only for an unrestricted run this Codex or transport cannot guard
 * @throws {CodexPolicyRefusal} before any process exists
 */
export async function openCodexRunPolicy(input: CodexRunPolicyInput, deps: LaunchDeps = {}): Promise<CodexRunPolicy | null> {
  if (openOverride) return openOverride(input, (own) => openRun(input, own));
  return openRun(input, deps);
}

/** How long a call Codex reported as over waits for its PostToolUse hook to start. */
const POST_HOOK_START_MS = 1000;

/**
 * Answers Codex's hooks and tells when a call is over: Codex reports it before its PostToolUse hooks
 * run, and runs none for some calls. Only that report says a call failed; a patch that does not apply gets neither.
 */
function createHookAnswers({ events, member, turn, stopping }: {
  events: readonly string[]; member: ReturnType<typeof createCodexMemberHooks>; turn: ReturnType<typeof createCodexTurnPolicy>; stopping: () => Promise<void>;
}) {
  const hooked = new Set<unknown>();
  /** Calls Codex reported as over, for the moment its hook may still come: whether they failed. */
  const reported = new Map<unknown, ToolFailure | null>();
  let unseen = false;
  return {
    decide: async (payload: { hook_event_name?: string; tool_use_id?: string }, signal: AbortSignal) => {
      if (!events.includes(payload.hook_event_name ?? '')) return turn.decide(payload, signal);
      if (payload.hook_event_name !== 'PostToolUse') return member.answer(payload);
      hooked.add(payload.tool_use_id);
      const answer = await member.answer(payload, reported.get(payload.tool_use_id) ?? undefined);
      turn.toolDone(payload.tool_use_id);
      await stopping(); // Codex asks the model again only after this answer
      return answer;
    },
    toolDone: (callId: unknown, failure?: ToolFailure) => {
      const over = () => { if (turn.toolDone(callId) && failure) unseen = true; };
      if (!events.includes('PostToolUse')) { over(); return; }
      reported.set(callId, failure ?? null);
      setTimeout(() => {
        reported.delete(callId);
        if (!hooked.delete(callId)) over();
      }, POST_HOOK_START_MS).unref();
    },
    /** Whether a call of this turn may have failed without its hook. */
    failureUnseen: (turnId: string | null) => unseen || turn.unfinished(turnId).some((callId) => reported.get(callId) !== null),
  };
}

async function openRun(input: CodexRunPolicyInput, deps: LaunchDeps): Promise<CodexRunPolicy | null> {
  const relayTools = new Set<string>();
  const memberNames = new Map<string, string>();
  const engine = createEngine(input, deps, relayTools, memberNames);
  // S13: hooks that can hold a chat back must run in it. Runs nobody can answer are not the member's chats.
  const { deciding, other } = input.unattended ? { deciding: [], other: [] } : memberHookEvents(engine.hooks);
  const unrestricted = engine.unrestricted && deciding.length === 0;
  const ranUnguarded = () => { if (other.length > 0) input.notice?.(hooksNotRunText('Codex', other)); };
  const hook = await provenHook(input, { unrestricted, deciding }, deps);
  if (!hook) { ranUnguarded(); return null; }
  let stop: () => Promise<void> = async () => {};
  let stopping: Promise<void> = Promise.resolve();
  /** A tool hook said `continue: false`: Codex's turn is interrupted, as finished; a sub-agent only loses its tools. */
  const stopTurn = async (reason: string, agentId?: string): Promise<void> => {
    turn.markStopped(agentId);
    if (agentId) { member.halt(agentId); return; }
    member.say(reason);
    member.halt();
    await stop();
  };
  const turn = createCodexTurnPolicy({
    engine, ownerUserId: input.userId, writer: input.unattended ? undefined : input.writer, cardMs: hook.times.cardMs,
    classifyPeerClose: (payload: MemberHook, sessionId: string | null) => {
      if (input.transport !== 'app-server' || input.unattended || !input.memberOrigin
        || memberNames.get(payload.tool_name) !== 'mcp__nassaj-sessions__control_sessions') return undefined;
      return classifyPeerClose(input.memberOrigin, payload, sessionId, input.userId);
    },
    onTurnStop: input.unattended ? undefined : (reason: string) => { stopping = stopTurn(reason); },
  });
  // S13c: runs nobody can answer (`/btw`, a supervised role) are Nassaj's own, not a chat of the member's.
  const member = createCodexMemberHooks({ engine, writer: input.writer as { send?: () => void } | undefined, cwd: input.cwd, stopTurn });
  const events = input.unattended ? [] : member.events.filter((event) => hook.trust.some(({ key }) => key === codexEventHookKey(event)));
  // The probe lists all event hashes. Trust only those actually installed:
  // an unused PostToolUse key can belong to the redaction hook in this process.
  const activeKeys = new Set(events.map(codexEventHookKey));
  const activeTrust = hook.trust.filter(({ key }, index) => index === 0 || activeKeys.has(key));
  const memberShell = input.env.SHELL || '/bin/sh';
  const answers = createHookAnswers({ events, member, turn, stopping: () => stopping });
  const decide = (payload: Parameters<typeof answers.decide>[0] & Partial<MemberHook>, signal: AbortSignal) => {
    const alias = payload.tool_name && memberNames.get(payload.tool_name);
    if (payload.hook_event_name === 'PreToolUse' && CREATION_DEFINITIONS.some(d => d.fullName === alias)
      && (input.transport !== 'app-server' || input.unattended || !input.memberOrigin
        || !creationAllowed(input.memberOrigin, payload, input.userId))) {
      return Promise.resolve({ decision: 'deny' as const, reason: 'origin_denied' });
    }
    return answers.decide(payload, signal);
  };
  const server = await startCodexPolicyServer({ decide, memberShell }).catch((error: unknown) => {
    throw new CodexPolicyRefusal(CODEX_POLICY_CODES.retry, undefined, { cause: error });
  });
  return {
    configLines: [
      ...codexPolicyConfigLines({ groups: [codexPolicyHookGroup(hook.command, hook.times.outerSec)], events, trust: activeTrust }),
      memberShellLine(memberShell),
    ],
    env: { [CODEX_POLICY_SOCKET_ENV]: server.socketPath, SHELL: server.shellPath },
    expectedHook: { ...hook.trust[0] },
    mode: engine.mode,
    consumeMemberApproval: (tool, turnId, input) => [...memberNames.keys()]
      .some((name) => name.endsWith(`__${tool}`) && turn.consumeApproval(name, turnId, input)),
    consumePeerClose: (run, turnId, input) => [...memberNames].some(([name, alias]) =>
      alias === 'mcp__nassaj-sessions__control_sessions' && turn.consumePeerClose(name, run, turnId, input)),
    bindMemberTools: (server, tools) => {
      for (const { name, fullName } of CREATION_DEFINITIONS) {
        if (tools.includes(name)) memberNames.set(`mcp__${server}__${name}`, fullName);
      }
      if (tools.includes('control_sessions')) memberNames.set(`mcp__${server}__control_sessions`, 'mcp__nassaj-sessions__control_sessions');
      if (tools.includes('delegate_to_vendor')) memberNames.set(`mcp__${server}__delegate_to_vendor`, 'mcp__vendor-delegate__delegate_to_vendor');
    },
    allowRelay: (server, toolNames) => { for (const tool of toolNames) relayTools.add(`mcp__${server}__${tool}`); },
    unrestricted, ranUnguarded,
    lateRefusal: (cause) => new CodexPolicyRefusal(CODEX_POLICY_CODES.retry, deciding.length > 0 ? decidingHooksText('Codex', deciding) : undefined, { cause }),
    onTurnStop: (next) => { stop = next; },
    toolDone: answers.toolDone,
    webSearch: () => engine.runsUnasked(...CODEX_WEB_TOOLS),
    confirm: (list) => { member.setNative(list); turn.confirm(); },
    setSession: (threadId) => { turn.setSession(threadId); if (!input.unattended) member.setSession(threadId); },
    endTurn: (turnId, failure, completed) => {
      if (failure) member.fail(failure);
      if (completed && !input.unattended && answers.failureUnseen(turnId)) member.failureUnseen();
      turn.endTurn(turnId);
    },
    end: (failure) => { if (failure) member.fail(failure); turn.end(); server.close(); void member.end(); },
  };
}

/** Boot: the check runs once before the first chat needs it. Never throws. */
export function prewarmCodexRunPolicy(acquire: () => CodexRunPolicyInput['identity']): Promise<void> {
  const times = codexPolicyTimes();
  return Promise.resolve().then(() => probeCodexPolicyHook({
    identity: acquire(), command: codexPolicyHookCommand(times), timeoutSec: times.outerSec,
  })).then(() => {}, () => {});
}

