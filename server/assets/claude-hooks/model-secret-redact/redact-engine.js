/**
 * redact-engine (T-1801 M4, ADR-236 §2, §4, §5): the decision of the Claude Code PostToolUse
 * redaction hook for one payload. Pure over its injected dependencies (host set, detector,
 * persisted-output reader, clock); hook.js wires the real ones.
 *
 * Order: unhandled tool or shape → pass with an event; §2 state table (unprovisioned → inert
 * with a warning; error → WITHHELD; switch off → pass; stale → warning, continue); library drift
 * → warning, continue; capped input (S0 C-1j) → read Claude's own persisted file, else WITHHELD;
 * redact each content string with the model profile and the host fingerprints. A clean output
 * passes untouched (no rewrite). Any detector error or the internal deadline → WITHHELD in the
 * tool's exact shape. Never partial output.
 *
 * Marker index (ADR-236 §1, decided in M4): `«redacted:<rule>#<n>»`, where `n` numbers the
 * distinct raw values of one tool output from 1 in order of first appearance, across all of
 * its strings. The same value repeats the same `n`; different values get different `n`. The
 * index lives only in this process: it says nothing about the value and is not stable across
 * calls.
 */
import {
  SHAPE, adapterFor, mapResponse, persistedOutputOf, replacementOutput, withheldResponse, withheldText, withoutPersisted,
} from './claude-shapes.js';

/** The K5 allow token: the settings wrapper accepts exit 0 only when stdout starts with it. */
export const ALLOW_TOKEN = 'nassaj-model-redact:ok:v1';
/** Internal deadline, under the wrapper's hard kill (4 s) and Claude's hook timeout (10 s). */
export const INTERNAL_DEADLINE_MS = 3000;
/** Largest persisted full output the hook reads back and scans (ADR-236 §4, the dsh 4 MiB rule). */
export const MAX_FULL_OUTPUT_BYTES = 4 * 1024 * 1024;

/** Claude tool name → the source-hint tool name (tool-output-source-hint.js). */
const HINT_TOOL = Object.freeze({ Bash: 'bash', Read: 'read', Grep: 'grep', Glob: 'glob', WebFetch: 'webfetch', Agent: 'task', Task: 'task' });

class Withhold extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const pass = (events) => ({ output: null, events });

/** The withheld replacement for `payload` in its tool's shape. */
function withholdOutput(adapter, payload, code, events) {
  events.push({ event: 'redaction_withheld', tool: payload.tool_name, code });
  const text = withheldText(code, adapter.exitCode);
  return { output: replacementOutput(withheldResponse(adapter, payload.tool_response, text)), events };
}

/** §2 state table → 'redact' | 'pass' | a thrown Withhold. Pushes warnings. */
function applyState(state, deps, events) {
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

/** Warns when the running Claude is not a version the shape adapters were verified on (qa round 1). */
function checkClaudeVersion(state, payload, deps, events) {
  if (!Array.isArray(state.claudeVersions) || typeof deps.claudeVersion !== 'function') return;
  const version = deps.claudeVersion(payload);
  if (version && !state.claudeVersions.includes(version)) events.push({ event: 'redaction_claude_unverified', version });
}

/** The response to scan: the hook's own copy, or the full persisted output when Claude capped it. */
function fullResponse(adapter, payload, deps) {
  const persisted = persistedOutputOf(payload.tool_response);
  if (!persisted) return payload.tool_response;
  if (persisted.size !== null && persisted.size > MAX_FULL_OUTPUT_BYTES) throw new Withhold('oversize');
  let full;
  try {
    full = deps.readPersisted(persisted, payload, MAX_FULL_OUTPUT_BYTES);
  } catch (error) {
    throw new Withhold(error?.code === 'oversize' ? 'oversize' : 'truncated');
  }
  if (adapter.name !== 'Bash' || typeof full !== 'string') throw new Withhold('truncated');
  return { ...withoutPersisted(payload.tool_response), stdout: full };
}

/** Rebuilds `text` from detector hits with indexed markers; `registry` maps raw value → n. */
export function indexedText(text, hits, registry, marker) {
  let out = '';
  let cursor = 0;
  for (const hit of hits) {
    const raw = text.slice(hit.start, hit.end);
    if (!registry.has(raw)) registry.set(raw, registry.size + 1);
    out += `${text.slice(cursor, hit.start)}${marker(hit.rule).slice(0, -1)}#${registry.get(raw)}»`;
    cursor = hit.end;
  }
  return out + text.slice(cursor);
}

/** Redacts every content string of `response`; returns the new response and the rule counts. */
function redactResponse(adapter, payload, response, matcher, deps) {
  const { redactForModel, sourceHintForOutput, modelMarker } = deps.detector;
  const started = deps.clock();
  const registry = new Map();
  const rules = {};
  const hintTool = HINT_TOOL[payload.tool_name] ?? payload.tool_name;
  const updated = mapResponse(adapter, response, (text) => {
    if (deps.clock() - started > deps.deadlineMs) throw new Withhold('deadline');
    const source = sourceHintForOutput(hintTool, payload.tool_input, text);
    const { hits } = redactForModel(text, { source, knownFingerprints: matcher });
    for (const hit of hits) rules[hit.rule] = (rules[hit.rule] ?? 0) + 1;
    return hits.length > 0 ? indexedText(text, hits, registry, modelMarker) : text;
  });
  if (deps.clock() - started > deps.deadlineMs) throw new Withhold('deadline');
  return { updated, rules, count: Object.values(rules).reduce((a, b) => a + b, 0) };
}

/** The tool and shape gate: the adapter, or null with an event pushed. */
function gate(payload, events) {
  const adapter = adapterFor(payload.tool_name);
  if (!adapter) {
    events.push({ event: 'redaction_tool_unhandled', tool: String(payload.tool_name) });
    return null;
  }
  const shape = adapter.check(payload.tool_response);
  if (shape === SHAPE.OK) return adapter;
  const type = responseType(payload.tool_response);
  events.push({ event: shape === SHAPE.UNHANDLED ? 'redaction_shape_unhandled' : 'redaction_shape_unknown', tool: payload.tool_name,
    ...(type ? { type } : {}) });
  return null;
}

/** Claude's `type` word of a response (`image`, `pdf`, …) for gap triage (T-2158), or null when not a short enum word. */
function responseType(response) {
  const type = response !== null && typeof response === 'object' ? response.type : undefined;
  return typeof type === 'string' && /^[a-z][a-z_-]{0,31}$/.test(type) ? type : null;
}

/**
 * The hook decision for one PostToolUse payload.
 * @param {object} payload the parsed hook input
 * @param {{hostSet: () => object, libDigest: string|null, detector: object, clock: () => number,
 *   deadlineMs: number, readPersisted: Function}} deps
 * @returns {{output: object|null, events: object[]}} `output` is the hook JSON, or null to pass
 */
export function processPostToolUse(payload, deps) {
  const events = [];
  if (payload?.hook_event_name !== 'PostToolUse') return pass(events);
  const adapter = gate(payload, events);
  if (!adapter) return pass(events);
  try {
    const state = deps.hostSet();
    if (applyState(state, deps, events) === 'pass') return pass(events);
    checkClaudeVersion(state, payload, deps, events);
    const response = fullResponse(adapter, payload, deps);
    const { updated, rules, count } = redactResponse(adapter, payload, response, state.matcher, deps);
    const truncated = response !== payload.tool_response;
    if (count === 0) return pass(events);
    events.push({ event: 'model_secret_redacted', tool: payload.tool_name, rules, count, ...(truncated ? { full: true } : {}) });
    return { output: replacementOutput(updated), events };
  } catch (error) {
    return withholdOutput(adapter, payload, error instanceof Withhold ? error.code : 'detector_error', events);
  }
}
