/**
 * codex-app-server-run (B-2038 stage 3, ADR-222 D1/D5/D6): one Codex turn on a
 * per-run `codex app-server` child, behind the same `{ id, runStreamed }` surface
 * the @openai/codex-sdk Thread has, so queryCodexOwned's loop is unchanged.
 *
 * Lifecycle: spawn (reserved identity, own process group) → initialize →
 * remote-control check → hook-trust check → thread/start|resume → turn/start →
 * events → turn/completed → stdin closed → the child exits (SIGTERM/SIGKILL of
 * the child only after a grace, so background work stays as with `codex exec`).
 *
 * Fallback (reviewer condition I-9): a failure BEFORE turn/start is written
 * (spawn, initialize, remote control, thread start) runs the same turn on the
 * SDK transport instead, but only for a run in which Claude would stop nothing:
 * `codex exec` cannot prove its permission hook (ADR-275 S6a), so every other run is
 * refused. A hook-trust failure is a refusal, not a fallback (I-1), and nothing is
 * ever re-run once turn/start was written.
 *
 * Cancellation: turn/interrupt → grace → SIGTERM → SIGKILL of the whole process
 * group (tool grandchildren included). Tagged descendants outside the group are
 * still reaped by the ADR-206 cleanup in openai-codex.js.
 *
 * Server drain (I-9): a running turn counts as a live Codex session, so the drain
 * waits for it and it ends normally. When the server exits anyway (drain deadline),
 * `stopCodexAppServerRuns` cancels every unfinished turn the same way and the run
 * ends with CODEX_APP_SERVER_SHUTDOWN (a server stop, never a user refusal). A
 * forced exit with no time left (second signal, crash) SIGKILLs those groups from
 * the process `exit` listener, with a log line: no group is orphaned silently.
 *
 * Steer (B-2038 stage 4): `steer()` writes ONE `turn/steer` to the running native
 * turn (thread and turn ids from this run, never from a client) and is never
 * retried. The observer hears each witness (`userMessage` with our clientId).
 * While a written steer is unwitnessed, the bound turn's completion is held for
 * `steerFollowUpMs`: a steer accepted at the turn tail runs in a follow-up turn
 * the server starts itself, which this run follows (I-10) instead of interrupting.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

import { killWindowsChild, killWindowsChildNow } from '@/platform/kill-tree.js';

import { spawnReservedCodex } from './codex-reserved-spawn.js';
import {
  CODEX_APP_SERVER_CLIENT_INFO,
  CODEX_APP_SERVER_OPT_OUT,
  CODEX_APP_SERVER_REMOTE_CONTROL_CODE,
  codexAppServerArgs,
  codexAppServerEnv,
  codexAppServerInput,
  codexHookTrustProblem,
  codexPolicyHookProblem,
  codexThreadParams,
  remoteControlVerdict,
  type CodexHookTrustEntry,
  type CodexRunThreadOptions,
} from './codex-app-server-launch.js';
import { createCodexAppServerEventMapper, type CodexSdkEvent } from './codex-app-server-events.js';
import { CodexAppServerRpc, CodexAppServerRpcError } from './codex-app-server-rpc.js';
import { codexRelayServerName, composeCodexRelayThreadConfig, type CodexRelayAccess } from './codex-launch-config.js';
import { CODEX_POLICY_CODES, CodexPolicyRefusal, type CodexRunPolicy } from './codex-run-policy.js';

type AnyRecord = Record<string, any>;

/** Error codes this transport throws (the caller maps them for the user). */
export const CODEX_APP_SERVER_EXITED = 'codex_app_server_exited';
/** The server stopped while the turn ran; the turn was interrupted (not a refusal). */
export const CODEX_APP_SERVER_SHUTDOWN = 'codex_app_server_shutdown';
const HOOK_TRUST_CODE = 'CODEX_HOOK_TRUST_FAILED';

/** Process seams and timings; launch-path tests swap them (as codexTurnProcessRuntime). */
export const codexAppServerRuntime = {
  spawn: spawn as (...args: any[]) => ChildProcessWithoutNullStreams,
  startTimeoutMs: 20_000,
  interruptGraceMs: 5_000,
  termGraceMs: 2_000,
  exitGraceMs: 5_000,
  maxQueuedFrames: 1024,
  maxQueuedBytes: 64 * 1024 * 1024,
  steerTimeoutMs: 10_000,
  steerFollowUpMs: 1_500,
};

/** The outcome of one steer write: accepted, refused (nothing delivered), or not known (lost reply). */
export type CodexSteerWriteOutcome = 'sent' | 'rejected' | 'unknown';

/** Who hears a steer reach the model, and whether a written steer still waits for that. */
export type CodexSteerObserver = {
  onWitness(clientId: string, content: unknown[], turnId?: string): void;
  pending(): boolean;
};

/** The SDK Thread surface queryCodexOwned uses. */
export type CodexTurnThread = {
  readonly id: string | null;
  runStreamed(input: unknown, options?: { signal?: AbortSignal }): Promise<{ events: AsyncGenerator<CodexSdkEvent> }>;
};

export type CodexAppServerThreadInput = {
  identity: { executablePath: string; pathDirs: string[]; version?: string };
  env: Record<string, string | undefined>;
  config: AnyRecord;
  threadOptions: CodexRunThreadOptions;
  resumeThreadId: string | null;
  sharedBridge?: { path: string; resumed(id: unknown, file: unknown): void; verify(): void; started?(): void };
  /** ADR-280: the session relay of this run, given to Codex in the thread params only. */
  relay?: CodexRelayAccess;
  onRelayUnavailable?: () => void;
  /** Revoke the App Server grant without announcing loss during transport handover. */
  onSdkFallback?: () => void;
  /** A fresh tool launch must still be authorized and pinned at the actual RPC. */
  verifyCreation?: (model: unknown) => void;
  codexHome: string;
  /** Hooks ensureCodexHomeHookTrust trusted for this home (empty for a local run). */
  expectedHookTrust: readonly CodexHookTrustEntry[];
  redaction?: {
    lines: readonly string[]; trust: CodexHookTrustEntry; homeHook: CodexHookTrustEntry | null; untrusted: () => void;
  };
  /** The SDK thread for this same turn: the only fallback, used before turn/start only. */
  sdkThread: CodexTurnThread;
  /**
   * Claude's rules for this run (codex-run-policy.ts). `null` only for an unrestricted run that
   * could not be guarded; a caller that leaves it out is refused (ADR-275 F1).
   */
  policy: CodexRunPolicy | null;
};

/** A pre-turn failure that may run the turn on the SDK instead. */
class PreTurnFailure extends Error {
  constructor(readonly reason: string, readonly cause?: unknown) { super(reason); }
}

const abortError = () => Object.assign(new Error('Codex run aborted'), { name: 'AbortError' });
const refusal = (code: string, message: string) => Object.assign(new Error(message), { code });
const delay = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms).unref?.(); });

/** Resolves when the child has exited (or at once when it already has). */
function exited(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => child.once('exit', () => resolve()));
}

async function exitsWithin(child: ChildProcessWithoutNullStreams, ms: number): Promise<boolean> {
  return Promise.race([exited(child).then(() => true), delay(ms).then(() => false)]);
}

/** Signal the child's whole process group (it is the group leader), else the child. Windows: end its tree now. */
function signalGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (process.platform === 'win32') {
    killWindowsChildNow(child);
    return;
  }
  try {
    if (child.pid) process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

/** Cancellation: SIGTERM, then SIGKILL of the whole group after the grace. */
async function killGroup(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (process.platform === 'win32') {
    await killWindowsChild(child);
    await exitsWithin(child, codexAppServerRuntime.termGraceMs);
    return;
  }
  signalGroup(child, 'SIGTERM');
  await exitsWithin(child, codexAppServerRuntime.termGraceMs);
  signalGroup(child, 'SIGKILL'); // the leader if it ignored SIGTERM, and every straggler of its group
  await exitsWithin(child, codexAppServerRuntime.termGraceMs);
}

/**
 * Normal end, not awaited by the turn: stdin closed, then SIGTERM/SIGKILL of the
 * child only, so background work keeps running as it does after `codex exec`.
 */
async function closeChild(rpc: CodexAppServerRpc, child: ChildProcessWithoutNullStreams): Promise<void> {
  rpc.endInput();
  if (await exitsWithin(child, codexAppServerRuntime.exitGraceMs)) return;
  try { child.kill('SIGTERM'); } catch { /* gone */ }
  if (await exitsWithin(child, codexAppServerRuntime.termGraceMs)) return;
  try { child.kill('SIGKILL'); } catch { /* gone */ }
}

/** One promise per run that resolves on abort (one listener, removed with the signal). */
function abortPromise(signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return new Promise(() => {});
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
}

/** Why the turn that just ended failed, or null. */
const failureOf = (events: CodexSdkEvent[]): string | null =>
  (events.find(event => event.type === 'turn.failed')?.error as { message?: string } | undefined)?.message ?? null;

type Queue = { events: CodexSdkEvent[]; bytes: number[]; wake: (() => void) | null };

/** One live App Server process for one run. */
class AppServerSession {
  readonly rpc: CodexAppServerRpc;
  readonly queue: Queue = { events: [], bytes: [], wake: null };
  mapper: ReturnType<typeof createCodexAppServerEventMapper> | null = null;
  threadId: string | null = null;
  closedReason: string | null = null;
  ended = false;
  fatal: Error | null = null;
  paused = false;
  /** The turn finished normally; the child may linger for background work (as after `codex exec`). */
  done = false;
  /** The server is stopping: the turn is being interrupted by stopCodexAppServerRuns. */
  shutdown = false;
  restoringHome = false;
  /** The one cancellation of this session (interrupt → SIGTERM → SIGKILL), shared by every caller. */
  cancelling: Promise<void> | null = null;

  constructor(readonly child: ChildProcessWithoutNullStreams, readonly observer: () => CodexSteerObserver | null = () => null,
    readonly policy: CodexRunPolicy | null = null) {
    this.rpc = new CodexAppServerRpc(child, {
      onNotification: (note, bytes) => this.onNotification(note, bytes),
      onServerRequest: request => {
        // Measured parity (codex-app-server-launch.ts): an error is what `codex exec` answers.
        console.info('[Codex] App Server request answered as exec does', { method: request.method });
        return { error: { code: -32601, message: 'nassaj does not answer this request (same as codex exec)' } };
      },
      onClose: reason => { if (!this.restoringHome) this.policy?.end(reason); this.closedReason = reason; this.wakeUp(); },
    });
    this.policy?.onTurnStop?.(() => this.stopForHook());
    child.stderr.on('data', () => { /* drained: an unread pipe would stall the child */ });
  }

  /** A member hook ended the turn (ADR-275 S13); settles once Codex took the interrupt. */
  private async stopForHook(): Promise<void> {
    const turnId = this.mapper?.turnId;
    if (!turnId || !this.threadId || this.ended) return;
    this.mapper?.markHookStopped();
    await this.rpc.call('turn/interrupt', { threadId: this.threadId, turnId }, codexAppServerRuntime.interruptGraceMs).catch(() => {});
  }

  wakeUp(): void { const wake = this.queue.wake; this.queue.wake = null; wake?.(); }

  private push(events: CodexSdkEvent[], bytes: number): void {
    if (events.length === 0) return;
    this.queue.events.push(...events);
    this.queue.bytes.push(bytes, ...Array(events.length - 1).fill(0));
    const total = this.queue.bytes.reduce((sum, value) => sum + value, 0);
    if (!this.paused && (this.queue.events.length >= codexAppServerRuntime.maxQueuedFrames || total >= codexAppServerRuntime.maxQueuedBytes)) {
      this.paused = true;
      this.rpc.pause();
    }
    this.wakeUp();
  }

  /** The next queued event, or null when the queue is empty. */
  shift(): CodexSdkEvent | null {
    const event = this.queue.events.shift() ?? null;
    this.queue.bytes.shift();
    if (this.paused && this.queue.events.length < codexAppServerRuntime.maxQueuedFrames / 2) {
      this.paused = false;
      this.rpc.resume();
    }
    return event;
  }

  waitForEvent(): Promise<void> {
    if (this.queue.events.length || this.closedReason || this.fatal) return Promise.resolve();
    return new Promise(resolve => { this.queue.wake = resolve; });
  }

  /** Optional MCP startup can finish before thread/start returns, or after turn/start. */
  relayWatch: { name: string; unavailable: () => void; failedThread?: string; readyThread?: string } | null = null;

  private relayStatus(params?: AnyRecord): void {
    const watch = this.relayWatch;
    if (!watch || !params || watch.name !== params.name || this.ended || this.done) return;
    if (this.threadId && params.threadId && params.threadId !== this.threadId) return;
    if (params.status === 'ready' && params.threadId) { watch.readyThread = params.threadId; return; }
    if (params.status !== 'failed' && params.status !== 'cancelled') return;
    if (params.threadId && !this.threadId) { watch.failedThread = params.threadId; return; }
    this.relayWatch = null;
    watch.unavailable();
  }

  /** Bind a startup failure reported before we knew which thread opened. */
  bindThread(id: string): void {
    this.threadId = id;
    if (this.relayWatch?.failedThread === id) this.relayStatus({ name: this.relayWatch.name, status: 'failed', threadId: id });
  }

  private onNotification(note: { method: string; params?: AnyRecord }, bytes: number): void {
    if (note.method === 'mcpServer/startupStatus/updated') this.relayStatus(note.params);
    if (!this.mapper) return;
    const mapped = this.mapper.map(note);
    // First, and here rather than in the queued reader: Codex still runs a tool that is allowed after
    // its turn completed. By turn id, so the follow-up turn of a steer goes on (ADR-275 F3).
    if (mapped.ended) this.policy?.endTurn(this.mapper.turnId, failureOf(mapped.events), note.params?.turn?.status === 'completed');
    const item = note.method === 'item/completed' ? note.params?.item : null;
    if (item) this.policy?.toolDone?.(item.id, item.status === 'failed' ? { exitCode: item.exitCode } : undefined);
    if (mapped.remoteControlStatus !== undefined && mapped.remoteControlStatus !== 'disabled') {
      this.fatal = refusal(CODEX_APP_SERVER_REMOTE_CONTROL_CODE, 'Codex remote control turned on during the run; the run was stopped.');
    }
    if (mapped.foreignTurnId && this.threadId) {
      console.warn('[Codex] a turn nassaj did not start appeared on this thread; interrupting it', { turnId: mapped.foreignTurnId });
      this.rpc.call('turn/interrupt', { threadId: this.threadId, turnId: mapped.foreignTurnId }, codexAppServerRuntime.startTimeoutMs)
        .catch(() => {});
    }
    if (mapped.steerWitness) {
      try { this.observer()?.onWitness(mapped.steerWitness.clientId, mapped.steerWitness.content, this.mapper.turnId ?? undefined); }
      catch { /* the item remains unconfirmed */ }
    }
    if (mapped.ended) this.ended = true;
    if (mapped.continued) { this.ended = false; this.wakeUp(); }
    this.push(mapped.events, bytes);
    if (this.fatal) this.wakeUp();
  }
}

/** Every App Server child of this process whose turn has not finished normally. */
const liveSessions = new Set<AppServerSession>();
let exitNetInstalled = false;

/**
 * Last resort on process exit (second drain signal, crash): no time is left for
 * turn/interrupt, so each unfinished turn's group is SIGKILLed, and said so.
 * Returns how many groups were signalled.
 */
export function killCodexAppServerGroupsNow(): number {
  let killed = 0;
  for (const session of liveSessions) {
    if (session.done || session.child.exitCode !== null || session.child.signalCode !== null) continue;
    signalGroup(session.child, 'SIGKILL');
    killed += 1;
  }
  if (killed > 0) console.warn('[Codex] server exiting: killed unfinished App Server turn group(s)', { count: killed });
  return killed;
}

function track(session: AppServerSession): void {
  liveSessions.add(session);
  session.child.once('exit', () => liveSessions.delete(session));
  if (!exitNetInstalled) {
    exitNetInstalled = true;
    process.on('exit', () => { killCodexAppServerGroupsNow(); });
  }
}

/**
 * Server shutdown (drain end): interrupts every unfinished App Server turn
 * (turn/interrupt → grace → SIGTERM → SIGKILL of its group) and resolves once
 * each group is gone. Turns that already finished keep their background work.
 * Returns how many turns were stopped. Never throws.
 */
export async function stopCodexAppServerRuns(): Promise<number> {
  const unfinished = [...liveSessions].filter(session => !session.done);
  await Promise.all(unfinished.map((session) => {
    session.shutdown = true;
    session.wakeUp();
    return cancelSession(session).catch(() => {});
  }));
  return unfinished.length;
}

/** initialize + the remote-control entry check (ADR-222 r4.1, r7 §3). */
async function initializeSession(session: AppServerSession): Promise<void> {
  const timeout = codexAppServerRuntime.startTimeoutMs;
  await session.rpc.call('initialize', {
    clientInfo: CODEX_APP_SERVER_CLIENT_INFO,
    capabilities: { experimentalApi: true, optOutNotificationMethods: [...CODEX_APP_SERVER_OPT_OUT] },
  }, timeout);
  session.rpc.notify('initialized');
  let verdict;
  try {
    const read = await session.rpc.call('remoteControl/status/read', {}, timeout);
    verdict = remoteControlVerdict({ status: read?.status });
  } catch (error) {
    if (!(error instanceof CodexAppServerRpcError) || error.outcome !== 'rejected') throw error;
    const requirements = await session.rpc.call('configRequirements/read', {}, timeout).catch(() => null);
    verdict = remoteControlVerdict({ readErrorCode: error.rpc?.code, allowRemoteControl: requirements?.requirements?.allowRemoteControl });
  }
  if (verdict !== 'disabled') throw new PreTurnFailure('remote control is not disabled');
}

/** I-1: every nassaj hook must be trusted by THIS process, or the run is refused. */
async function assertHooksTrusted(session: AppServerSession, input: CodexAppServerThreadInput): Promise<void> {
  const list = await session.rpc.call('hooks/list', { cwds: [input.threadOptions.workingDirectory] }, codexAppServerRuntime.startTimeoutMs);
  const problem = (input.policy === null ? null : codexPolicyHookProblem(list, input.policy?.expectedHook))
    ?? codexHookTrustProblem(list, input.codexHome, input.expectedHookTrust, input.redaction?.homeHook);
  if (problem) throw refusal(HOOK_TRUST_CODE, `The Codex service guard could not be enabled for this chat: ${problem}. Start the chat again; if this repeats, ask the server operator.`);
  if (input.redaction && codexPolicyHookProblem(list, input.redaction.trust)) {
    input.redaction.untrusted();
    if (input.redaction.homeHook) {
      session.restoringHome = true;
      return;
    }
  }
  input.policy?.confirm(list);
}

/**
 * Opens the thread, with the relay's tools when the run has them. The tools are optional: if
 * the configured server names cannot be read, or Codex refuses the relay's entry, the same
 * thread is opened without them.
 */
async function openThread(session: AppServerSession, method: 'thread/start' | 'thread/resume', params: AnyRecord,
  { relay, policy, onRelayUnavailable, verifyCreation }: Pick<CodexAppServerThreadInput, 'relay' | 'policy' | 'onRelayUnavailable' | 'verifyCreation'>): Promise<AnyRecord> {
  const timeout = codexAppServerRuntime.startTimeoutMs;
  if (relay) {
    session.rpc.redact(relay.token);
    try {
      const read = await session.rpc.call('config/read', { cwd: params.cwd, includeLayers: false }, timeout);
      const name = codexRelayServerName(Object.keys(read?.config?.mcp_servers ?? {}));
      if (onRelayUnavailable) session.relayWatch = { name, unavailable: onRelayUnavailable };
      verifyCreation?.(params.model);
      const opened = await session.rpc.call(method, { ...params, config: composeCodexRelayThreadConfig(relay, name) }, timeout);
      policy?.allowRelay?.(name, relay.toolNames);
      if (relay.memberToolNames) policy?.bindMemberTools?.(name, relay.memberToolNames);
      return opened;
    } catch (error) {
      if (!(error instanceof CodexAppServerRpcError) || error.outcome !== 'rejected') throw error;
      session.relayWatch = null;
      onRelayUnavailable?.();
      console.warn('[Codex] the session relay could not be attached; this turn runs without it', { reason: error.message });
    }
  }
  verifyCreation?.(params.model);
  return session.rpc.call(method, params, timeout);
}

/**
 * Spawn and prepare a thread; throws PreTurnFailure (fallback), a refusal, or the
 * abort. A synchronous spawn refusal (release changed, harness update) is rethrown:
 * the SDK would launch the same changed release. The session is tracked from spawn,
 * so a drain stops it during startup too and the run ends with
 * CODEX_APP_SERVER_SHUTDOWN, never an SDK fallback.
 */
async function openSession(input: CodexAppServerThreadInput, signal: AbortSignal | undefined,
  observer: () => CodexSteerObserver | null): Promise<AppServerSession> {
  const child = spawnReservedCodex(codexAppServerRuntime.spawn, input.identity, codexAppServerEnv({ ...input.env, ...input.policy?.env }),
    codexAppServerArgs(input.config, input.threadOptions, input.redaction?.lines ?? input.policy?.configLines),
    { cwd: input.threadOptions.workingDirectory, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  const session = new AppServerSession(child, observer, input.policy);
  track(session);
  const step = () => { if (signal?.aborted) throw abortError(); };
  try {
    await initializeSession(session);
    step();
    await assertHooksTrusted(session, input);
    step();
    // No thread exists yet. Drop only the per-process redaction overrides and
    // check all the original home hooks again, including the home redactor.
    if (session.restoringHome) {
      await killGroup(child);
      step();
      if (session.shutdown) throw abortError();
      return openSession({ ...input, redaction: undefined }, signal, observer);
    }
    const method = input.resumeThreadId ? 'thread/resume' : 'thread/start';
    const params = codexThreadParams(input.threadOptions, input.resumeThreadId);
    if (input.sharedBridge) {
      if (!input.resumeThreadId) throw new Error('CODEX_SHARED_RESUME_UNSAFE');
      input.sharedBridge.verify();
      params.path = input.sharedBridge.path;
    }
    const result = await openThread(session, method, params, input);
    input.verifyCreation?.(result?.model);
    input.sharedBridge?.resumed(result?.thread?.id, result?.thread?.path);
    const threadId = result?.thread?.id;
    if (typeof threadId !== 'string' || !threadId) throw new PreTurnFailure(`${method} returned no thread`);
    session.bindThread(threadId);
    input.policy?.setSession(threadId);
    session.mapper = createCodexAppServerEventMapper(threadId, {
      holdCompletion: () => { try { return observer()?.pending() === true; } catch { return false; } },
    });
    return session;
  } catch (error) {
    input.policy?.end();
    await killGroup(child);
    if (input.sharedBridge && child.pid) await exited(child);
    // A drain killed the child mid-startup: refuse, so no `codex exec` fallback outlives final cleanup.
    if (session.shutdown) throw refusal(CODEX_APP_SERVER_SHUTDOWN, 'The server stopped while Codex was starting; this turn was interrupted.');
    // A rejected or ambiguous creation must not start a second thread via SDK fallback.
    if (input.verifyCreation) throw error;
    const known = error instanceof PreTurnFailure || (error as { code?: string })?.code === HOOK_TRUST_CODE
      || (error as { name?: string })?.name === 'AbortError';
    throw known ? error : new PreTurnFailure('App Server did not start', error);
  }
}

/** Abort: interrupt the bound turn once, wait for its end, then kill the group (once per session). */
function cancelSession(session: AppServerSession): Promise<void> {
  session.cancelling ??= interruptAndKill(session);
  return session.cancelling;
}

async function interruptAndKill(session: AppServerSession): Promise<void> {
  session.policy?.end();
  const turnId = session.mapper?.turnId;
  if (turnId && session.threadId && !session.ended && !session.closedReason) {
    session.mapper?.markInterruptRequested();
    session.rpc.call('turn/interrupt', { threadId: session.threadId, turnId }, codexAppServerRuntime.interruptGraceMs).catch(() => {});
    const deadline = Date.now() + codexAppServerRuntime.interruptGraceMs;
    while (!session.ended && !session.closedReason && Date.now() < deadline) {
      await Promise.race([session.waitForEvent(), delay(Math.max(1, deadline - Date.now()))]);
      while (session.shift()) { /* drained: an aborted turn forwards nothing more */ }
    }
  }
  await killGroup(session.child);
}

/** Wait for the next event, the end, a crash or the abort. */
async function nextStep(session: AppServerSession, signal: AbortSignal | undefined, aborted: Promise<void>): Promise<CodexSdkEvent | 'end'> {
  for (;;) {
    if (signal?.aborted) throw abortError();
    if (session.shutdown) throw refusal(CODEX_APP_SERVER_SHUTDOWN, 'The server stopped while Codex was working; this turn was interrupted.');
    if (session.fatal) throw session.fatal;
    const event = session.shift();
    if (event) return event;
    if (session.ended) return 'end';
    if (session.closedReason) {
      throw refusal(CODEX_APP_SERVER_EXITED, `Codex App Server exited before the turn finished (${session.closedReason}).`);
    }
    await Promise.race([session.waitForEvent(), aborted]);
  }
}

/**
 * I-10: after a held completion, wait up to steerFollowUpMs for the server's
 * follow-up turn. True when the run continues on it. That turn can start and end
 * between two looks (B-2255): then the session has ended again, and what tells it
 * apart is that its events are queued or the completion is no longer held.
 */
async function followedUp(session: AppServerSession, signal: AbortSignal | undefined, aborted: Promise<void>): Promise<boolean> {
  if (!session.mapper?.completionHeld) return false;
  const deadline = Date.now() + codexAppServerRuntime.steerFollowUpMs;
  const goesOn = () => !session.ended || session.queue.events.length > 0 || !session.mapper!.completionHeld;
  while (!goesOn() && !session.closedReason && !session.fatal && Date.now() < deadline) {
    if (signal?.aborted) throw abortError();
    await Promise.race([delay(Math.min(25, Math.max(1, deadline - Date.now()))), aborted]);
  }
  return goesOn();
}

/** Write turn/start (the point of no return) and bind the turn id from its reply. */
async function startTurn(session: AppServerSession, prompt: unknown): Promise<void> {
  session.mapper!.expectTurn();
  const reply = await session.rpc.call('turn/start', {
    threadId: session.threadId, input: codexAppServerInput(prompt),
  }, codexAppServerRuntime.startTimeoutMs);
  if (typeof reply?.turn?.id === 'string') session.mapper!.bindTurn(reply.turn.id);
}

/** The App Server turn as SDK ThreadEvents. */
async function* runOnAppServer(session: AppServerSession, prompt: unknown, signal?: AbortSignal,
  bridge?: CodexAppServerThreadInput['sharedBridge'], beforeTurn?: () => void): AsyncGenerator<CodexSdkEvent> {
  let finished = false;
  const aborted = abortPromise(signal);
  try {
    yield { type: 'thread.started', thread_id: session.threadId };
    if (bridge) {
      try { bridge.verify(); }
      catch { throw refusal('shared_write_transcript_unavailable', 'Shared Codex resume unavailable'); }
    }
    beforeTurn?.();
    await startTurn(session, prompt);
    bridge?.started?.();
    for (;;) {
      const step = await nextStep(session, signal, aborted);
      if (step !== 'end') { yield step; continue; }
      if (await followedUp(session, signal, aborted)) continue;
      const held = session.mapper?.releaseHeldCompletion();
      if (held) yield held;
      break;
    }
    finished = true;
    session.done = true;
  } finally {
    session.policy?.end();
    if (finished && bridge) await closeChild(session.rpc, session.child);
    else if (finished) void closeChild(session.rpc, session.child).catch(() => {});
    else await cancelSession(session);
    if (bridge && session.child.pid) await exited(session.child);
  }
}

/**
 * The App Server thread for one run. `transport` reads `app-server` until a
 * pre-turn failure switched this run to the SDK thread.
 */
export function createCodexAppServerThread(input: CodexAppServerThreadInput): CodexAppServerThread {
  let session: AppServerSession | null = null;
  let fellBack = false;
  let observer: CodexSteerObserver | null = null;
  /** The live session whose bound turn can take a steer now, else null. */
  const steerable = (): AppServerSession | null => {
    const live = session;
    if (fellBack || !live || !live.threadId || !live.mapper?.turnId || live.ended || live.closedReason || live.fatal) return null;
    return live;
  };
  async function* events(prompt: unknown, signal?: AbortSignal): AsyncGenerator<CodexSdkEvent> {
    try {
      session = await openSession(input, signal, () => observer);
    } catch (error) {
      if (signal?.aborted) throw abortError();
      if (input.verifyCreation) throw error;
      if (input.sharedBridge) throw refusal('shared_write_transcript_unavailable', 'Shared Codex resume unavailable');
      if (!(error instanceof PreTurnFailure)) throw error;
      if (input.policy && !input.policy.unrestricted) {
        console.warn('[Codex] App Server transport unavailable; the run is refused', { reason: error.reason, cause: (error.cause as Error)?.message ?? null });
        throw input.policy.lateRefusal(error);
      }
      fellBack = true;
      input.policy?.ranUnguarded();
      if (input.onSdkFallback) input.onSdkFallback();
      else if (input.relay) input.onRelayUnavailable?.();
      console.warn('[Codex] App Server transport unavailable before the turn; running this turn on the SDK', {
        reason: error.reason, cause: (error.cause as Error)?.message ?? null,
      });
      yield* (await input.sdkThread.runStreamed(prompt, { signal })).events;
      return;
    }
    yield* runOnAppServer(session, prompt, signal, input.sharedBridge, () => input.verifyCreation?.(input.threadOptions.model));
  }
  return {
    get id() { return fellBack ? input.sdkThread.id : session?.threadId ?? input.resumeThreadId; },
    get transport() { return fellBack ? 'sdk' as const : 'app-server' as const; },
    async runStreamed(prompt, options = {}) { return { events: events(prompt, options.signal) }; },
    steerReady: () => steerable() !== null,
    peerTurnId(sessionId) {
      const live = steerable();
      if (!live || live.threadId !== sessionId || live.relayWatch?.readyThread !== sessionId || live.shutdown || live.cancelling) return null;
      return live.mapper?.turnId ?? null;
    },
    setSteerObserver(next) { observer = next; },
    async steer(request) {
      const live = steerable();
      if (!live) return 'rejected';
      try {
        await live.rpc.call('turn/steer', {
          threadId: live.threadId, expectedTurnId: live.mapper!.turnId, input: request.input, clientUserMessageId: request.uuid,
        }, codexAppServerRuntime.steerTimeoutMs);
        return 'sent';
      } catch (error) {
        // Never retried: a resend of the same clientUserMessageId is delivered twice (spike item 2).
        return error instanceof CodexAppServerRpcError && error.outcome === 'rejected' ? 'rejected' : 'unknown';
      }
    },
  };
}

/** The App Server thread: the SDK Thread surface plus the steer seam (B-2038 stage 4). */
export type CodexAppServerThread = CodexTurnThread & {
  readonly transport: 'app-server' | 'sdk';
  /** The bound native turn is running and can take a steer now. */
  steerReady(): boolean;
  /** Native turn belonging to this session with its own MCP relay ready, or null. */
  peerTurnId(sessionId: string): string | null;
  /** Writes one steer to the running native turn; never retried. */
  steer(request: { uuid: string; input: unknown[] }): Promise<CodexSteerWriteOutcome>;
  setSteerObserver(observer: CodexSteerObserver | null): void;
};
