/**
 * claude-shapes (T-1801 M4, ADR-236 §5): exact-shape adapters for Claude Code PostToolUse
 * `tool_response`, so `updatedToolOutput` keeps the shape Claude validates. A wrong shape is
 * dropped by Claude without notice and the raw output reaches the model (S0 C-1g), so each
 * adapter deep-copies the response and replaces strings in place; keys and types never change.
 *
 * Shapes measured on Claude Code 2.1.325 (S0 C-1a..C-1e and the M4 live run) and re-measured on
 * 2.1.337 (T-2158, the same shapes):
 *  - Bash     {stdout, stderr, interrupted, isImage, noOutputExpected[, persistedOutputPath,
 *              persistedOutputSize][, backgroundTaskId, backgroundOutputPath, timedOutAfterMs]}:
 *              stdout and stderr. `isImage` output is image data: not handled (declared gap).
 *  - Read     {type: 'text', file: {filePath, content, numLines, startLine, totalLines}}:
 *              file.content. {type: 'notebook', file: {filePath, cells: [{cellType, source,
 *              execution_count, cell_id, language, outputs: [{output_type, text}]}]}} (T-2158: raw
 *              on the wire before): every cell source and output text; an output may also hold
 *              image {image_data, media_type}. Cell and output keys are allowlisted: any other key
 *              (data, traceback, a text array) is UNKNOWN, never passed unscanned as OK. `image`
 *              and `pdf` Read types carry base64 data, a declared gap.
 *  - WebFetch {bytes, code, codeText, result, durationMs, url}: result.
 *  - Agent/Task (sync) {status, prompt, agentId, content: [{type: 'text', text}], …}: the text
 *              blocks of content. Background launch {isAsync, status: 'async_launched', agentId,
 *              outputFile, …} (T-2158, the 9 recorded keys only): no text to redact; its hand-back arrives as a task
 *              notification no hook sees (declared gap).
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

/** True when every key of `obj` is in `keys` (an allowlist: a key nobody scans must not read as OK). */
const onlyKeys = (obj, keys) => Object.keys(obj).every((key) => keys.includes(key));
const CELL_KEYS = Object.freeze(['cellType', 'source', 'execution_count', 'cell_id', 'language', 'outputs']);
const OUTPUT_KEYS = Object.freeze(['output_type', 'text', 'image']);

/** A notebook output: string output_type and text, image data {image_data, media_type} (strings), nothing else. */
const isNotebookOutput = (output) => isObject(output) && onlyKeys(output, OUTPUT_KEYS)
  && ['output_type', 'text'].every((key) => output[key] === undefined || isString(output[key]))
  && (output.image === undefined || (isObject(output.image) && onlyKeys(output.image, ['image_data', 'media_type'])
    && isString(output.image.image_data) && isString(output.image.media_type)));

/** A notebook cell as Read returns it (recorded keys only): a string source and an optional array of outputs. */
const isNotebookCell = (cell) => isObject(cell) && onlyKeys(cell, CELL_KEYS) && isString(cell.source)
  && (cell.outputs === undefined || (Array.isArray(cell.outputs) && cell.outputs.every(isNotebookOutput)));

/** Notebook text: each cell's source and each output's text (image data is not text). */
function mapNotebook(file, fn) {
  for (const cell of file.cells) {
    mapField(cell, 'source', fn);
    for (const output of cell.outputs ?? []) mapField(output, 'text', fn);
  }
}

/** The notebook's cells with every source emptied and every output dropped; the first source carries `text`. */
function withheldCells(cells, text) {
  if (cells.length === 0) return [{ cellType: 'markdown', source: text, cell_id: 'cell-0' }];
  return cells.map((cell, i) => ({ ...cell, source: i === 0 ? text : '', ...(cell.outputs ? { outputs: [] } : {}) }));
}

const read = {
  name: 'Read',
  check: (r) => {
    if (!isObject(r) || !isObject(r.file)) return SHAPE.UNKNOWN;
    if (r.type === 'notebook') return Array.isArray(r.file.cells) && r.file.cells.every(isNotebookCell) ? SHAPE.OK : SHAPE.UNKNOWN;
    if (r.type !== 'text') return SHAPE.UNHANDLED;
    return isString(r.file.content) ? SHAPE.OK : SHAPE.UNKNOWN;
  },
  map: (r, fn) => (r.type === 'notebook' ? mapNotebook(r.file, fn) : mapField(r.file, 'content', fn)),
  withhold: (r, text) => (r.type === 'notebook'
    ? { ...r, file: { ...r.file, cells: withheldCells(r.file.cells, text) } }
    : { ...r, file: { ...r.file, content: text } }),
};

const webFetch = {
  name: 'WebFetch',
  check: (r) => (isObject(r) && isString(r.result) ? SHAPE.OK : SHAPE.UNKNOWN),
  map: (r, fn) => mapField(r, 'result', fn),
  withhold: (r, text) => ({ ...r, result: text }),
};

/** A background launch: no hand-back text; the result comes later as a task notification (no hook sees it). */
const ASYNC_LAUNCH_KEYS = Object.freeze(['isAsync', 'status', 'agentId', 'description', 'resolvedModel', 'prompt', 'outputFile',
  'canReadOutputFile', 'canContinueAgent']);
const isAsyncLaunch = (r) => r.status === 'async_launched' && onlyKeys(r, ASYNC_LAUNCH_KEYS);

const agent = {
  name: 'Agent',
  check: (r) => (isObject(r) && (Array.isArray(r.content) || isAsyncLaunch(r)) ? SHAPE.OK : SHAPE.UNKNOWN),
  map: (r, fn) => mapTextBlocks(r.content, fn),
  withhold: (r, text) => (isAsyncLaunch(r) ? r : { ...r, content: [{ type: 'text', text }] }),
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
