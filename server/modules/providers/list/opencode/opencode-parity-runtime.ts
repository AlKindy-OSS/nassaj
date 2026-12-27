/**
 * ADR-226 (B-1759..B-1763): the server side of one OpenCode turn under the shared
 * Claude-parity engine (the dsh mechanism, ADR-225).
 *
 *  - fd 3 carries the channel to server/assets/opencode/nassaj-claude-parity.js. The server
 *    writes a per-turn challenge nonce; the prompt is written to stdin only after the plugin's
 *    hello (nonce + plugin digest + protocol) was accepted by the parity broker AND Claude's
 *    UserPromptSubmit hooks passed. Until then opencode has no prompt, so a plugin that did not
 *    load (absent, corrupt, throwing, OPENCODE_PURE, --pure) sends nothing to the model: after
 *    the handshake timeout the whole process tree is killed (`opencode_parity_not_loaded`).
 *  - every tool call is decided by the engine through the broker; an ask becomes a member card.
 *  - a settled `tool_use` part on stdout that has no matching allow (session + call id + argument
 *    hash) kills the tree (`parity_undecided_result`). Subagent parts never reach stdout, so
 *    this check covers the main session only; subagent calls are gated by the same hook.
 *  - a Claude-format transcript mirror backs the hooks' `transcript_path`.
 *  - kill = the whole descendant tree (bash tools start their own process group).
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { ChildProcess } from 'node:child_process';

import * as databaseModule from '@/modules/database/index.js';
import { killWindowsChild, killWindowsTree } from '@/platform/kill-tree.js';
import { createParityBroker } from '@/services/permission-parity/parity-broker.js';
import { cancelParityPermissionsForRun, requestParityPermission, requestParityQuestion } from '@/services/permission-parity/parity-permissions.js';
import { ClaudeTranscriptMirror, claudeTranscriptMirrorPath } from '@/services/permission-parity/claude-transcript-mirror.js';
import { opencodePermissionCard } from '@/services/permission-parity/opencode-claude-tools.js';
import { questionReply } from '@/services/permission-parity/opencode-question.js';
import { serverRedactOutput } from '@/services/permission-parity/server-tool-output-redactor.js';

import { withHookContext } from '../../../../../shared/hookContext.js';

import type { OpenCodeRelay } from './opencode-relay.js';
import { type ClaudeHooks, type OpenCodeMemberHooks, type PromptGate, type SubagentCall, createOpenCodeMemberHooks } from './opencode-turn-hooks.js';

export const OPENCODE_RUNTIME_CODES = Object.freeze({
  notLoaded: 'opencode_parity_not_loaded',
  promptBlocked: 'opencode_prompt_blocked',
  undecidedResult: 'parity_undecided_result',
  violation: 'opencode_policy_violation',
  /** B-2081: the turn was stopped or its run fence revoked before the prompt was handed over. */
  stopped: 'opencode_turn_stopped',
});

/** User-facing text per runtime code (the client shows its own localised text by code). */
export const OPENCODE_RUNTIME_TEXT: Readonly<Record<string, string>> = Object.freeze({
  [OPENCODE_RUNTIME_CODES.notLoaded]: 'OpenCode did not load nassaj\'s permission plugin, so nothing was sent to the model.',
  [OPENCODE_RUNTIME_CODES.promptBlocked]: 'One of Claude\'s hooks blocked this message; nothing was sent to the model.',
  [OPENCODE_RUNTIME_CODES.undecidedResult]: 'nassaj stopped OpenCode: a tool ran without nassaj\'s decision.',
  [OPENCODE_RUNTIME_CODES.violation]: 'nassaj stopped OpenCode: the permission channel was violated.',
  [OPENCODE_RUNTIME_CODES.stopped]: 'The turn was stopped before the message reached OpenCode; nothing was sent to the model.',
});

/**
 * Plugin start-up takes ~9 s on a fresh data dir (stage 0) and more under load, so the
 * design's 15 s is tight; the default leaves headroom and the knob overrides it.
 */
export const OPENCODE_HANDSHAKE_TIMEOUT_MS_DEFAULT = 30_000;

/** The hello timeout for this server: NASSAJ_OPENCODE_HANDSHAKE_TIMEOUT_MS, else the default. */
export function openCodeHandshakeTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number.parseInt(env.NASSAJ_OPENCODE_HANDSHAKE_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : OPENCODE_HANDSHAKE_TIMEOUT_MS_DEFAULT;
}

/** Direct children of `pid` (every thread), or [] when it is gone. */
function childrenOf(pid: number): number[] {
  try {
    return fs.readdirSync(`/proc/${pid}/task`).flatMap((task) => {
      try {
        return fs.readFileSync(`/proc/${pid}/task/${task}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number);
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

const signal = (pid: number, sig: NodeJS.Signals) => {
  try { process.kill(pid, sig); } catch { /* gone */ }
};
const alive = (pid: number) => {
  try {
    return !/^State:\s*Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return false;
  }
};

/**
 * Kills `pid` and every descendant. Each found process is stopped first (a stopped process
 * cannot fork), the tree is walked again until it stops growing, then everything is killed
 * leaves first and the root's process group last. Resolves once nothing is left alive
 * (zombies awaiting their parent count as dead), or after ~2 s. Windows: `taskkill`.
 */
export async function killProcessTree(pid: number | undefined | null): Promise<void> {
  if (!Number.isInteger(pid) || (pid as number) <= 1) return;
  const root = pid as number;
  if (process.platform === 'win32') { await killWindowsTree(root); return; }
  const order: number[] = [];
  const seen = new Set<number>();
  for (let round = 0; round < 20; round += 1) {
    const before = seen.size;
    const stack = [root];
    const visited = new Set<number>([root]);
    while (stack.length && visited.size < 4096) {
      const current = stack.pop() as number;
      if (!seen.has(current)) {
        seen.add(current);
        order.push(current);
        signal(current, 'SIGSTOP');
      }
      for (const kid of childrenOf(current)) {
        if (!visited.has(kid)) {
          visited.add(kid);
          stack.push(kid);
        }
      }
    }
    if (seen.size === before) break;
  }
  for (const target of [...order].reverse()) signal(target, 'SIGKILL');
  signal(-root, 'SIGKILL');
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && order.some(alive)) await new Promise((resolve) => setTimeout(resolve, 20));
}

/** {@link killProcessTree} of a child that still runs; on Windows also when `taskkill` fails. */
export const killChildTree = (child: ChildProcess): Promise<void> =>
  (process.platform === 'win32' ? killWindowsChild(child) : killProcessTree(child.pid));

let cageAuditWritten = false;

/**
 * L4: NASSAJ_PROVIDER_CAGE no longer wraps the OpenCode spawn (Claude is not caged, B-1707).
 * When the flag is on, one audit entry per server process says so.
 */
export function auditProviderCageNotApplied(env: NodeJS.ProcessEnv = process.env, userId: unknown = null): void {
  if (env.NASSAJ_PROVIDER_CAGE !== 'true' || cageAuditWritten) return;
  cageAuditWritten = true;
  const id = Number(userId);
  databaseModule.auditLogDb?.record('opencode_provider_cage_not_applied', {
    userId: Number.isInteger(id) && id > 0 ? id : undefined,
    metadata: { engine: 'opencode', flag: 'NASSAJ_PROVIDER_CAGE' },
  });
  console.warn('[OpenCode] NASSAJ_PROVIDER_CAGE is set but no longer applies to OpenCode (ADR-226 L4)');
}

type Engine = {
  decideTool: (call: Record<string, unknown>) => Promise<{ decision: string; reason?: string; claude?: unknown }>;
  userPromptSubmit: (input: { prompt: string }) => Promise<PromptGate>;
  hooks?: ClaudeHooks;
  setSession?: (session: { sessionId: string; transcriptPath: string }) => void;
};

type Writer = { send?: (frame: unknown) => void; ws?: unknown } | null | undefined;

/** The parity broker surface this runtime uses (parity-broker.js is plain JS). */
type Broker = {
  attach: (stream: NodeJS.ReadWriteStream) => void;
  handshake: Promise<boolean>;
  toolResult: (result: { sessionID: string | null; callID: string; input: unknown; status: string }) => boolean;
  /** Every decided call of the main session has its result. */
  settled: () => boolean;
  /** No PostToolUseFailure hook of a tool that threw still runs. */
  failureHooksOver: () => Promise<void>;
  state: { refusal: string | null; killCode?: string };
};

export type OpenCodeParityPrepared = {
  runId: string;
  engine: Engine;
  mirror: ClaudeTranscriptMirror;
  mirrorHome: string;
  sessionId: string | null;
};

/**
 * Before spawn: the turn's engine and transcript mirror. A refusal of the engine throws here,
 * so no process is started for it.
 * @param input.createEngine the factory from resolveOpenCodePermissionParity
 * @param input.mirrorHome a dir nassaj owns for the member (the mirror lives under it)
 * @param input.sessionId the resumed session, or null for a new one
 */
export function prepareOpenCodeParityTurn(input: {
  createEngine: (turn: { sessionId: string; transcriptPath: string }) => Engine;
  mirrorHome: string;
  sessionId: string | null;
  cwd: string;
}): OpenCodeParityPrepared {
  const runId = randomUUID();
  const sessionId = input.sessionId ?? `pending-${runId}`;
  const transcriptPath = claudeTranscriptMirrorPath(input.mirrorHome, sessionId);
  const engine = input.createEngine({ sessionId, transcriptPath });
  const mirror = new ClaudeTranscriptMirror({ file: transcriptPath, sessionId, cwd: input.cwd });
  return { runId, engine, mirror, mirrorHome: input.mirrorHome, sessionId: input.sessionId };
}

export type ParityTurnInput = {
  pluginDigest: string;
  /** The prompt as nassaj built it (runtime instructions included), before hook context. */
  prompt: string;
  /** The member's own text, for UserPromptSubmit and the transcript mirror. */
  userText: string;
  userId: unknown;
  writer: Writer;
  timeoutMs?: number;
  /** B-2081: true once the run fence was revoked; checked right before the prompt is handed over. */
  isRevoked?: () => boolean;
  /** ADR-280: the session relay for the turn. */
  relay?: OpenCodeRelay | null;
  /** Called with the main session's id before each of its tool calls is decided. */
  onMainSession?: (sessionId: string) => void;
  /** ADR-275 S13: this process only goes on after a Stop hook, with the turn's own hooks object. */
  continues?: OpenCodeMemberHooks;
  /** ADR-275 S12: a question waits for the member; the launcher notifies them, as Claude does. */
  onQuestion?: (question: { sessionId: string | null; requestId: string }) => void;
};

/** How long a turn a hook ended waits for the result of its last call. */
const HOOK_STOP_GRACE_MS = 1500;

/** The next `run` of a turn a Stop hook keeps going. */
export type OpenCodeNextRun = { prompt: string; sessionId: string; memberHooks: OpenCodeMemberHooks };

export type OpenCodeParityOutcome = { ok: true } | { ok: false; code: string; message: string };

const refusal = (code: string): OpenCodeParityOutcome => ({ ok: false, code,
  message: OPENCODE_RUNTIME_TEXT[code] ?? OPENCODE_RUNTIME_TEXT[OPENCODE_RUNTIME_CODES.notLoaded] });

type Channel = NodeJS.ReadWriteStream & { on: Function };

/** OpenCode serve carries the channel and deliver spawns run --server. */
export type ParityTurnIo = {
  /** The parity channel, or null when it does not exist; on Windows it comes with the plugin's first hello. */
  channel: Channel | Promise<Channel> | null | undefined;
  /** Settles when the process that owns the channel is gone. */
  exited: Promise<void>;
  /** Settles true once the plugin can answer (gen 2: serve listening, load triggered); default true. */
  ready?: Promise<boolean>;
  /** Required handshake for the active plugin. */
  helloPolicy: (nonce: string) => object;
  protocol: string;
  /** Hands the released prompt to OpenCode. */
  deliver: (text: string) => void;
  /** Kills every process of the turn now. */
  kill: () => void;
  /** After close: nothing of the turn survives. */
  cleanup: () => Promise<void>;
  /** The call id of a settled stdout tool part. */
  callIdOf: (part: Record<string, any>) => string;
};

/** The engine, reporting the main session's id with its first call (stdout may name it later). */
function reportingEngine(engine: Engine, onMainSession: ParityTurnInput['onMainSession']): Engine {
  if (!onMainSession) return engine;
  return { ...engine, decideTool: (call) => {
    if (!call.agent && typeof call.sessionID === 'string') onMainSession(call.sessionID);
    return engine.decideTool(call);
  } };
}

type TurnState = { sessionId: string | null; violation: string | null; openQuestions: number; endForHook: (reason: string) => void };

/** The turn's broker over the channel: engine decisions, member cards, redaction, kill. */
function createTurnBroker(prepared: OpenCodeParityPrepared, input: ParityTurnInput, io: ParityTurnIo,
  state: TurnState & { nonce: string; killTree: (code: string) => void }, memberHooks: () => OpenCodeMemberHooks): Broker {
  const askMember = (card: Parameters<typeof opencodePermissionCard>[0]) =>
    requestParityPermission({
      provider: 'opencode', runId: prepared.runId, ownerUserId: input.userId, sessionId: state.sessionId, writer: input.writer,
      ...opencodePermissionCard(card),
    }).then((how: string) => (how === 'allow' ? 'approve' : 'reject'));
  const askQuestion = async ({ input: card }: { input: { questions: Array<{ question: string }> } }) => {
    state.openQuestions += 1;
    try {
      return questionReply(card, await requestParityQuestion({
        provider: 'opencode', runId: prepared.runId, ownerUserId: input.userId, sessionId: state.sessionId, writer: input.writer,
        toolName: 'AskUserQuestion', input: card, onAsked: (requestId: string) => input.onQuestion?.({ sessionId: state.sessionId, requestId }),
      }));
    } finally { state.openQuestions -= 1; }
  };
  // requireHash: the plugin always sends one; strictFailures: the hook fires for every call,
  // so a failed result with no record at all is a bypass, not an excuse.
  const broker: Broker = createParityBroker({
    engine: reportingEngine(prepared.engine, input.onMainSession), askMember, askQuestion, requireHash: true, strictFailures: true, // qa round 2: one scan in flight per run, round-robin across runs.
    redactOutput: async (texts: string[], call: { tool?: string; args?: unknown }) => {
      const redact = process.platform === 'win32'
        ? (await import('@/services/permission-parity/windows-harness-protection.js')).harnessRedactOutput
        : serverRedactOutput;
      return redact(texts, { ...call, run: prepared.runId });
    },
    helloPolicy: io.helloPolicy(state.nonce),
    onTurnStop: (reason: string) => state.endForHook(reason),
    onTaskResult: (call: SubagentCall, stopped: (agentId: string) => boolean) => memberHooks().agentEnded(call, stopped),
    kill: () => state.killTree(broker.state.refusal ?? broker.state.killCode ?? OPENCODE_RUNTIME_CODES.violation),
    onIncident: (incident: object) => console.warn('[OpenCode] parity incident', { userId: input.userId, ...incident }),
  }) as unknown as Broker;
  return broker;
}

/** Waits for an accepted hello (false on refusal, exit or timeout). */
async function awaitHello(broker: Broker, io: ParityTurnIo, nonce: string, timeoutMs: number): Promise<boolean> {
  const attach = (stream: Channel) => {
    stream.on('error', () => {});
    broker.attach(stream);
    stream.write(`${JSON.stringify({ type: 'challenge', nonce, protocol: io.protocol })}\n`);
  };
  if (io.channel instanceof Promise) void io.channel.then((stream) => { attach(stream); stream.resume(); });
  else attach(io.channel as Channel);
  let timer: NodeJS.Timeout | undefined;
  const ok = await Promise.race([
    (io.ready ?? Promise.resolve(true)).then((ready) => (ready ? broker.handshake as Promise<boolean> : false)),
    io.exited.then(() => false),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
  ]);
  clearTimeout(timer);
  return ok === true;
}

/** Hello accepted and Claude's prompt hooks passed: the prompt (with hook context) goes to opencode. */
async function releaseTurn({ prepared, input, io, state, broker, gate }: {
  prepared: OpenCodeParityPrepared; input: ParityTurnInput; io: ParityTurnIo; broker: Broker;
  state: { nonce: string; stopped: boolean; stoppedFirst: boolean; whenStopped: Promise<void>; killTree: (code: string) => void };
  gate: Promise<PromptGate>;
}): Promise<OpenCodeParityOutcome> {
  if (!io.channel || !(await awaitHello(broker, io, state.nonce, input.timeoutMs ?? openCodeHandshakeTimeoutMs()))) {
    // A stop kills the process: its exit, or no hello, is then the stop's doing, not a plugin that did not load.
    if (state.stoppedFirst || input.isRevoked?.() === true) {
      state.killTree(OPENCODE_RUNTIME_CODES.stopped);
      return refusal(OPENCODE_RUNTIME_CODES.stopped);
    }
    state.killTree(broker.state.refusal ?? OPENCODE_RUNTIME_CODES.notLoaded);
    return refusal(OPENCODE_RUNTIME_CODES.notLoaded);
  }
  await input.relay?.gate?.wait();
  // A stop does not wait for a slow hook.
  const verdict: PromptGate = await Promise.race([gate, state.whenStopped.then(() => ({ blocked: false }))]);
  for (const notice of verdict.notices ?? []) console.warn('[OpenCode] UserPromptSubmit hook notice', { notice: String(notice).slice(0, 200) });
  if (verdict.blocked && !state.stopped) {
    state.killTree(OPENCODE_RUNTIME_CODES.promptBlocked);
    return { ok: false, code: OPENCODE_RUNTIME_CODES.promptBlocked,
      message: verdict.reason || OPENCODE_RUNTIME_TEXT[OPENCODE_RUNTIME_CODES.promptBlocked] };
  }
  // B-2081: a stop or a revoked run fence during the hello wait or the hooks wins over the release.
  if (state.stopped || input.isRevoked?.() === true) {
    state.killTree(OPENCODE_RUNTIME_CODES.stopped);
    return refusal(OPENCODE_RUNTIME_CODES.stopped);
  }
  if (!input.continues) prepared.mirror.user(input.userText);
  // L3: opencode reads the hook context after the prompt, as Claude's model does, in a block that
  // nassaj leaves out of the history (shared/hookContext.ts).
  io.deliver(withHookContext(input.prompt, verdict.additionalContext));
  return { ok: true };
}

/** The shared turn logic over one generation's process layout. */
export function startParityTurnWith(prepared: OpenCodeParityPrepared, input: ParityTurnInput, io: ParityTurnIo) {
  const { engine, mirror } = prepared;
  let markStopped = () => {};
  const whenStopped = new Promise<void>((resolve) => { markStopped = resolve; });
  const state = {
    sessionId: prepared.sessionId, violation: null as string | null, openQuestions: 0, nonce: randomUUID(), stopped: false,
    /** The turn was stopped before anything went wrong in it. */
    stoppedFirst: false,
    /** Why Nassaj itself ended the turn; null when the member did. */
    failure: null as string | null, whenStopped,
    /** A tool hook said `continue: false`; set to true once the turn was ended for it. */
    hookEnding: false, hookStopped: false,
    /** The processes go; hooks still running are left to the caller. */
    halt: (failure?: string) => { state.failure ??= failure ?? null; state.stoppedFirst ||= state.violation === null; state.stopped = true; markStopped(); io.kill(); },
    stop: (failure?: string) => { state.halt(failure); memberHooks.abort(); },
    killTree: (code: string) => { state.violation ??= code; state.stop(); },
    endForHook: (reason: string) => {
      state.hookEnding = true;
      memberHooks.say(reason);
      setTimeout(endWhenSettled, HOOK_STOP_GRACE_MS).unref();
    },
  };
  /**
   * Ends the turn a hook stopped, as finished, once OpenCode reported the results of its running
   * calls: that is before it asks the model again. The timer covers a result it never reports.
   */
  function endWhenSettled(): void {
    if (!state.hookEnding || state.stopped || !broker.settled()) return;
    state.hookStopped = true;
    state.halt();
    void broker.failureHooksOver().then(() => memberHooks.abort());
  }
  const broker = createTurnBroker(prepared, input, io, state, () => memberHooks);
  const memberHooks = input.continues ?? createOpenCodeMemberHooks(engine, {
    resumed: prepared.sessionId !== null, writer: input.writer, sessionId: () => state.sessionId });
  // Started now so Claude's hooks run while opencode loads its plugins (~9 s).
  const gate = input.continues ? Promise.resolve({ blocked: false }) : memberHooks.open(input.userText);

  const released = releaseTurn({ prepared, input, io, state, broker, gate }).catch((error: unknown) => {
    console.error('[OpenCode] parity release failed', { error: error instanceof Error ? error.message : String(error) });
    const code = state.stoppedFirst ? OPENCODE_RUNTIME_CODES.stopped : OPENCODE_RUNTIME_CODES.notLoaded;
    state.killTree(code);
    return refusal(code);
  });

  /** A new session's id arrives with the first stdout event: hooks see it from then on. */
  function adoptSession(sid: string | null): void {
    if (!sid || state.sessionId !== null) return;
    state.sessionId = sid;
    const next = claudeTranscriptMirrorPath(prepared.mirrorHome, sid);
    mirror.rename(sid, next);
    engine.setSession?.({ sessionId: sid, transcriptPath: next });
  }

  /** One parsed stdout event of the run: mirror it; a settled tool part needs a matching allow. */
  function onStdoutEvent(event: Record<string, any>): void {
    const sid = typeof event?.sessionID === 'string' ? event.sessionID : null;
    adoptSession(sid);
    memberHooks.observe(event);
    if (event?.type === 'text' && typeof event.part?.text === 'string') mirror.addText(event.part.text);
    if (event?.type !== 'tool_use' || !event.part) return;
    const { part } = event;
    const status = part.state?.status;
    if (status !== 'completed' && status !== 'error') return;
    const isError = status === 'error';
    const callID = io.callIdOf(part);
    mirror.toolUse(callID, part.tool, part.state.input);
    mirror.toolResult(callID, String(isError ? (part.state.error ?? '') : (part.state.output ?? '')), isError);
    // A result with no matching allow kills the tree through the broker's kill (undecided result).
    broker.toolResult({ sessionID: sid ?? state.sessionId, callID, input: part.state.input ?? {}, status,
      ...(isError ? { error: String(part.state.error ?? '') } : {}) });
    endWhenSettled();
  }

  /** No question of this process stays open and nothing of its tree survives. */
  async function settle(): Promise<void> {
    cancelParityPermissionsForRun(prepared.runId);
    mirror.flushText();
    await io.cleanup();
  }

  const over = () => state.stopped || state.violation !== null || input.isRevoked?.() === true;

  /**
   * After a reply: the member's Stop hooks (ADR-275 S13). A `run` that left its question open did not finish one.
   * @param code the exit code of the `run` that ended
   * @returns what the next `run` of this same turn is sent, or null: the turn is over
   */
  async function nextRun(code: number | null): Promise<OpenCodeNextRun | null> {
    await broker.failureHooksOver(); // a stop kills them, so it never waits here
    if (code !== 0 || over() || state.openQuestions > 0 || state.sessionId === null || !(await released).ok) return null;
    mirror.flushText();
    const prompt = await Promise.race([memberHooks.stop(), whenStopped.then(() => null)]);
    if (prompt === null || over()) return null;
    mirror.user(prompt);
    return { prompt, sessionId: state.sessionId, memberHooks };
  }

  /** After the turn's last close; `code` is its exit code. SessionEnd is not awaited: it must not hold back the next message. */
  async function finish(code: number | null = null): Promise<string | null> {
    await broker.failureHooksOver();
    await settle();
    const { ok } = await released;
    const ownFailure = state.stopped ? null : memberHooks.failure() ?? (code === 0 ? null : `OpenCode exited with code ${code}`);
    void memberHooks.end(ok ? state.violation ?? state.failure ?? ownFailure : null)
      .finally(() => { if (state.sessionId === null) mirror.discard(); });
    return state.violation;
  }

  return {
    runId: prepared.runId, released, onStdoutEvent, nextRun, settle, finish,
    get violation() { return state.violation; },
    /** The turn's exit code: a turn one of the member's hooks ended is a finished one. */
    endCode: (code: number | null): number | null => (state.hookStopped && state.violation === null ? 0 : code),
    /** Abort: the whole tree goes. `failure` is Nassaj's reason; none when the member stopped the turn. */
    stop: state.stop,
  };
}
