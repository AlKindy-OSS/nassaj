/**
 * native-engine (T-1801 M7, ADR-236 §2, §4, §5): the decision of the Codex and agy PostToolUse
 * redaction hook for one payload. Same detector, host set, §2 states and indexed markers as the
 * Claude engine (redact-engine.js). It imports no Claude-hook file it would have to change: every
 * byte of those is pinned by the Claude drift check, so a node whose core predates M7 must not
 * read as Claude drift (qa round 1 M6). The §2 state handling is therefore mirrored here
 * (applyState); a parity test pins it to the Claude engine's behaviour.
 *
 * Channels measured on the wire (mock model server, fixtures/native-post/README.md):
 *  - codex-cli 0.169.0: only `{"decision":"block","reason":<text>}` replaces the output, and all of
 *    it (`updatedToolOutput` is ignored). `tool_response`: the bare output string for Bash (no
 *    exit code), `{content, structuredContent?}` for MCP (with structuredContent the model sees its
 *    JSON instead of content), a JSON string for read_mcp_resource.
 *  - agy 1.5.24 (`-p` and ACP alike): `{"overwrite_result":<text>}` replaces `result` (a string) of
 *    a successful call; an errored call cannot be replaced (S0 A-9c). An answer of 1 MiB or more is
 *    ignored by agy (raw on the wire), so answers are capped well below (qa round 1 H1).
 * A clean output is not rewritten. Unknown shapes of a covered tool, unparsable input, oversize,
 * detector errors and the deadline WITHHOLD on a provisioned node (§2 text without `exit=`).
 */
import { adapterFor, mapResponse, withheldText } from './claude-shapes.js';
import { indexedText } from './redact-engine.js';

/** First line of a Codex block reason that carries redacted output (M4: how to get the status). */
export const CODEX_REDACTED_PREFIX = '[nassaj: secret values in this output were replaced; the exit code is hidden '
  + '(re-run with `; echo exit=$?` if the status matters)]\n';
/** Largest output scanned at all (the Claude/dsh 4 MiB rule); above it the output is withheld unscanned. */
export const MAX_NATIVE_INPUT_BYTES = 4 * 1024 * 1024;
/** Largest answer written (measured: agy ignores an answer of 1 MiB, Codex truncates long ones itself). */
export const MAX_NATIVE_ANSWER_BYTES = 512 * 1024;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isString = (value) => typeof value === 'string';
const MCP_TEXT = adapterFor('mcp__any__tool');
const bytes = (text) => Buffer.byteLength(text, 'utf8');

/** A withhold decision with its §2 code. */
class Withhold extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/** §2 state table → 'redact' | 'pass' | a thrown Withhold (mirror of redact-engine.js applyState). */
export function applyState(state, deps, events) {
  if (state.action === 'pass') {
    events.push({ event: state.warning ?? 'redaction_unprovisioned' });
    return 'pass';
  }
  if (state.action !== 'redact') throw new Withhold(state.code ?? 'set_unavailable');
  if (state.enabled === false) return 'pass';
  if (state.warning) events.push({ event: state.warning });
  if (state.libDigest && deps.libDigest && state.libDigest !== deps.libDigest) events.push({ event: 'redaction_lib_drift' });
  return 'redact';
}

/** Every string of a JSON value (keys included), through `fn`; the shape is kept. */
function mapAllStrings(value, fn) {
  if (isString(value)) return fn(value);
  if (Array.isArray(value)) return value.map((item) => mapAllStrings(item, fn));
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [fn(key), mapAllStrings(inner, fn)]));
}

/**
 * An agy result: when it is a JSON object or array (agy read_resource, measured), every string in it
 * is scanned decoded, so a JSON escape (`\n`) next to a value cannot hide it (qa round 2); else the text.
 */
function jsonOrText(text, fn) {
  const first = text.trimStart()[0];
  if (first !== '[' && first !== '{') return fn(text);
  let doc;
  try { doc = JSON.parse(text); } catch { return fn(text); }
  return JSON.stringify(mapAllStrings(doc, fn));
}

/** read_mcp_resource: a JSON string; its text fields are redacted, else the whole string is. */
function mapResourceJson(text, fn) {
  let doc;
  try { doc = JSON.parse(text); } catch { return fn(text); }
  return isObject(doc) ? JSON.stringify(mapResponse(MCP_TEXT, doc, fn)) : fn(text);
}

/** MCP: with structuredContent, its JSON (what Codex shows); else the text blocks joined. */
function mcpText(response, fn) {
  if (response.structuredContent !== undefined) return JSON.stringify(mapAllStrings(response.structuredContent, fn));
  const texts = [];
  mapResponse(MCP_TEXT, response, (text) => {
    texts.push(fn(text));
    return text;
  });
  return texts.join('\n');
}

/** Codex adapters: tool → {hint tool, hint input, shape check, response → text with fn applied}. */
const CODEX = {
  Bash: { hint: 'bash', input: (i) => ({ command: i?.command }), check: isString, text: (r, fn) => fn(r) },
  read_mcp_resource: { hint: 'mcp', input: () => ({}), check: isString, text: (r, fn) => mapResourceJson(r, fn) },
  mcp: { hint: 'mcp', input: () => ({}), check: (r) => isObject(r) && Array.isArray(r.content), text: (r, fn) => mcpText(r, fn) },
};

/** agy tools whose source hint is known; any other string result is scanned as plain text. */
const AGY_HINTS = {
  run_command: (a) => ['bash', { command: a?.CommandLine }],
  read_file: (a) => ['read', { file_path: a?.Path }],
};

/** The Codex call, {skip} for an unhandled tool, or {tool, shapeUnknown} for a covered tool's unknown shape. */
function codexCall(payload) {
  if (payload?.hook_event_name !== 'PostToolUse') return { skip: null };
  const tool = String(payload.tool_name);
  const adapter = tool.startsWith('mcp__') ? CODEX.mcp : Object.hasOwn(CODEX, tool) ? CODEX[tool] : null;
  if (!adapter) return { skip: { event: 'redaction_tool_unhandled', tool } };
  const session = payload.session_id;
  if (!adapter.check(payload.tool_response)) return { tool, session, shapeUnknown: true };
  return { tool, session, hint: adapter.hint, input: adapter.input(payload.tool_input), size: bytes(JSON.stringify(payload.tool_response)),
    text: (fn) => adapter.text(payload.tool_response, fn) };
}

/** The agy call (same forms as codexCall). */
function agyCall(payload) {
  if (payload?.hookEventName !== 'PostToolUse') return { skip: null };
  const tool = String(payload.toolCall?.name);
  if (isString(payload.error) && payload.error !== '') return { skip: { event: 'redaction_error_unreplaceable', tool } };
  const session = payload.rootConversationId ?? payload.conversationId;
  if (!isString(payload.result)) return { tool, session, shapeUnknown: true };
  const [hint, input] = Object.hasOwn(AGY_HINTS, tool) ? AGY_HINTS[tool](payload.toolCall?.args) : [tool, {}];
  return { tool, session, hint, input, size: bytes(payload.result), text: (fn) => jsonOrText(payload.result, fn) };
}

/** The call in harness-neutral form (see codexCall). */
export function nativeCall(harness, payload) {
  if (harness === 'codex') return codexCall(payload);
  if (harness === 'agy') return agyCall(payload);
  return { skip: null };
}

/** The hook answer that makes the harness show `text` instead of the tool output. */
export function nativeReplacement(harness, text) {
  return harness === 'codex' ? { decision: 'block', reason: text } : { overwrite_result: text };
}

/** Redacts the call's text; returns the new text (or null when clean) and the rule counts. */
function redactCall(call, matcher, deps) {
  const { redactForModel, sourceHintForOutput, modelMarker } = deps.detector;
  const started = deps.clock();
  const registry = new Map();
  const rules = {};
  const text = call.text((value) => {
    if (deps.clock() - started > deps.deadlineMs) throw new Withhold('deadline');
    const source = sourceHintForOutput(call.hint, call.input, value);
    const { hits } = redactForModel(value, { source, knownFingerprints: matcher });
    for (const hit of hits) rules[hit.rule] = (rules[hit.rule] ?? 0) + 1;
    return hits.length > 0 ? indexedText(value, hits, registry, modelMarker) : value;
  });
  if (deps.clock() - started > deps.deadlineMs) throw new Withhold('deadline');
  const count = Object.values(rules).reduce((a, b) => a + b, 0);
  return { text: count > 0 ? text : null, rules, count };
}

/** The redacted answer text for a covered, well-shaped call, or null when it is clean. Throws Withhold. */
function answerText(harness, call, state, deps, events) {
  if (call.shapeUnknown) throw new Withhold('shape_unknown');
  if (call.size > MAX_NATIVE_INPUT_BYTES) throw new Withhold('oversize');
  const { text, rules, count } = redactCall(call, state.matcher, deps);
  if (!text) return null;
  const answer = harness === 'codex' ? `${CODEX_REDACTED_PREFIX}${text}` : text;
  if (bytes(answer) > MAX_NATIVE_ANSWER_BYTES) throw new Withhold('oversize');
  events.push({ event: 'model_secret_redacted', tool: call.tool, rules, count });
  return answer;
}

/** The withheld answer and its event. */
function withheld(harness, tool, code, events) {
  events.push({ event: 'redaction_withheld', tool, code });
  return nativeReplacement(harness, withheldText(code, null));
}

/**
 * The hook decision for one Codex or agy PostToolUse payload; `payload` null means stdin was not JSON.
 * @param {'codex'|'agy'} harness
 * @param {object|null} payload the parsed hook input
 * @param {{hostSet: () => object, libDigest: string|null, detector: object, clock: () => number, deadlineMs: number}} deps
 * @returns {{output: object|null, events: object[], session: string|null}}
 */
export function processNativePostToolUse(harness, payload, deps) {
  const events = [];
  const call = payload === null ? { tool: null, session: null, unparsable: true } : nativeCall(harness, payload);
  if (call.skip !== undefined) {
    if (call.skip) events.push(call.skip);
    return { output: null, events, session: null };
  }
  const session = isString(call.session) ? call.session : null;
  try {
    const state = deps.hostSet();
    if (applyState(state, deps, events) === 'pass') return { output: null, events, session };
    if (call.unparsable) throw new Withhold('unparsable');
    const answer = answerText(harness, call, state, deps, events);
    return { output: answer === null ? null : nativeReplacement(harness, answer), events, session };
  } catch (error) {
    return { output: withheld(harness, call.tool, error instanceof Withhold ? error.code : 'detector_error', events), events, session };
  }
}
