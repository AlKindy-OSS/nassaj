/**
 * claude-drain-hold-proof.ts — B-1132 (docs/decisions/B-213-restart-drain-fixes.md, 2.2b r3).
 *
 * WHY. A quiet run that still counts a pending background task holds its control channel
 * for up to an hour (`background-idle-cap`), and a drain waits for it. Closing a channel a
 * live task still needs turns its next Agent or permission round-trip into a phantom
 * "the user doesn't want to proceed" (B-117, B-1120). Owner rule: during a drain a held
 * channel is released only when the task is PROVEN not running; anything unproven holds.
 *
 * RULE. Every 15 s of a drain each held run is sampled. Four consecutive clean ticks
 * (conditions 1-4 in `judgeTick`) open the final phase: one `reinitialize()` (only with no
 * hook or permission callback outstanding, since it cancels a waiting one), then the
 * `background_tasks_changed` level frame that follows it, bounded at 10 s. In one
 * synchronous block the frame must list no pending id and conditions 1-4 must still hold;
 * only then is the channel released. Any failure resets the count; nothing here closes a
 * channel at drain start.
 *
 * This module holds no I/O: the /proc reads live in claude-drain-hold-proc.ts and the
 * registry and drain timer in claude-sdk.js.
 */

export const DRAIN_HOLD_TICK_MS = 15_000;
export const DRAIN_HOLD_TICKS_REQUIRED = 4;
export const DRAIN_HOLD_FRAME_WAIT_MS = 10_000;
/** The close reason this proof releases with ([CONTROL-STREAM-CLOSE] reason=...). */
export const DRAIN_PROVEN_IDLE_REASON = 'drain-background-proven-idle';
/** The only plan the proof may act on (B-1400 idle cap); a declared timeout keeps its own plan. */
export const BACKGROUND_IDLE_CAP_REASON = 'background-idle-cap';
/** Task types that run as a process of their own under the CLI. Anything else holds. */
const SHELL_TASK_TYPES: ReadonlySet<string> = new Set(['local_bash']);
const DEAD_STATES: ReadonlySet<string> = new Set(['Z', 'X', 'x']);

export type HoldWhy = 'live-child' | 'anchor-moved' | 'in-process-task' | 'proc-unknown' | 'no-ledger-row'
  | 'identity-mismatch' | 'task-listed' | 'window-open' | 'run-busy' | 'callback-pending' | 'no-level-frame';

/** What the run looks like right now (read from its tracker, plan and callbacks). */
export type HoldRunSnapshot = {
  quiet: boolean;
  pending: number;
  continuationExpected: boolean;
  steerPending: boolean;
  /** The close plan currently armed, or null. */
  planReason: string | null;
  holdAnchorAt: number;
  pendingTasks: ReadonlyArray<{ id: string; taskType: string | null }>;
  /** Hook and permission callbacks the CLI is still waiting on. */
  callbacksInFlight: number;
};

export type ProcNode = { pid: number; ppid: number; state: string; startTicks: string };
/** A process identity in a baseline (start ticks as read, string or number). */
export type ProcIdentity = { pid: number; startTicks: string | number };
export type CliSample = { ok: true; target: number; descendants: ProcNode[] }
  | { ok: false; why: 'proc-unknown' | 'no-ledger-row' | 'identity-mismatch' };

/** Conditions 1-3: quiet held run, shell tasks only, anchor unmoved. Null = all hold. */
export function judgeRunState(state: HoldRunSnapshot, windowAnchor: number): HoldWhy | null {
  if (!state.quiet || state.pending <= 0 || state.continuationExpected || state.steerPending
    || state.planReason !== BACKGROUND_IDLE_CAP_REASON) return 'run-busy';
  if (state.pendingTasks.length !== state.pending
    || state.pendingTasks.some((task) => !SHELL_TASK_TYPES.has(task.taskType ?? ''))) return 'in-process-task';
  if (state.holdAnchorAt !== windowAnchor) return 'anchor-moved';
  return null;
}

/**
 * Live descendants of the CLI that are not exempt. A descendant is exempt only when its
 * ppid chain up to the CLI passes through a baseline process whose identity still matches.
 * Zombies are not live.
 */
export function countLiveNonExempt(target: number, descendants: readonly ProcNode[],
  baseline: readonly ProcIdentity[]): number {
  const byPid = new Map(descendants.map((node) => [node.pid, node]));
  const base = new Set(baseline.map((entry) => `${entry.pid}:${String(entry.startTicks)}`));
  const exempt = (node: ProcNode): boolean => {
    let current: ProcNode | undefined = node;
    for (let hops = 0; current && hops <= descendants.length; hops += 1) {
      if (base.has(`${current.pid}:${current.startTicks}`)) return true;
      if (current.ppid === target) return false;
      current = byPid.get(current.ppid);
    }
    return false;
  };
  return descendants.filter((node) => !DEAD_STATES.has(node.state) && !exempt(node)).length;
}

/** Conditions 1-4 for one tick. Null = the tick is clean. */
export function judgeTick(state: HoldRunSnapshot, windowAnchor: number, sample: CliSample,
  baseline: readonly ProcIdentity[]): HoldWhy | null {
  const runWhy = judgeRunState(state, windowAnchor);
  if (runWhy) return runWhy;
  if (!sample.ok) return sample.why;
  return countLiveNonExempt(sample.target, sample.descendants, baseline) > 0 ? 'live-child' : null;
}

export type DrainHoldProbeDeps = {
  sessionId: () => string;
  /** holdAnchorAt when the run's plan was registered; condition 3 compares to it. */
  windowAnchor: number;
  snapshot: () => HoldRunSnapshot;
  sample: () => CliSample;
  baseline: () => readonly ProcIdentity[];
  reinitialize: () => Promise<unknown>;
  release: () => void;
  log: (line: string) => void;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  frameWaitMs?: number;
};

export type DrainHoldProbe = {
  tick(): void;
  onMessage(message: unknown): void;
  cancel(): void;
};

type LevelFrame = { tasks?: unknown };
const isLevelFrame = (message: unknown): message is LevelFrame => {
  const m = message as { type?: unknown; subtype?: unknown; parent_tool_use_id?: unknown } | null;
  return m?.type === 'system' && m.subtype === 'background_tasks_changed' && !m.parent_tool_use_id;
};

/**
 * How many live tasks the CLI's own level frame lists, or null when its task list is not
 * an array. ANY non-ambient entry counts (same filter as the tracker's level handling),
 * not only the ids this run tracks: a task whose task_started was lost or skipped is
 * still running and must hold (qa-critic C1).
 */
function listedLiveTasks(frame: LevelFrame): number | null {
  if (!Array.isArray(frame.tasks)) return null;
  return frame.tasks.filter((task) => task && (task as { ambient?: unknown }).ambient !== true).length;
}

/** One held run's proof during a drain: ticks, the final phase, one log line per verdict change. */
export function createDrainHoldProbe(deps: DrainHoldProbeDeps): DrainHoldProbe {
  let phase: 'ticking' | 'awaiting' | 'done' | 'cancelled' = 'ticking';
  let cleanTicks = 0;
  let lastVerdict = '';
  let frame: LevelFrame | null = null;
  let responded = false;
  let timer: unknown = null;
  // qa-critic L1: each reinitialize() attempt has a number; a late answer to an older one is ignored.
  let attempt = 0;

  const report = (verdict: 'held' | 'released', why: HoldWhy | 'proven-idle') => {
    const key = `${verdict}:${why}`;
    if (key === lastVerdict) return;
    lastVerdict = key;
    try {
      deps.log(`[DRAIN-HOLD-PROOF] session=${deps.sessionId()} verdict=${verdict} why=${why} `
        + `pending=${deps.snapshot().pending}`);
    } catch { /* logging must never break the hold */ }
  };
  const hold = (why: HoldWhy) => { cleanTicks = 0; report('held', why); };
  const judgeNow = () => judgeTick(deps.snapshot(), deps.windowAnchor, deps.sample(), deps.baseline());
  const endAwait = () => {
    if (timer !== null) deps.clearTimer(timer);
    timer = null;
    frame = null;
    responded = false;
    phase = 'ticking';
  };
  const fail = (why: HoldWhy, from: number = attempt) => {
    if (phase !== 'awaiting' || from !== attempt) return;
    endAwait();
    hold(why);
  };
  // The synchronous block: no await between the frame check, the re-read and the release.
  const finish = () => {
    if (phase !== 'awaiting' || !responded || !frame) return;
    const level = frame;
    endAwait();
    const state = deps.snapshot();
    const listed = listedLiveTasks(level);
    if (listed === null) { hold('no-level-frame'); return; }
    if (listed > 0) { hold('task-listed'); return; }
    if (state.callbacksInFlight > 0) { hold('callback-pending'); return; }
    const why = judgeNow();
    if (why) { hold(why); return; }
    phase = 'done';
    report('released', 'proven-idle');
    deps.release();
  };
  const startFinalPhase = () => {
    cleanTicks = 0;
    if (deps.snapshot().callbacksInFlight > 0) { hold('callback-pending'); return; }
    phase = 'awaiting';
    attempt += 1;
    const mine = attempt;
    timer = deps.setTimer(() => fail('no-level-frame', mine), deps.frameWaitMs ?? DRAIN_HOLD_FRAME_WAIT_MS);
    let sent: Promise<unknown>;
    try { sent = Promise.resolve(deps.reinitialize()); } catch { fail('no-level-frame', mine); return; }
    sent.then(() => {
      if (mine !== attempt || phase !== 'awaiting') return;
      responded = true;
      finish();
    }, () => fail('no-level-frame', mine));
  };

  return {
    tick() {
      if (phase !== 'ticking') return;
      let why: HoldWhy | null;
      try { why = judgeNow(); } catch { why = 'proc-unknown'; }
      if (why) { hold(why); return; }
      cleanTicks += 1;
      if (cleanTicks < DRAIN_HOLD_TICKS_REQUIRED) { report('held', 'window-open'); return; }
      startFinalPhase();
    },
    onMessage(message) {
      if (phase !== 'awaiting' || !isLevelFrame(message)) return;
      frame = message;
      try { finish(); } catch { fail('proc-unknown'); }
    },
    cancel() {
      if (timer !== null) deps.clearTimer(timer);
      timer = null;
      phase = 'cancelled';
    },
  };
}

/**
 * A run's place in the drain registry. Re-registering with the same plan reason and
 * holdAnchorAt keeps the probe (and its tick count); any other plan replaces or drops it.
 */
export function createDrainHoldSlot<P extends { cancel(): void; onMessage?(message: unknown): void }>(
  registry: Map<object, P>, makeProbe: (anchor: number) => P,
) {
  const key = {};
  let current: { anchor: number; probe: P } | null = null;
  const drop = () => {
    if (!current) return;
    registry.delete(key);
    current.probe.cancel();
    current = null;
  };
  return {
    sync(reason: string | null, anchor: number) {
      if (reason === BACKGROUND_IDLE_CAP_REASON && current?.anchor === anchor) return;
      drop();
      if (reason !== BACKGROUND_IDLE_CAP_REASON) return;
      current = { anchor, probe: makeProbe(anchor) };
      registry.set(key, current.probe);
    },
    drop,
    onMessage(message: unknown) { current?.probe.onMessage?.(message); },
  };
}

type CallbackFn = (...args: unknown[]) => unknown;
type HookMatcher = { hooks?: CallbackFn[] };

/**
 * Counts the hook and permission callbacks the CLI is waiting on (`reinitialize()` cancels
 * a waiting one, so the final phase never runs while one is out). Wraps `canUseTool` and
 * every hook callback in place; arguments and results pass through unchanged.
 */
export function trackControlCallbacks(options: { canUseTool?: unknown; hooks?: unknown }) {
  let inFlight = 0;
  const wrap = (fn: CallbackFn): CallbackFn => async (...args) => {
    inFlight += 1;
    try { return await fn(...args); } finally { inFlight -= 1; }
  };
  if (typeof options.canUseTool === 'function') options.canUseTool = wrap(options.canUseTool as CallbackFn);
  const hooks = options.hooks && typeof options.hooks === 'object' ? options.hooks as Record<string, unknown> : {};
  for (const matchers of Object.values(hooks)) {
    if (!Array.isArray(matchers)) continue;
    for (const matcher of matchers as HookMatcher[]) {
      if (Array.isArray(matcher?.hooks)) matcher.hooks = matcher.hooks.map((fn) => (typeof fn === 'function' ? wrap(fn) : fn));
    }
  }
  return { inFlight: () => inFlight };
}
