/**
 * Model secret redactor (T-1801, design r2 §1–§2): the high-precision "model"
 * profile that masks secret values in tool output before a model reads it.
 *
 * It is a separate profile from the display and share profiles in
 * secret-patterns.js: it reuses `isSecretName`, `scanJwts` and the assignment
 * blank class from there, but changes none of their behaviour. Rules:
 *  - known-value: tokenizer candidates the caller's fingerprint matcher knows,
 *    plus spans a caller-supplied `knownSpans` finder reports (substring search);
 *  - unambiguous shapes: PEM private-key blocks, JWTs with a valid JSON header,
 *    and a few vendor prefixes with minimum lengths;
 *  - assignment: only in env-shaped sources, only under a credential name, and
 *    only when the value itself is secret-shaped. There is no entropy rule.
 * A hit always runs to the end of its word, so no length bound leaves a raw tail.
 *
 * Pure: no I/O at import or call. Fail closed: any internal error throws a
 * ModelRedactionError and no partial output is returned; callers withhold.
 *
 * Linear time: regexes only start at bounded heads (names ≤128, literal labels,
 * prefixes) and every open-ended stretch (run, word, PEM body, JSON string,
 * trailing-punctuation trim) is a single forward or backward character loop
 * whose span is consumed, so no character is rescanned per start. Crafted-input
 * tests pin the 256 KiB → 1 MiB scaling of each such stretch.
 */

import { ASSIGNMENT_BLANK, isSecretName, scanJwts } from './secret-patterns.js';

/** Source hints. Only env-shaped sources enable the assignment rule. */
export const MODEL_SOURCES = Object.freeze({
  CODE: 'code', // source files and ordinary tool output
  TEXT: 'text', // generic text with no env shape
  ENV_FILE: 'env-file', // *.env*, ecosystem env blocks
  ENV_OUTPUT: 'env-output', // printenv, env, pm2 env, docker inspect (Env and Args)
  // sqlite (list, line, box, column, csv, tabs, json), psql (aligned, expanded), mysql \G
  CONFIG_TABLE: 'config-table',
  KV_ROWS: 'kv-rows', // key|value, tab or comma rows, and {"key"|"name": …, "value": …} pairs
});
const SOURCE_SET = new Set(Object.values(MODEL_SOURCES));
const ENV_SHAPED = new Set([MODEL_SOURCES.ENV_FILE, MODEL_SOURCES.ENV_OUTPUT, MODEL_SOURCES.CONFIG_TABLE,
  MODEL_SOURCES.KV_ROWS]);
const TABLE_SHAPED = new Set([MODEL_SOURCES.CONFIG_TABLE, MODEL_SOURCES.KV_ROWS]);

/** Default input cap in UTF-16 units; larger input throws `oversize`. */
export const DEFAULT_MAX_LENGTH = 32 * 1024 * 1024;

/** Typed failure; `code` is one of invalid_input, invalid_source, invalid_matcher, oversize, detector_error. */
export class ModelRedactionError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'ModelRedactionError';
    this.code = code;
  }
}

/** Marker written in place of a value. It carries the rule id only, never fingerprint bits. */
export function modelMarker(rule) {
  return `«redacted:${rule}»`;
}

// ── Character-loop helpers (the only open-ended scans) ─────────────────────

const isTokenChar = (c) => /[A-Za-z0-9_-]/.test(c);
const isAlnum = (c) => /[A-Za-z0-9]/.test(c);
const isRunChar = (c) => /[A-Za-z0-9_\-./+=:@]/.test(c);

/** First index ≥ `at` whose char fails `accept` (or text end). */
function extendWhile(text, at, accept) {
  let end = at;
  while (end < text.length && accept(text[end])) end += 1;
  return end;
}

/** Moves `end` back over chars in `chars`, never below `start`. */
function trimEnd(text, start, end, chars) {
  let at = end;
  while (at > start && chars.includes(text[at - 1])) at -= 1;
  return at;
}

/** End of the blank/quote-delimited word that starts at `at`. */
function wordEnd(text, at) {
  return extendWhile(text, at, (c) => !/[\s"'`]/.test(c));
}

/** Fewer distinct characters than this marks a placeholder (`xxxx…`), not a secret. */
const MIN_DISTINCT_CHARS = 6;

function hasVariety(value) {
  const seen = new Set();
  for (const c of value) {
    seen.add(c);
    if (seen.size >= MIN_DISTINCT_CHARS) return true;
  }
  return false;
}

// ── Unambiguous shapes ─────────────────────────────────────────────────────

const PREFIX_RULES = Object.freeze([
  { id: 'github-token', re: /(?<![A-Za-z0-9_])gh[pos]_[A-Za-z0-9]{30}/g, prefix: 4, more: isAlnum },
  { id: 'github-pat', re: /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{22}/g, prefix: 11, more: (c) => /\w/.test(c) },
  { id: 'anthropic-key', re: /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{32}/g, prefix: 7, more: isTokenChar },
  { id: 'aws-access-key', re: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g, prefix: 4, more: () => false },
  { id: 'slack-token', re: /(?<![A-Za-z0-9_-])xox[abposr]-[A-Za-z0-9-]{20}/g, prefix: 5, more: (c) => /[A-Za-z0-9-]/.test(c) },
]);

function collectPrefixHits(text, hits) {
  for (const rule of PREFIX_RULES) {
    const re = new RegExp(rule.re.source, 'g');
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const end = extendWhile(text, m.index + m[0].length, rule.more);
      if (hasVariety(text.slice(m.index + rule.prefix, end))) hits.push({ rule: rule.id, start: m.index, end });
      re.lastIndex = end;
    }
  }
}

const PEM_BEGIN = new RegExp(['-----BEGIN [A-Z0-9 ]{0,40}PRIVATE', ' KEY-----'].join(''), 'g');
const PEM_END = new RegExp(['-----END [A-Z0-9 ]{0,40}PRIVATE', ' KEY-----'].join(''), 'y');
const PEM_MIN_BODY = 40;
const isPemBodyChar = (c) => /[A-Za-z0-9+/=\s:,.\\-]/.test(c);

/** PEM private-key blocks; the end line is optional so truncated output is still caught. */
function collectPemHits(text, hits) {
  const begin = new RegExp(PEM_BEGIN.source, 'g');
  for (let m = begin.exec(text); m; m = begin.exec(text)) {
    const bodyStart = m.index + m[0].length;
    let at = bodyStart;
    while (at < text.length && isPemBodyChar(text[at]) && !text.startsWith('-----END', at)) at += 1;
    if (at - bodyStart < PEM_MIN_BODY) continue;
    const end = new RegExp(PEM_END.source, 'y');
    end.lastIndex = at;
    const close = end.exec(text);
    const blockEnd = close ? at + close[0].length : at;
    hits.push({ rule: 'pem-private-key', start: m.index, end: blockEnd });
    begin.lastIndex = blockEnd;
  }
}

/** True when the first JWT segment decodes to a JSON object with a string `alg`. */
function hasJsonHeader(token) {
  const header = token.slice(0, token.indexOf('.'));
  try {
    const parsed = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
    return parsed !== null && typeof parsed === 'object' && typeof parsed.alg === 'string';
  } catch {
    return false;
  }
}

function collectJwtHits(text, hits) {
  for (const hit of scanJwts(text)) {
    if (!hasJsonHeader(text.slice(hit.start, hit.end))) continue;
    // scanJwts caps a segment at 8192 chars; the hit runs on to the end of the signature.
    hits.push({ rule: 'jwt', start: hit.start, end: extendWhile(text, hit.end, isTokenChar) });
  }
}

// ── Known values through the tokenizer (I1) ────────────────────────────────
//
// Known gaps of the tokenizer (review I6), left to the caller's `knownSpans`
// finder (M2 runs a raw substring search in-server and passes it here):
//  - values holding characters outside the run class (`!#$%&*?~`, blanks…);
//  - values glued to other run characters with no delimiter (`-p<known>`);
//  - re-encoded values (url-encoding, base64, hex) unless the caller also
//    fingerprints those forms.
// Parts shorter than MIN_PART_LENGTH are never offered to the matcher; the host
// fingerprint set's own minimum is 20 characters, so nothing is lost there (T5).

const RUN = /[A-Za-z0-9_\-./+=:@]{16}/g;
const LEADING_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}=/;
const MIN_PART_LENGTH = 8;
const SPLIT_ALL = '=:@/';
const SPLIT_USERINFO = ':@';

/** Pushes the parts of `run` between delimiter characters (bounded by MIN_PART_LENGTH). */
function pushParts(out, run, delimiters) {
  let start = 0;
  for (let i = 0; i <= run.length; i += 1) {
    if (i < run.length && !delimiters.includes(run[i])) continue;
    if (i - start >= MIN_PART_LENGTH && !(start === 0 && i === run.length)) out.push([start, i]);
    start = i + 1;
  }
}

/** Candidate [start, end) spans of one run: whole, trimmed, after `KEY=`, and split parts. */
function candidateSpans(run) {
  const spans = [[0, run.length]];
  const trimmed = trimEnd(run, 0, run.length, '.:');
  if (trimmed < run.length && trimmed >= MIN_PART_LENGTH) spans.push([0, trimmed]);
  const name = LEADING_NAME.exec(run);
  if (name && run.length - name[0].length >= MIN_PART_LENGTH) spans.push([name[0].length, run.length]);
  pushParts(spans, run, SPLIT_ALL);
  pushParts(spans, run, SPLIT_USERINFO);
  return spans;
}

/** Asks the matcher; anything but a boolean (1, a Promise…) is a broken matcher. */
function isKnown(matcher, value) {
  const answer = matcher(value);
  if (answer !== true && answer !== false) {
    throw new ModelRedactionError('invalid_matcher', 'knownFingerprints must answer a boolean synchronously');
  }
  return answer;
}

function collectKnownHits(text, matcher, hits) {
  if (!matcher) return;
  const re = new RegExp(RUN.source, 'g');
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const runEnd = extendWhile(text, m.index + 16, isRunChar);
    const run = text.slice(m.index, runEnd);
    for (const [start, end] of candidateSpans(run)) {
      if (isKnown(matcher, run.slice(start, end))) hits.push({ rule: 'known-value', start: m.index + start, end: m.index + end });
    }
    re.lastIndex = runEnd;
  }
}

/** Validated spans from the caller's `knownSpans` finder. */
function collectFinderHits(text, finder, hits) {
  if (!finder) return;
  const spans = finder(text);
  if (spans === null || typeof spans !== 'object' || typeof spans[Symbol.iterator] !== 'function') {
    throw new ModelRedactionError('invalid_matcher', 'knownSpans must return an iterable of spans');
  }
  for (const span of spans) {
    const { start, end } = span ?? {};
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > text.length) {
      throw new ModelRedactionError('invalid_matcher', 'knownSpans returned an invalid span');
    }
    hits.push({ rule: 'known-value', start, end });
  }
}

// ── Assignment rule (env-shaped sources only) ──────────────────────────────

const PLACEHOLDER = /^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|<[^<>]*>)$/;
/** Dotted or optional-chained references (`req.body.password`, `config?.vendor?.token`); a segment
 * mixing letters and digits mid-way (Discord-like tokens) is not a reference (T1). */
const DOTTED = /^[A-Za-z_$][A-Za-z_$-]*[0-9]{0,3}(?:\??\.[A-Za-z_$][A-Za-z_$-]*[0-9]{0,3})+$/;
/** Identifier words: letter segments, optionally with digit-only segments (`smtp_relay_host_2`). */
const WORDS = /^[A-Za-z$]+(?:[_-](?:[A-Za-z$]+|[0-9]+))*$/;
/** File paths with an extension or dot segment (base64 has no `.`), or all-lowercase absolute paths (T2). */
const DOTTED_PATH = /^(?:~|\.{1,2})?\/?(?:[\w.-]+\/)+[\w.-]+$/;
const LOWER_PATH = /^~?\/(?:[a-z0-9_-]+\/)*[a-z0-9_.-]+$/;
/** A URL with no userinfo is an endpoint, not a credential (userinfo is left to known values). */
const PLAIN_URL = /^[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^@]*$/;
const NAME_CELL = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;

const isPath = (value) => (value.includes('.') && DOTTED_PATH.test(value)) || LOWER_PATH.test(value);

/**
 * A value that can only be a secret: ≥16 chars; no blanks, parentheses, quotes, or
 * `<>{}` (generics, templates, JSX); not a dotted reference, identifier word, path,
 * plain URL or placeholder.
 */
export function isSecretShapedValue(value) {
  if (value.length < 16 || /[\s()"'`<>{}]/.test(value)) return false;
  if (PLACEHOLDER.test(value) || DOTTED.test(value) || WORDS.test(value) || isPath(value)) return false;
  if (PLAIN_URL.test(value)) return false;
  return hasVariety(value);
}

/** Credential names for this profile: a bare `key` is a table label, not a credential (I4). */
const isModelSecretName = (name) => isSecretName(name) && !/^key$/i.test(name);

const B = ASSIGNMENT_BLANK;
/** `NAME=` / `NAME:` / `--flag=` heads (T3: docker inspect Args). */
const ASSIGNMENT_HEAD = new RegExp(`(?<![A-Za-z0-9_.$-])-{0,2}([A-Za-z_][A-Za-z0-9_.-]{0,127})${B}{0,8}(?:=|:)${B}{0,8}["']?`, 'g');

/** Assignments under a credential name. A qualifying head consumes its whole word, kept or not. */
function collectAssignmentHits(text, hits) {
  const head = new RegExp(ASSIGNMENT_HEAD.source, 'g');
  for (let m = head.exec(text); m; m = head.exec(text)) {
    if (!isModelSecretName(m[1])) continue;
    const start = head.lastIndex;
    const end = wordEnd(text, start);
    const valueEnd = trimEnd(text, start, end, ';,');
    if (valueEnd > start && isSecretShapedValue(text.slice(start, valueEnd))) {
      hits.push({ rule: 'assignment', start, end: valueEnd });
    }
    head.lastIndex = Math.max(head.lastIndex, end);
  }
}

// ── Config tables and key|value rows (R6) ──────────────────────────────────

const CELL = /[^|│\t,]+/g;
const HAS_CELL_SEPARATOR = /[|│\t,]/;
/** sqlite `.mode line` (`key = x`) and mysql `\G` (`key: x`) rows. */
const LINE_PAIR = /^[ \t]*([A-Za-z_][A-Za-z0-9_.-]{0,127})[ \t]*[=:][ \t]*(\S+)[ \t]*$/d;
/** sqlite `.mode column`: cells separated by two or more blanks. */
const COLUMN_CELL = /\S+(?: \S+)*/g;

/** Cells of one line in text coordinates: [{value, start, end}]. */
function cellsOf(line, lineStart) {
  if (HAS_CELL_SEPARATOR.test(line)) return matchedCells(line, lineStart, CELL, true);
  const pair = LINE_PAIR.exec(line);
  if (pair) return pair.indices.slice(1).map(([s, e]) => ({ value: line.slice(s, e), start: lineStart + s, end: lineStart + e }));
  return matchedCells(line, lineStart, COLUMN_CELL, false);
}

function matchedCells(line, lineStart, pattern, trim) {
  const cells = [];
  for (const m of line.matchAll(new RegExp(pattern.source, 'g'))) {
    const lead = trim ? m[0].length - m[0].trimStart().length : 0;
    const value = trim ? m[0].trim() : m[0];
    if (value) cells.push({ value, start: lineStart + m.index + lead, end: lineStart + m.index + lead + value.length });
  }
  return cells;
}

const isNamedSecretCell = (value) => NAME_CELL.test(value) && isModelSecretName(value);
const cellHit = (cell) => ({ rule: 'assignment', start: cell.start, end: cell.end });

/** `name|value` cells on one row, and two-row records (psql expanded, sqlite line, mysql \G). */
function collectTableHits(text, hits) {
  let previousLast = null;
  for (let lineStart = 0; lineStart <= text.length;) {
    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const cells = cellsOf(text.slice(lineStart, lineEnd), lineStart);
    for (let i = 0; i + 1 < cells.length; i += 1) {
      if (isNamedSecretCell(cells[i].value) && isSecretShapedValue(cells[i + 1].value)) hits.push(cellHit(cells[i + 1]));
    }
    if (cells.length === 2 && previousLast && isNamedSecretCell(previousLast) && isSecretShapedValue(cells[1].value)) {
      hits.push(cellHit(cells[1]));
    }
    previousLast = cells.length === 2 ? cells[1].value : null;
    if (newline === -1) break;
    lineStart = newline + 1;
  }
}

const JSON_LABEL = /"(key|name|value)"[ \t\r\n]{0,16}:[ \t\r\n]{0,16}"/g;
const JSON_PAIR_WINDOW = 512;

/** Index where the JSON string body starting at `at` stops: its closing quote, a newline or the end. */
function jsonStringStop(text, at) {
  let i = at;
  while (i < text.length && text[i] !== '"' && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
  return Math.min(i, text.length);
}

/** `{"key"|"name": "<secret name>", "value": "<secret>"}` pairs, in either order. */
function collectJsonPairHits(text, hits) {
  const label = new RegExp(JSON_LABEL.source, 'g');
  let name = null;
  let value = null;
  for (let m = label.exec(text); m; m = label.exec(text)) {
    const start = label.lastIndex;
    const end = jsonStringStop(text, start);
    label.lastIndex = Math.min(text.length, end + 1);
    if (text[end] !== '"') continue;
    const field = { at: m.index, start, end };
    if (m[1] === 'value') value = field; else name = field;
    if (!name || !value || Math.abs(name.at - value.at) > JSON_PAIR_WINDOW) continue;
    if (isNamedSecretCell(text.slice(name.start, name.end)) && isSecretShapedValue(text.slice(value.start, value.end))) {
      hits.push({ rule: 'assignment', start: value.start, end: value.end });
    }
    name = null;
    value = null;
  }
}

// ── Assembly ───────────────────────────────────────────────────────────────

/** Turns `knownFingerprints` (fn, or object with `has`) into a predicate, or null when absent. */
function toMatcher(knownFingerprints) {
  if (knownFingerprints === undefined || knownFingerprints === null) return null;
  if (typeof knownFingerprints === 'function') return (value) => knownFingerprints(value);
  if (typeof knownFingerprints?.has === 'function') return (value) => knownFingerprints.has(value);
  throw new ModelRedactionError('invalid_matcher', 'knownFingerprints must be a function or have has()');
}

/** Turns `knownSpans` (fn, or object with `findAll`) into a finder, or null when absent. */
function toFinder(knownSpans) {
  if (knownSpans === undefined || knownSpans === null) return null;
  if (typeof knownSpans === 'function') return (text) => knownSpans(text);
  if (typeof knownSpans?.findAll === 'function') return (text) => knownSpans.findAll(text);
  throw new ModelRedactionError('invalid_matcher', 'knownSpans must be a function or have findAll()');
}

/** All raw hits, pushed in priority order: known values, shapes, then assignments. */
function collectModelHits(text, source, matcher, finder) {
  const hits = [];
  collectFinderHits(text, finder, hits);
  collectKnownHits(text, matcher, hits);
  collectPrefixHits(text, hits);
  collectPemHits(text, hits);
  collectJwtHits(text, hits);
  if (ENV_SHAPED.has(source)) collectAssignmentHits(text, hits);
  if (TABLE_SHAPED.has(source)) {
    collectTableHits(text, hits);
    collectJsonPairHits(text, hits);
  }
  return hits;
}

/** Earliest start wins, then the longer span, then priority order (stable sort); overlaps merge. */
function mergeHits(hits) {
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const hit of hits) {
    const last = merged.at(-1);
    if (last && hit.start < last.end) {
      last.end = Math.max(last.end, hit.end);
      continue;
    }
    merged.push({ rule: hit.rule, start: hit.start, end: hit.end });
  }
  return merged;
}

function applyHits(text, hits) {
  let out = '';
  let cursor = 0;
  for (const hit of hits) {
    out += text.slice(cursor, hit.start) + modelMarker(hit.rule);
    cursor = hit.end;
  }
  return out + text.slice(cursor);
}

/**
 * Redacts secret values in `text` for a model's context.
 * @param {string} text
 * @param {{source: string, knownFingerprints?: ((value: string) => boolean) | {has(value: string): boolean},
 *   knownSpans?: ((text: string) => Iterable<{start: number, end: number}>)
 *     | {findAll(text: string): Iterable<{start: number, end: number}>},
 *   maxLength?: number}} options `source` is one of MODEL_SOURCES; `knownFingerprints` answers (strict
 *   boolean, synchronously) whether a tokenizer candidate is a known secret value; `knownSpans` reports
 *   known values found anywhere in the text (raw substring search), for the tokenizer's gaps.
 * @returns {{text: string, hits: Array<{rule: string, start: number, end: number}>}} hit offsets refer to
 *   the input text.
 * @throws {ModelRedactionError} on bad input, a broken matcher or finder, oversize input or any internal
 *   error; never partial output.
 */
export function redactForModel(text, options = {}) {
  const { source, knownFingerprints, knownSpans, maxLength = DEFAULT_MAX_LENGTH } = options ?? {};
  if (typeof text !== 'string') throw new ModelRedactionError('invalid_input', 'text must be a string');
  if (!SOURCE_SET.has(source)) throw new ModelRedactionError('invalid_source', 'unknown or missing source hint');
  const matcher = toMatcher(knownFingerprints);
  const finder = toFinder(knownSpans);
  if (text.length > maxLength) throw new ModelRedactionError('oversize', 'text exceeds the scan limit');
  try {
    const hits = mergeHits(collectModelHits(text, source, matcher, finder));
    return { text: applyHits(text, hits), hits };
  } catch (error) {
    if (error instanceof ModelRedactionError) throw error;
    throw new ModelRedactionError('detector_error', 'secret check failed', { cause: error });
  }
}
