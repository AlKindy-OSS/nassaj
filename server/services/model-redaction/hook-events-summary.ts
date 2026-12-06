/**
 * hook-events-summary (T-1801 M5, ADR-236 §7): reads the Claude hook's
 * `hook-events.jsonl` (and its rotated `.1`) into counts for the owner, and
 * answers whether one session logged an unverified Claude version. Only the
 * tail of each file is read, links are not followed, a broken line is skipped,
 * and nothing from a line but its time, event, code and session is looked at,
 * so no tool name, version or value can reach a response.
 */
import fs from 'node:fs';
import path from 'node:path';

const EVENTS_FILE = 'hook-events.jsonl';
/** The hook rotates past 1 MiB; one append past the cap still fits. */
const MAX_READ_BYTES = 2 * 1024 * 1024;
const DAY_MS = 24 * 3_600_000;

export type HookEventsSummary = {
  windowHours: number;
  /** Outputs the model did not see (any code). */
  withheld: number;
  /** Of those, the ones withheld because the redactor ran out of time. */
  deadline: number;
  /** Calls made by a Claude version the adapters were not verified on. */
  unverified: number;
  /** Outputs where at least one secret was replaced. */
  redacted: number;
  /** Writes refused because they carried a redaction marker (M6 write guard). */
  writeDenied: number;
  lastAt: string | null;
  /** False when an events file exists but is not a regular file. */
  readable: boolean;
};

type EventLine = { atMs: number; event: string; code: string | null; session: string | null };

type ReadOptions = { now?: number; windowMs?: number };

/** The tail of a regular file, or null for a link or non-file; '' when absent. */
function readTail(file: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? '' : null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const { size } = stat;
    const length = Math.min(size, MAX_READ_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString('utf8');
    // A cut head is a partial line: drop it.
    return length < size ? text.slice(text.indexOf('\n') + 1) : text;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function parseLine(raw: string): EventLine | null {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const atMs = typeof value?.at === 'string' ? Date.parse(value.at) : NaN;
    if (!Number.isFinite(atMs) || typeof value.event !== 'string') return null;
    return {
      atMs,
      event: value.event,
      code: typeof value.code === 'string' ? value.code : null,
      session: typeof value.session === 'string' ? value.session : null,
    };
  } catch {
    return null;
  }
}

/** Events inside [now - window, now], oldest file first. */
function readEvents(dir: string, { now = Date.now(), windowMs = DAY_MS }: ReadOptions) {
  const events: EventLine[] = [];
  let readable = true;
  for (const name of [`${EVENTS_FILE}.1`, EVENTS_FILE]) {
    const text = readTail(path.join(dir, name));
    if (text === null) {
      readable = false;
      continue;
    }
    for (const raw of text.split('\n')) {
      const line = raw.trim() ? parseLine(raw) : null;
      if (line && line.atMs <= now && line.atMs >= now - windowMs) events.push(line);
    }
  }
  return { events, readable };
}

/** Counts of the last 24 h (or `windowMs`). Never throws. */
export function summarizeHookEvents(dir: string, options: ReadOptions = {}): HookEventsSummary {
  const windowMs = options.windowMs ?? DAY_MS;
  const { events, readable } = readEvents(dir, { ...options, windowMs });
  const summary: HookEventsSummary = {
    windowHours: Math.round(windowMs / 3_600_000),
    withheld: 0, deadline: 0, unverified: 0, redacted: 0, writeDenied: 0,
    lastAt: null, readable,
  };
  let lastMs = -Infinity;
  for (const line of events) {
    if (line.event === 'redaction_withheld') {
      summary.withheld += 1;
      if (line.code === 'deadline') summary.deadline += 1;
    } else if (line.event === 'redaction_claude_unverified') summary.unverified += 1;
    else if (line.event === 'model_secret_redacted') summary.redacted += 1;
    else if (line.event === 'redaction_write_denied') summary.writeDenied += 1;
    else continue;
    lastMs = Math.max(lastMs, line.atMs);
  }
  if (Number.isFinite(lastMs)) summary.lastAt = new Date(lastMs).toISOString();
  return summary;
}

/** Whether `sessionId` logged `redaction_claude_unverified` in the window. Never throws. */
export function sessionHasClaudeUnverified(dir: string, sessionId: string, options: ReadOptions = {}): boolean {
  return readEvents(dir, options).events
    .some((line) => line.session === sessionId && line.event === 'redaction_claude_unverified');
}
