/**
 * tool-output-redaction (T-1801 M3, ADR-236 §2, §3a, §4): the in-server redaction of tool
 * output before a model reads it, for the harnesses whose results pass through the parity
 * broker (OpenCode member path, dsh). The known-value service is injected.
 *
 *  - Detector: redactForModel (model profile) with the fingerprint matcher AND the raw
 *    substring matcher (§3a: glued, out-of-class and encoded copies inside longer text).
 *  - Source hint: tool-output-source-hint.js (call, then env-shaped content).
 *  - State table (§2), applied to the in-memory set: switch off → unchanged; not provisioned →
 *    inert with `redaction_unprovisioned`; provisioned without a set in memory → WITHHELD;
 *    stale → last set with `redaction_stale`. The host.fp MAC guards the hook paths; this path
 *    holds the raw values itself, so a bad switch MAC is already read as "on" by the service.
 *  - Event loop (qa C2, rounds 1-2): text is cut into fixed CHUNK_CHARS pieces (no separator
 *    needed) and each piece is scanned inside a window reaching OVERLAP_CHARS past both of its
 *    ends, yielding between pieces. Only hits that touch the piece itself are kept, in full,
 *    and all hits are merged and applied once. So a token, a PEM block, a JWT or a known value
 *    (spaces and newlines included) up to OVERLAP_CHARS long that starts in a piece is seen
 *    whole by that piece's window; the substring matcher's backward extension (FULL_FORM_MAX
 *    8192 + WINDOW 512) fits inside the overlap. One window is the longest synchronous stretch.
 *  - Fairness (qa round 2): a per-run queue, one scan in flight per run, round-robin across
 *    runs, MAX_CONCURRENT_SCANS in all; a call waits at most QUEUE_WAIT_MS (then `busy`) and
 *    its SCAN_DEADLINE_MS starts when its scan starts. The raw values live only in the
 *    known-value service on this thread, so a worker could not hold the substring matcher
 *    without widening that service.
 *  - Fail closed (§4): a status error, a detector error, oversize input, the deadline, a full
 *    queue or a queue wait past its bound → WITHHELD. Never partial output.
 */
// The model-profile detector (ADR-236 §1): one canonical copy, shared with the hook paths (§3c).
// eslint-disable-next-line boundaries/no-unknown
import { modelMarker, redactForModel } from '../model-secret-redactor.js';

import { sourceHintForOutput } from './tool-output-source-hint.js';

export { sourceHintFor } from './tool-output-source-hint.js';

/** Largest total text one call scans; above it the result is WITHHELD (ADR-236 §4, dsh 4 MiB). */
export const MAX_SCAN_CHARS = 4 * 1024 * 1024;
/** Scan piece size. */
export const CHUNK_CHARS = 64 * 1024;
/** Context scanned past both ends of a piece; bounds a value, token or PEM block seen whole. */
export const OVERLAP_CHARS = 16 * 1024;
export const SCAN_DEADLINE_MS = 15_000;
export const MAX_CONCURRENT_SCANS = 2;
export const MAX_QUEUED_SCANS = 64;
export const MAX_QUEUED_PER_RUN = 32;
export const QUEUE_WAIT_MS = 60_000;

export const WITHHELD_CODES = Object.freeze({
  engine: 'detector_error',
  oversize: 'oversize',
  noDecision: 'no_decision',
  channel: 'channel_unavailable',
  knownSet: 'known_set_unavailable',
  status: 'status_unavailable',
  deadline: 'deadline',
  busy: 'busy',
});

export const REDACTION_WARNINGS = Object.freeze({
  unprovisioned: 'redaction_unprovisioned',
  stale: 'redaction_stale',
});

/** The fixed text that replaces a withheld result (ADR-236 §2); `exit` only when the harness gives one. */
export function withheldText(code, exit) {
  const tail = Number.isInteger(exit) ? `, exit=${exit}` : '';
  return `[nassaj: output withheld — secret check unavailable (${code}); the command ran${tail}]`;
}

/**
 * Scan windows of `text`: fixed pieces of `size` chars, each widened by `overlap` on both
 * sides (clamped). `core` is the piece itself.
 * @returns {Array<{ from: number, to: number, core: [number, number] }>}
 */
export function scanWindows(text, size = CHUNK_CHARS, overlap = OVERLAP_CHARS) {
  const windows = [];
  for (let start = 0; ; start += size) {
    const end = Math.min(text.length, start + size);
    windows.push({ from: Math.max(0, start - overlap), to: Math.min(text.length, end + overlap), core: [start, end] });
    if (end >= text.length) return windows;
  }
}

/** Union of overlapping hits (sorted), as the detector merges them. */
function mergeHits(hits) {
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const hit of hits) {
    const last = merged.at(-1);
    if (last && hit.start < last.end) last.end = Math.max(last.end, hit.end);
    else merged.push({ ...hit });
  }
  return merged;
}

/** `text` with every hit replaced by its marker. */
function applyHits(text, hits) {
  const parts = [];
  let cursor = 0;
  for (const hit of hits) {
    parts.push(text.slice(cursor, hit.start), modelMarker(hit.rule));
    cursor = hit.end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

const yieldToLoop = () => new Promise((resolve) => { setImmediate(resolve); });
class ScanFailure extends Error {
  constructor(code) { super(code); this.code = code; }
}

/** Next run (round-robin from `cursor`) that has work waiting and nothing in flight. */
function nextRun(state, perRun) {
  const keys = [...state.runs.keys()];
  for (let step = 0; step < keys.length; step += 1) {
    const key = keys[(state.cursor + step) % keys.length];
    const run = state.runs.get(key);
    if (run.queue.length && run.active < perRun) {
      state.cursor = (keys.indexOf(key) + 1) % keys.length;
      return run;
    }
  }
  return null;
}

/**
 * A fair scheduler: one queue per run key, `perRun` in flight per run, `max` in all,
 * round-robin across runs. A full queue or a wait past `waitMs` rejects with `busy`.
 */
export function createFairScheduler({ max = MAX_CONCURRENT_SCANS, perRun = 1, maxQueued = MAX_QUEUED_SCANS,
  maxQueuedPerRun = MAX_QUEUED_PER_RUN, waitMs = QUEUE_WAIT_MS } = {}) {
  const state = { runs: new Map(), cursor: 0, active: 0, queued: 0 };
  const forget = (key, run) => { if (!run.active && !run.queue.length) state.runs.delete(key); };
  function pump() {
    while (state.active < max) {
      const run = nextRun(state, perRun);
      if (!run) return;
      const entry = run.queue.shift();
      state.queued -= 1;
      clearTimeout(entry.timer);
      state.active += 1;
      run.active += 1;
      entry.task().then(entry.resolve, entry.reject).finally(() => {
        state.active -= 1;
        run.active -= 1;
        forget(entry.key, run);
        pump();
      });
    }
  }
  return (key, task) => new Promise((resolve, reject) => {
    const run = state.runs.get(key) ?? { active: 0, queue: [] };
    if (state.queued >= maxQueued || run.queue.length >= maxQueuedPerRun) { reject(new ScanFailure(WITHHELD_CODES.busy)); return; }
    state.runs.set(key, run);
    const entry = { key, task, resolve, reject, timer: null };
    entry.timer = setTimeout(() => {
      run.queue.splice(run.queue.indexOf(entry), 1);
      state.queued -= 1;
      forget(key, run);
      reject(new ScanFailure(WITHHELD_CODES.busy));
    }, waitMs);
    entry.timer.unref?.();
    run.queue.push(entry);
    state.queued += 1;
    pump();
  });
}

/** The state-table mode of the current status (§2). */
function modeOf(known) {
  let status;
  try {
    status = known.status();
  } catch {
    return { kind: 'withhold', code: WITHHELD_CODES.status };
  }
  if (!status || typeof status !== 'object') return { kind: 'withhold', code: WITHHELD_CODES.status };
  const generation = Number.isInteger(status.generation) ? status.generation : null;
  if (status.enabled === false) return { kind: 'off', generation };
  if (!status.provisioned) return { kind: 'inert', warning: REDACTION_WARNINGS.unprovisioned, generation };
  if (status.updatedAt === null || status.updatedAt === undefined) return { kind: 'withhold', code: WITHHELD_CODES.knownSet };
  return { kind: 'scan', warning: status.stale ? REDACTION_WARNINGS.stale : null, generation };
}

/**
 * @param {{ known: { status: () => object, matcher: { has(token: string): boolean },
 *   substrings: { findAll(text: string): Iterable<{start: number, end: number}> } },
 *   maxChars?: number, chunkChars?: number, overlapChars?: number, deadlineMs?: number,
 *   scheduler?: ReturnType<typeof createFairScheduler>, warn?: (entry: object) => void }} deps
 * @returns {{ redactTexts: (texts: string[], call?: { tool?: string, args?: object, run?: string }) => Promise<{ texts: string[] | null,
 *   withheld: string | null, hits: number, warning: string | null, generation: number | null }> }}
 */
export function createToolOutputRedactor({ known, maxChars = MAX_SCAN_CHARS, chunkChars = CHUNK_CHARS, overlapChars = OVERLAP_CHARS,
  deadlineMs = SCAN_DEADLINE_MS, scheduler = createFairScheduler(), warn = () => {} }) {
  const warned = new Set();
  const note = (warning) => {
    if (!warning || warned.has(warning)) return;
    warned.add(warning);
    try { warn({ event: warning }); } catch { /* a broken logger must not change the result */ }
  };

  /** One text, window by window, yielding between windows; throws ScanFailure past the deadline. */
  async function scanText(text, call, deadlineAt) {
    const options = { source: sourceHintForOutput(call?.tool, call?.args, text), knownFingerprints: known.matcher,
      knownSpans: known.substrings, maxLength: maxChars };
    const hits = [];
    for (const { from, to, core } of scanWindows(text, chunkChars, overlapChars)) {
      if (Date.now() > deadlineAt) throw new ScanFailure(WITHHELD_CODES.deadline);
      for (const hit of redactForModel(text.slice(from, to), options).hits) {
        const start = hit.start + from;
        const end = hit.end + from;
        if (end > core[0] && start < core[1]) hits.push({ rule: hit.rule, start, end });
      }
      await yieldToLoop();
    }
    const merged = mergeHits(hits);
    return { text: applyHits(text, merged), hits: merged.length };
  }

  /** Every text of one call, in the run's turn; the deadline starts when the scan starts. */
  function scan(texts, call) {
    return scheduler(call?.run ?? 'default', async () => {
      const deadlineAt = Date.now() + deadlineMs;
      const out = [];
      let hits = 0;
      for (const text of texts) {
        const result = await scanText(text, call, deadlineAt);
        out.push(result.text);
        hits += result.hits;
      }
      return { texts: out, hits };
    });
  }

  /** Redacts every text of one result together: one failure withholds them all. */
  async function redactTexts(texts, call = {}) {
    const withheld = (code, mode = {}) => ({ texts: null, withheld: code, hits: 0, warning: mode.warning ?? null,
      generation: mode.generation ?? null });
    if (!Array.isArray(texts) || texts.some((text) => typeof text !== 'string')) return withheld(WITHHELD_CODES.engine);
    const mode = modeOf(known);
    note(mode.warning);
    if (mode.kind === 'withhold') return withheld(mode.code);
    if (mode.kind !== 'scan') return { texts: [...texts], withheld: null, hits: 0, warning: mode.warning ?? null, generation: mode.generation };
    if (texts.reduce((sum, text) => sum + text.length, 0) > maxChars) return withheld(WITHHELD_CODES.oversize, mode);
    try {
      const result = await scan(texts, call);
      return { texts: result.texts, withheld: null, hits: result.hits, warning: mode.warning, generation: mode.generation };
    } catch (error) {
      const code = error instanceof ScanFailure ? error.code : error?.code === 'oversize' ? WITHHELD_CODES.oversize : WITHHELD_CODES.engine;
      return withheld(code, mode);
    }
  }

  return { redactTexts };
}
