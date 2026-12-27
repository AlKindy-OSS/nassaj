/**
 * codex-app-server-events (B-2038 stage 3, ADR-222 D6): App Server v2
 * notifications of ONE bound turn → the @openai/codex-sdk ThreadEvent shapes
 * `queryCodexOwned` already consumes, so transformCodexEvent, progress, receipts,
 * usage and cleanup stay as they are.
 *
 * Calibrated on codex-cli 0.177.4 against `codex exec --experimental-json` with the
 * same scripted model (loopback fixture, 2026-12-17):
 *   - exec emits `item.started` for tools only (command, MCP, web search, collab, plan),
 *     never for an agent message, reasoning or file change;
 *   - reasoning text is the summary parts joined by a blank line;
 *   - a started command carries `aggregated_output: ""` and `exit_code: null`;
 *   - `turn.completed.usage` is the THREAD total (it grows across resumed turns),
 *     i.e. the latest `thread/tokenUsage/updated.tokenUsage.total`;
 *   - a `warning` (e.g. "Model metadata for `x` not found") is an `error` item, as exec
 *     prints it; `configWarning` and `deprecationNotice` are not shown by exec.
 * Pure: no I/O, no timers.
 */

type AnyRecord = Record<string, any>;

/** One SDK ThreadEvent (the subset the run loop reads). */
export type CodexSdkEvent = { type: string; [key: string]: unknown };

/** One App Server notification frame. */
export type CodexAppServerNotification = { method: string; params?: AnyRecord };

/** What one notification means for the run besides the events it maps to. */
export type CodexMappedNotification = {
  events: CodexSdkEvent[];
  /** The bound turn ended (its last event is in `events`). */
  ended?: boolean;
  /** A turn other than ours started on our thread (queue or another client). */
  foreignTurnId?: string;
  /** `remoteControl/status/changed` carried this status. */
  remoteControlStatus?: string;
  /** B-2038: a `userMessage` with a clientId completed in the bound turn (a steer reached the model). */
  steerWitness?: { clientId: string; content: unknown[] };
  /** B-2038 I-10: the server's follow-up turn of a held completion was bound; the run goes on. */
  continued?: boolean;
};

const NONE: CodexMappedNotification = Object.freeze({ events: [] }) as CodexMappedNotification;

/** exec emits `item.started` only for these SDK item types. */
const STARTED_TYPES: ReadonlySet<string> = new Set(['command_execution', 'mcp_tool_call', 'web_search', 'collab_tool_call']);

const COMMAND_STATUS: Readonly<Record<string, string>> = { inProgress: 'in_progress', completed: 'completed', failed: 'failed', declined: 'failed' };
const PATCH_STATUS: Readonly<Record<string, string>> = { completed: 'completed', failed: 'failed', declined: 'failed', inProgress: 'completed' };
const MCP_STATUS: Readonly<Record<string, string>> = { inProgress: 'in_progress', completed: 'completed', failed: 'failed' };
const COLLAB_STATUS: Readonly<Record<string, string>> = { inProgress: 'in_progress', completed: 'completed', failed: 'failed', interrupted: 'failed' };

const snakeCase = (value: unknown) => (typeof value === 'string' ? value.replace(/[A-Z]/gu, char => `_${char.toLowerCase()}`) : value);
const text = (value: unknown) => (typeof value === 'string' ? value : '');

function reasoningText(item: AnyRecord): string {
  const parts = Array.isArray(item.summary) && item.summary.length > 0 ? item.summary : item.content;
  if (!Array.isArray(parts)) return '';
  return parts.map(part => (typeof part === 'string' ? part : text(part?.text))).filter(Boolean).join('\n\n');
}

function fileChanges(changes: unknown): Array<{ path: string; kind: string }> {
  if (!Array.isArray(changes)) return [];
  return changes.map((change: AnyRecord) => ({ path: text(change?.path), kind: text(change?.kind?.type) || 'update' }));
}

/** One App Server ThreadItem → the SDK item, or null when the SDK has no such item (dropped). */
export function mapCodexAppServerItem(item: AnyRecord | null | undefined): AnyRecord | null {
  if (!item || typeof item !== 'object' || typeof item.id !== 'string') return null;
  switch (item.type) {
    case 'agentMessage':
      return { id: item.id, type: 'agent_message', text: text(item.text) };
    case 'reasoning':
      return { id: item.id, type: 'reasoning', text: reasoningText(item) };
    case 'commandExecution':
      return {
        id: item.id, type: 'command_execution', command: text(item.command),
        aggregated_output: text(item.aggregatedOutput),
        exit_code: Number.isInteger(item.exitCode) ? item.exitCode : null,
        status: COMMAND_STATUS[item.status] ?? 'in_progress',
      };
    case 'fileChange':
      return { id: item.id, type: 'file_change', changes: fileChanges(item.changes), status: PATCH_STATUS[item.status] ?? 'completed' };
    case 'mcpToolCall':
      return {
        id: item.id, type: 'mcp_tool_call', server: text(item.server), tool: text(item.tool), arguments: item.arguments ?? null,
        ...(item.result ? { result: item.result } : {}), ...(item.error ? { error: item.error } : {}),
        status: MCP_STATUS[item.status] ?? 'in_progress',
      };
    case 'webSearch':
      return { id: item.id, type: 'web_search', query: text(item.query) };
    case 'collabAgentToolCall':
      return { id: item.id, type: 'collab_tool_call', tool: snakeCase(item.tool), status: COLLAB_STATUS[item.status] ?? 'in_progress' };
    // The prompt and hook text are not SDK items (exec never emitted them).
    case 'userMessage':
    case 'hookPrompt':
      return null;
    default:
      return { ...item };
  }
}

/** `thread/tokenUsage/updated` total → the SDK Usage shape. */
function usageOf(total: AnyRecord | null): AnyRecord {
  const count = (value: unknown) => (Number.isFinite(value) ? value as number : 0);
  return {
    input_tokens: count(total?.inputTokens),
    cached_input_tokens: count(total?.cachedInputTokens),
    cache_write_input_tokens: count(total?.cacheWriteInputTokens),
    output_tokens: count(total?.outputTokens),
    reasoning_output_tokens: count(total?.reasoningOutputTokens),
  };
}

/** The turn error message, or a fixed text. */
const turnErrorMessage = (turn: AnyRecord | undefined, fallback: string) => text(turn?.error?.message) || fallback;

/** Options of one mapper. */
export type CodexEventMapperOptions = {
  /**
   * B-2038 I-10: true while a steer was written but not yet witnessed. The bound
   * turn's completion is then held, and a turn the server starts itself right
   * after it (the steer accepted at the turn tail) is followed as a continuation.
   */
  holdCompletion?: () => boolean;
};

/**
 * A mapper for one run: one root thread and at most one bound turn at a time.
 * `bindTurn` takes the first of the turn/start reply and `turn/started`
 * (ADR-222 D5 step 3); a held completion may hand over to ONE follow-up turn.
 */
export function createCodexAppServerEventMapper(threadId: string, options: CodexEventMapperOptions = {}) {
  let boundTurnId: string | null = null;
  let heldCompletion: CodexSdkEvent | null = null;
  let awaitingTurn = false;
  let interruptRequested = false;
  let hookStopped = false;
  let lastTotal: AnyRecord | null = null;
  let planOpen = false;
  let planSeq = 0;
  let lastPlanItems: AnyRecord[] = [];
  let warningSeq = 0;

  const ours = (params: AnyRecord) => params.threadId === threadId;
  const inTurn = (params: AnyRecord) => ours(params) && boundTurnId !== null && params.turnId === boundTurnId;

  /** Bind the turn id; a second, different id is a protocol error (throws). */
  function bindTurn(turnId: string): void {
    if (boundTurnId !== null && boundTurnId !== turnId) throw new Error('CODEX_APP_SERVER_TURN_MISMATCH');
    boundTurnId = turnId;
  }

  function onTurnStarted(params: AnyRecord): CodexMappedNotification {
    const id = params.turn?.id;
    if (!ours(params) || typeof id !== 'string') return NONE;
    if (boundTurnId === null && awaitingTurn) bindTurn(id);
    if (id !== boundTurnId && heldCompletion) {
      // The follow-up turn of a held completion: the run continues on it, one turn for the user.
      boundTurnId = id;
      heldCompletion = null;
      return { events: [], continued: true };
    }
    if (id !== boundTurnId) return { events: [], foreignTurnId: id };
    return { events: [{ type: 'turn.started' }] };
  }

  function onItem(phase: 'started' | 'completed', params: AnyRecord): CodexMappedNotification {
    if (!inTurn(params)) return NONE;
    const raw = params.item;
    if (phase === 'completed' && raw?.type === 'userMessage' && typeof raw.clientId === 'string' && raw.clientId) {
      return { events: [], steerWitness: { clientId: raw.clientId, content: Array.isArray(raw.content) ? raw.content : [] } };
    }
    const item = mapCodexAppServerItem(params.item);
    if (!item) return NONE;
    if (phase === 'started' && !STARTED_TYPES.has(item.type)) return NONE;
    return { events: [{ type: `item.${phase}`, item }] };
  }

  /** exec's todo_list: started on the first plan update, updated after, completed at turn end. */
  function onPlan(params: AnyRecord): CodexMappedNotification {
    if (!inTurn(params) || !Array.isArray(params.plan)) return NONE;
    const items = params.plan.map((step: AnyRecord) => ({ text: text(step?.step), completed: step?.status === 'completed' }));
    const type = planOpen ? 'item.updated' : 'item.started';
    planOpen = true;
    lastPlanItems = items;
    return { events: [{ type, item: { id: `plan_${planSeq}`, type: 'todo_list', items } }] };
  }

  function closePlan(): CodexSdkEvent[] {
    if (!planOpen) return [];
    planOpen = false;
    const event = { type: 'item.completed', item: { id: `plan_${planSeq}`, type: 'todo_list', items: lastPlanItems } };
    planSeq += 1;
    return [event];
  }

  function onTurnCompleted(params: AnyRecord): CodexMappedNotification {
    const turn = params.turn;
    if (!ours(params) || typeof turn?.id !== 'string') return NONE;
    if (turn.id !== boundTurnId) return { events: [], foreignTurnId: turn.id };
    const events = closePlan();
    if (hookStopped && turn.status !== 'failed') events.push({ type: 'turn.completed', hookStopped: true, usage: usageOf(lastTotal) });
    else if (turn.status === 'completed' && options.holdCompletion?.()) heldCompletion = { type: 'turn.completed', usage: usageOf(lastTotal) };
    else if (turn.status === 'completed') events.push({ type: 'turn.completed', usage: usageOf(lastTotal) });
    else if (turn.status === 'interrupted' && interruptRequested) { /* our own stop: the abort path reports it */ }
    else events.push({ type: 'turn.failed', error: { message: turnErrorMessage(turn, turn.status === 'interrupted' ? 'Turn interrupted' : 'Turn failed') } });
    return { events, ended: true };
  }

  function onError(params: AnyRecord): CodexMappedNotification {
    if (!ours(params) || params.willRetry === true) return NONE;
    if (boundTurnId !== null && params.turnId !== boundTurnId) return NONE;
    return { events: [{ type: 'error', message: text(params.error?.message) || 'Codex reported an error' }] };
  }

  function onWarning(params: AnyRecord): CodexMappedNotification {
    if (params.threadId !== undefined && !ours(params)) return NONE;
    const message = text(params.message);
    if (!message) return NONE;
    return { events: [{ type: 'item.completed', item: { id: `warning_${warningSeq++}`, type: 'error', message } }] };
  }

  /** Map one notification. Unknown methods map to nothing (ADR-222 D6 "dropped"). */
  function map(note: CodexAppServerNotification): CodexMappedNotification {
    const params = (note.params ?? {}) as AnyRecord;
    switch (note.method) {
      case 'turn/started': return onTurnStarted(params);
      case 'item/started': return onItem('started', params);
      case 'item/completed': return onItem('completed', params);
      case 'turn/plan/updated': return onPlan(params);
      case 'thread/tokenUsage/updated':
        if (ours(params) && params.tokenUsage?.total) lastTotal = params.tokenUsage.total;
        return NONE;
      case 'turn/completed': return onTurnCompleted(params);
      case 'error': return onError(params);
      case 'warning': return onWarning(params);
      case 'remoteControl/status/changed': return { events: [], remoteControlStatus: text(params.status) };
      default: return NONE;
    }
  }

  return {
    bindTurn,
    map,
    /** turn/start was written: the next `turn/started` on our thread binds. */
    expectTurn(): void { awaitingTurn = true; },
    /** We asked for the interrupt: an `interrupted` end is not a failure. */
    markInterruptRequested(): void { interruptRequested = true; },
    /** One of the member's Claude hooks ended the turn: its interrupted end is a finished turn. */
    markHookStopped(): void { hookStopped = true; },
    get turnId(): string | null { return boundTurnId; },
    /** True while the bound turn's completion waits for a possible follow-up turn. */
    get completionHeld(): boolean { return heldCompletion !== null; },
    /** No follow-up came: the held completion, emitted once. */
    releaseHeldCompletion(): CodexSdkEvent | null {
      const held = heldCompletion;
      heldCompletion = null;
      return held;
    },
  };
}

export type CodexAppServerEventMapper = ReturnType<typeof createCodexAppServerEventMapper>;
