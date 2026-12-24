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
import { MODEL_SOURCES, isSecretShapedValue } from './lib/services/model-secret-redactor.js';
import { hasSecretEnvLine, isEnvPath, sourceHintFor } from './lib/services/permission-parity/tool-output-source-hint.js';
import { isSecretName } from './lib/services/secret-patterns.js';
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
 * `mapDoc` applies fn to a parsed document, `mapText` to any other text. A document in which nothing was
 * found is scanned as text too: that finds the first value of a repeated key, which parsing drops, a
 * `"key"`/`"value"` pair, and a short password beside another line (B-2151).
 */
function jsonOrText(text, fn, mapDoc, mapText) {
  const first = text.trimStart()[0];
  if (first !== '[' && first !== '{') return mapText(text, fn);
  let doc;
  try { doc = JSON.parse(text); } catch { return mapText(text, fn); }
  let changed = false;
  const mapped = mapDoc(doc, (value, input) => {
    const next = fn(value, input);
    changed ||= next !== value;
    return next;
  });
  return changed ? JSON.stringify(mapped) : fn(text, undefined, true);
}

/** A string literal, and a string literal or number, of a valid JSON text. */
const JSON_STRING = /"[^"\\]*(?:\\.[^"\\]*)*"/g;
const JSON_TOKEN = new RegExp(`${JSON_STRING.source}|-?\\d[\\d.eE+-]*`, 'g');

/** [start, end] of the JSON escape (`\n`, `\u0061`) that offset `at` falls inside, else [at, at]. */
function escapeAround(text, at) {
  const near = text.slice(Math.max(0, at - 5), at);
  const back = near.length - near.lastIndexOf('\\');
  const start = at - back;
  const size = text[start + 1] === 'u' ? 6 : 2;
  if (back > near.length || back >= size) return [at, at];
  let run = start;
  while (text[run - 1] === '\\') run -= 1;
  return (start - run) % 2 === 0 ? [start, start + size] : [at, at];
}

/** The part of a hit inside one JSON token: whole escapes of a string, or the whole number. */
function hitInToken(text, { rule, start, end }, { 0: token, index }) {
  const stop = index + token.length;
  if (token[0] !== '"') return { rule, start: index, end: stop };
  return { rule, start: escapeAround(text, Math.max(start, index + 1))[0], end: escapeAround(text, Math.min(end, stop - 1))[1] };
}

/**
 * The hits of a scan of raw JSON text, cut to its strings and numbers so that masking them leaves it valid
 * JSON. Only punctuation, `true`, `false` and `null` leave a hit; a cut escape is masked whole.
 */
function hitsInJson(text, hits) {
  const parts = [];
  let next = 0;
  for (const token of text.matchAll(JSON_TOKEN)) {
    while (next < hits.length && hits[next].end <= token.index) next += 1;
    if (next === hits.length) break;
    for (let i = next; i < hits.length && hits[i].start < token.index + token[0].length; i += 1) {
      const part = hitInToken(text, hits[i], token);
      part.start = Math.max(part.start, parts.at(-1)?.end ?? 0);
      if (part.start < part.end) parts.push(part);
    }
  }
  return parts;
}

/** Masked JSON text in which a marker that replaced a number is quoted. */
const quoteBareMarkers = (text) => text.replace(new RegExp(`${JSON_STRING.source}|«redacted:[^»]*»`, 'g'),
  (part) => (part[0] === '"' ? part : `"${part}"`));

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

/** agy tools whose result is one command's output or one file; any other result is read row by row (agyRows). */
const AGY_HINTS = {
  run_command: (a) => ['bash', { command: a?.CommandLine }],
  read_file: (a) => ['read', { file_path: a?.Path }],
  view_file: (a) => ['read', { file_path: a?.AbsolutePath }],
};

/** `<line_number>: <original_line>`, agy's own file view (1.6.3 binary), or `cat -n`. Dropped only to choose the source hint. */
const LINE_NUMBER = /^ {0,16}\d{1,9}(?:: |\t)/gm;
const withoutLineNumbers = (text) => text.replace(LINE_NUMBER, '');

/** The hint input that makes a piece of text an env file's. */
const ENV_FILE_INPUT = Object.freeze({ file_path: '.env' });
/** agy's grep_search row as the 1.6.3 binary prints it: `%s`, so the line may hold unescaped quotes. */
const GREP_ROW = /^(\{"File":"([^"]*)","LineNumber":\d{1,9},"LineContent":")(.*)("\})$/;
/** `path:12:text` and `path:12-text` (grep, rg). */
const PATH_ROW = /^([^:]{1,512}):\d{1,9}[:-]/;
/** No rule matches anything shorter, so the short strings of a long list cost nothing. */
const MIN_SCANNED_LENGTH = 16;

/** mapAllStrings without the strings no rule can match. */
const mapLongStrings = (value, fn) => mapAllStrings(value, (text) => (text.length < MIN_SCANNED_LENGTH ? text : fn(text)));

/**
 * The path for isEnvPath with every `[` after the last `]` as `(`: such a `[` opens no glob, and an env file's
 * name treats the two alike, so the answer is the same without its quadratic scan of `[[[[…` (B-2151).
 */
function closedGlobs(value) {
  const at = value.lastIndexOf(']') + 1;
  return value.slice(0, at) + value.slice(at).replaceAll('[', '(');
}

/** Whether a string is an env file's path or URI; prose that ends in `.env` and strings no path can be are not. */
const namesEnvFile = (value) => isString(value) && value.length <= 4096 && isEnvPath(closedGlobs(value)) && !/\s/.test(value.split('/').pop());

/** mapAllStrings, where an object that names an env file (`File`, `uri` …) has its strings scanned as that file's text. */
function mapRow(value, fn, input) {
  if (isString(value)) return value.length < MIN_SCANNED_LENGTH ? value : fn(value, input);
  if (Array.isArray(value)) return value.map((item) => mapRow(item, fn, input));
  if (!isObject(value)) return value;
  const own = Object.values(value).some(namesEnvFile) ? ENV_FILE_INPUT : input;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [mapRow(key, fn, input), mapRow(inner, fn, own)]));
}

const decoded = (literal) => (literal.includes('\\') ? JSON.parse(literal) : literal.slice(1, -1));

/**
 * The part of a line that may be a JSON row (its blanks and comma at the end aside), or null. A failed
 * parse is slow, so a line that cannot be a row, or holds no string worth scanning, never gets there.
 */
function rowBody(line) {
  if (line.length < MIN_SCANNED_LENGTH || !/^\s*[{[]/.test(line)) return null;
  const trimmed = line.trimEnd();
  const body = trimmed.endsWith(',') ? trimmed.slice(0, -1) : trimmed;
  return /[}\]]$/.test(body.slice(-1)) && body.includes('"') ? body : null;
}

/** A JSON row with fn applied to its strings, in place: every other byte, and a repeated key, stays. */
function scanStrings(body, fn, input) {
  const own = body.match(JSON_STRING)?.some((literal) => namesEnvFile(decoded(literal))) ? ENV_FILE_INPUT : input;
  return body.replace(JSON_STRING, (literal) => {
    if (literal.length < MIN_SCANNED_LENGTH) return literal;
    const value = decoded(literal);
    const next = fn(value, own);
    return next === value ? literal : JSON.stringify(next);
  });
}

/** A line whose rowBody is `body`, with fn applied: decoded when it is JSON or agy's grep row; raw when that finds nothing. */
function scanRow({ line, body, input }, fn) {
  let isJson = true;
  try { JSON.parse(body); } catch { isJson = false; }
  let scanned = body;
  if (isJson) scanned = scanStrings(body, fn, input);
  else {
    const row = GREP_ROW.exec(body);
    if (row) scanned = fn(row[1], input) + fn(row[3], namesEnvFile(row[2]) ? ENV_FILE_INPUT : input) + row[4];
  }
  return scanned === body ? fn(line, input, isJson) : scanned + line.slice(body.length);
}

/** The detector's private-key block (model-secret-redactor.js): a BEGIN line, then only these characters. */
const KEY_BEGIN = new RegExp(['-----BEGIN [A-Z0-9 ]{0,40}PRIVATE', ' KEY-----'].join(''), 'g');
const KEY_BODY = /^[A-Za-z0-9+/=\s:,.\\-]*$/;

/** Whether a private key open at the start of `line`, or begun on it, still runs at its end. */
function keyRunsOn(line, open) {
  const begin = [...line.matchAll(KEY_BEGIN)].at(-1);
  if (!begin && !open) return false;
  const rest = begin ? line.slice(begin.index + begin[0].length) : line;
  return !rest.includes('-----END') && KEY_BODY.test(rest);
}

/**
 * A result whose lines may come from many files (search, MCP, a tool not met yet): each JSON row is
 * scanned alone, `path:12:` rows of env files as env text, and other lines together. A private key spans
 * lines, so no piece ends inside one; the piece is env text when any of its key lines is. A `KEY=value`
 * line outside JSON still marks the whole result, as before.
 */
function agyRows(text, fn) {
  const input = hasSecretEnvLine(withoutLineNumbers(text)) ? ENV_FILE_INPUT : undefined;
  const pieces = [];
  let block = null;
  let inKey = false;
  for (const line of text.split('\n')) {
    const body = rowBody(line);
    if (body !== null) {
      pieces.push({ line, body, input });
      block = null;
      inKey = false;
      continue;
    }
    const own = namesEnvFile(PATH_ROW.exec(line)?.[1]) ? ENV_FILE_INPUT : input;
    const runsOn = keyRunsOn(line, inKey);
    if (block && (inKey || (block.input === own && !runsOn))) {
      block.lines.push(line);
      block.input ??= own;
    } else pieces.push(block = { input: own, lines: [line] });
    inKey = runsOn;
  }
  return pieces.map((piece) => (piece.lines ? fn(piece.lines.join('\n'), piece.input) : scanRow(piece, fn))).join('\n');
}

/** A JSON string up to its closing quote (group 1) or, when cut, the end of its line; or punctuation. Never fails at a quote: linear. */
const PAIR_TOKEN = /"[^"\\\n]*(?:\\[^\n][^"\\\n]*)*("|\\?$)|[{}[\]:,]/gm;
/** Column names of a name and of its value: `key`, `Variable_name`, `option_value`, pg_settings' `setting` … */
const NAME_COLUMN = /(?:^k|key|name|variable|option|setting|param(?:eter)?|property|attribute|field)$/i;
const VALUE_COLUMN = /(?:^v|value|setting|(?:^|[_ .-])val)$/i;
/** The detector's rule for a credential name in a table cell (model-secret-redactor.js isNamedSecretCell). */
const isCredentialName = (text) => /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(text) && isSecretName(text) && !/^key$/i.test(text);
const isMarker = (text) => /^«redacted:[^«»]*»$/.test(text);
const isCredential = (text) => isSecretShapedValue(text) && !isMarker(text);

/** An escape; the last one may be cut to its backslash. */
const ESCAPE = /\\(?:u[0-9A-Fa-f]{4}|[^]|$)/g;
const ESCAPED = new Map(Object.entries({ '"': '"', '\\': '\\', '/': '/', n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }));
/** Pieces of a decoded text joined at a time: a column of a million escapes must not take a million strings. */
const PIECES_PER_JOIN = 4096;

/** The text a string literal holds, and whether JSON knows all its escapes. Throws nothing: an exception for each literal is slow. */
function decodeLiteral(literal) {
  const body = literal.slice(1, -1);
  let at = body.indexOf('\\');
  if (at === -1) return { text: body, isValid: true };
  let [text, pieces, from, isValid] = ['', [], 0, true];
  for (; at !== -1; at = body.indexOf('\\', from)) {
    const char = body[at + 1] ?? '';
    const hex = char === 'u' ? /^[0-9A-Fa-f]{4}/.exec(body.slice(at + 2, at + 6)) : null;
    isValid &&= hex !== null || ESCAPED.has(char);
    pieces.push(body.slice(from, at), hex ? String.fromCharCode(parseInt(hex[0], 16)) : ESCAPED.get(char) ?? char);
    from = at + (hex ? 6 : 2);
    if (pieces.length < PIECES_PER_JOIN) continue;
    text += pieces.join('');
    pieces = [];
  }
  return { text: text + pieces.join('') + body.slice(from), isValid };
}

/** The text of a string literal; one with an escape JSON does not have is read as it stands. */
function literalText(literal) {
  const { text, isValid } = decodeLiteral(literal);
  return isValid ? text : literal.slice(1, -1);
}

/** An open list or object without a string yet: shared, so that a million brackets take no million objects. */
const NEW_LIST = Object.freeze({ isList: true, named: false });
const NEW_OBJECT = Object.freeze({ isList: false, named: false, column: null, lastString: null, values: null });

/** One string of a database result: a column name, a credential's name, or a value beside one. */
function readPairString(stack, literal, index, hits) {
  let frame = stack.at(-1);
  if (frame === NEW_LIST || frame === NEW_OBJECT) {
    frame = { ...frame };
    stack[stack.length - 1] = frame;
  }
  if (!frame.isList && frame.column === null) {
    frame.lastString = literal;
    return;
  }
  const text = literalText(literal);
  const hit = { rule: 'assignment', start: index + 1, end: index + literal.length - 1 };
  if (frame.isList) {
    if (frame.named && isCredential(text)) hits.push(hit);
    frame.named = isCredentialName(text);
    return;
  }
  // Judged as both: `setting` is either column, and a random value may look like a name (it holds `pwd`).
  if (frame.column.holdsNames && isCredentialName(text)) frame.named = true;
  if (frame.column.holdsValues && isCredential(text)) (frame.values ??= []).push(hit);
}

/** What the column with this name holds. Read once, at its colon: the name may be long. */
function columnOf(literal) {
  const name = literalText(literal);
  return { holdsNames: NAME_COLUMN.test(name), holdsValues: VALUE_COLUMN.test(name) };
}

/** Punctuation of a database result: opens, closes or advances the innermost object or list. */
function readPairMark(stack, mark, close) {
  const frame = stack.at(-1);
  if (mark === '{' || mark === '[') stack.push(mark === '[' ? NEW_LIST : NEW_OBJECT);
  else if (mark === '}' || mark === ']') close(stack.pop());
  else if (mark === ',' && frame?.column) frame.column = null;
  else if (mark === ':' && frame?.lastString) {
    frame.column = columnOf(frame.lastString);
    frame.lastString = null;
  }
}

/** How deep JSON in a column of JSON … is read; deeper pairs stay as the scans leave them. */
const MAX_HELD_DEPTH = 5;
/** Tokens read between two looks at the clock. */
const TOKENS_PER_CHECK = 1024;

/**
 * The credentials in a database client's JSON result (B-2181): the value of an object whose name column holds a
 * credential's name, in either order, and the list cell after such a name; also in JSON that a string holds (a JSON
 * column). Read as text, so several results, JSON rows and a result that was cut off count too. `checkDeadline`
 * throws when the time is over, so nothing half read is shown.
 */
function pairHits(text, checkDeadline, depth = 0) {
  const hits = [];
  const stack = [];
  let tokens = 0;
  const close = (frame) => {
    if (frame?.named && frame.values) for (const hit of frame.values) hits.push(hit);
  };
  for (const { 0: token, 1: closed, index } of text.matchAll(PAIR_TOKEN)) {
    tokens += 1;
    if (tokens % TOKENS_PER_CHECK === 0) checkDeadline();
    if (token[0] !== '"') {
      readPairMark(stack, token, close);
      continue;
    }
    const literal = closed === '"' ? token : `${token}"`;
    if (stack.length > 0) readPairString(stack, literal, index, hits);
    if (depth === MAX_HELD_DEPTH || !token.includes('\\"')) continue;
    const held = pairHits(decodeLiteral(literal).text, checkDeadline, depth + 1);
    for (const hit of atLiteral(held, literal, index)) hits.push(hit);
  }
  stack.forEach(close);
  return hits.sort((a, b) => a.start - b.start);
}

/** Hits of the text that the literal at `index` holds, as offsets of the text the literal stands in. */
function atLiteral(hits, literal, index) {
  if (hits.length === 0) return hits;
  const body = literal.slice(1, -1);
  const escapes = body.matchAll(ESCAPE);
  let escape = escapes.next().value;
  // How much longer the literal is than the text it holds, up to the last escape passed.
  let longer = 0;
  const offset = (at) => {
    while (escape && escape.index - longer < at) {
      longer += escape[0].length - 1;
      escape = escapes.next().value;
    }
    return index + 1 + at + longer;
  };
  return hits.map(({ rule, start, end }) => ({ rule, start: offset(start), end: offset(end) }));
}

/** The hits of two lists as one, overlapping ones joined; the first of two equal hits keeps its rule. */
function joinHits(first, second) {
  const joined = [];
  for (const hit of [...first, ...second].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = joined.at(-1);
    if (last && hit.start < last.end) last.end = Math.max(last.end, hit.end);
    else joined.push({ ...hit });
  }
  return joined;
}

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
  const oneSource = Object.hasOwn(AGY_HINTS, tool);
  const [hint, input] = oneSource ? AGY_HINTS[tool](payload.toolCall?.args) : [tool, {}];
  const [mapDoc, mapText] = oneSource ? [mapLongStrings, (text, fn) => fn(text)] : [mapRow, agyRows];
  return { tool, session, hint, input, size: bytes(payload.result), hintText: withoutLineNumbers, readsPairs: oneSource,
    text: (fn) => jsonOrText(payload.result, fn, mapDoc, mapText) };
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
  const mask = (value, hits) => {
    for (const hit of hits) rules[hit.rule] = (rules[hit.rule] ?? 0) + 1;
    return hits.length > 0 ? indexedText(value, hits, registry, modelMarker) : value;
  };
  const checkDeadline = () => {
    if (deps.clock() - started > deps.deadlineMs) throw new Withhold('deadline');
  };
  const readsPairs = call.readsPairs && sourceHintFor(call.hint, call.input) === MODEL_SOURCES.CONFIG_TABLE;
  const scan = (value, input = call.input, isJson = false) => {
    checkDeadline();
    const source = sourceHintForOutput(call.hint, input, call.hintText ? call.hintText(value) : value);
    const found = redactForModel(value, { source, knownFingerprints: matcher }).hits;
    // Masking may take the quotes that pairs are found by, so pairs join a scan that has a hit. Never one without:
    // found by the first scan alone, a pair would call off the second one and show what only that one masks.
    const hits = readsPairs && found.length > 0 ? joinHits(found, pairHits(value, checkDeadline)) : found;
    return isJson && hits.length > 0 ? quoteBareMarkers(mask(value, hitsInJson(value, hits))) : mask(value, hits);
  };
  const answer = call.text(scan);
  const text = readsPairs ? mask(answer, pairHits(answer, checkDeadline)) : answer;
  checkDeadline();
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
