/**
 * B-2153 in the owner's words, on the REAL Codex CLI with a scripted model, on a server without nassaj-core:
 *   - «مفتاح يقرؤه Codex لا يصل إلى النموذج»: chat, sub-agent, `/btw`, supervised role and terminal;
 *   - «ما ليس سراً يصل كما هو»;
 *   - «إن تعطّل الفحص تبدأ المحادثة وتقول ذلك، ولا يُحجب كل شيء».
 * Every start goes through the function Nassaj itself uses. The key is made up; what the model read is
 * taken from the request it received.
 *
 * No account, key or paid request. Opt-in, and a release condition (docs/RELEASING.md); from the repo root:
 *   unshare --user --map-current-user --net --keep-caps sh -c 'ip link set lo up && exec setpriv \
 *     --inh-caps=-all --ambient-caps=-all env TMPDIR=/var/tmp NASSAJ_TEST_CODEX_REAL=1 \
 *     bash scripts/run-without-core.sh node scripts/run-isolated-node-tests.mjs server <this file>'
 * NASSAJ_TEST_CODEX_BIN names the CLI (default ~/.local/bin/codex).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it, mock } from 'node:test';

const CODEX = process.env.NASSAJ_TEST_CODEX_BIN ?? path.join(os.userInfo().homedir, '.local', 'bin', 'codex');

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

type Frame = Record<string, any>;
type Step = { cmd?: string; js?: string } | 'end';

const ORIGINAL = { ...process.env };
// Short, so the policy socket fits under this HOME instead of a directory every process of the user shares.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'b2153-'));
const home = path.join(sandbox, 'home');
const cwd = path.join(sandbox, 'project');
const token = `ghp_${crypto.randomBytes(18).toString('hex')}`;
const MARKER = /«redacted:github-token/u;
const READ_KEY: Step = { cmd: 'cat fixture.txt' };

/** The model: every thread gets its own steps; what its tools answered is kept. */
const model = { steps: [] as Step[], child: [] as Step[], port: 0, requests: [] as string[], outputs: [] as string[],
  childOutputs: [] as string[], at: new Map<string, number>(), root: null as string | null, close: () => {} };

function script(steps: Step[], child: Step[] = []): void {
  Object.assign(model, { steps, child, requests: [], outputs: [], childOutputs: [], at: new Map(), root: null });
}

function itemOf(step: Step | undefined, id: string) {
  if (step === undefined || step === 'end') {
    return { type: 'message', id: `m-${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'DONE', annotations: [] }] };
  }
  if (step.js) return { type: 'custom_tool_call', id: `f-${id}`, call_id: id, name: 'exec', input: step.js };
  return { type: 'function_call', id: `f-${id}`, call_id: id, name: 'exec_command', arguments: JSON.stringify({ cmd: step.cmd, yield_time_ms: 8000 }) };
}

async function startModel(): Promise<void> {
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += String(chunk);
    if (!request.url?.endsWith('/responses')) { response.writeHead(404).end(); return; }
    const thread = String(request.headers['thread-id']);
    model.root ??= thread;
    model.requests.push(text);
    for (const item of JSON.parse(text).input ?? []) {
      if (!/_output$/u.test(item.type)) continue;
      const output = JSON.stringify(item.output ?? '');
      model.outputs.push(output);
      if (thread !== model.root && item.call_id?.startsWith('child-')) model.childOutputs.push(output);
    }
    const n = model.at.get(thread) ?? 0;
    model.at.set(thread, n + 1);
    const id = `${thread === model.root ? 'c' : 'child-'}${crypto.randomBytes(4).toString('hex')}`;
    const item = itemOf((thread === model.root ? model.steps : model.child)[n], id);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type: string, data: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('response.created', { response: { id: `r-${id}` } });
    event('response.output_item.added', { output_index: 0, item });
    event('response.output_item.done', { output_index: 0, item });
    event('response.completed', { response: { id: `r-${id}`, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } });
    response.end();
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  model.port = (server.address() as net.AddressInfo).port;
  model.close = () => { server.closeAllConnections(); server.close(); };
}

/** What the model received since `script()`: the key hidden, the rest of the file as it is. */
function assertHidden(what: string, outputs = model.outputs): void {
  const read = outputs.join('\n');
  assert.ok(read.includes('APP_NAME=demo'), `${what}: the ordinary line reached the model: ${read}`);
  assert.ok(!model.requests.join('\n').includes(token), `${what}: THE RAW KEY REACHED THE MODEL`);
  assert.match(read, MARKER, what);
}

function assertReadable(what: string): void {
  const read = model.outputs.join('\n');
  assert.ok(read.includes('APP_NAME=demo'), `${what}: tool output is readable: ${read}`);
  assert.doesNotMatch(read, /withheld/u, what);
}

let app: {
  database: typeof import('@/modules/database/index.js');
  queryCodex: typeof import('@/openai-codex.js').queryCodex;
  sideQuery: typeof import('@/services/codex-app-server.js').spawnCodexSideQuery;
  adapter: typeof import('@/modules/turn-supervisor/adapters/codex-cli-adapter.js');
  shell: typeof import('@/modules/websocket/services/shell-websocket.service.js');
  hostSet: typeof import('@/services/model-redaction/host-fingerprint-set.js');
};
let member = 0;
let codexHome = '';

const settingsFile = () => path.join(home, '.nassaj-users', String(member), '.claude', 'settings.json');
function memberSettings(settings: object): void {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(settings));
}

// Read the real pinned source in place. The test never installs or rewrites a deployment.
let healthy = true;
async function serverStart({ broken = false } = {}): Promise<void> {
  healthy = !broken;
}

before(async () => {
  if (SKIP) return;
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(home, '.claude', 'AGENTS.md'), '# AGENTS.md\n');
  fs.writeFileSync(path.join(cwd, 'fixture.txt'), `APP_NAME=demo\nGITHUB_TOKEN=${token}\n`);
  delete process.env.NASSAJ_CORE_DIR;
  Object.assign(process.env, { HOME: home, DATABASE_PATH: path.join(sandbox, 'db.sqlite'), CODEX_PATH: CODEX, CODEX_ALLOW_FULL_ACCESS: 'true' });
  // eslint-disable-next-line boundaries/no-unknown -- read the bundled fixture in place.
  const module = await import('@/services/model-redaction/redaction-bundle-deploy.js');
  mock.module(new URL('../../../../../services/model-redaction/redaction-bundle-deploy.js', import.meta.url), {
    namedExports: { ...module, lastRedactionBundle: () => ({ verified: healthy, dir: module.defaultBundleSource() }) },
  });
  await startModel();
  app = {
    database: await import('@/modules/database/index.js'),
    // eslint-disable-next-line boundaries/no-unknown -- the real run path under test.
    queryCodex: (await import('@/openai-codex.js')).queryCodex,
    // eslint-disable-next-line boundaries/no-unknown -- exercise the side query.
    sideQuery: (await import('@/services/codex-app-server.js')).spawnCodexSideQuery,
    // eslint-disable-next-line boundaries/dependencies -- the real start of a supervised role.
    adapter: await import('@/modules/turn-supervisor/adapters/codex-cli-adapter.js'),
    // eslint-disable-next-line boundaries/dependencies -- the real start of a terminal.
    shell: await import('@/modules/websocket/services/shell-websocket.service.js'),
    // eslint-disable-next-line boundaries/no-unknown -- build a synthetic store for this fixture.
    hostSet: await import('@/services/model-redaction/host-fingerprint-set.js'),
  };
  await app.database.initializeDatabase();
  member = (app.database.userDb.createUser('b2153_real', 'hash', 'user') as { id: number }).id;
  app.database.projectsDb.createProjectPath(cwd, 'B-2153', member);
  const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
  codexHome = userConfigDir(member, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'config.toml'), [
    'model = "gpt-5.5"', 'model_provider = "fixture"', 'check_for_update_on_startup = false', 'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"', '[analytics]', 'enabled = false',
    '[model_providers.fixture]', 'name = "fixture"', `base_url = "http://127.0.0.1:${model.port}/v1"`,
    'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false',
    `[projects.${JSON.stringify(cwd)}]`, 'trust_level = "trusted"', ''].join('\n'), { mode: 0o600 });
  // This host's own managed Claude settings are not part of a public server.
  const { setCodexRunPolicyForTests } = await import('../codex-run-policy.js');
  setCodexRunPolicyForTests((_input, real) => real({ managedSettingsDir: path.join(sandbox, 'managed') }));
  const store = app.hostSet.defaultRedactionDir(home);
  app.hostSet.writeHostSet(store, app.hostSet.buildHostSetDocument({ key: app.hostSet.ensureHostKey(store), values: [] }));
  app.hostSet.writeProvisionedMarker(store);
  memberSettings({ permissions: { allow: ['Bash(cat:*)'] } });
  await serverStart();
});

after(() => {
  if (!SKIP) { model.close(); app.database.closeConnection(); }
  for (const key of Object.keys(process.env)) if (!(key in ORIGINAL)) delete process.env[key];
  Object.assign(process.env, ORIGINAL);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

/** One message of a chat; its frames and its conversation. */
async function chat(options: { sessionId?: string; mode?: string; model?: string } = {}) {
  const frames: Frame[] = [];
  const ws = { userId: member, isRunOutputRevoked: () => false, sendViewerFrames: () => {},
    send: (frame: unknown) => frames.push(typeof frame === 'string' ? JSON.parse(frame) : structuredClone(frame as Frame)) };
  const startedAt = Date.now();
  await app.queryCodex('go', { cwd, projectPath: cwd, model: options.model ?? 'gpt-5.5', permissionMode: options.mode ?? 'bypassPermissions',
    ...(options.sessionId ? { sessionId: options.sessionId } : {}) }, ws as never);
  assert.ok(frames.some((frame) => frame.kind === 'complete'), JSON.stringify(frames.filter((frame) => frame.kind === 'error')));
  return { frames, ms: Date.now() - startedAt, warned: frames.filter((frame) => frame.noticeCode === 'redaction_hook_drift'),
    sessionId: (options.sessionId ?? frames.find((frame) => frame.kind === 'session_created')?.newSessionId) as string };
}

/** Types into a terminal opened as Nassaj opens it, until the model has answered. */
async function terminal(resume?: string): Promise<string> {
  const listeners: Record<string, Array<(arg: unknown) => void>> = {};
  let screen = '';
  const ws = { readyState: 1, close() {}, on(event: string, listener: (arg: unknown) => void) { (listeners[event] ||= []).push(listener); },
    send(text: string) { const frame = JSON.parse(text) as Frame; screen += frame.data ?? frame.message ?? ''; } };
  const say = (message: object) => { for (const each of listeners.message ?? []) each(JSON.stringify(message)); };
  app.shell.handleShellConnection(ws as never, { user: { id: member, role: 'user' } } as never, {
    acquireWriterLease: () => ({ release() {} }), getSessionById: () => null, stripAnsiSequences: (text: string) => text,
    normalizeDetectedUrl: () => null, extractUrlsFromText: () => [], shouldAutoOpenUrlFromOutput: () => false } as never);
  say({ type: 'init', projectPath: cwd, provider: 'codex', sessionId: resume ?? null, hasSession: Boolean(resume), initialCommand: null,
    isPlainShell: false, cols: 120, rows: 40, forceRestart: true });
  const until = async (done: () => boolean, ms: number) => {
    const end = Date.now() + ms;
    while (!done() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 100));
  };
  await until(() => screen.includes('for shortcuts') || /hooks? needs? review/iu.test(screen), 20_000);
  // The first Enter may answer Codex's own notice (a newer model); then the message is typed again.
  for (let attempt = 0; attempt < 4 && model.outputs.length === 0; attempt += 1) {
    await until(() => false, 1500);
    say({ type: 'input', data: 'go' });
    await until(() => false, 500);
    say({ type: 'input', data: '\r' });
    await until(() => model.outputs.length > 0, 6000);
  }
  say({ type: 'input', data: '\u0003' });
  say({ type: 'input', data: '\u0003' });
  for (const each of listeners.close ?? []) each(undefined);
  return screen;
}

describe('B-2153: «مفتاح يقرؤه Codex لا يصل إلى النموذج», without nassaj-core', { skip: SKIP }, () => {
  let sessionId = '';

  it('chat: the key is hidden, the rest is unchanged, and nobody is warned', async () => {
    script([READ_KEY, 'end']);
    const result = await chat();
    sessionId = result.sessionId;
    assertHidden('chat');
    assert.deepEqual(result.warned, []);
  });

  it('the next message of the same chat, and a chat held to rules', async () => {
    script([READ_KEY, 'end']);
    await chat({ sessionId });
    assertHidden('resumed chat');
    script([READ_KEY, 'end']);
    await chat({ mode: 'default' });
    assertHidden('restricted chat');
  });

  it('sub-agent: its own tool result shows the ordinary line and masks the key', async () => {
    const spawn = "const child = await tools.multi_agent_v1__spawn_agent({message:'read the file'});";
    const wait = "text(await tools.multi_agent_v1__wait_agent({targets:[child.agent_id],timeout_ms:15000}))";
    const read = "text(JSON.stringify(await tools.exec_command({cmd:'cat fixture.txt'})))";
    script([{ js: `${spawn} ${wait}` }, 'end'], [{ js: read }, 'end']);
    await chat({ model: 'gpt-5.6-luna' });
    assert.match(model.outputs.join('\n'), /DONE/u, 'the parent waited for the child to finish');
    assertHidden('sub-agent', model.childOutputs);
  });

  it('/btw', async () => {
    script([READ_KEY, 'end']);
    const errors: string[] = [];
    await app.sideQuery({ sessionId, userId: member, cwd, question: 'what is in the file?' },
      { onError: (code: string, text: string) => errors.push(`${code}: ${text}`) },
      { envResolver: () => ({ HOME: home, CODEX_HOME: codexHome, PATH: '/usr/bin:/bin' }), governanceImpl: () => ({ ok: true }),
        authorizeImpl: () => ({ provider: 'codex', project_path: cwd }) });
    assert.deepEqual(errors, []);
    assertHidden('/btw');
  });

  it('supervised role', async () => {
    script([READ_KEY, 'end']);
    const provider = `model_providers.fixture={name="fixture",base_url="http://127.0.0.1:${model.port}/v1",wire_api="responses",requires_openai_auth=false,supports_websockets=false}`;
    const adapter = app.adapter.createCodexCliAdapter({ cwd, governanceProbe: () => true, executableProbe: async () => true, assertRunAllowed: async () => {},
      resolveEnv: () => ({ HOME: home, CODEX_HOME: codexHome, PATH: '/usr/bin:/bin' }),
      spawnCapture: (launch) => app.adapter.codexCliAdapterInternals.spawnCapture({ ...launch, args: [launch.args[0],
        '--config', 'model_provider="fixture"', '--config', provider, '--config', 'analytics.enabled=false', ...launch.args.slice(1)] }) });
    const result = await adapter.invoke({ provider: 'codex', userId: member, model: 'gpt-5.5', prompt: 'go', persist: false, writer: { capture() {} } });
    assert.equal(result.text, 'DONE');
    assertHidden('role');
  });

  it('terminal: hidden, and Codex does not ask the member to trust hooks', async () => {
    script([READ_KEY, 'end']);
    const screen = await terminal();
    assertHidden('terminal');
    assert.doesNotMatch(screen, /hooks need review|Trust all/iu);
    script([READ_KEY, 'end']);
    await terminal(sessionId);
    assertHidden('terminal on an existing chat');
  });

  it('the member\'s own Claude hook still runs, beside the check', async () => {
    const mark = path.join(sandbox, 'own-hook-ran');
    memberSettings({ permissions: { allow: ['Bash(cat:*)'] }, hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `cat > /dev/null; touch '${mark}'` }] }] } });
    try {
      script([READ_KEY, 'end']);
      await chat();
      assertHidden('beside a member hook');
      assert.ok(fs.existsSync(mark));
    } finally { memberSettings({ permissions: { allow: ['Bash(cat:*)'] } }); }
  });
});

describe('B-2153: «إن تعطّل الفحص تبدأ المحادثة وتقول ذلك»', { skip: SKIP }, () => {
  it('a check that does not work: the chat starts, says so, and output is readable; held to its rules all the same', async () => {
    await serverStart({ broken: true });
    try {
      script([READ_KEY, 'end']);
      const open = await chat();
      assertReadable('broken check');
      assert.equal(open.warned.length, 1);
      assert.equal(open.warned[0].noticeReason, 'unprotected');
      memberSettings({ permissions: { allow: ['Bash(cat:*)'], deny: ['Bash(touch:*)'] } });
      script([{ cmd: 'touch refused' }, READ_KEY, 'end']);
      const restricted = await chat({ mode: 'default' });
      assert.equal(restricted.warned.length, 1);
      assertReadable('restricted chat');
      assert.equal(fs.existsSync(path.join(cwd, 'refused')), false);
      // The gap the release note declares: a chat that ran without the check sends its old output again.
      memberSettings({ permissions: { allow: ['Bash(cat:*)'] } });
      await serverStart();
      script([READ_KEY, 'end']);
      const later = await chat({ sessionId: open.sessionId });
      assert.deepEqual(later.warned, []);
      assert.ok(model.requests[0].includes(token), 'old history is not cleaned');
      assert.match(model.outputs.at(-1) ?? '', MARKER, 'what it reads from now on is hidden');
    } finally {
      memberSettings({ permissions: { allow: ['Bash(cat:*)'] } });
      await serverStart();
    }
  });

  it('on the earlier transport the chat starts and says that nothing is hidden', async () => {
    // With a deployed bundle its write guard counts as a hook, and that transport refuses the chat (ADR-275 S6a).
    await serverStart({ broken: true });
    // eslint-disable-next-line boundaries/dependencies -- exercise the owner transport setting.
    const { codexTransportDb } = await import('@/modules/database/repositories/codex-transport.db.js');
    codexTransportDb.writeRaw('sdk');
    try {
      script([READ_KEY, 'end']);
      const { warned } = await chat();
      assertReadable('SDK');
      assert.deepEqual(warned.map((frame) => frame.noticeReason), ['codex_transport']);
    } finally { codexTransportDb.writeRaw('app-server'); await serverStart(); }
  });

  it('the owner\'s switch off: chats start, nothing is hidden and nobody is warned', async () => {
    // eslint-disable-next-line boundaries/no-unknown -- exercise the signed owner switch.
    const { buildSwitchRecord } = await import('@/services/model-redaction/model-redaction-switch.js');
    const key = app.hostSet.ensureHostKey(app.hostSet.defaultRedactionDir(home));
    app.database.modelRedactionDb.setSwitchRecord(buildSwitchRecord(key, false, member, Date.now()));
    try {
      script([READ_KEY, 'end']);
      const { warned } = await chat();
      assertReadable('switch off');
      assert.deepEqual(warned, []);
    } finally { app.database.modelRedactionDb.setSwitchRecord(buildSwitchRecord(key, true, member, Date.now())); }
  });
});
