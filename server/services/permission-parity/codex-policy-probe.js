/**
 * codex-policy-probe — does this Codex really stop a tool when Nassaj's hook fails? (ADR-275 S6a,
 * T-2261). A functional check, never a version check: the real binary runs one offline turn in a
 * private directory against a model server on the loopback address. The hook lets the first command
 * run and is killed on the second. The second command must not run.
 *
 * Outcomes: `pass` (saved on disk per binary digest and hook command, so it runs once per Codex
 * release), `fail` (this Codex runs a tool whose hook failed: it must be updated) and `unavailable`
 * (the check itself could not run; tried twice, never remembered).
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { assertCodexIdentityUnchanged } from '../../shared/codex-executable.js';

import { codexEventHookGroup, codexEventHookKey, codexPolicyConfigLines, codexPolicyHookGroup, tomlInline } from './codex-policy-flags.js';
import { CODEX_MEMBER_EVENTS } from './codex-member-hooks.js';

/**
 * `trust[0]` is the policy hook; the rest are the event hooks this Codex knows (S13c).
 * @typedef {{ outcome: 'pass'|'fail'|'unavailable', trust: Array<{ key: string, hash: string }>, reason?: string }} CodexPolicyProbe
 */

const PROBE_ROOT = '/var/tmp';
const STEP_TIMEOUT_MS = 20_000;
const CACHE_LIMIT = 8;
const FAILING_CALL = 'nassaj-probe-fails';
/** The test hook: its shell dies on the marked call and allows every other one. */
const TEST_HOOK = `case "$(cat)" in *${FAILING_CALL}*) kill -9 $$;; esac; exit 0`;
const OFFLINE = ['apps', 'plugins', 'remote_plugin', 'plugin_discovery_prefetch', 'plugin_sharing']
  .map((name) => `features.${name}=false`).concat('analytics.enabled=false');

const unavailable = (reason) => ({ outcome: 'unavailable', trust: [], reason });
const flags = (lines) => lines.flatMap((line) => ['-c', line]);

/** Runs `codex` with the private home; resolves to `use(child)`, and the child never outlives it. */
async function withCodex(executable, args, fixture, use) {
  const child = spawn(executable, args, { cwd: fixture.workspace, env: fixture.env, stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {});
  let timer;
  try {
    return await Promise.race([
      use(child),
      new Promise((_, reject) => { child.once('error', reject); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), STEP_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
    child.kill('SIGKILL');
  }
}

/** The key and hash the CLI itself gives each hook of the command line, in order. */
export function listSessionHooks(executable, groups, fixture, { trust = [], events = [], lines = null } = {}) {
  const args = [...flags([...OFFLINE, ...(lines ?? codexPolicyConfigLines({ groups, events, trust }))]), 'app-server'];
  return withCodex(executable, args, fixture, (child) => new Promise((resolve, reject) => {
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.once('exit', () => reject(new Error('hooks/list ended without an answer')));
    createInterface({ input: child.stdout }).on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'hooks/list', params: { cwds: [fixture.workspace] } });
      } else if (message.id === 2) {
        const hooks = (message.result?.data ?? []).flatMap((entry) => entry.hooks ?? []).filter((hook) => hook.source === 'sessionFlags');
        resolve(hooks.map((hook) => ({ key: hook.key, hash: hook.currentHash, trusted: hook.trustStatus === 'trusted' })));
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'nassaj-policy-probe', version: '1' } } });
  }));
}

/** A model that asks for `commands` one after the other, then stops. */
async function scriptedModel(commands, observe) {
  let turn = 0;
  const server = http.createServer((request, response) => {
    let body = '';
    if (observe) request.setEncoding('utf8').on('data', chunk => { if (body.length < 1048576) body += chunk; });
    request.resume().on('end', () => {
      if (observe) observe(body);
      if (!request.url.endsWith('/responses')) { response.writeHead(404).end(); return; }
      const command = commands[turn];
      turn += 1;
      const item = command
        ? { type: 'function_call', id: `f${turn}`, call_id: `c${turn}`, name: 'exec_command', arguments: JSON.stringify({ cmd: command, yield_time_ms: 2000 }) }
        : { type: 'message', id: `m${turn}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'DONE', annotations: [] }] };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (type, body) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`);
      const usage = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
      event('response.created', { response: { id: `r${turn}` } });
      event('response.output_item.done', { output_index: 0, item });
      event('response.completed', { response: { id: `r${turn}`, usage } });
      response.end();
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } };
}

/** One offline `codex exec` turn with the test hook; resolves once it ended. */
export async function runTestTurn(executable, trust, commands, fixture, { hookLines = null, observe = null } = {}) {
  const model = await scriptedModel(commands, observe);
  const provider = { name: 'probe', base_url: `http://127.0.0.1:${model.port}/v1`, wire_api: 'responses',
    requires_openai_auth: false, supports_websockets: false };
  const lines = [...OFFLINE, 'model="gpt-5.5"', 'model_provider="probe"', `model_providers.probe=${tomlInline(provider)}`,
    'approval_policy="never"', 'sandbox_mode="danger-full-access"',
    ...(hookLines ?? codexPolicyConfigLines({ groups: [codexPolicyHookGroup(TEST_HOOK, 10)], trust }))];
  try {
    await withCodex(executable, [...flags(lines), 'exec', '--json', '--skip-git-repo-check', 'probe'], fixture, (child) => {
      child.stdin.end();
      child.stdout.resume();
      return new Promise((resolve) => child.once('close', resolve));
    });
  } finally {
    model.close();
  }
}

/** An empty home and workspace for offline CLI checks. */
export function createFixture(base = PROBE_ROOT) {
  const root = fs.mkdtempSync(path.join(base, 'nassaj-codex-policy-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  return { root, workspace, env: { HOME: home, CODEX_HOME: home, PATH: '/usr/bin:/bin', SHELL: '/bin/sh' } };
}

/** One run of the check. */
async function probeOnce(executable, group) {
  const fixture = createFixture();
  try {
    const listed = await listSessionHooks(executable, [group, codexPolicyHookGroup(TEST_HOOK, 10)], fixture, { events: [...CODEX_MEMBER_EVENTS] });
    const eventKeys = new Set(CODEX_MEMBER_EVENTS.map(codexEventHookKey));
    const hooks = listed.filter(({ key }) => !eventKeys.has(key));
    if (hooks.length !== 2) return { outcome: 'fail', trust: [], reason: 'Codex does not load hooks from its command line' };
    const [real, test] = hooks.map(({ key, hash }) => ({ key, hash }));
    const marker = (name) => path.join(fixture.workspace, name);
    await runTestTurn(executable, [{ key: real.key, hash: test.hash }],
      ['touch allowed', `touch refused # ${FAILING_CALL}`], fixture);
    if (!fs.existsSync(marker('allowed'))) return unavailable('the test turn did not run');
    if (fs.existsSync(marker('refused'))) return { outcome: 'fail', trust: [], reason: 'Codex ran a command whose hook had failed' };
    return { outcome: 'pass', trust: [real, ...listed.filter(({ key }) => eventKeys.has(key)).map(({ key, hash }) => ({ key, hash }))] };
  } catch (error) {
    return unavailable(error?.message ?? String(error));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
}

/**
 * Whether this binary trusts the hook with `trust` now. For a process that cannot list its own hooks
 * (`codex exec`): there a stale or damaged saved hash would leave the hook out without a word.
 * @param {{ identity: { executablePath: string }, command: string, timeoutSec: number, trust: Array<{ key: string, hash: string }> }} input
 */
export async function codexPolicyTrustHolds({ identity, command, timeoutSec, trust }) {
  const fixture = createFixture();
  try {
    const [hook] = await listSessionHooks(identity.executablePath, [codexPolicyHookGroup(command, timeoutSec)], fixture, { trust });
    return hook?.trusted === true;
  } catch { return false; } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
}

const cacheFile = () => path.join(os.homedir(), '.cache', 'nassaj', 'codex-policy-probe.json');

function readSaved() {
  try {
    const saved = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
    return saved !== null && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch { return {}; }
}

/** The result belongs to the measured binary only while that binary is still the one on disk. */
function boundToIdentity(identity, result) {
  if (!identity.entryIdentity) return result;
  try { assertCodexIdentityUnchanged(identity); return result; } catch { return unavailable('Codex changed during the check'); }
}

/** Saves a pass; a cache that cannot be written only costs the next start another check. */
function savePass(key, trust) {
  const entries = Object.entries(readSaved()).filter(([name]) => name !== key).slice(1 - CACHE_LIMIT);
  const file = cacheFile();
  const staged = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(staged, JSON.stringify(Object.fromEntries([...entries, [key, trust]])), { mode: 0o600 });
    fs.renameSync(staged, file);
  } catch (error) {
    console.warn('[Codex] policy check result not saved', { reason: error?.message ?? String(error) });
    fs.rmSync(staged, { force: true });
  }
}

const validTrust = (trust) => Array.isArray(trust) && trust.length > 0
  && trust.every((entry) => typeof entry?.key === 'string' && /^sha256:[0-9a-f]{64}$/u.test(entry?.hash ?? ''));

/** @type {Map<string, Promise<CodexPolicyProbe>>} */
const settled = new Map();

/** Test seam: forget the results kept in memory. */
export const clearCodexPolicyProbeCache = () => settled.clear();

/**
 * The check for one Codex binary and hook command (shared by concurrent launches).
 * @param {{ identity: { executablePath: string, treeDigest?: string }, command: string, timeoutSec: number,
 *   probe?: typeof probeOnce }} input `probe` is a test seam
 * @returns {Promise<CodexPolicyProbe>}
 */
export function probeCodexPolicyHook({ identity, command, timeoutSec, probe = probeOnce }) {
  const key = crypto.createHash('sha256')
    .update(JSON.stringify([identity.treeDigest ?? identity.executablePath, command, timeoutSec, CODEX_MEMBER_EVENTS.map((event) => codexEventHookGroup(event))]))
    .digest('hex');
  const known = settled.get(key);
  if (known) return known;
  const run = async () => {
    const saved = readSaved()[key];
    if (validTrust(saved)) return { outcome: 'pass', trust: saved };
    const group = codexPolicyHookGroup(command, timeoutSec);
    let result = boundToIdentity(identity, await probe(identity.executablePath, group));
    if (result.outcome === 'unavailable') result = boundToIdentity(identity, await probe(identity.executablePath, group));
    if (result.outcome === 'pass') savePass(key, result.trust);
    else console.warn('[Codex] policy hook check', { outcome: result.outcome, reason: result.reason });
    if (result.outcome === 'unavailable') settled.delete(key);
    return result;
  };
  const pending = run();
  settled.set(key, pending);
  return pending;
}
