/**
 * redaction-self-test (T-2273): runs the Claude redaction hook on a made-up token, the way Claude runs
 * it (`/bin/sh -c <command>`, the launch's own env and folder, inside the sandbox when it is on), and
 * says what the model would have seen. Asynchronous, bounded in time and output; never throws.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';

import { buildCagedSdkSpawn } from '../isolation/provider-cage-wiring.js';
import { withheldText } from '../permission-parity/tool-output-redaction.js';

import { SELF_TEST_SESSION } from './hook-events-summary.js';
import { MARKER_RE } from './model-write-guard.js';

/** The hook's own worst case is about 7 s (4 s for the engine, 3 s for its fallback). */
export const SELF_TEST_LIMIT_MS = 8000;
const OUTPUT_CAP = 64 * 1024;
const CODE = '<code>';
const WITHHELD_HEAD = withheldText(CODE).split(CODE)[0];

/** What Claude hands the hook after a command printed `token`. */
const hookInput = (token, codex) => JSON.stringify({
  hook_event_name: 'PostToolUse', session_id: SELF_TEST_SESSION, tool_name: 'Bash', tool_input: { command: 'cat .env' },
  tool_response: codex ? `GITHUB_TOKEN=${token}\n` : { stdout: `GITHUB_TOKEN=${token}\n`, stderr: '', interrupted: false, isImage: false, noOutputExpected: false },
});

/** The text the hook puts in place of the command's output, or null when it replaces nothing. */
function replacementIn(output, codex) {
  try {
    const result = JSON.parse(output);
    const text = codex ? (result?.decision === 'block' ? result.reason : null)
      : result?.hookSpecificOutput?.updatedToolOutput?.stdout;
    return typeof text === 'string' ? text : null;
  } catch {
    return null;
  }
}

/**
 * `masked`; `raw` (the token came back); `no_output` (Claude keeps the raw output); `bad_output`; or
 * the hook's own withheld code (`deadline`, `engine_failed`…).
 */
function outcomeOf({ status, output }, token, codex) {
  if (output.includes(token)) return 'raw';
  const text = status === 0 ? replacementIn(output, codex) : null;
  if (text === null) return 'no_output';
  if (text.startsWith(WITHHELD_HEAD)) return /^[a-z_]{1,40}(?=\))/.exec(text.slice(WITHHELD_HEAD.length))?.[0] ?? 'bad_output';
  return MARKER_RE.test(text) ? 'masked' : 'bad_output';
}

/** Starts the shell, inside the member's sandbox when it is on. */
function spawnHookShell(spec, userId) {
  const caged = buildCagedSdkSpawn({ userId, cwd: spec.cwd });
  if (caged) return caged(spec);
  return spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'ignore'] });
}

/** Feeds `input` to `child` and collects its output; `{status: null}` when it fails or takes too long. */
function runChild(child, input, limitMs) {
  return new Promise((resolve) => {
    let output = '';
    const finish = (status) => {
      clearTimeout(timer);
      if (status === null) {
        child.kill('SIGKILL');
        // A grandchild may still hold the pipe; its late output is of no use.
        child.stdout.destroy();
      }
      resolve({ status, output });
    };
    const timer = setTimeout(() => finish(null), limitMs);
    child.on('error', () => finish(null));
    child.on('close', (status) => finish(status));
    child.stdin.on('error', () => { /* the hook may end without reading its input */ });
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
      if (output.length > OUTPUT_CAP) finish(null);
    });
    child.stdin.end(input);
  });
}

/**
 * One self-test run.
 * @param {{command: string, env: NodeJS.ProcessEnv, cwd: string|null, userId: string|number|null}} launch
 * @param {{limitMs?: number, codex?: boolean, spawnShell?: (spec: object) => import('node:child_process').ChildProcess}} [options]
 *   `spawnShell` replaces the shell (test seam)
 * @returns {Promise<string>} see outcomeOf
 */
export async function runRedactionSelfTest({ command, env, cwd, userId }, { limitMs = SELF_TEST_LIMIT_MS, codex = false, spawnShell } = {}) {
  const token = `ghp_${crypto.randomBytes(18).toString('hex')}`;
  // A folder that is gone is the launch's own error to report, not a redaction failure.
  const spec = { command: '/bin/sh', args: ['-c', command], cwd: cwd && fs.existsSync(cwd) ? cwd : undefined, env };
  try {
    const child = spawnShell ? spawnShell(spec) : spawnHookShell(spec, userId);
    return outcomeOf(await runChild(child, hookInput(token, codex), limitMs), token, codex);
  } catch {
    return 'no_output';
  }
}
