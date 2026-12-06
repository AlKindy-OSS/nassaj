/**
 * claude-shapes (T-1801 M4, ADR-236 §5): exact-shape adapters for Claude Code PostToolUse
 * `tool_response`, so `updatedToolOutput` keeps the shape Claude validates. A wrong shape is
 * dropped by Claude without notice and the raw output reaches the model (S0 C-1g), so each
 * adapter deep-copies the response and replaces strings in place; keys and types never change.
 *
 * Shapes measured on Claude Code 2.1.325 (S0 C-1a..C-1e and the M4 live run):
 *  - Bash     {stdout, stderr, interrupted, isImage, noOutputExpected[, persistedOutputPath,
 *              persistedOutputSize]}: stdout and stderr. `isImage` output is image data: not
 *              handled (declared gap).
 *  - Read     {type: 'text', file: {filePath, content, numLines, startLine, totalLines}}:
 *              file.content. Other `type`s (image, pdf, notebook) are a declared gap.
 *  - WebFetch {bytes, code, codeText, result, durationMs, url}: result.
 *  - Agent/Task (sync) {status, prompt, agentId, content: [{type: 'text', text}], …}: the text
 *              blocks of content.
 *  - mcp__*   any value (S0 C-1c): a string, or every string under a `text` key.
 *  - ReadMcpResourceTool {contents: [{uri, mimeType, text}]} (M4 live run, qa round 1): every
 *              string under a `text` key; a withheld result keeps the first uri.
 *  - Grep/Glob: absent from 2.1.325 (C-1h); adapters kept ready (content, filenames[]).
 * Every other tool is unhandled: S0 did not prove `updatedToolOutput` for it.
 *
 * Built-ins only; no detector import, so the fallback can withhold with it alone.
 */

/** Shape-check results. */
export const SHAPE = Object.freeze({ OK: 'ok', UNHANDLED: 'unhandled', UNKNOWN: 'unknown' });

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isString = (value) => typeof value === 'string';

/** A deep copy of JSON data (hook payloads are JSON). */
export function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** Applies `fn` to the string at `obj[key]` when it is a string. */
function mapField(obj, key, fn) {
  if (isString(obj[key])) obj[key] = fn(obj[key]);
}

/** Text blocks of an Agent result. */
function mapTextBlocks(blocks, fn) {
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (isObject(block) && block.type === 'text') mapField(block, 'text', fn);
  }
}

/** MCP: every string under a `text` key, at any depth (binary `data`/`blob` stay untouched). */
function mapMcpText(value, fn) {
  if (Array.isArray(value)) {
    for (const item of value) mapMcpText(item, fn);
    return;
  }
  if (!isObject(value)) return;
  for (const [key, inner] of Object.entries(value)) {
    if (key === 'text' && isString(inner)) value[key] = fn(inner);
    else if (typeof inner === 'object') mapMcpText(inner, fn);
  }
}

/**
 * `r` without Claude's persisted-output pointer. Claude previews and links the file that key names
 * (the raw output) even when the replacement differs (M4 live run), so a replaced or withheld
 * capped output drops it; Claude then persists the replacement itself (S0 C-2b). Both keys are
 * optional in the Bash shape (absent for short outputs).
 */
export function withoutPersisted(r) {
  const { persistedOutputPath: _path, persistedOutputSize: _size, ...rest } = r;
  return rest;
}

const bash = {
  name: 'Bash',
  check: (r) => (!isObject(r) || !isString(r.stdout) ? SHAPE.UNKNOWN : r.isImage === true ? SHAPE.UNHANDLED : SHAPE.OK),
  map: (r, fn) => { mapField(r, 'stdout', fn); mapField(r, 'stderr', fn); },
  withhold: (r, text) => ({ ...withoutPersisted(r), stdout: text, stderr: '' }),
  exitCode: 0, // PostToolUse fires for Bash only on success; a failure goes to PostToolUseFailure (S0 C-3a).
};

const read = {
  name: 'Read',
  check: (r) => {
    if (!isObject(r) || !isObject(r.file)) return SHAPE.UNKNOWN;
    if (r.type !== 'text') return SHAPE.UNHANDLED;
    return isString(r.file.content) ? SHAPE.OK : SHAPE.UNKNOWN;
  },
  map: (r, fn) => mapField(r.file, 'content', fn),
  withhold: (r, text) => ({ ...r, file: { ...r.file, content: text } }),
};

const webFetch = {
  name: 'WebFetch',
  check: (r) => (isObject(r) && isString(r.result) ? SHAPE.OK : SHAPE.UNKNOWN),
  map: (r, fn) => mapField(r, 'result', fn),
  withhold: (r, text) => ({ ...r, result: text }),
};

const agent = {
  name: 'Agent',
  check: (r) => (isObject(r) && Array.isArray(r.content) ? SHAPE.OK : SHAPE.UNKNOWN),
  map: (r, fn) => mapTextBlocks(r.content, fn),
  withhold: (r, text) => ({ ...r, content: [{ type: 'text', text }] }),
};

const mcp = {
  name: 'mcp',
  check: (r) => (r === undefined || r === null ? SHAPE.UNKNOWN : SHAPE.OK),
  map: (r, fn) => mapMcpText(r, fn),
  mapRoot: (r, fn) => (isString(r) ? fn(r) : r),
  withhold: (r, text) => (isString(r) ? text : [{ type: 'text', text }]),
};

const mcpResource = {
  name: 'ReadMcpResourceTool',
  check: (r) => (isObject(r) && Array.isArray(r.contents) ? SHAPE.OK : SHAPE.UNKNOWN),
  map: (r, fn) => mapMcpText(r.contents, fn),
  withhold: (r, text) => {
    const first = isObject(r.contents[0]) ? r.contents[0] : {};
    return { ...r, contents: [{ uri: isString(first.uri) ? first.uri : '', mimeType: 'text/plain', text }] };
  },
};

const grep = {
  name: 'Grep',
  check: (r) => (isObject(r) && (isString(r.content) || Array.isArray(r.filenames)) ? SHAPE.OK : SHAPE.UNKNOWN),
  map: (r, fn) => {
    mapField(r, 'content', fn);
    if (Array.isArray(r.filenames)) r.filenames = r.filenames.map((name) => (isString(name) ? fn(name) : name));
  },
  withhold: (r, text) => ({ ...r, ...(isString(r.content) ? { content: text } : {}), filenames: isString(r.content) ? [] : [text] }),
};

const glob = { ...grep, name: 'Glob' };

const ADAPTERS = Object.freeze({ Bash: bash, Read: read, WebFetch: webFetch, Agent: agent, Task: agent, Grep: grep, Glob: glob,
  ReadMcpResourceTool: mcpResource });

/** The tools the hook rewrites (the shape-adapter regression list; `mcp__*` is a prefix). */
export const REPLACEABLE_TOOLS = Object.freeze([...Object.keys(ADAPTERS), 'mcp__*']);

/** The adapter for a Claude tool name, or null when the tool is unhandled. */
export function adapterFor(toolName) {
  if (typeof toolName !== 'string') return null;
  if (toolName.startsWith('mcp__')) return mcp;
  return Object.hasOwn(ADAPTERS, toolName) ? ADAPTERS[toolName] : null;
}

/**
 * A deep copy of `response` with every content string passed through `fn` (same keys and types).
 * @param {object} adapter from adapterFor
 * @param {unknown} response the hook's tool_response
 * @param {(text: string) => string} fn
 */
export function mapResponse(adapter, response, fn) {
  const copy = cloneJson(response);
  if (adapter.mapRoot && typeof copy === 'string') return adapter.mapRoot(copy, fn);
  adapter.map(copy, fn);
  return copy;
}

/** The content strings of `response` in order (what the detector scans). */
export function contentStrings(adapter, response) {
  const out = [];
  mapResponse(adapter, response, (text) => {
    out.push(text);
    return text;
  });
  return out;
}

/** The withheld form of `response`: its content replaced by `text`, in the same shape. */
export function withheldResponse(adapter, response, text) {
  return adapter.withhold(cloneJson(response), text);
}

/** The Claude PostToolUse hook output that replaces the tool result. */
export function replacementOutput(updatedToolOutput) {
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput } };
}

/** The persisted full-output file Claude names when it capped the hook input (S0 C-1j), or null. */
export function persistedOutputOf(response) {
  if (!isObject(response) || !isString(response.persistedOutputPath)) return null;
  const size = Number.isSafeInteger(response.persistedOutputSize) ? response.persistedOutputSize : null;
  return { path: response.persistedOutputPath, size };
}

/**
 * The fixed text that replaces a withheld result (ADR-236 §2), word for word the in-server
 * `withheldText` of tool-output-redaction.js (a test pins the equality); `exit` only when known.
 */
export function withheldText(code, exit) {
  const tail = Number.isInteger(exit) ? `, exit=${exit}` : '';
  return `[nassaj: output withheld — secret check unavailable (${code}); the command ran${tail}]`;
}
