/**
 * Claude Code PreToolUse write guard (T-1801 M6, ADR-236 §6). Reads the hook JSON on stdin; the
 * decision is the bundled copy of `server/services/model-redaction/model-write-guard.js`:
 *  - allowed → prints the allow token `nassaj-model-write-guard:allow:v1`, exit 0;
 *  - denied → the reason on stderr, exit 2 (Claude blocks the call and shows the reason to the
 *    model), and a `redaction_write_denied` event (tool, code, session; never the content).
 * The settings wrapper (write-guard-entry.json, K5) accepts exit 0 only with the token; when this
 * file fails, the wrapper blocks a call that mentions a marker or a guarded path (fail-closed) and
 * passes the rest. Node built-ins only.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

import { logHookEvents } from './hook-events.js';
import { defaultRedactionDir } from './lib/services/model-redaction/host-fingerprint-set.js';
import { judgeModelWrite, writeGuardMessage } from './lib/services/model-redaction/model-write-guard.js';

export const WRITE_GUARD_ALLOW_TOKEN = 'nassaj-model-write-guard:allow:v1';

/**
 * One guard run: stdin text in, `{exitCode, stdout, stderr}` out. Unparsable input passes: the
 * wrapper's fail-closed grep still covers a payload that names a marker or a guarded path.
 * @param {string} stdinText
 * @param {{redactionDir?: string, homes?: string[]}} [options]
 */
export function runPreHook(stdinText, { redactionDir = defaultRedactionDir(), homes } = {}) {
  let payload;
  try {
    payload = JSON.parse(stdinText);
  } catch {
    return { exitCode: 0, stdout: WRITE_GUARD_ALLOW_TOKEN, stderr: '' };
  }
  const verdict = judgeModelWrite(payload, homes ? { homes } : {});
  if (!verdict) return { exitCode: 0, stdout: WRITE_GUARD_ALLOW_TOKEN, stderr: '' };
  logHookEvents(redactionDir, [{ event: 'redaction_write_denied', tool: String(payload?.tool_name ?? ''), code: verdict.code }],
    { session: payload?.session_id });
  return { exitCode: 2, stdout: '', stderr: writeGuardMessage(verdict) };
}

function main() {
  const result = runPreHook(fs.readFileSync(0, 'utf8'));
  if (result.stderr) process.stderr.write(`${result.stderr}\n`);
  if (result.stdout) process.stdout.write(result.stdout);
  process.exitCode = result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main();
