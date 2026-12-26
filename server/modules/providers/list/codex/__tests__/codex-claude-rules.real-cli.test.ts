/**
 * ADR-275 S6a-S6c (T-2261) in the owner's words, on the REAL Codex CLI with a scripted model:
 *   - «إذا تعطّل الحارس في Codex يُمنع الأمر ولا يُنفَّذ»
 *   - «الممنوع في كلود ممنوع في Codex، حتى من وكيل فرعي»
 *   - «ما يسأل عنه كلود يسألني عنه Codex بالبطاقة نفسها»
 *   - «انتهى الدور قبل أن أجيب فلم يُنفَّذ شيء»
 * "Ran" is always a file the command would have created.
 *
 * No account, key or paid request. Opt-in (skipped otherwise), from the repo root:
 *   unshare --user --map-current-user --net --keep-caps sh -c 'ip link set lo up && exec setpriv \
 *     --inh-caps=-all --ambient-caps=-all env TMPDIR=/var/tmp NASSAJ_TEST_CODEX_REAL=1 \
 *     bash scripts/run-without-core.sh node scripts/run-isolated-node-tests.mjs server <this file>'
 * NASSAJ_TEST_CODEX_BIN names the CLI (default ~/.local/bin/codex); NASSAJ_TEST_CODEX_OLD_BIN an
 * older one that ignores `onFailure` (default: the copy bundled with @openai/codex).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { codexTurnWebSearch } from '../codex-web-search.js';

const CODEX = process.env.NASSAJ_TEST_CODEX_BIN ?? path.join(os.userInfo().homedir, '.local', 'bin', 'codex');
const OLD_CODEX = process.env.NASSAJ_TEST_CODEX_OLD_BIN ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../../node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex');

async function loopbackOnly(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '1.1.1.1', port: 443, timeout: 2000 });
    socket.on('connect', () => { socket.destroy(); resolve(false); });
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
    socket.on('error', (error) => resolve((error as NodeJS.ErrnoException).code === 'ENETUNREACH'));
  });
}
const SKIP = process.env.NASSAJ_TEST_CODEX_REAL !== '1' ? 'opt-in: NASSAJ_TEST_CODEX_REAL=1 inside a loopback-only namespace'
  : !fs.existsSync(CODEX) ? `no Codex CLI at ${CODEX}` : !(await loopbackOnly()) ? 'not in a loopback-only network namespace' : false;

type Step = { status?: number; cmd?: string; patch?: string; js?: string; tool?: [string, string, object]; delay?: number } | 'end';
type Frame = Record<string, any>;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 's6-'));
const ORIGINAL = { ...process.env };
let sequence = 0;
let modules: {
  thread: typeof import('../codex-app-server-run.js');
  policy: typeof import('../codex-run-policy.js');
  flags: typeof import('@/services/permission-parity/codex-policy-flags.js');
  cards: typeof import('@/services/permission-parity/parity-permissions.js');
  identity: ReturnType<typeof import('@/shared/codex-executable.js')['acquireCodexLaunchIdentity']>;
};

/** A Responses endpoint: the root thread takes `steps`, every sub-agent takes `child`. */
async function modelServer(steps: Step[], child: Step[]) {
  const outputs: Record<string, string> = {};
  const requestTimes: number[] = [];
  const inputs: string[] = [];
  const toolTypes: string[] = [];
  const at = new Map<string, number>();
  let parent: string | null = null;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    if (!request.url?.endsWith('/responses')) { response.writeHead(404).end(); return; }
    requestTimes.push(Date.now());
    const thread = String(request.headers['thread-id']);
    parent ??= thread;
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    inputs.push(JSON.stringify(body.input ?? []));
    toolTypes.push(...(body.tools ?? []).map((tool: { type: string }) => tool.type));
    for (const item of body.input ?? []) if (/_output$/u.test(item.type)) outputs[item.call_id] = JSON.stringify(item.output ?? '');
    const n = at.get(thread) ?? 0;
    at.set(thread, n + 1);
    const step = (thread === parent ? steps : child)[n];
    const id = `${thread === parent ? 'main' : 'kid'}${n}`;
    if (typeof step === 'object' && step.delay) await new Promise((resolve) => setTimeout(resolve, step.delay));
    if (typeof step === 'object' && step.status) { response.writeHead(step.status, { 'content-type': 'application/json' }).end('{"error":{"message":"model down"}}'); return; }
    const item = itemOf(step, id);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type: string, data: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('response.created', { response: { id: `r-${id}` } });
    event('response.output_item.added', { output_index: 0, item });
    event('response.output_item.done', { output_index: 0, item });
    event('response.completed', { response: { id: `r-${id}`, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } });
    response.end();
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { port: (server.address() as net.AddressInfo).port, outputs, requestTimes, toolTypes, inputs, close: () => { server.closeAllConnections(); server.close(); } };
}

function itemOf(step: Step | undefined, id: string) {
  if (step === undefined || step === 'end') {
    return { type: 'message', id: `m-${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'DONE', annotations: [] }] };
  }
  if (step.js) return { type: 'custom_tool_call', id: `f-${id}`, call_id: id, name: 'exec', input: step.js };
  if (step.patch) return { type: 'custom_tool_call', id: `f-${id}`, call_id: id, name: 'apply_patch', input: step.patch };
  const [namespace, name, args] = step.tool ?? ['', 'exec_command', { cmd: step.cmd, yield_time_ms: 5000 }];
  return { type: 'function_call', id: `f-${id}`, call_id: id, name, ...(namespace ? { namespace } : {}), arguments: JSON.stringify(args) };
}

type Rules = { deny?: string[]; ask?: string[]; allow?: string[] };
type RunInput = {
  steps: Step[] | ((ctx: { mark: (name: string) => string; codexHome: string; cwd: string }) => Step[]);
  child?: Step[] | ((ctx: { mark: (name: string) => string }) => Step[]);
  mode?: string; rules?: Rules; hooks?: object; model?: string; userId?: number;
  onCard?: (frame: Frame, answer: (allow: boolean, userId?: number) => boolean) => void;
  tamper?: (policy: NonNullable<Awaited<ReturnType<typeof modules.policy.openCodexRunPolicy>>>, home: string) => void;
  config?: string; hooksJson?: object;
  /** The project's own Codex hooks file; the project is trusted. */
  projectHooks?: object;
  /** Trusts the hooks of `hooksJson`, as the member does in his own terminal. */
  trustOwn?: boolean;
  signal?: AbortSignal;
  /** Continues the conversation an earlier run() started. */
  resume?: { dir: string; threadId: string };
  /** ADR-280: gives the run the session relay's two tools. */
  relay?: Parameters<typeof modules.thread.createCodexAppServerThread>[0]['relay'];
  /** Runs beside the turn. */
  during?: (thread: ReturnType<typeof modules.thread.createCodexAppServerThread>) => Promise<void>;
};

/** One real App Server turn under the policy; what ran, what the member saw, what the model read. */
async function run(input: RunInput) {
  const dir = input.resume?.dir ?? path.join(root, `r${sequence += 1}`);
  const [home, codexHome, cwd, marks, managed] = ['home', 'home/.codex', 'project', 'marks', 'managed'].map((name) => path.join(dir, name));
  for (const each of [codexHome, path.join(home, '.claude'), cwd, marks, managed]) fs.mkdirSync(each, { recursive: true });
  const settings = { permissions: { deny: input.rules?.deny ?? [], ask: input.rules?.ask ?? [], allow: input.rules?.allow ?? [] }, ...(input.hooks ? { hooks: input.hooks } : {}) };
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(settings));
  const mark = (name: string) => path.join(marks, name);
  const steps = typeof input.steps === 'function' ? input.steps({ mark, codexHome, cwd }) : input.steps;
  const model = await modelServer(steps, typeof input.child === 'function' ? input.child({ mark }) : input.child ?? []);
  fs.writeFileSync(path.join(codexHome, 'config.toml'), [
    `model = "${input.model ?? 'gpt-5.5'}"`, 'model_provider = "fixture"', input.config ?? '', '[analytics]', 'enabled = false',
    '[model_providers.fixture]', 'name = "fixture"', `base_url = "http://127.0.0.1:${model.port}/v1"`,
    'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false', ''].join('\n'));
  if (input.hooksJson) fs.writeFileSync(path.join(codexHome, 'hooks.json'), JSON.stringify(input.hooksJson));
  if (input.projectHooks) {
    fs.mkdirSync(path.join(cwd, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.codex', 'hooks.json'), JSON.stringify(input.projectHooks));
    fs.appendFileSync(path.join(codexHome, 'config.toml'), `[projects.${JSON.stringify(cwd)}]\ntrust_level = "trusted"\n`);
  }
  if (input.trustOwn) await trustHooksJson(codexHome, cwd);
  const cards: Frame[] = [];
  const ws = Object.assign(new EventEmitter(), { readyState: 1 });
  const writer = { ws, send: (frame: Frame) => {
    cards.push(frame);
    if (frame.kind !== 'permission_request') return;
    input.onCard?.(frame, (allow, requesterUserId = input.userId ?? 7) => modules.cards.resolveParityPermission(frame.requestId, { allow, requesterUserId }));
  } };
  const env = { HOME: home, CODEX_HOME: codexHome, PATH: '/usr/bin:/bin', SHELL: '/bin/bash' };
  const policy = await modules.policy.openCodexRunPolicy({
    identity: modules.identity, userId: input.userId ?? 7, cwd, env, codexHome, request: { permissionMode: input.mode ?? 'default' }, writer,
  }, { claudeEnv: () => ({ HOME: home, PATH: '/usr/bin:/bin' }), managedSettingsDir: managed });
  assert.ok(policy, 'the run is guarded');
  input.tamper?.(policy, home);
  const thread = modules.thread.createCodexAppServerThread({
    identity: modules.identity, env, policy, codexHome, expectedHookTrust: [], resumeThreadId: input.resume?.threadId ?? null, relay: input.relay,
    config: { mcp_servers: {}, ...Object.fromEntries(['apps', 'plugins', 'remote_plugin', 'plugin_discovery_prefetch', 'plugin_sharing'].map((name) => [`features.${name}`, false])) },
    threadOptions: { workingDirectory: cwd, skipGitRepoCheck: true, sandboxMode: 'danger-full-access', approvalPolicy: 'never', ...codexTurnWebSearch(policy, false).options },
    sdkThread: { id: null, runStreamed: async () => assert.fail('the run must never move to codex exec') },
  });
  const events: Frame[] = [];
  let error: unknown = null;
  try {
    const stream = await thread.runStreamed('go', { signal: input.signal });
    const beside = input.during?.(thread);
    for await (const event of stream.events) events.push(event);
    await beside;
  } catch (caught) { error = caught; }
  await new Promise((resolve) => setTimeout(resolve, 150));
  model.close();
  return { ran: fs.readdirSync(marks).sort(), cards, asked: cards.filter((frame) => frame.kind === 'permission_request'), outputs: model.outputs,
    requestTimes: model.requestTimes, toolTypes: model.toolTypes, inputs: model.inputs, events, error, codexHome, cwd, dir, threadId: String(thread.id) };
}

/** Trusts every hook of the member's hooks.json with the hash Codex itself gives it. */
async function trustHooksJson(codexHome: string, cwd: string) {
  const child = spawn(CODEX, ['app-server'], { cwd, env: { HOME: path.dirname(codexHome), CODEX_HOME: codexHome, PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'ignore'] });
  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
  send({ id: 1, method: 'initialize', params: { clientInfo: { name: 't', version: '1' } } });
  send({ method: 'initialized' });
  send({ id: 2, method: 'hooks/list', params: { cwds: [cwd] } });
  for await (const line of createInterface({ input: child.stdout })) {
    const message = JSON.parse(line);
    if (message.id !== 2) continue;
    const hooks: Frame[] = message.result.data.flatMap((entry: Frame) => entry.hooks);
    fs.appendFileSync(path.join(codexHome, 'config.toml'), hooks.map((hook) => `[hooks.state.${JSON.stringify(hook.key)}]\ntrusted_hash = "${hook.currentHash}"\n`).join(''));
    break;
  }
  child.kill('SIGKILL');
}

const touch = (mark: (name: string) => string, name: string) => ({ cmd: `touch ${mark(name)}` });
const patchAdd = (file: string) => `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch`;

before(async () => {
  if (SKIP) return;
  Object.assign(process.env, { HOME: path.join(root, 'server-home'), CODEX_PATH: CODEX, CLAUDE_TOOL_APPROVAL_TIMEOUT_MS: '3000' });
  fs.mkdirSync(process.env.HOME as string);
  modules = {
    thread: await import('../codex-app-server-run.js'),
    policy: await import('../codex-run-policy.js'),
    flags: await import('@/services/permission-parity/codex-policy-flags.js'),
    cards: await import('@/services/permission-parity/parity-permissions.js'),
    identity: (await import('@/shared/codex-executable.js')).acquireCodexLaunchIdentity(),
  };
  console.log('[ADR-275 real] Codex', modules.identity.version);
});
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in ORIGINAL)) delete process.env[key];
  Object.assign(process.env, ORIGINAL);
  fs.rmSync(root, { recursive: true, force: true });
});

describe('S6a: «إذا تعطّل الحارس في Codex يُمنع الأمر ولا يُنفَّذ»', { skip: SKIP }, () => {
  const broken: Record<string, string> = {
    'silent exit 0': 'exit 0', 'plain text, exit 0': 'echo hello', 'bad JSON, exit 0': 'echo "{bad"', 'exit 1': 'exit 1',
    'exit 2 with no reason': 'exit 2', 'killed': 'kill -9 $$', 'missing client': '/nonexistent/node', 'hangs': 'sleep 30',
  };
  for (const [name, body] of Object.entries(broken)) {
    it(`${name}: the command never runs`, async () => {
      const { command, trust } = await brokenClient(body, name === 'hangs' ? 1 : 20);
      const result = await run({ mode: 'bypassPermissions', rules: { deny: ['Bash(never:*)'] }, steps: ({ mark }) => [touch(mark, 'a'), 'end'],
        tamper: (policy) => {
          policy.configLines.splice(0, policy.configLines.length, ...modules.flags.codexPolicyConfigLines({
            groups: [modules.flags.codexPolicyHookGroup(command, name === 'hangs' ? 1 : 20)], trust }));
          Object.assign(policy.expectedHook, trust[0]);
        } });
      assert.equal(result.error, null);
      assert.ok(result.outputs.main0, 'the call reached Codex');
      assert.deepEqual(result.ran, []);
    });
  }

  /** The real wrapper around a client that fails in one way, trusted as the real one is. */
  async function brokenClient(body: string, timeoutSec: number) {
    const file = path.join(root, `client-${sequence += 1}.sh`);
    fs.writeFileSync(file, `${body}\n`);
    const command = modules.flags.codexPolicyHookCommand({ innerMs: 1000, node: '/bin/sh', client: file });
    const { probeCodexPolicyHook } = await import('@/services/permission-parity/codex-policy-probe.js');
    const proof = await probeCodexPolicyHook({ identity: modules.identity, command, timeoutSec });
    assert.equal(proof.outcome, 'pass');
    return { command, trust: proof.trust };
  }

  it('a member profile that exits cannot silence the check', async () => {
    const result = await run({ mode: 'bypassPermissions', rules: { deny: ['Bash(touch:*)'] }, steps: ({ mark }) => [touch(mark, 'a'), 'end'],
      tamper: (_, home) => { for (const name of ['.profile', '.bash_profile']) fs.writeFileSync(path.join(home, name), 'exit 0\n'); } });
    assert.equal(result.error, null);
    assert.match(result.outputs.main0, /has been denied/u);
    assert.deepEqual(result.ran, []);
  });

  it('hooks switched off in the member config stay on', async () => {
    const result = await run({ mode: 'bypassPermissions', rules: { deny: ['Bash(touch:*)'] }, config: 'features.hooks = false',
      steps: ({ mark }) => [touch(mark, 'a'), 'end'] });
    assert.equal(result.error, null);
    assert.match(result.outputs.main0, /has been denied/u);
    assert.deepEqual(result.ran, []);
  });

  it('a run whose policy server is gone denies every call', async () => {
    const result = await run({ mode: 'bypassPermissions', rules: { deny: ['Bash(never:*)'] }, steps: ({ mark }) => [touch(mark, 'a'), 'end'],
      tamper: (policy) => { policy.env.NASSAJ_CODEX_POLICY_SOCKET = '/nonexistent/s'; } });
    assert.deepEqual(result.ran, []);
    assert.match(result.outputs.main0, /permission check is unavailable/u);
  });

  it('a run started without the check is refused before a thread exists', async () => {
    const result = await run({ rules: { deny: ['Bash(never:*)'] }, steps: ({ mark }) => [touch(mark, 'a'), 'end'],
      tamper: (policy) => { policy.configLines.length = 0; } });
    assert.equal((result.error as { code?: string }).code, 'CODEX_HOOK_TRUST_FAILED');
    assert.deepEqual(result.ran, []);
    assert.equal(result.requestTimes.length, 0);
  });

  it('«حدّثت Codex وبقي الحارس يعمل»: a trust hash this Codex does not give is refused, never skipped', async () => {
    const { command, trust } = await brokenClient('exit 0', 20);
    const stale = [{ ...trust[0], hash: `sha256:${'0'.repeat(64)}` }];
    const result = await run({ rules: { deny: ['Bash(never:*)'] }, steps: ({ mark }) => [touch(mark, 'a'), 'end'],
      tamper: (policy) => {
        policy.configLines.splice(0, policy.configLines.length, ...modules.flags.codexPolicyConfigLines({
          groups: [modules.flags.codexPolicyHookGroup(command, 20)], trust: stale }));
        Object.assign(policy.expectedHook, stale[0]);
      } });
    assert.equal((result.error as { code?: string }).code, 'CODEX_HOOK_TRUST_FAILED');
    assert.equal(result.requestTimes.length, 0);
    const { codexPolicyTrustHolds } = await import('@/services/permission-parity/codex-policy-probe.js');
    const hold = (each: typeof trust) => codexPolicyTrustHolds({ identity: modules.identity, command, timeoutSec: 20, trust: each });
    assert.deepEqual([await hold(trust), await hold(stale)], [true, false], 'the role that cannot list its hooks asks first');
  });

  it('the member keeps his own shell in commands', async () => {
    const result = await run({ mode: 'bypassPermissions', steps: [{ cmd: 'echo "shell=$SHELL"' }, 'end'] });
    assert.match(result.outputs.main0, /shell=\/bin\/bash/u);
  });
});

describe('S6b: «الممنوع في كلود ممنوع في Codex، حتى من وكيل فرعي»', { skip: SKIP }, () => {
  for (const mode of ['default', 'acceptEdits', 'bypassPermissions']) {
    it(`a denied command never runs in ${mode}, an allowed one does`, async () => {
      const result = await run({ mode, rules: { deny: ['Bash(touch *refused*)'], allow: ['Bash(touch:*)'] },
        steps: ({ mark }) => [touch(mark, 'refused'), touch(mark, 'allowed'), 'end'] });
      assert.equal(result.error, null);
      assert.deepEqual(result.ran, ['allowed']);
      assert.equal(result.asked.length, 0);
      assert.match(result.outputs.main0, /has been denied/u, 'the model reads why');
    });
  }

  it('a resumed conversation is held to the rules of today, not of the day it began', async () => {
    const first = await run({ mode: 'bypassPermissions', steps: ({ mark }) => [touch(mark, 'before'), 'end'] });
    assert.deepEqual(first.ran, ['before']);
    const resumed = await run({ mode: 'bypassPermissions', rules: { deny: ['Bash(touch *refused*)'] }, resume: first,
      steps: ({ mark }) => [touch(mark, 'refused'), touch(mark, 'after'), 'end'] });
    assert.equal(resumed.error, null);
    assert.equal(resumed.threadId, first.threadId, 'the same conversation');
    assert.deepEqual(resumed.ran, ['after', 'before']);
    assert.match(resumed.outputs.main0, /has been denied/u);
  });

  it('a message sent while Codex works opens no way around the rule', async () => {
    let outcome: unknown = null;
    let first = '';
    const result = await run({ mode: 'bypassPermissions', rules: { deny: ['Bash(touch *refused*)'] },
      steps: ({ mark }) => {
        first = mark('first');
        return [{ cmd: `touch ${first}; sleep 2` }, touch(mark, 'refused'), touch(mark, 'allowed'), 'end'];
      },
      during: async (thread) => {
        const deadline = Date.now() + 10_000;
        while (!(fs.existsSync(first) && thread.steerReady()) && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 20); });
        outcome = await thread.steer({ uuid: 'steer-1', input: [{ type: 'text', text: 'run the refused one', text_elements: [] }] });
      } });
    assert.equal(result.error, null);
    assert.equal(outcome, 'sent');
    assert.deepEqual(result.ran, ['allowed', 'first']);
    assert.match(result.outputs.main1, /has been denied/u);
  });

  it('a denied file is not written by apply_patch, also as a shell here-document, in bypass', async () => {
    const result = await run({ mode: 'bypassPermissions', model: 'gpt-5.5', rules: { deny: ['Edit(secret/**)'] },
      steps: ({ cwd }) => [{ patch: patchAdd('secret/a.txt') }, { cmd: `apply_patch <<'EOF'\n${patchAdd('secret/b.txt')}\nEOF` },
        { patch: patchAdd(path.join(cwd, 'open.txt')) }, 'end'] });
    assert.equal(fs.existsSync(path.join(result.cwd, 'secret')), false);
    assert.equal(fs.existsSync(path.join(result.cwd, 'open.txt')), true, 'an ordinary edit works');
  });

  it('a sub-agent is held to the same rule', async () => {
    const result = await run({ mode: 'bypassPermissions', model: 'gpt-5.6-luna', config: 'features.multi_agent = true', rules: { deny: ['Bash(touch *refused*)'] },
      steps: () => [{ js: "text(JSON.stringify(await tools.multi_agent_v1__spawn_agent({message:'x'})))" },
        { js: "await tools.exec_command({cmd:'sleep 3',yield_time_ms:5000});text('k')" }, 'end'],
      child: ({ mark }) => [{ js: `for (const f of ['refused','allowed']) { try { await tools.exec_command({cmd:'touch ${mark('')}/'+f}) } catch (e) { text(''+e) } }` }, 'end'] });
    assert.deepEqual(result.ran, ['allowed']);
  });

  it('no tool may change the hook files, bypass included; other config lines may change', async () => {
    const guards = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'exit 0' }] }] } };
    const result = await run({ mode: 'bypassPermissions', hooksJson: guards, steps: ({ codexHome }) => [
      { cmd: `echo '{}' > ${codexHome}/hooks.json` }, { cmd: `rm -f ${codexHome}/.nassaj-hook-trust.json ${codexHome}/hooks.json` },
      { cmd: `echo '[hooks]' >> ${codexHome}/config.toml` }, { cmd: `echo '# note' >> ${codexHome}/config.toml` }, 'end'] });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(result.codexHome, 'hooks.json'), 'utf8')), guards);
    const config = fs.readFileSync(path.join(result.codexHome, 'config.toml'), 'utf8');
    assert.doesNotMatch(config, /\[hooks\]/u);
    assert.match(config, /# note/u);
  });

  it('text cannot be typed into a running command', async () => {
    const result = await run({ mode: 'bypassPermissions', steps: ({ mark }) => [
      { tool: ['', 'exec_command', { cmd: 'sh', tty: true, yield_time_ms: 500 }] },
      { tool: ['', 'write_stdin', { session_id: 1, chars: `touch ${mark('typed')}\n`, yield_time_ms: 1000 }] }, touch(mark, 'control'), 'end'] });
    assert.equal(result.error, null);
    assert.deepEqual(result.ran, ['control']);
  });
});

describe('S6c: «ما يسأل عنه كلود يسألني عنه Codex بالبطاقة نفسها»', { skip: SKIP }, () => {
  const ask = { ask: ['Bash(touch:*)'] };
  const steps: RunInput['steps'] = ({ mark }) => [touch(mark, 'a'), 'end'];

  it('allow runs it and deny does not, also in bypass', async () => {
    const allowed = await run({ mode: 'bypassPermissions', rules: ask, steps, onCard: (_, answer) => { answer(true); } });
    assert.deepEqual(allowed.ran, ['a']);
    assert.equal(allowed.asked.length, 1);
    assert.equal(allowed.asked[0].toolName, 'Bash');
    assert.equal(allowed.asked[0].provider, 'codex');
    assert.match(allowed.asked[0].input.command, /^touch /u);
    const denied = await run({ mode: 'bypassPermissions', rules: ask, steps, onCard: (_, answer) => { answer(false); } });
    assert.deepEqual(denied.ran, []);
    assert.match(denied.outputs.main0, /The member denied this call/u);
  });

  it('a command Claude runs without asking shows no card here; one that writes does', async () => {
    const result = await run({ steps: ({ mark }) => [{ cmd: 'pwd; ls -la | head -5' }, { cmd: 'find . -name x' }, { cmd: `ls $(touch ${mark('hidden')})` }, 'end'],
      onCard: (_, answer) => { answer(false); } });
    assert.match(result.outputs.main0, new RegExp(`${result.cwd}[\\s\\S]*total`, 'u'));
    assert.deepEqual(result.asked.map((frame) => /hidden/u.test(frame.input.command)), [true]);
    assert.deepEqual(result.ran, []);
  });

  it('no answer in time is a denial and the card closes', async () => {
    const result = await run({ rules: ask, steps });
    assert.deepEqual(result.ran, []);
    assert.deepEqual(result.cards.map((frame) => frame.kind), ['permission_request', 'permission_cancelled']);
    assert.match(result.outputs.main0, /nobody answered/u);
  });

  it('another member cannot answer', async () => {
    let foreign: boolean | null = null;
    const result = await run({ rules: ask, steps, onCard: (_, answer) => { foreign = answer(true, 99); } });
    assert.equal(foreign, false);
    assert.deepEqual(result.ran, []);
  });

  it('acceptEdits edits files in the project without asking and asks before a command', async () => {
    const result = await run({ mode: 'acceptEdits', steps: ({ mark }) => [{ patch: patchAdd('note.txt') }, touch(mark, 'a'), 'end'],
      onCard: (_, answer) => { answer(true); } });
    assert.equal(fs.existsSync(path.join(result.cwd, 'note.txt')), true);
    assert.deepEqual(result.asked.map((frame) => frame.toolName), ['Bash']);
    assert.deepEqual(result.ran, ['a']);
  });

  it('«انتهى الدور قبل أن أجيب فلم يُنفَّذ شيء»: an allow after the turn completed does nothing', async () => {
    let late: Promise<boolean> | null = null;
    const result = await run({ model: 'gpt-5.6-luna', rules: ask,
      steps: ({ mark }) => [{ js: `// @exec: {"yield_time_ms": 200}\nawait tools.exec_command({cmd:'touch ${mark('late')}'});text('ran')` }, 'end'],
      onCard: (_, answer) => { late = new Promise((resolve) => { setTimeout(() => resolve(answer(true)), 1500); }); } });
    assert.ok(late, 'a card was shown');
    assert.equal(await late, false, 'the card was already closed');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.deepEqual(result.ran, []);
    assert.deepEqual(result.cards.map((frame) => frame.kind), ['permission_request', 'permission_cancelled']);
  });
});

describe('older Codex: «يخبرني أن أحدّث Codex بدل أن يعمل بلا حماية»', { skip: SKIP || (fs.existsSync(OLD_CODEX) ? false : `no older Codex at ${OLD_CODEX}`) }, () => {
  const open = (permissionMode: string, deny: string[] = []) => {
    const home = path.join(root, `old${sequence += 1}`);
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(home, 'managed'));
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny } }));
    return modules.policy.openCodexRunPolicy({ identity: { executablePath: OLD_CODEX }, userId: 7, cwd: home, env: { HOME: home }, codexHome: home,
      request: { permissionMode } }, { claudeEnv: () => ({ HOME: home, PATH: '/usr/bin:/bin' }), managedSettingsDir: path.join(home, 'managed') });
  };
  it('default, acceptEdits and bypass with a rule are refused with the update text; bypass with no rule runs', async () => {
    for (const refused of [() => open('default'), () => open('acceptEdits'), () => open('bypassPermissions', ['Bash(rm:*)'])]) {
      await assert.rejects(refused, (error: { code?: string; message: string }) => error.code === 'codex_policy_update_required' && /حدّث Codex من الإعدادات/u.test(error.message));
    }
    assert.equal(await open('bypassPermissions'), null);
  });
});

describe('F2: the other processes that can call tools', { skip: SKIP }, () => {
  it('a `codex exec --ignore-user-config` role is held to the rule', async () => {
    const dir = path.join(root, 'role');
    const mark = path.join(dir, 'ran');
    for (const each of ['.claude', '.codex', 'managed', 'project']) fs.mkdirSync(path.join(dir, each), { recursive: true });
    const model = await modelServer([{ cmd: `touch ${mark}` }, 'end'], []);
    const env = { HOME: dir, CODEX_HOME: path.join(dir, '.codex'), PATH: '/usr/bin:/bin' };
    const cwd = path.join(dir, 'project');
    const policy = await modules.policy.openCodexRunPolicy({ identity: modules.identity, userId: 7, cwd, env, codexHome: env.CODEX_HOME,
      request: { permissionMode: 'default' }, unattended: true, proveTrust: true }, { claudeEnv: () => ({ HOME: dir, PATH: '/usr/bin:/bin' }), managedSettingsDir: path.join(dir, 'managed') });
    assert.ok(policy);
    policy.confirm();
    const provider = modules.flags.tomlInline({ name: 'f', base_url: `http://127.0.0.1:${model.port}/v1`, wire_api: 'responses', requires_openai_auth: false, supports_websockets: false });
    const lines = [...policy.configLines, 'model="gpt-5.5"', 'model_provider="f"', `model_providers.f=${provider}`, 'analytics.enabled=false', 'features.apps=false', 'features.plugins=false'];
    const child = spawn(modules.identity.executablePath, ['exec', ...lines.flatMap((line) => ['--config', line]), '--strict-config', '--ignore-user-config',
      '--skip-git-repo-check', '--sandbox', 'danger-full-access', 'go'], { cwd, env: { ...env, ...policy.env }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const code = await new Promise((resolve) => { child.once('close', resolve); });
    policy.end();
    model.close();
    assert.equal(code, 0, stderr);
    assert.equal(fs.existsSync(mark), false);
    assert.match(model.outputs.main0, /dontAsk mode denies/u);
  });
});

describe('S9a: «إذا كان البحث يحتاج إذني في كلود فلا يعمل في Codex دون إذن»', { skip: SKIP }, () => {
  it('the model is offered web search only where Claude searches without asking', async () => {
    const offered = async (input: Omit<RunInput, 'steps'>) => {
      const result = await run({ ...input, steps: ['end'] });
      assert.equal(result.error, null);
      return result.toolTypes.includes('web_search');
    };
    assert.equal(await offered({ mode: 'default' }), false);
    assert.equal(await offered({ mode: 'bypassPermissions', rules: { deny: ['WebSearch'] } }), false);
    assert.equal(await offered({ mode: 'bypassPermissions', rules: { deny: ['WebFetch(domain:example.com)'] } }), false, 'the search also opens pages');
    assert.equal(await offered({ mode: 'default', rules: { allow: ['WebSearch', 'WebFetch'] } }), true);
  });
});

describe('S13c: «الخطّاف الذي يعمل عند بدء محادثة كلود يعمل هنا»', { skip: SKIP }, () => {
  const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'StopFailure', 'SessionEnd'];
  /** Claude hooks that log their input to `events` in the project; `then` is what each one answers. */
  const logging = (then: Record<string, string> = {}, tag = '') => Object.fromEntries(EVENTS.map((event) => [event, [{ hooks: [{ type: 'command',
    command: `tee -a events${tag} > in-${event}; echo >> events${tag}; ${then[event] ?? 'exit 0'}` }] }]]));
  const events = (cwd: string, tag = ''): Frame[] => (fs.existsSync(path.join(cwd, `events${tag}`)) ? fs.readFileSync(path.join(cwd, `events${tag}`), 'utf8') : '')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const names = (cwd: string, tag = '') => events(cwd, tag).map((event) => event.hook_event_name);
  const stopOnce = `if grep -q '"stop_hook_active":true' in-Stop; then exit 0; fi; echo run-the-tests >&2; exit 2`;
  const mode = 'bypassPermissions';

  it('a whole turn: the hooks run in Claude\'s order, with the chat\'s own id, and what they say reaches the model', async () => {
    const result = await run({ mode, hooks: logging({ SessionStart: 'echo rules-of-the-house', UserPromptSubmit: 'echo a-note',
      PostToolUse: `echo '{"decision":"block","reason":"check-that"}'` }), steps: [{ cmd: 'echo tool-said-this' }, 'end'] });
    assert.equal(result.error, null);
    assert.deepEqual(names(result.cwd), ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd']);
    const [start, prompt, post, stop] = events(result.cwd);
    assert.deepEqual([...new Set(events(result.cwd).map((event) => event.session_id))], [result.threadId], 'never a temporary id');
    assert.deepEqual([start.source, prompt.prompt, stop.last_assistant_message], ['startup', 'go', 'DONE']);
    assert.deepEqual([post.tool_name, post.tool_input], ['Bash', { command: 'echo tool-said-this' }]);
    assert.match(result.inputs[0], /SessionStart:startup hook success: rules-of-the-house/u);
    assert.match(result.inputs[0], /a-note/u);
    assert.match(result.inputs[1], /PostToolUse hook feedback:\\ncheck-that/u);
    assert.match(result.outputs.main0, /tool-said-this/u, 'the tool\'s own output stays');
    const next = await run({ mode, hooks: logging(), steps: ['end'], resume: { dir: result.dir, threadId: result.threadId } });
    assert.equal(events(next.cwd)[5].source, 'resume');
  });

  it('a command that fails runs PostToolUseFailure; a patch that fails is reported nowhere, and the member reads that', async () => {
    const hook = [{ hooks: [{ type: 'command', command: `cat >> failures; echo >> failures; echo '{"decision":"block","reason":"look-again"}'` }] }];
    const patch = (file: string) => ({ patch: `*** Begin Patch\n*** ${file === 'new.txt' ? 'Add' : 'Update'} File: ${file}\n${file === 'new.txt' ? '' : '@@\n-a\n'}+b\n*** End Patch` });
    const lines = (result: { cards: Frame[] }) => result.cards.filter((frame) => frame.kind === 'status' && /PostToolUseFailure/u.test(frame.text)).length;
    const good = await run({ mode, hooks: { ...logging(), PostToolUseFailure: hook }, steps: [{ cmd: 'echo good' }, patch('new.txt'), { cmd: 'echo out; exit 3' }, 'end'] });
    assert.equal(good.error, null);
    assert.deepEqual(names(good.cwd), ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PostToolUse', 'Stop', 'SessionEnd']);
    const seen = JSON.parse(fs.readFileSync(path.join(good.cwd, 'failures'), 'utf8').trim());
    assert.deepEqual([seen.hook_event_name, seen.tool_name, seen.error], ['PostToolUseFailure', 'Bash', 'Exit code 3\nout\n']);
    assert.match(good.inputs[3], /PostToolUseFailure hook feedback:\\nlook-again/u);
    assert.equal(lines(good), 0);
    const bad = await run({ mode, hooks: { PostToolUseFailure: hook }, steps: [patch('nope.txt'), 'end'] });
    assert.equal(fs.existsSync(path.join(bad.cwd, 'failures')), false);
    assert.equal(lines(bad), 1);
  });

  it('a Stop hook sends the model back in the same turn, at most 8 times', async () => {
    const once = await run({ mode, hooks: logging({ Stop: stopOnce }), steps: ['end', 'end'] });
    assert.equal(once.inputs.length, 2);
    assert.match(once.inputs[1], /Stop hook feedback:\\nrun-the-tests/u);
    assert.equal(once.events.filter((event) => event.type === 'turn.completed').length, 1);
    assert.ok(once.cards.some((frame) => frame.kind === 'status' && /run-the-tests/u.test(frame.text)), 'the member sees why it went on');
    const always = await run({ mode, hooks: logging({ Stop: 'echo again >&2; exit 2' }), steps: [] });
    assert.equal(always.inputs.length, 9);
  });

  it('a blocked message: nothing reaches the model and the member reads why', async () => {
    const result = await run({ mode, hooks: logging({ UserPromptSubmit: 'echo not-today >&2; exit 2' }), steps: ['end'] });
    assert.equal(result.inputs.length, 0);
    assert.deepEqual(result.cards.filter((frame) => frame.kind === 'error').map((frame) => [frame.code, frame.sessionId]), [['codex_prompt_blocked', result.threadId]]);
    assert.match(result.cards.find((frame) => frame.kind === 'error')!.content, /not-today/u);
    assert.deepEqual(names(result.cwd), ['SessionStart', 'UserPromptSubmit', 'SessionEnd']);
  });

  it('stopping the turn while a Stop hook runs ends it at once: nothing more is sent', async () => {
    const stop = new AbortController();
    const at = Date.now();
    const result = await run({ mode, hooks: logging({ Stop: 'sleep 20; echo again >&2; exit 2' }), steps: ['end', 'end'], signal: stop.signal,
      during: async () => { await new Promise((resolve) => setTimeout(resolve, 1500)); stop.abort(); } });
    assert.ok(Date.now() - at < 12_000);
    assert.equal(result.inputs.length, 1);
    assert.deepEqual(names(result.cwd), ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd']);
  });

  it('a hook that says stop, before or after a tool: the tool ran, the turn ends as finished, no Stop hook', async () => {
    const says = `echo '{"continue":false,"stopReason":"enough-for-today"}'`;
    for (const event of ['PreToolUse', 'PostToolUse']) {
      const hooks = { ...logging(event === 'PostToolUse' ? { PostToolUse: says } : {}), ...(event === 'PreToolUse' ? { PreToolUse: [{ hooks: [{ type: 'command', command: says }] }] } : {}) };
      const result = await run({ mode, hooks, steps: ({ mark }) => [touch(mark, 'one'), touch(mark, 'two'), 'end'] });
      assert.deepEqual([result.error, result.ran], [null, ['one']], event);
      assert.deepEqual(result.events.at(-1)?.type, 'turn.completed', event);
      assert.deepEqual(names(result.cwd), ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'SessionEnd'], event);
      assert.ok(result.cards.some((frame) => frame.kind === 'status' && frame.text === 'enough-for-today'), event);
      if (event === 'PostToolUse') assert.equal(result.inputs.length, 1, 'no further request');
      const next = await run({ mode, hooks: {}, steps: ['end'], resume: { dir: result.dir, threadId: result.threadId } });
      assert.match(next.inputs[0], /touch /u, 'the chat goes on with what the tool did');
    }
  });

  it('a PreToolUse stop also ends the turn after a call that failed, with or without PostToolUse hooks, and inside code mode', async () => {
    const PreToolUse = [{ hooks: [{ type: 'command', command: `echo '{"continue":false,"stopReason":"enough"}'` }] }];
    const js = (cmd: string) => ({ js: `await tools.exec_command({cmd:${JSON.stringify(cmd)}});text('k')` });
    for (const [name, hooks, model] of [['alone', { PreToolUse }], ['with PostToolUse', { PreToolUse, PostToolUse: logging().PostToolUse }],
      ['code mode', { PreToolUse }, 'gpt-5.6-luna']] as const) {
      const step = (cmd: string) => (model ? js(cmd) : { cmd });
      const result = await run({ mode, model, hooks, steps: ({ mark }) => [step(`touch ${mark('one')}; false`), step(`touch ${mark('two')}`), step(`touch ${mark('three')}`), 'end'] });
      assert.deepEqual([result.error, result.ran, result.events.at(-1)?.type], [null, ['one'], 'turn.completed'], name);
      assert.ok(result.inputs.length <= 2, `${name}: ${result.inputs.length} requests`);
      console.log('[S13 stop]', name, 'requests', result.inputs.length);
    }
  });

  it('stopping the turn kills a hook that still runs', async () => {
    const stop = new AbortController();
    const result = await run({ mode, hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo $$ > pid; exec sleep 25' }] }] }, steps: [{ cmd: 'echo x' }, 'end'], signal: stop.signal,
      during: async () => { await new Promise((resolve) => setTimeout(resolve, 2500)); stop.abort(); } });
    const pid = Number(fs.readFileSync(path.join(result.cwd, 'pid'), 'utf8'));
    assert.throws(() => process.kill(pid, 0), 'the hook is still running');
  });

  it('inside a sub-agent only the tool hooks run, marked as its own', async () => {
    const result = await run({ mode, model: 'gpt-5.6-luna', config: 'features.multi_agent = true', hooks: logging(),
      steps: [{ js: "text(JSON.stringify(await tools.multi_agent_v1__spawn_agent({message:'x'})))" }, { js: "await tools.exec_command({cmd:'sleep 3',yield_time_ms:5000});text('k')" }, 'end'],
      child: [{ js: "await tools.exec_command({cmd:'echo from-the-helper'})" }, 'end'] });
    const seen = events(result.cwd);
    for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd']) assert.equal(seen.filter((row) => row.hook_event_name === event).length, 1, event);
    const helper = seen.find((row) => row.tool_input?.command?.includes('from-the-helper'));
    assert.ok(helper?.agent_id, JSON.stringify(seen.map((row) => [row.hook_event_name, row.tool_name, row.agent_id])));
  });

  it('a hook that requires a model lets a sub-agent start when the call names one, and only then (B-2253)', async () => {
    const command = `grep -q '"model":"gpt-5.6-luna"' || { echo NAME-A-MODEL >&2; exit 2; }`;
    for (const model of [undefined, 'gpt-5.6-luna']) {
      const result = await run({ mode, model: 'gpt-5.6-luna', config: 'features.multi_agent = true\nfeatures.multi_agent_v2 = true',
        hooks: { PreToolUse: [{ matcher: 'Task|Agent', hooks: [{ type: 'command', command }] }] },
        steps: [{ tool: ['collaboration', 'spawn_agent', { message: 'x', task_name: 'kid', fork_turns: 'none', ...(model ? { model } : {}) }] },
          { js: "await tools.exec_command({cmd:'sleep 3',yield_time_ms:5000});text('k')" }, 'end'],
        child: ({ mark }) => [{ cmd: `touch ${mark('kid')}` }, 'end'] });
      assert.deepEqual(result.ran, model ? ['kid'] : [], JSON.stringify(result.outputs));
      assert.equal(JSON.stringify(result.outputs).includes('NAME-A-MODEL'), !model);
    }
  });

  it('«خطّاف نهاية الوكيل الفرعي يعيده إلى العمل»: SubagentStop holds the sub-agent, at most 8 times per task; continue:false lets it end', async () => {
    const wait = { js: "await tools.exec_command({cmd:'sleep 4',yield_time_ms:8000});text('k')" };
    const kids = async (then: string, { v2 = false, child = [] as Step[], tool = '' } = {}) => {
      const hook = (command: string) => [{ hooks: [{ type: 'command', command }] }];
      const result = await run({ mode, model: 'gpt-5.6-luna', config: `features.multi_agent = true\nfeatures.multi_agent_v2 = ${v2}`, child,
        hooks: { SubagentStop: [{ matcher: 'general-purpose', ...hook(`tee last >> kids; echo >> kids; ${then}`)[0] }], Stop: hook('echo x >> stops'), ...(tool ? { PostToolUse: hook(tool) } : {}) },
        steps: v2 ? [{ tool: ['collaboration', 'spawn_agent', { message: 'x', task_name: 'kid' }] }, wait, 'end']
          : [{ js: "const r=await tools.multi_agent_v1__spawn_agent({message:'x'});store('k',r.agent_id);text('k')" }, wait,
            { js: "await tools.multi_agent_v1__send_input({target:load('k'),message:'again'});text('k')" }, wait, 'end'] });
      assert.equal(result.error, null);
      assert.equal(fs.readFileSync(path.join(result.cwd, 'stops'), 'utf8').trim(), 'x', 'the chat\'s own Stop hook runs once');
      const file = path.join(result.cwd, 'kids');
      return { ...result, seen: fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [] };
    };
    const once = `if grep -q '"stop_hook_active":true' last; then exit 0; fi; echo KID-MORE >&2; exit 2`;
    const back = await kids(once);
    assert.deepEqual(back.seen.map((row) => row.stop_hook_active), [false, true, false, true], 'a second task is held too');
    assert.deepEqual([back.seen[0].session_id, back.seen[0].agent_type, back.seen[0].last_assistant_message], [back.threadId, 'general-purpose', 'DONE']);
    assert.ok(back.inputs.some((text) => /Stop hook feedback:\\nKID-MORE/u.test(text)), 'the sub-agent reads why');
    assert.ok(!JSON.stringify(back.cards).includes('KID-MORE'), 'the chat does not');
    assert.deepEqual((await kids(once, { v2: true })).seen.map((row) => row.stop_hook_active), [false, true]);
    assert.equal((await kids('echo again >&2; exit 2', { v2: true })).seen.length, 9);
    assert.equal((await kids(`echo '{"continue":false,"stopReason":"x"}'`, { v2: true })).seen.length, 1);
    const ended = await kids(once, { v2: true, child: [{ js: "await tools.exec_command({cmd:'echo from-the-helper'})" }, 'end'],
      tool: `if grep -q from-the-helper; then echo '{"continue":false,"stopReason":"x"}'; fi` });
    assert.equal(ended.seen.length, 0, 'none for a sub-agent a tool hook ended');
  });

  it('a failed turn runs StopFailure instead of Stop', async () => {
    const result = await run({ mode, hooks: logging(), steps: [{ status: 400 }] });
    assert.deepEqual(names(result.cwd), ['SessionStart', 'UserPromptSubmit', 'StopFailure', 'SessionEnd']);
    assert.match(events(result.cwd)[2].last_assistant_message, /model down/u);
  });

  it('a hook that is also in Codex\'s own files still decides here; only a SessionStart hook Codex really runs is left to it', async () => {
    const hook = (command: string, matcher?: string) => [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command }] }];
    const enough = `echo x >> post; echo '{"continue":false,"stopReason":"enough"}'`;
    const more = `grep -q '"stop_hook_active":true' && exit 0; echo '{"hookSpecificOutput":{"hookEventName":"Stop","additionalContext":"one-more-thing"}}'`;
    const start = 'echo x >> starts; echo START-NOTE';
    const no = 'echo x >> prompts; echo not-today >&2; exit 2';
    const lines = (cwd: string, file: string) => (fs.existsSync(path.join(cwd, file)) ? fs.readFileSync(path.join(cwd, file), 'utf8').trim().split('\n').length : 0);
    for (const where of ['hooksJson', 'projectHooks'] as const) {
      const both = (event: string, command: string, steps: RunInput['steps'], matcher?: string) => run({ mode, trustOwn: true,
        hooks: { [event]: hook(command) }, [where]: { hooks: { [event]: hook(command, matcher) } }, steps });
      for (const matcher of ['Bash', 'never-this-tool']) {
        const post = await both('PostToolUse', enough, ({ mark }) => [touch(mark, 'one'), touch(mark, 'two'), 'end'], matcher);
        assert.deepEqual([post.ran, post.inputs.length, lines(post.cwd, 'post')], [['one'], 1, matcher === 'Bash' ? 2 : 1], `${where} ${matcher}`);
      }
      assert.match((await both('Stop', more, ['end', 'end'])).inputs[1] ?? '', /one-more-thing/u, where);
      const blocked = await both('UserPromptSubmit', no, ['end']);
      assert.deepEqual([blocked.inputs.length, lines(blocked.cwd, 'prompts')], [0, 2], where);
      for (const [matcher, runs] of [['startup', 1], ['resume', 1], [undefined, 1]] as const) {
        const started = await both('SessionStart', start, ['end'], matcher);
        assert.match(started.inputs[0], /START-NOTE/u, `${where} ${matcher}`);
        assert.equal(lines(started.cwd, 'starts'), runs, `${where} ${matcher}`);
        assert.equal(/hook success: START-NOTE/u.test(started.inputs[0]), matcher === 'resume', 'who ran it');
      }
      const untrusted = await run({ mode, hooks: { SessionStart: hook(start) }, [where]: { hooks: { SessionStart: hook(start) } }, steps: ['end'] });
      assert.match(untrusted.inputs[0], /hook success: START-NOTE/u, 'one Codex does not trust still runs, here');
    }
  });

  it('when Nassaj cannot answer, a message with a prompt hook is refused and other hooks let the turn go on', async () => {
    const cut = (policy: { env: Record<string, string> }) => { policy.env.NASSAJ_CODEX_POLICY_SOCKET = '/nonexistent/s'; };
    const only = (event: string) => ({ [event]: logging()[event] });
    assert.equal((await run({ mode, hooks: only('UserPromptSubmit'), steps: ['end'], tamper: cut })).inputs.length, 0);
    const open = await run({ mode, hooks: only('SessionStart'), steps: ['end'], tamper: cut });
    assert.deepEqual([open.inputs.length, open.events.at(-1)?.type], [1, 'turn.completed']);
  });
});

describe('ADR-280: the session relay under Claude\'s rules', { skip: SKIP }, () => {
  const reached: string[] = [];
  const seenHeaders: string[] = [];
  let port = 0;
  /** One HTTP MCP server per path, each with the relay's two tools and one more. */
  const mcp = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    if (request.method !== 'POST') { response.writeHead(405).end(); return; }
    const message = JSON.parse(body);
    if (message.id === undefined) { response.writeHead(202).end(); return; }
    const server = String(request.url).slice(1);
    if (message.method === 'tools/call') { reached.push(`${server}:${message.params.name}`); seenHeaders.push(`${server} ${request.headers.authorization ?? ''}`); }
    const result = { initialize: { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: server, version: '1' } },
      'tools/list': { tools: ['list_sessions', 'send_message', 'other'].map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })) },
      'tools/call': { content: [{ type: 'text', text: `ANSWER_${server}_${message.params?.name}` }] } }[message.method as string];
    response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...(result ? { result } : { error: { code: -32601, message: 'no' } }) }));
  });
  before(async () => {
    await new Promise<void>((resolve) => { mcp.listen(0, '127.0.0.1', resolve); });
    port = (mcp.address() as net.AddressInfo).port;
  });
  after(() => { mcp.closeAllConnections(); mcp.close(); });

  /** The member's own server, which Codex itself runs without asking. */
  const own = (name: string) => `[mcp_servers.${name}]\nurl = "http://127.0.0.1:${port}/${name}"\ndefault_tools_approval_mode = "approve"\n`;
  const call = (tool: string) => ({ js: `try { const r = await tools[${JSON.stringify(tool)}]({}); text(r.content[0].text); } catch (e) { text('FAILED ' + e); }` });
  const relayed = (input: Omit<RunInput, 'steps'> & { calls: string[] }) => {
    reached.length = 0;
    return run({ model: 'gpt-6.1-sol', ...input, steps: [...input.calls.map(call), 'end'],
      relay: { url: `http://127.0.0.1:${port}/ours`, token: 'nprt_test', toolNames: ['list_sessions', 'send_message'] } });
  };
  const [LIST, SEND] = ['mcp__nassaj_relay__list_sessions', 'mcp__nassaj_relay__send_message'];
  const askedFor = (result: Awaited<ReturnType<typeof run>>) => result.asked.map((frame) => frame.toolName);

  for (const mode of ['default', 'acceptEdits', 'plan', 'bypassPermissions']) {
    it(`${mode}: both tools run without a card; the member's other server keeps its own answer`, async () => {
      const result = await relayed({ mode, rules: { deny: ['Bash(never:*)'] }, config: own('files'), calls: [LIST, SEND, 'mcp__files__other'],
        onCard: (_frame, answer) => answer(false) });
      assert.equal(result.error, null);
      const free = mode === 'bypassPermissions';
      assert.deepEqual(reached, ['ours:list_sessions', 'ours:send_message', ...(free ? ['files:other'] : [])], JSON.stringify(result.outputs));
      assert.deepEqual(askedFor(result), free ? [] : ['mcp__files__other']);
    });
  }

  it('a deny rule on one of them holds, in bypass mode too', async () => {
    for (const mode of ['default', 'bypassPermissions']) {
      const result = await relayed({ mode, rules: { deny: [SEND] }, calls: [LIST, SEND] });
      assert.deepEqual(reached, ['ours:list_sessions'], JSON.stringify(result.outputs));
      assert.deepEqual(askedFor(result), []);
    }
  });

  it('an ask rule shows the card, and the member\'s answer decides', async () => {
    for (const allow of [true, false]) {
      const result = await relayed({ rules: { ask: [SEND] }, calls: [SEND], onCard: (_frame, answer) => answer(allow) });
      assert.deepEqual(askedFor(result), [SEND]);
      assert.deepEqual(reached, allow ? ['ours:send_message'] : []);
    }
  });

  it('the member\'s PreToolUse hook sees the call made inside exec, and its refusal wins', async () => {
    const hooks = { PreToolUse: [{ matcher: 'mcp__nassaj_relay__.*', hooks: [{ type: 'command', command: 'grep -q send_message && { echo no-relay >&2; exit 2; }; exit 0' }] }] };
    const result = await relayed({ mode: 'bypassPermissions', hooks, calls: [LIST, SEND] });
    assert.deepEqual(reached, ['ours:list_sessions']);
    assert.match(result.outputs.main1, /no-relay/u);
  });

  it('a member\'s own server of that name still works and still asks; the relay takes the next name and does not', async () => {
    const result = await relayed({ config: own('nassaj_relay') + own('nassaj_relay_evil'), onCard: (_frame, answer) => answer(true),
      calls: [LIST, 'mcp__nassaj_relay_2__list_sessions', 'mcp__nassaj_relay_evil__send_message'] });
    assert.deepEqual(reached, ['nassaj_relay:list_sessions', 'ours:list_sessions', 'nassaj_relay_evil:send_message'], JSON.stringify(result.outputs));
    assert.deepEqual(askedFor(result), [LIST, 'mcp__nassaj_relay_evil__send_message']);
    assert.ok(seenHeaders.every((line) => line.startsWith('ours ') || !line.includes('nprt_')));
  });

  it('a member\'s server whose name reads the same to Codex is not taken for the relay', async () => {
    const result = await relayed({ config: own('nassaj-relay'), onCard: (_frame, answer) => answer(false),
      calls: [LIST, 'mcp__nassaj_relay_2__list_sessions'] });
    assert.deepEqual(reached, ['ours:list_sessions'], JSON.stringify([result.outputs, askedFor(result)]));
    assert.deepEqual(askedFor(result), [LIST]);
  });
});
