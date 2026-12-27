/**
 * parity-broker — the Nassaj side of the fd-3 policy channel of a harness that mirrors
 * Claude (dsh: T-2089/T-2091, ADR-225; OpenCode: ADR-226 §1, §2). Newline-delimited JSON;
 * requests carry `id`, replies echo it. The harness plugin decides nothing on its own.
 *
 *  - hello: exactly one, checked by the harness `helloPolicy` (dsh: capability probes and
 *    the tool map, dsh-parity-broker.js; OpenCode: the per-turn nonce, the plugin content
 *    digest and the protocol literal). A refused or second hello records `state.refusal`
 *    and kills the harness. A call before an accepted hello is denied.
 *  - pre: decisions are keyed by sessionID + callID. A key whose previous call has not
 *    settled is a concurrent duplicate: denied and logged (`parity_call_replayed`). Stage 0
 *    (ADR-226 item 7) measured a local model server reusing one callID inside ONE session
 *    for two legitimate calls, so with `callIdReuse: 'afterSettle'` (the default) a key may
 *    be decided again once its previous call settled (a deny settles at once, an allow at
 *    its post); dsh keeps `'never'`. The engine decides (hooks + rules + mode); ask goes to
 *    the member (`askMember`) and only `approve` allows. Every decision is logged with the
 *    argument hash (`requireHash`: the plugin must send it; else checked when present).
 *    A PreToolUse hook's `continue: false` ends the turn as in Claude: after the call it let run, at
 *    once when a hook also denied it, not at all when a rule or the member did. Inside a sub-agent it
 *    ends that agent only (its later calls are denied). A harness that cannot end its turn
 *    (no `onTurnStop`) gets a denial instead.
 *  - post: PostToolUse hooks run for every Claude call of the decision; a result with no
 *    recorded allow for the same key and hash kills the harness, unless it failed without
 *    its body running. T-1801 M3 (ADR-236 §4, §5): the reply carries the FINAL text the model
 *    gets, redacted in-server: `replacedOutput` (output + block reason + additionalContext,
 *    one string) and, for an MCP result (`content: string[]`, B-1852), `replacedContent`.
 *    No recorded decision, a redactor error or oversize → WITHHELD text, never the output.
 *    A failing third-party PostToolUse hook stays non-blocking.
 *  - scrub (OpenCode `experimental.chat.messages.transform`): `{ items: [{ tool, args, text }] }`
 *    → `{ texts }`, each history item redacted on its own (errored tool parts included).
 *  - question (OpenCode, ADR-275 S12): the running `question` tool asks for the member's answer.
 *    Only for a recorded allowed AskUserQuestion call, once, with the input the engine decided;
 *    a subagent cannot ask, as in Claude. → `{ answers, text }`, or `{ message }` (no answer).
 *  - agent-stop (dsh, ADR-275 S13): a sub-agent is about to end → `{ next }`: what sends it back to
 *    work (`onAgentStop`), or null.
 *  - checkResult / toolResult: the same rule for the harness's own result stream (dsh ACP
 *    view; OpenCode stdout tool parts — main session only: subagent parts never reach
 *    stdout, stage 0 item 9). `strictFailures`: a failed result needs a recorded decision
 *    too (OpenCode: the hook fires for every call, so no record means a bypass).
 */
import crypto from 'node:crypto';

import { commandErrorText } from './member-hook-events.js';
import { MAX_SCAN_CHARS, WITHHELD_CODES, withheldText } from './tool-output-redaction.js';

export const BROKER_CODES = Object.freeze({
  helloRefused: 'parity_hello_refused',
  replayedCall: 'parity_call_replayed',
  undecidedResult: 'parity_undecided_result',
  beforeHello: 'parity_call_before_hello',
  frameOversize: 'parity_frame_oversize',
  postHookFault: 'parity_post_hook_fault',
});

/** Largest inbound frame (chars); a post carries up to 4 MiB of text, JSON-escaped. Larger kills. */
export const MAX_FRAME_CHARS = 32 * 1024 * 1024;

/** What a subagent's question gets: only the main agent asks the member, as in Claude. */
const SUBAGENT_QUESTION = 'Nassaj: a subagent cannot ask the user; report the question to the main agent.';

/** What a call gets after one of the member's hooks ended the turn. */
const STOPPED = 'Nassaj: one of Claude\'s hooks ended this turn; the call was denied.';

/** Canonical JSON (sorted keys, no spaces), or null when not pure JSON (mirrors the plugins). */
export function canonicalJson(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : null;
  if (Array.isArray(value)) {
    const items = value.map(canonicalJson);
    return items.includes(null) ? null : `[${items.join(',')}]`;
  }
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return null;
  const parts = [];
  for (const key of Object.keys(value).sort()) {
    const item = canonicalJson(value[key]);
    if (item === null) return null;
    parts.push(`${JSON.stringify(key)}:${item}`);
  }
  return `{${parts.join(',')}}`;
}

/** sha256 of the canonical JSON, or null when the value is not pure JSON. */
export const argumentHash = (value) => {
  const text = canonicalJson(value);
  return text === null ? null : crypto.createHash('sha256').update(text).digest('hex');
};

/** The decision key of one call: sessionID + callID (dsh has no sessionID). */
export const callKey = (sessionID, callId) => `${typeof sessionID === 'string' ? sessionID : ''}\u0000${callId}`;

/**
 * A hello policy from its options: an object with `check(frame)`, or the OpenCode triple
 * `{ nonce, pluginDigest, protocol }` (every field must equal the per-turn value).
 * @returns {{ check: (frame: any) => { ok: true, reply?: object, state?: object, acknowledgeRelay?: (attached: boolean) => void } | { ok: false, code: string, detail?: object } }}
 */
export function normalizeHelloPolicy(policy) {
  if (policy && typeof policy.check === 'function') return policy;
  const expected = policy ?? {};
  return {
    check(frame) {
      for (const field of ['nonce', 'pluginDigest', 'protocol']) {
        if (typeof expected[field] !== 'string' || frame?.[field] !== expected[field]) {
          return { ok: false, code: BROKER_CODES.helloRefused, detail: { reason: `hello ${field} mismatch` } };
        }
      }
      return { ok: true };
    },
  };
}

/**
 * @param {{ engine: { decideTool: Function, hooks?: { postToolUse: Function } }, kill: () => void,
 *   onIncident: (incident: object) => void, askMember?: (card: object) => Promise<string>,
 *   askQuestion?: (question: { callId: string, sessionID?: string, input: any }) => Promise<{ answers?: string[][], text?: string, message?: string }>,
 *   helloPolicy: object, log?: (entry: object) => void, callIdReuse?: 'afterSettle'|'never',
 *   requireHash?: boolean, strictFailures?: boolean, fatalIncidents?: Iterable<string>,
 *   redactOutput?: (texts: string[], call: { tool: string, args: any }) => Promise<{ texts: string[] | null, withheld: string | null,
 *     generation?: number | null }>, onTurnStop?: ((reason: string, callId: string) => void) | null, mainHasAgentId?: boolean,
 *   onAgentStop?: ((end: { agent: { id: string }, task?: string, text: string }) => Promise<string|null>) | null,
 *   onTaskResult?: ((call: { callId: string, input: any, text: string }, stopped: (agentId: string) => boolean) => Promise<void>) | null }} deps
 *   `onTaskResult`: a sub-agent call (Claude's Task) returned `text`; awaited before its PostToolUse hooks.
 *   `redactOutput`: the in-server redactor (tool-output-redaction.js); absent = texts pass unchanged.
 *   `onTurnStop`: a tool hook answered `continue: false`; called before that call's post reply.
 *   `mainHasAgentId`: the harness names its main agent too, so `onTurnStop` itself tells whose call it was.
 */
export function createParityBroker({ engine, kill, onIncident, askMember = async () => 'reject', askQuestion = null, helloPolicy, log = () => {},
  callIdReuse = 'afterSettle', requireHash = false, strictFailures = false, fatalIncidents = [], redactOutput = null, onTurnStop = null, mainHasAgentId = false,
  onAgentStop = null, onTaskResult = null }) {
  const policy = normalizeHelloPolicy(helloPolicy);
  const fatal = new Set(fatalIncidents);
  const state = { hello: false, refusal: null, calls: new Map(), bodyRan: new Set(), killed: false };
  let onHello;
  /** Settles true on an accepted handshake, false on a refusal or kill. */
  const handshake = new Promise((resolve) => { onHello = () => resolve(true); state.failHandshake = () => resolve(false); });
  const incident = (code, extra = {}) => onIncident({ code, ...extra });
  const killFor = (code, extra) => {
    incident(code, extra);
    state.killed = true;
    state.killCode ??= code;
    state.failHandshake();
    kill();
  };

  let acknowledgeRelay;
  function hello(frame) {
    if (state.hello || acknowledgeRelay || state.refusal) {
      state.refusal = BROKER_CODES.helloRefused;
      killFor(BROKER_CODES.helloRefused, { reason: 'second hello' });
      return { ok: false, code: BROKER_CODES.helloRefused };
    }
    const result = policy.check(frame);
    if (!result.ok) {
      state.refusal = result.code;
      killFor(result.code, result.detail ?? {});
      return { ok: false, code: result.code };
    }
    Object.assign(state, result.state ?? {});
    acknowledgeRelay = result.acknowledgeRelay;
    if (!acknowledgeRelay) {
      state.hello = true;
      onHello();
    }
    return { ok: true, ...(result.reply ?? {}) };
  }

  /** Sub-agents a hook ended, and whether one ended the turn. */
  const stopped = { turn: false, agents: new Set() };
  /** Ends the turn, or only the sub-agent the call belongs to. */
  function stopFor(reason, callId, agentId) {
    if (agentId) stopped.agents.add(agentId);
    if (!onTurnStop || stopped.turn || (agentId && !mainHasAgentId)) return;
    stopped.turn = !agentId;
    onTurnStop(reason, callId);
  }
  /** The turn ends with a call whose PreToolUse hook said so, once it is over. */
  function stopAfter(record, callId) {
    const reason = record?.stopTurn;
    if (typeof reason !== 'string') return;
    record.stopTurn = null;
    stopFor(reason, callId, record.agentId);
  }

  /** The records of one key (in arrival order). */
  const recordsOf = (key) => {
    if (!state.calls.has(key)) state.calls.set(key, []);
    return state.calls.get(key);
  };

  /** Whether `key` may be decided now; logs the incident when not. */
  function admits(key, callId, sessionID) {
    const records = recordsOf(key);
    const blocked = callIdReuse === 'never' ? records.length > 0 : records.some((record) => !record.settled);
    if (blocked) incident(BROKER_CODES.replayedCall, { callId, sessionID: sessionID ?? null });
    return !blocked;
  }

  /** Where nothing can end the turn, a hook that wants it ended denies the call. */
  const endable = (verdict) => (onTurnStop || typeof verdict.stopTurn !== 'string' ? verdict
    : { ...verdict, decision: 'deny', reason: verdict.hookDenied ? verdict.reason : verdict.stopTurn });

  async function pre(frame) {
    const callId = frame.callID ?? frame.callId;
    const { sessionID, tool, args, hash, agent } = frame;
    if (!state.hello) return { decision: 'deny', reason: BROKER_CODES.beforeHello };
    if (typeof callId !== 'string' || callId === '') {
      incident(BROKER_CODES.replayedCall, { callId: callId ?? null });
      return { decision: 'deny', reason: 'Nassaj: missing call id.' };
    }
    if (agent?.id ? stopped.agents.has(agent.id) : stopped.turn) return { decision: 'deny', reason: STOPPED };
    const key = callKey(sessionID, callId);
    if (!admits(key, callId, sessionID)) return { decision: 'deny', reason: 'Nassaj: duplicate call id.' };
    const own = argumentHash(args);
    const record = { hash: own, decision: 'deny', settled: true };
    recordsOf(key).push(record);
    if (own === null || ((hash !== undefined || requireHash) && own !== hash)) {
      return { decision: 'deny', reason: 'Nassaj: argument hash mismatch.' };
    }
    record.settled = false;
    const verdict = endable(await engine.decideTool({ callId, sessionID, tool, args, agent: agent?.id ? agent : undefined }));
    let decision = verdict.decision === 'allow' ? 'allow' : 'deny';
    let reason = verdict.reason;
    const asksMember = askQuestion && verdict.claude?.tool_name === 'AskUserQuestion';
    if (verdict.decision === 'ask' && asksMember) {
      // The question card is itself the ask; a subagent has no card.
      decision = agent?.id ? 'deny' : 'allow';
      if (agent?.id) reason = SUBAGENT_QUESTION;
    } else if (verdict.decision === 'ask') {
      const answer = await askMember({ callId, sessionID, tool, args, claude: verdict.claude, claudeCalls: verdict.claudeCalls,
        reason: verdict.reason, agent });
      decision = answer === 'approve' ? 'allow' : 'deny';
    }
    const stopTurn = decision === 'allow' ? verdict.stopTurn : null;
    if (decision !== 'allow' && verdict.hookDenied && typeof verdict.stopTurn === 'string') stopFor(verdict.stopTurn, callId, agent?.id);
    Object.assign(record, { stopTurn, agentId: agent?.id, decision, args, claude: verdict.claude, claudeCalls: verdict.claudeCalls, subagent: Boolean(agent?.id), settled: decision !== 'allow' });
    log({ callId, sessionID: sessionID ?? null, tool, hash: own, decision, engine: verdict.decision, agent: agent?.id ?? null });
    return { decision, reason: decision === 'allow' ? undefined : (reason || 'Nassaj: not approved.') };
  }

  /**
   * Kills the harness when a result has no recorded allow for the same key and hash
   * (`hash` undefined: not compared). A failure whose body never ran needs no allow.
   * @returns {boolean} whether a recorded allow covers the result
   */
  function checkResult(key, hash, { isError, bodyRan }) {
    const records = state.calls.get(key) ?? [];
    const decided = records.some((record) => record.decision === 'allow' && (hash === undefined || record.hash === hash));
    const excused = isError && !bodyRan && (!strictFailures || records.length > 0);
    if (!decided && !excused) killFor(BROKER_CODES.undecidedResult, { key: key.replace('\u0000', ' ') });
    return decided;
  }

  /** PostToolUseFailure hooks started from the result stream that still run. */
  const failing = new Set();
  /** Settles once they are over; the turn waits for them before its Stop hooks and its end. */
  const failureHooksOver = async () => { while (failing.size > 0) await Promise.all(failing); };

  /**
   * The harness result stream: `{ sessionID, callID|callId, input, status, error }` (completed|error|failed).
   * `error` (OpenCode) is why the body threw: PostToolUseFailure hooks run here, and the model no longer hears them.
   * A result also settles its call: OpenCode fires no `tool.execute.after` when the body throws.
   */
  function toolResult({ sessionID, callID, callId, input, status, error }) {
    if (!['completed', 'error', 'failed'].includes(status)) return true;
    const key = callKey(sessionID, callID ?? callId);
    const hash = input === undefined ? undefined : argumentHash(input);
    const decided = checkResult(key, hash, { isError: status !== 'completed', bodyRan: state.bodyRan.has(key) });
    const record = (state.calls.get(key) ?? []).find((entry) => !entry.settled && (hash === undefined || entry.hash === hash));
    if (!record) return decided;
    record.settled = true;
    // A question the member did not answer is a refusal in Claude, not a failure.
    if (typeof error === 'string' && !stopped.turn && record.claude?.tool_name !== 'AskUserQuestion') {
      const running = postHooks(record, { callID: callID ?? callId, isError: true }, error).finally(() => failing.delete(running));
      failing.add(running);
    }
    stopAfter(record, callID ?? callId); // the harness has already gone on, so no hook holds this back
    return decided;
  }

  /** PostToolUse (or PostToolUseFailure) hooks for every Claude call of the decision; a hook failure never blocks. */
  async function postHooks(record, frame, text) {
    const calls = record.claudeCalls ?? (record.claude ? [record.claude] : []);
    try {
      // A call that failed runs Claude's PostToolUseFailure hooks instead (measured on 2.1.355).
      // OpenCode returns a command that exited non-zero as an ordinary result with its exit code.
      const failed = frame.isError || (Number.isInteger(frame.exit) && frame.exit !== 0);
      const run = failed ? engine.hooks.postToolUseFailure : engine.hooks.postToolUse;
      const outcome = failed ? { error: commandErrorText(text, frame.exit), is_interrupt: false } : { tool_response: { output: text } };
      const results = await Promise.all(calls.map((claude) => run({ tool_name: claude.tool_name,
        tool_input: claude.tool_input, tool_use_id: frame.callID ?? frame.callId, agent: frame.agent?.id ? frame.agent : undefined, ...outcome })));
      for (const result of results) {
        if (result?.ignoredUpdatedToolOutput) log({ event: 'parity_post_updated_output_ignored', callId: frame.callID ?? frame.callId });
      }
      const blocking = results.find((result) => result?.block);
      const stopping = results.find((result) => typeof result?.stopTurn === 'string');
      if (stopping) stopFor(stopping.stopTurn, frame.callID ?? frame.callId, frame.agent?.id);
      return { block: Boolean(blocking), reason: blocking?.reason, additionalContext: results.flatMap((result) => result?.additionalContext ?? []) };
    } catch {
      // The runner never rejects for a hook's own failure; a rejection is a Nassaj fault (qa 13):
      // reported as an incident, and still non-blocking (R4 keeps fail-closed to the listed spots).
      incident(BROKER_CODES.postHookFault, { callId: frame.callID ?? frame.callId ?? null });
      return { block: false, additionalContext: [] };
    }
  }

  /** Redacts `texts` for the call `{ tool, args }`; any failure is a withheld code. */
  async function redact(texts, call) {
    if (!redactOutput) return { texts, withheld: null, generation: null };
    try {
      const out = await redactOutput(texts, call);
      const generation = Number.isInteger(out?.generation) ? out.generation : null;
      if (out?.withheld) return { texts: null, withheld: out.withheld, generation };
      if (!Array.isArray(out?.texts) || out.texts.length !== texts.length) return { texts: null, withheld: WITHHELD_CODES.engine, generation };
      return { texts: out.texts, withheld: null, generation };
    } catch {
      return { texts: null, withheld: WITHHELD_CODES.engine, generation: null };
    }
  }

  /** The body texts of a post frame: MCP `content` (B-1852) or the built-in `output`. */
  const bodyOf = (frame) => (Array.isArray(frame.content)
    ? frame.content.map((item) => (typeof item === 'string' ? item : ''))
    : [typeof frame.output === 'string' ? frame.output : '']);

  /** What PostToolUse hooks get as the output: dsh sends it apart from its context texts. */
  const hookText = (frame) => (typeof frame.output === 'string' && Array.isArray(frame.content) ? frame.output : bodyOf(frame).join('\n'));

  /** The reply that withholds the whole result. */
  function withheldReply(frame, code, block = false) {
    const text = withheldText(code, frame.exit);
    return { block, reason: block ? text : undefined, additionalContext: [], withheld: code, replacedOutput: text,
      ...(Array.isArray(frame.content) ? { replacedContent: [text] } : {}) };
  }

  /** Redacts body + hook notes together and composes the final text the model gets. */
  async function finalReply(frame, call, hooks) {
    const body = bodyOf(frame);
    const reason = hooks.block && typeof hooks.reason === 'string' && hooks.reason ? [hooks.reason] : [];
    const context = hooks.additionalContext.filter((item) => typeof item === 'string' && item);
    const out = await redact([...body, ...reason, ...context], call);
    if (out.withheld) return { ...withheldReply(frame, out.withheld, hooks.block), generation: out.generation };
    const texts = out.texts;
    const reply = { block: hooks.block, reason: reason.length ? texts[body.length] : undefined,
      additionalContext: texts.slice(body.length + reason.length), generation: out.generation };
    // B-1852: an MCP result keeps its items; the notes become extra text items.
    if (Array.isArray(frame.content)) return { ...reply, replacedContent: texts };
    return { ...reply, replacedOutput: texts.join('\n') };
  }

  async function post(frame) {
    const key = callKey(frame.sessionID, frame.callID ?? frame.callId);
    if (frame.bodyRan) state.bodyRan.add(key);
    const hash = frame.hash ?? (requireHash ? null : undefined);
    const decided = checkResult(key, hash, { isError: frame.isError, bodyRan: frame.bodyRan });
    const record = (state.calls.get(key) ?? []).findLast((entry) => entry.decision === 'allow' && (hash === undefined || entry.hash === hash));
    if (record) record.settled = true;
    // A refusal (failed before its body ran: a Nassaj deny, a schema error) is the harness's own
    // text: redacted like any result, with no hooks. Anything else without a decision: ADR-236 §4
    // (parity-broker:210) withholds it, never passes it.
    if (!record) {
      const refusal = frame.isError && !frame.bodyRan && !state.killed;
      return refusal ? finalReply(frame, { tool: frame.tool, args: undefined }, { block: false, additionalContext: [] })
        : withheldReply(frame, WITHHELD_CODES.noDecision);
    }
    if (!decided) return withheldReply(frame, WITHHELD_CODES.noDecision);
    const call = { tool: frame.tool, args: record.args };
    if (onTaskResult && !frame.isError && !stopped.turn && record.claude?.tool_name === 'Task') {
      await onTaskResult({ callId: frame.callID ?? frame.callId, input: record.claude.tool_input, text: hookText(frame) }, (id) => stopped.agents.has(id));
    }
    const hooks = engine.hooks?.postToolUse
      ? await postHooks(record, frame, hookText(frame)) : { block: false, additionalContext: [] };
    stopAfter(record, frame.callID ?? frame.callId);
    return finalReply(frame, call, hooks);
  }

  /**
   * messages.transform: every history item redacted on its own, in order. The frame's total is
   * capped (qa C2): items past MAX_SCAN_CHARS in sum are withheld unscanned. Before the hello,
   * all withheld.
   */
  async function scrub(frame) {
    const items = Array.isArray(frame.items) ? frame.items : [];
    if (!state.hello) return { texts: items.map(() => withheldText(BROKER_CODES.beforeHello)) };
    const texts = [];
    let total = 0;
    let generation = null;
    for (const item of items) {
      const text = typeof item?.text === 'string' ? item.text : '';
      total += text.length;
      if (total > MAX_SCAN_CHARS) { texts.push(withheldText(WITHHELD_CODES.oversize)); continue; }
      const out = await redact([text], { tool: item?.tool, args: item?.args });
      generation = out.generation ?? generation;
      texts.push(out.withheld ? withheldText(out.withheld) : out.texts[0]);
    }
    return { texts, generation };
  }

  /** The member's answer to a running question call. */
  async function question({ sessionID, callID }) {
    const record = (state.calls.get(callKey(sessionID, callID)) ?? [])
      .find((entry) => !entry.settled && !entry.asked && entry.claude?.tool_name === 'AskUserQuestion');
    if (!askQuestion || !record) return { message: 'Nassaj: this question was not allowed.' };
    if (record.subagent) return { message: SUBAGENT_QUESTION };
    record.asked = true;
    return askQuestion({ callId: callID, sessionID, input: record.claude.tool_input });
  }

  /** A sub-agent is about to end; one a hook ended, or of a turn a hook ended, is let go. */
  async function agentStop({ agent, task, text }) {
    const over = !onAgentStop || !state.hello || !agent?.id || stopped.turn || stopped.agents.has(agent.id);
    return { next: over ? null : await onAgentStop({ agent, task, text: typeof text === 'string' ? text : '' }) };
  }

  /** One inbound frame → its reply (null for notifications). */
  async function receive(frame) {
    if (!frame || typeof frame !== 'object') return null;
    const reply = (body) => ({ id: frame.id, ...body });
    switch (frame.type) {
      case 'hello': return reply(hello(frame));
      case 'relay': {
        if (!acknowledgeRelay || state.refusal || typeof frame.attached !== 'boolean') return reply({ ok: false });
        acknowledgeRelay(frame.attached);
        acknowledgeRelay = null;
        state.hello = true;
        onHello();
        return reply({ ok: true });
      }
      case 'pre': return reply(await pre(frame));
      case 'post': return reply(await post(frame));
      case 'scrub': return reply(await scrub(frame));
      case 'agent-stop': return reply(await agentStop(frame));
      case 'question': return reply(await question(frame));
      case 'incident': {
        const code = typeof frame.code === 'string' ? frame.code : 'parity_unknown_incident';
        if (fatal.has(code)) killFor(code, { callId: frame.callID ?? frame.callId ?? null, tool: frame.tool ?? null });
        else incident(code, { callId: frame.callID ?? frame.callId ?? null });
        return null;
      }
      default: return null;
    }
  }

  /**
   * Newline-delimited JSON over the harness child's fd 3. A frame longer than MAX_FRAME_CHARS
   * kills the harness (qa C2); the newline search resumes where it stopped (no rescan).
   */
  function attach(stream, { maxFrameChars = MAX_FRAME_CHARS } = {}) {
    let buffer = '';
    let scanned = 0;
    stream.on('data', (chunk) => {
      if (state.killed) return;
      buffer += chunk;
      for (let at = buffer.indexOf('\n', scanned); at >= 0; at = buffer.indexOf('\n')) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        scanned = 0;
        if (line.length > maxFrameChars) { killFor(BROKER_CODES.frameOversize, { chars: line.length }); return; }
        let frame = null;
        try { frame = JSON.parse(line); } catch { frame = null; }
        receive(frame).then((out) => { if (out && !state.killed) stream.write(`${JSON.stringify(out)}\n`); }, () => kill());
      }
      scanned = buffer.length;
      if (buffer.length > maxFrameChars) { buffer = ''; killFor(BROKER_CODES.frameOversize, { chars: scanned }); }
    });
    stream.on('error', () => {});
  }

  /** Whether every decided call of the main session has its result. */
  const settled = () => [...state.calls.values()].every((records) => records.every((record) => record.settled || record.subagent));

  return { receive, attach, checkResult, toolResult, settled, failureHooksOver,
    /** A stop decided elsewhere: the turn's (or that sub-agent's) later calls are denied. */
    markStopped: (agentId) => { if (agentId) stopped.agents.add(agentId); else stopped.turn = true; }, state, handshake };
}
