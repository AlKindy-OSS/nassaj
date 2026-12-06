/**
 * hook-events (T-1801 M4, ADR-236 §2, §7): the hook's log line. One JSON line per event in
 * `<redaction dir>/hook-events.jsonl` (0600; rotated to `.1` past 1 MiB, under an exclusive
 * `.lock` file so two hook processes never rotate at once; a lock older than 10 s is stale) for the server to
 * read into the audit log and the session warning (M5), plus a short stderr line. Events carry
 * tool, rule counts, codes and the session id; never a value. Logging never fails the hook.
 */
import fs from 'node:fs';
import path from 'node:path';

export const EVENTS_FILE = 'hook-events.jsonl';
const MAX_EVENTS_BYTES = 1024 * 1024;
const STALE_LOCK_MS = 10_000;

/** Takes the rotation lock (O_EXCL); a stale lock is removed first. False when another process holds it. */
function takeLock(lock) {
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs > STALE_LOCK_MS) fs.rmSync(lock, { force: true });
  } catch {
    /* no lock */
  }
  try {
    fs.closeSync(fs.openSync(lock, 'wx', 0o600));
    return true;
  } catch {
    return false;
  }
}

/** Rotates past the size cap, re-checking the size under the lock (another process may have rotated). */
function rotateIfLarge(file) {
  try {
    if (fs.statSync(file).size <= MAX_EVENTS_BYTES) return;
  } catch {
    return;
  }
  const lock = `${file}.lock`;
  if (!takeLock(lock)) return;
  try {
    if (fs.statSync(file).size > MAX_EVENTS_BYTES) fs.renameSync(file, `${file}.1`);
  } catch {
    /* rotated meanwhile */
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/**
 * Appends `events` for one call. Never creates the directory: an unprovisioned node (no
 * redaction dir) logs to stderr only.
 * @param {string} dir the redaction dir
 * @param {object[]} events
 * @param {{session?: string, now?: number}} context
 */
export function logHookEvents(dir, events, { session, now = Date.now() } = {}) {
  if (events.length === 0) return;
  const at = new Date(now).toISOString();
  const lines = events.map((event) => JSON.stringify({ at, harness: 'claude', session: session ?? null, ...event }));
  try {
    process.stderr.write(`model-secret-redact: ${events.map((e) => e.event).join(', ')}\n`);
  } catch {
    /* stderr closed */
  }
  try {
    if (!fs.statSync(dir).isDirectory()) return;
    const file = path.join(dir, EVENTS_FILE);
    rotateIfLarge(file);
    fs.appendFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
  } catch {
    /* no dir (unprovisioned) or not writable */
  }
}
