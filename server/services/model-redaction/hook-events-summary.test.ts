/**
 * hook-events-summary.test (T-1801 M5, ADR-236 §7): the server's read of the
 * Claude hook's `hook-events.jsonl`. Counts only, inside a window; a broken
 * line, a link, a missing file or an oversized file never throws, and no value
 * or version string reaches the result.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';

import { sessionHasClaudeUnverified, summarizeHookEvents } from './hook-events-summary.js';

const NOW = Date.parse('2026-12-04T12:00:00.000Z');
const HOUR = 3_600_000;
let dir = '';

const line = (atMs: number, event: Record<string, unknown>) =>
  JSON.stringify({ at: new Date(atMs).toISOString(), harness: 'claude', session: 's-1', ...event });

const write = (name: string, lines: string[]) =>
  fs.writeFileSync(path.join(dir, name), `${lines.join('\n')}\n`, { mode: 0o600 });

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-events-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

test('counts withheld, deadline, unverified and redacted events inside 24 h', () => {
  write('hook-events.jsonl', [
    line(NOW - HOUR, { event: 'redaction_withheld', tool: 'Bash', code: 'deadline' }),
    line(NOW - 2 * HOUR, { event: 'redaction_withheld', tool: 'Read', code: 'oversize' }),
    line(NOW - 3 * HOUR, { event: 'redaction_claude_unverified', version: '9.9.9' }),
    line(NOW - 4 * HOUR, { event: 'model_secret_redacted', tool: 'Bash', rules: ['aws'], count: 2 }),
    line(NOW - 5 * HOUR, { event: 'redaction_write_denied', tool: 'Write', code: 'marker' }),
    line(NOW - 25 * HOUR, { event: 'redaction_withheld', tool: 'Bash', code: 'deadline' }),
  ]);
  const summary = summarizeHookEvents(dir, { now: NOW });
  assert.deepEqual(summary, {
    windowHours: 24, withheld: 2, deadline: 1, unverified: 1, redacted: 1, writeDenied: 1,
    lastAt: new Date(NOW - HOUR).toISOString(), readable: true,
  });
});

test('reads the rotated file too', () => {
  write('hook-events.jsonl.1', [line(NOW - HOUR, { event: 'redaction_withheld', code: 'engine_failed' })]);
  write('hook-events.jsonl', [line(NOW - 2 * HOUR, { event: 'redaction_withheld', code: 'deadline' })]);
  const summary = summarizeHookEvents(dir, { now: NOW });
  assert.equal(summary.withheld, 2);
  assert.equal(summary.deadline, 1);
});

test('skips broken lines, unknown events, future and undated entries', () => {
  write('hook-events.jsonl', [
    '{not json',
    JSON.stringify({ event: 'redaction_withheld' }),
    line(NOW + HOUR, { event: 'redaction_withheld', code: 'deadline' }),
    line(NOW - HOUR, { event: 'something_else' }),
    line(NOW - HOUR, { event: 'redaction_withheld', code: 'deadline' }),
  ]);
  const summary = summarizeHookEvents(dir, { now: NOW });
  assert.equal(summary.withheld, 1);
  assert.equal(summary.deadline, 1);
});

test('no file or no directory is an empty, readable summary', () => {
  assert.equal(summarizeHookEvents(dir, { now: NOW }).withheld, 0);
  const missing = summarizeHookEvents(path.join(dir, 'nope'), { now: NOW });
  assert.equal(missing.withheld, 0);
  assert.equal(missing.readable, true);
});

test('a symlinked events file is not followed', () => {
  const target = path.join(dir, 'elsewhere.jsonl');
  fs.writeFileSync(target, `${line(NOW - HOUR, { event: 'redaction_withheld', code: 'deadline' })}\n`);
  fs.symlinkSync(target, path.join(dir, 'hook-events.jsonl'));
  const summary = summarizeHookEvents(dir, { now: NOW });
  assert.equal(summary.withheld, 0);
  assert.equal(summary.readable, false);
});

test('reads only the tail of an oversized file', () => {
  const old = line(NOW - HOUR, { event: 'redaction_withheld', code: 'deadline' });
  const filler = 'x'.repeat(3 * 1024 * 1024);
  write('hook-events.jsonl', [old, JSON.stringify({ filler }), line(NOW - HOUR, { event: 'model_secret_redacted' })]);
  const summary = summarizeHookEvents(dir, { now: NOW });
  assert.equal(summary.withheld, 0, 'the head beyond the read cap is not parsed');
  assert.equal(summary.redacted, 1);
});

test('the summary carries no value, tool or version', () => {
  write('hook-events.jsonl', [line(NOW - HOUR, { event: 'redaction_claude_unverified', version: 'SECRET-9.9.9' })]);
  assert.equal(JSON.stringify(summarizeHookEvents(dir, { now: NOW })).includes('SECRET'), false);
});

test('sessionHasClaudeUnverified matches the session id only', () => {
  write('hook-events.jsonl', [line(NOW - HOUR, { event: 'redaction_claude_unverified', version: '9.9.9' })]);
  assert.equal(sessionHasClaudeUnverified(dir, 's-1', { now: NOW }), true);
  assert.equal(sessionHasClaudeUnverified(dir, 's-2', { now: NOW }), false);
});
