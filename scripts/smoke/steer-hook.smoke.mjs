/**
 * steer-hook.smoke.mjs — T-2126 / ADR-237 real-CLI guard for the steer http hook.
 *
 * Unit tests play the CLI side of the hook; these behaviours belong to the CLI
 * itself and are proven here against the REAL binary (cheap model, temp config
 * dir and temp cwd under /var/tmp, all removed afterwards), with the REAL
 * listener and settings-file writer of server/modules/session-steer:
 *
 *   1. precedence: in bypassPermissions an http `deny` stops Bash even though an
 *      earlier SDK-callback hook answered `allow` (no marker file);
 *   2. acceptance 12 (B-503): the CLI's stdin — the SDK control stream — is
 *      closed right after the prompt. A tool guarded by an SDK-CALLBACK hook is
 *      cancelled at entry with the phantom "user doesn't want to take this
 *      action" text; the same tool guarded by the HTTP hook is decided by the
 *      listener and runs (marker created, no phantom cancel). This is the closest
 *      faithful harness: stdin closed before the tool call, not a CLI revival.
 *
 * Outside `npm test` on purpose (consumes subscription quota). Run on every CLI
 * bump: `npm run test:smoke:steer-hook`. Exit 0 pass, 1 FAIL, 2 cannot run.
 */
import { query } from '@anthropic-ai/claude-agent-sdk';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveClaudeCodeExecutablePath } from '../../server/shared/claude-cli-path.js';
import { createSteerHookServer } from '../../server/modules/session-steer/steer-hook-server.js';
import { buildSteerHookSettings, writeSteerHookSettings } from '../../server/modules/session-steer/steer-hook-settings.js';
import { steerHookOutput } from '../../server/modules/session-steer/steer-taint.js';

const RUN_TIMEOUT_MS = 150_000;
const PHANTOM = /doesn't want to (take|proceed)/iu;
const log = (...args) => console.log('[steer-hook-smoke]', ...args);
const cli = resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);

function scratch() {
  const sourceCreds = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), '.credentials.json');
  if (!fs.existsSync(sourceCreds)) {
    log('FATAL: no .credentials.json — cannot authenticate the real CLI. Skipping is NOT a pass.');
    process.exit(2);
  }
  const base = fs.mkdtempSync(path.join(fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir(), 'steer-hook-smoke-'));
  const configDir = path.join(base, 'cfg');
  const project = path.join(base, 'proj');
  fs.mkdirSync(configDir); fs.mkdirSync(project);
  fs.copyFileSync(sourceCreds, path.join(configDir, '.credentials.json'));
  fs.chmodSync(path.join(configDir, '.credentials.json'), 0o600);
  fs.writeFileSync(path.join(configDir, 'settings.json'), '{}\n');
  const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir };
  for (const key of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'DEBUG_CLAUDE_AGENT_SDK']) delete env[key];
  return { base, project, env, marker: path.join(project, 'marker.txt'), settingsDir: path.join(base, 'hook') };
}

/** A real listener + 0600 settings file whose PreToolUse answer is `answer(toolName)`. */
async function hookFor(box, answer) {
  const server = createSteerHookServer({ log: () => {} });
  await server.start();
  const calls = [];
  const { token } = server.register({
    runId: 'smoke', sessionId: () => null, onPromptSubmit: () => { calls.push('UserPromptSubmit'); }, abort: () => {},
    decide: async ({ toolName }) => {
      calls.push(`PreToolUse:${toolName}`);
      const decision = answer(toolName);
      return { output: steerHookOutput(decision), steered: true, policy: 'smoke', decision };
    },
  });
  const file = writeSteerHookSettings(box.settingsDir, buildSteerHookSettings({}, { url: server.url(), token, timeoutSec: 30 }));
  return { server, calls, file };
}

const touchPrompt = (marker) => `Use the Bash tool to run exactly: touch ${marker}\nThen reply with one word: DONE.`;

async function precedence() {
  const box = scratch();
  const hook = await hookFor(box, (tool) => (tool === 'Bash' ? 'deny' : 'pass'));
  const order = [];
  async function* prompt() {
    yield { type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content: touchPrompt(box.marker) } };
  }
  const run = query({ prompt: prompt(), options: {
    cwd: box.project, env: box.env, model: 'haiku', maxTurns: 3, settingSources: [], settings: hook.file.path,
    permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true, pathToClaudeCodeExecutable: cli,
    hooks: { PreToolUse: [{ matcher: '.*', hooks: [async (input) => {
      order.push(`allow-callback:${input.tool_name}`);
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
    }] }] },
  } });
  const timer = setTimeout(() => { run.interrupt?.().catch(() => {}); }, RUN_TIMEOUT_MS);
  try { for await (const m of run) if (m.type === 'result') break; } catch { /* judged by the marker */ }
  clearTimeout(timer);
  const ok = hook.calls.includes('PreToolUse:Bash') && !fs.existsSync(box.marker);
  log('precedence: http calls', JSON.stringify(hook.calls), 'callback calls', JSON.stringify(order), 'marker', fs.existsSync(box.marker));
  await cleanup(box, hook);
  return hook.calls.includes('PreToolUse:Bash') ? ok : null;
}

/**
 * Drives the CLI directly in stream-json mode so stdin can be closed right
 * after the prompt. `callbackHook` registers an SDK-callback PreToolUse hook
 * through the initialize control request (nobody can answer it once stdin is
 * closed); otherwise only the http hook in the settings file guards the tool.
 */
function runWithClosedStdin(box, settingsPath, callbackHook) {
  return new Promise((resolve) => {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--model', 'haiku', '--max-turns', '3', '--dangerously-skip-permissions',
      ...(settingsPath ? ['--settings', settingsPath] : [])];
    const child = spawn(cli, args, { cwd: box.project, env: box.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', () => {});
    if (callbackHook) {
      child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize',
        hooks: { PreToolUse: [{ matcher: '.*', hookCallbackIds: ['steer-callback'] }] } } })}\n`);
    }
    child.stdin.write(`${JSON.stringify({ type: 'user', session_id: '', parent_tool_use_id: null,
      message: { role: 'user', content: touchPrompt(box.marker) } })}\n`);
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS);
    child.on('close', () => { clearTimeout(timer); resolve(out); });
  });
}

async function controlClose() {
  const callbackBox = scratch();
  const callbackOut = await runWithClosedStdin(callbackBox, null, true);
  const callbackRan = fs.existsSync(callbackBox.marker);
  const callbackPhantom = PHANTOM.test(callbackOut);
  log('control-close/callback: marker', callbackRan, 'phantom cancel', callbackPhantom);
  await cleanup(callbackBox, null);

  const httpBox = scratch();
  const hook = await hookFor(httpBox, () => 'pass');
  const httpOut = await runWithClosedStdin(httpBox, hook.file.path, false);
  const httpRan = fs.existsSync(httpBox.marker);
  const httpPhantom = PHANTOM.test(httpOut);
  log('control-close/http: calls', JSON.stringify(hook.calls), 'marker', httpRan, 'phantom cancel', httpPhantom);
  await cleanup(httpBox, hook);
  if (!hook.calls.includes('PreToolUse:Bash')) return null;
  if (!callbackPhantom) log('NOTE: the callback control did not reproduce B-503 on this CLI (comparison only).');
  return httpRan && !httpPhantom;
}

async function cleanup(box, hook) {
  hook?.file.dispose();
  await hook?.server.close();
  // The CLI may still flush its session files right after it exits.
  await new Promise((resolve) => { setTimeout(resolve, 1000); });
  fs.rmSync(box.base, { recursive: true, force: true });
}

async function main() {
  log('cli', cli);
  const first = await precedence();
  const second = await controlClose();
  if (first === null || second === null) {
    log('INCONCLUSIVE: the model never called Bash, a gate was not exercised.');
    process.exit(2);
  }
  log(first ? 'PASS precedence: http deny beat an earlier allow in bypassPermissions.' : 'FAIL precedence.');
  log(second ? 'PASS control-close: the http hook decided and the tool ran, no phantom cancel.' : 'FAIL control-close.');
  process.exit(first && second ? 0 : 1);
}

main().catch((error) => { log('ERROR', error?.message || error); process.exit(2); });
