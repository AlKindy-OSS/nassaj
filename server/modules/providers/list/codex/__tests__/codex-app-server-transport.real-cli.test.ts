/**
 * B-2038 stage 3 — the REAL Codex CLI, end to end through queryCodex, with the
 * owner's switch on `app-server` and then on `sdk` (reviewer conditions I-1, I-2,
 * event parity). No account, no key, no paid request: the member's Codex home
 * points at a loopback Responses fixture, and the test refuses to run unless the
 * process is in a loopback-only network namespace.
 *
 *   1. The real runtime-compat probe verifies `appServerTurn` on this release.
 *   2. With the switch on, the turn runs on `codex app-server` with nassaj-core's
 *      guards installed and trusted; the model asks for a tmpfs write and the
 *      tmpfs guard denies it (the file is never created).
 *   3. With the switch off and nothing Claude would stop (bypass, no rule), the same turn on `codex exec` gives the user the same
 *      conversation and cost frames.
 *   4. The same hooks untrusted refuse an App Server run before any model request.
 *   5. (stage 4) A member's steer sent while the real Codex works reaches the model in
 *      the same turn, once, and the bubble says delivered.
 *   6. (redaction parity) A secret in a tool result reaches the model only as a marker,
 *      on the App Server and on `codex exec` alike (the node's provisioned store, read only).
 *
 * Opt-in (skipped otherwise), from the repo root:
 *   unshare --user --map-current-user --net --keep-caps sh -c 'ip link set lo up && exec setpriv \
 *     --inh-caps=-all --ambient-caps=-all env TMPDIR=/var/tmp NASSAJ_TEST_CODEX_REAL=1 \
 *     bash scripts/run-without-core.sh node scripts/run-isolated-node-tests.mjs server <this file>'
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { waitUntil } from './codex-app-server.fixture-helper.js';

const CORE = process.env.NASSAJ_TEST_CORE_DIR ?? path.join(os.userInfo().homedir, 'nassaj-core');
const CODEX = process.env.NASSAJ_TEST_CODEX_BIN ?? path.join(os.userInfo().homedir, '.local', 'bin', 'codex');

/** ENETUNREACH to a public address = no route beyond loopback. */
async function loopbackOnly(): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host: '1.1.1.1', port: 443, timeout: 2000 });
    socket.on('connect', () => { socket.destroy(); resolve(false); });
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
    socket.on('error', error => resolve((error as NodeJS.ErrnoException).code === 'ENETUNREACH'));
  });
}

const SKIP = process.env.NASSAJ_TEST_CODEX_REAL !== '1' ? 'opt-in: NASSAJ_TEST_CODEX_REAL=1 inside a loopback-only namespace'
  : !fs.existsSync(CODEX) ? `no Codex CLI at ${CODEX}`
    : !fs.existsSync(path.join(CORE, 'dist', 'codex', 'hooks.json')) ? 'nassaj-core dist not on this host'
      : !(await loopbackOnly()) ? 'not in a loopback-only network namespace' : false;

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'b2038-real-'));
const ORIGINAL = { ...process.env };
const home = path.join(sandbox, 'home');
const cwd = path.join(sandbox, 'project');
const SHM_TARGET = `/dev/shm/nassaj-b2038-real-${randomUUID().slice(0, 8)}`;

type Script = (n: number) => unknown[] | Promise<unknown[]>;
const msg = (text: string) => ({ type: 'message', id: `msg_${randomUUID().slice(0, 8)}`, role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }] });
const call = (cmd: string, id: string) => ({ type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, name: 'exec_command',
  arguments: JSON.stringify({ cmd, yield_time_ms: 1000, max_output_tokens: 200 }) });

/** Loopback Responses endpoint; `script(n)` answers request n of the current turn. */
async function modelServer() {
  const requests: string[] = [];
  let script: Script = () => [msg('idle')];
  let turnStart = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    requests.push(Buffer.concat(chunks).toString('utf8'));
    const items = await script(requests.length - 1 - turnStart);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const response = { id: `resp_${requests.length}`, status: 'in_progress', output: [] };
    event('response.created', { response });
    items.forEach((item, index) => {
      event('response.output_item.added', { output_index: index, item });
      event('response.output_item.done', { output_index: index, item });
    });
    event('response.completed', { response: { ...response, status: 'completed', output: items,
      usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13, input_tokens_details: { cached_tokens: 2 } } } });
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    requests,
    port: (server.address() as net.AddressInfo).port,
    turn(next: Script) { script = next; turnStart = requests.length; },
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

let model: Awaited<ReturnType<typeof modelServer>>;
let database: typeof import('@/modules/database/index.js');
let queryCodex: typeof import('@/openai-codex.js').queryCodex;
let memberId = 0;
let memberHome = '';

before(async () => {
  if (SKIP) return;
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'AGENTS.md'), '# AGENTS.md — neutral nassaj governance\n');
  Object.assign(process.env, {
    HOME: home, DATABASE_PATH: path.join(sandbox, 'db.sqlite'), CODEX_PATH: CODEX, NASSAJ_CORE_DIR: CORE,
    NASSAJ_TMPFS_GUARD_ENFORCE: '1', CODEX_ALLOW_FULL_ACCESS: 'true',
  });
  model = await modelServer();
  database = await import('@/modules/database/index.js');
  // eslint-disable-next-line boundaries/no-unknown -- the real run path under test.
  ({ queryCodex } = await import('@/openai-codex.js'));
  // The member's own Claude rules decide here, not this host's managed ones.
  const { setCodexRunPolicyForTests } = await import('../codex-run-policy.js');
  setCodexRunPolicyForTests((_input, real) => real({ managedSettingsDir: path.join(sandbox, 'managed') }));
  await database.initializeDatabase();
  memberId = (database.userDb.createUser('b2038_real', 'hash', 'user') as { id: number }).id;
  database.userDb.setRole(memberId, 'owner');
  const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
  memberHome = userConfigDir(memberId, '.codex');
  fs.mkdirSync(memberHome, { recursive: true });
  fs.writeFileSync(path.join(memberHome, 'config.toml'), [
    'model = "gpt-6.1-sol"', 'model_provider = "fixture"', 'check_for_update_on_startup = false',
    '[analytics]', 'enabled = false',
    '[model_providers.fixture]', 'name = "Local deterministic fixture"', `base_url = "http://127.0.0.1:${model.port}/v1"`,
    'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false', '',
  ].join('\n'), { mode: 0o600 });
});

after(async () => {
  fs.rmSync(SHM_TARGET, { force: true });
  if (!SKIP) {
    await model.close();
    database.closeConnection();
  }
  for (const key of Object.keys(process.env)) if (!(key in ORIGINAL)) delete process.env[key];
  Object.assign(process.env, ORIGINAL);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const UUIDISH = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
/**
 * The chat as the user receives it, ids and clocks blanked. Check SDK-specific frames separately.
 * Exclude the steering control: an App Server turn is announced steerable (B-2038 stage 4), an exec turn is not.
 */
const userView = (sent: string[]) => sent.filter(raw => !raw.includes('"type":"steer-turn-state"')).map(raw => JSON.parse(raw, (key, value) => (
  ['id', 'uuid', 'timestamp', 'receivedAt', 'createdAt', 'startedAt', 'completedAt', 'durationMs', 'toolId'].includes(key) ? undefined
    : typeof value === 'string' ? value.replace(UUIDISH, '<id>').replace(/Chunk ID: \w+|Wall time: [\d.]+ seconds/gu, '<var>') : value)));

async function chat(transport: 'app-server' | 'sdk', permissionMode = 'bypassPermissions') {
  const { writeCodexTransport } = await import('../codex-transport.service.js');
  assert.equal(writeCodexTransport({ transport }, { userId: memberId }).ok, true);
  model.turn(n => (n === 0 ? [call(`truncate -s 0 ${SHM_TARGET}`, `t${transport.length}`)] : [msg('DONE')]));
  const sent: string[] = [];
  const ws = { userId: memberId, isRunOutputRevoked: () => false, sendViewerFrames: () => {},
    send: (m: unknown) => sent.push(typeof m === 'string' ? m : JSON.stringify(m)) };
  const logs: unknown[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { logs.push(args); log(...args); };
  try {
    await queryCodex('hello', { cwd, permissionMode }, ws);
  } finally {
    console.log = log;
  }
  const choice = logs.find(args => (args as unknown[])[0] === '[Codex] turn transport') as unknown[] | undefined;
  return { sent, choice: choice?.[1] as { transport: string; reason: string } | undefined, requests: model.requests.slice(-2) };
}

describe('B-2038 real Codex CLI through queryCodex', { skip: SKIP }, () => {
  let appServer: Awaited<ReturnType<typeof chat>>;

  it('the real release passes the App Server turn check', async () => {
    const { acquireCodexLaunchIdentity } = await import('@/shared/codex-executable.js');
    const { getCodexRuntimeVerdict } = await import('@/shared/codex-runtime-compat.js');
    const verdict = await getCodexRuntimeVerdict(acquireCodexLaunchIdentity());
    console.log('[B-2038 real] release', verdict.version, verdict.checks);
    assert.equal(verdict.compatible, true, String(verdict.reason));
    assert.equal(verdict.checks.appServerTurn, 'verified');
  });

  it('switch on: the turn runs on the App Server and nassaj\'s tmpfs guard denies the tool call', async () => {
    appServer = await chat('app-server');
    assert.deepEqual(appServer.choice, { transport: 'app-server', reason: 'owner_setting' });
    assert.equal(fs.existsSync(SHM_TARGET), false, 'the guarded write never happened');
    assert.match(appServer.requests[1] ?? '', /tmpfs guard/u, 'the deny reason reached the model');
    assert.ok(appServer.sent.some(frame => frame.includes('"kind":"complete"')), 'the turn completed');
    assert.ok(appServer.sent.some(frame => frame.includes('DONE')));
  });

  it('switch off: codex exec gives the user the same conversation and cost', async () => {
    const sdk = await chat('sdk');
    assert.deepEqual(sdk.choice, { transport: 'sdk', reason: 'owner_setting' });
    assert.equal(fs.existsSync(SHM_TARGET), false);
    assert.match(sdk.requests[1] ?? '', /tmpfs guard/u, 'the SDK denial reached the model');
    const frames = userView(sdk.sent);
    // ADR-275 and B-2153: exec cannot verify the web search policy or redact tool output.
    assert.deepEqual(frames.slice(2, 4), [
      {
        kind: 'status', provider: 'codex', sessionId: '<id>', canInterrupt: true,
        text: 'البحث في الويب مطفأ في Codex لتعذّر التحقق من قواعد Claude فيه.'
          + " / Web search is off in Codex because Claude's rules could not be checked for it.",
      },
      {
        kind: 'notice', provider: 'codex', sessionId: '<id>', noticeCode: 'redaction_hook_drift',
        noticeLevel: 'warning', noticeReason: 'codex_transport',
        content: 'Tool output may reach Codex without secret redaction.',
      },
    ]);
    // B-2219: CLI 0.179.0 reports the blocked attempt only on exec. App Server
    // emits a blocked hook without a tool item. Neither executed the command.
    assert.deepEqual(frames[4], {
      kind: 'tool_use', provider: 'codex', sessionId: '<id>', coordinatorId: memberId,
      toolName: 'tool_call', toolInput: { type: 'tool_call', tool: 'exec_command' },
    });
    const common = [...frames.slice(0, 2), ...frames.slice(5)];
    assert.ok(common.every(frame => frame.kind !== 'tool_use' && frame.kind !== 'tool_result'));
    assert.ok(common.some(frame => frame.kind === 'status' && frame.text === 'token_budget'));
    assert.deepEqual(userView(appServer.sent), common);
  });

  it('ADR-275 S6: switch off and a mode in which Claude asks: the chat is refused with a reason, before any model request', async () => {
    const before = model.requests.length;
    const { sent } = await chat('sdk', 'default');
    assert.equal(model.requests.length, before);
    const error = sent.map(raw => JSON.parse(raw)).find(frame => frame.kind === 'error');
    assert.equal(error?.code, 'codex_policy_transport');
    assert.match(error?.content, /The owner can turn it on in Settings/u);
  });

  it('steer: a member\'s note sent while Codex works reaches the model in the same turn, once, and shows delivered', async () => {
    const { writeCodexTransport } = await import('../codex-transport.service.js');
    const { handleSessionSteer } = await import('@/modules/session-steer/index.js');
    assert.equal(writeCodexTransport({ transport: 'app-server' }, { userId: memberId }).ok, true);
    const marker = `B2038_REAL_STEER_${randomUUID().slice(0, 8)}`;
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    model.turn(async (n) => {
      if (n === 0) { held.resolve(); await release.promise; return [msg('FIRST')]; }
      return [msg('READ_IT')];
    });
    const frames: Array<Record<string, any>> = [];
    const ws = { userId: memberId, isRunOutputRevoked: () => false, sendViewerFrames: () => {},
      send: (m: unknown) => frames.push(typeof m === 'string' ? JSON.parse(m) : structuredClone(m)) };
    const turnStart = model.requests.length;
    const done = queryCodex('hello', { cwd, permissionMode: 'bypassPermissions' }, ws);
    await held.promise;
    const deadline = Date.now() + 10_000;
    let state = frames.find(frame => frame.type === 'steer-turn-state' && frame.starterSteerable);
    while (!state && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
      state = frames.find(frame => frame.type === 'steer-turn-state' && frame.starterSteerable);
    }
    assert.ok(state, 'the running turn was announced steerable');
    const result = handleSessionSteer({ type: 'session-steer', sessionId: state.sessionId, turnId: state.turnId,
      clientMsgId: 'real-steer-1', text: marker }, {
      senderUserId: memberId, isWritable: () => true, getSessionProvider: () => 'codex', getDisplayName: () => 'owner',
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    await new Promise(resolve => setTimeout(resolve, 300));
    release.resolve();
    await done;
    const turnRequests = model.requests.slice(turnStart);
    const deliveries = turnRequests.map(body => body.split(marker).length - 1);
    console.log('[B-2038 real] steer deliveries per model request', deliveries);
    assert.equal(deliveries[0], 0);
    assert.equal(deliveries.reduce((a, b) => a + b, 0) > 0, true, 'the note reached the model');
    assert.equal(deliveries.filter(count => count > 0).length, 1, 'in one request: written once');
    const shown = frames.filter(frame => frame.clientMsgId === 'real-steer-1' && String(frame.type).startsWith('steer-'))
      .map(frame => [frame.type, frame.deliveryStatus]);
    assert.deepEqual(shown, [['steer-queued', 'queued'], ['steer-delivered', 'delivered']]);
    assert.equal(frames.filter(frame => frame.kind === 'complete').length, 1, 'one turn');
    assert.ok(frames.some(frame => frame.kind === 'text' && frame.content === 'READ_IT'));
  });

  /** Drive a real relay on a single-member node while the loopback model holds its request. */
  async function liveRelay() {
    const { findCodexPeerSteerTarget } = await import('../codex-steer-adapter.js');
    const relay = await import('@/modules/peer-relay/index.js');
    // eslint-disable-next-line boundaries/dependencies -- run the same server-side intake and dispatcher as the relay runtime.
    const { enqueuePeerMessage } = await import('@/modules/peer-relay/peer-relay.service.js');
    // eslint-disable-next-line boundaries/dependencies -- the real seams without launching any idle session.
    const { buildPeerDispatcherDependencies } = await import('@/modules/peer-relay/peer-relay.runtime.js');
    // eslint-disable-next-line boundaries/dependencies -- drive each pass while the loopback model is held.
    const { createPeerDispatcher } = await import('@/modules/peer-relay/peer-dispatcher.js');
    const source = 'peer-reporter';
    const sender = relay.createPeerRunState({ activeMemberCount: 1, userId: memberId, sessionId: source, permissionMode: 'default' });
    database.sessionsDb.createSession(source, 'claude', cwd, 'reporter');
    database.participantsDb.recordSpawn(source, memberId, { provider: 'claude', projectPath: cwd });
    relay.resetPeerRelayForTests({ canReadSession: (_, userId) => userId === memberId, activeMemberCount: () => 1 });
    relay.armCrossHarnessRelay({});
    const deps = buildPeerDispatcherDependencies({
      env: { WORKFLOW_SUPERVISOR_STATE_DIR: path.join(sandbox, 'workflow') },
      isSessionRunLive: () => true, harnessReachable: async () => true, ledgerCostUsd: async () => null,
      runTurn: async () => assert.fail('an idle turn must never be started'),
      codex: { isLive: () => true, steer: findCodexPeerSteerTarget, reachable: async () => true,
        isUnsupportedPath: () => false, abort: () => assert.fail('the live human turn must stay open') },
    });
    const dispatcher = createPeerDispatcher(deps);
    const send = async (targetSessionId: string, message: string) => {
      const sent = enqueuePeerMessage({ run: sender, senderSessionId: source, senderAgentId: null, targetSessionId,
        message, summary: null, hop: 1, notifyWhenIdle: false });
      assert.equal(sent.status, 'queued', sent.text);
      const current = () => database.peerMessagesDb.get(sent.id!)!;
      await dispatcher.tick();
      assert.equal(current().delivery_path, 'steer');
      return current;
    };
    return { dispatcher, relay, findCodexPeerSteerTarget, send, findProof: deps.findProof };
  }

  it('B-2259: two reports reach a single live Codex turn with separate receipts and no member steer', async () => {
    const { writeCodexTransport } = await import('../codex-transport.service.js');
    assert.equal(writeCodexTransport({ transport: 'app-server' }, { userId: memberId }).ok, true);
    const { dispatcher, relay, findCodexPeerSteerTarget, send, findProof } = await liveRelay();
    const proofs: Array<() => string> = [];
    const releases = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const start = model.requests.length;
    model.turn(async (n) => {
      await releases[n]?.promise;
      return n < 2 ? [call('pwd', `peer${n}`)] : [msg('REPORTS_READ')];
    });
    const frames: Array<Record<string, any>> = [];
    const done = queryCodex('hello', { cwd, permissionMode: 'bypassPermissions' }, {
      userId: memberId, isRunOutputRevoked: () => false, sendViewerFrames: () => {},
      send: (m: unknown) => frames.push(typeof m === 'string' ? JSON.parse(m) : structuredClone(m)),
    });
    try {
      await waitUntil(() => model.requests.length > start, 'initial Codex request', 20_000);
      const id = frames.find(frame => frame.type === 'steer-turn-state' && frame.starterSteerable)?.sessionId;
      assert.ok(id);
      const files = fs.readdirSync(memberHome, { recursive: true }) as string[];
      const rollout = files.find(name => name.endsWith(`-${id}.jsonl`));
      assert.ok(rollout, 'real rollout');
      database.sessionsDb.createSession(id, 'codex', cwd, 'working', undefined, undefined, path.join(memberHome, rollout));
      await waitUntil(() => Boolean(findCodexPeerSteerTarget(id)), 'live Codex relay');
      const turnId = findCodexPeerSteerTarget(id)!.turnId;
      for (const index of [0, 1]) {
        const message = `B2259_${randomUUID()}`;
        const current = await send(id, message);
        proofs.push(() => findProof(current(), path.join(memberHome, rollout)));
        releases[index]!.resolve();
        await waitUntil(() => model.requests.length > start + index + 1, 'Codex read the report', 10_000);
        await waitUntil(() => current().state === 'delivered', 'live userMessage receipt');
        assert.equal(current().cost_usd_charged, 0);
        assert.equal(findCodexPeerSteerTarget(id)?.turnId, turnId, 'same native turn');
        assert.equal(model.requests[start + index + 1]!.split(message).length, 2, 'report reached Codex once');
      }
    } finally {
      for (const latch of releases) latch.resolve();
      await done;
      dispatcher.stop();
      relay.armCrossHarnessRelay(null);
      await relay.stopRelayMcpListener();
    }
    assert.deepEqual(proofs.map(read => read()), ['proven', 'proven'], 'rollout independently proves both after exit');
    assert.equal(frames.filter(frame => frame.kind === 'complete').length, 1);
    assert.ok(frames.some(frame => frame.kind === 'text' && frame.content === 'REPORTS_READ'));
    assert.ok(!frames.some(frame => ['steer-queued', 'steer-delivered'].includes(frame.type)));
  });

  it('redaction: a secret in a tool result reaches the model as a marker on both transports (parity)', async (t) => {
    // The secret-redact wrapper reads the passwd home's store; it is read here, never written.
    const store = path.join(os.userInfo().homedir, '.config', 'nassaj', 'redaction');
    if (!fs.existsSync(path.join(store, 'provisioned'))) { t.skip('this node has no provisioned redaction store'); return; }
    const { writeCodexTransport } = await import('../codex-transport.service.js');
    // eslint-disable-next-line boundaries/no-unknown -- the marker the redaction engine writes.
    const { markerText } = await import('@/services/model-redaction/marker-text.js');
    const seen: Record<string, string> = {};
    for (const transport of ['app-server', 'sdk'] as const) {
      assert.equal(writeCodexTransport({ transport }, { userId: memberId }).ok, true);
      const token = `ghp_${randomUUID().replaceAll('-', '').slice(0, 36).padEnd(36, '7')}`;
      fs.writeFileSync(path.join(cwd, 'fixture.txt'), `APP_NAME=demo\nGITHUB_TOKEN=${token}\n`);
      model.turn(n => (n === 0 ? [call('cat fixture.txt', `r${transport.length}`)] : [msg('DONE')]));
      const turnStart = model.requests.length;
      const ws = { userId: memberId, isRunOutputRevoked: () => false, sendViewerFrames: () => {}, send: () => {} };
      await queryCodex('show the fixture', { cwd, permissionMode: 'bypassPermissions' }, ws);
      const after = model.requests.slice(turnStart + 1).join('\n');
      assert.ok(after.includes('APP_NAME=demo'), `${transport}: the tool result reached the model`);
      assert.ok(!after.includes(token), `${transport}: the raw secret never reached the model`);
      seen[transport] = after.includes(`GITHUB_TOKEN=${markerText('github-token', 1)}`) ? 'marker' : 'no marker';
    }
    fs.rmSync(path.join(cwd, 'fixture.txt'), { force: true });
    assert.deepEqual(seen, { 'app-server': 'marker', sdk: 'marker' });
  });

  it('untrusted guards: an App Server run is refused before any model request (no silent skip)', async () => {
    const { codexAppServerRuntime, createCodexAppServerThread } = await import('../codex-app-server-run.js');
    const { acquireCodexLaunchIdentity } = await import('@/shared/codex-executable.js');
    const untrustedHome = path.join(sandbox, 'untrusted-home');
    fs.mkdirSync(untrustedHome);
    fs.copyFileSync(path.join(memberHome, 'hooks.json'), path.join(untrustedHome, 'hooks.json'));
    fs.writeFileSync(path.join(untrustedHome, 'config.toml'), fs.readFileSync(path.join(memberHome, 'config.toml'), 'utf8')
      .replace(/# >>> nassaj hook trust[\s\S]*# <<< nassaj hook trust\n?/u, ''));
    const trusted = fs.readFileSync(path.join(memberHome, 'config.toml'), 'utf8').match(/\[hooks\.state\."([^"]+)"\]\ntrusted_hash = "([^"]+)"/gu) ?? [];
    const expected = trusted.map(block => {
      const [, key, hash] = block.match(/"([^"]+)"\]\ntrusted_hash = "([^"]+)"/u)!;
      return { key: key.replace(path.join(memberHome, 'hooks.json'), path.join(untrustedHome, 'hooks.json')), hash };
    });
    assert.ok(expected.length >= 7, 'the member home trusted every guard');
    const before = model.requests.length;
    const thread = createCodexAppServerThread({
      policy: null,
      identity: acquireCodexLaunchIdentity(),
      env: { PATH: '/usr/bin:/bin', HOME: home, CODEX_HOME: untrustedHome, NASSAJ_TMPFS_GUARD_ENFORCE: '1' },
      config: { mcp_servers: {} },
      threadOptions: { workingDirectory: cwd, sandboxMode: 'danger-full-access', approvalPolicy: 'never' },
      resumeThreadId: null,
      codexHome: untrustedHome,
      expectedHookTrust: expected,
      sdkThread: { id: null, runStreamed: async () => assert.fail('must not fall back') },
    });
    void codexAppServerRuntime;
    await assert.rejects(async () => { for await (const event of (await thread.runStreamed('hello')).events) void event; },
      (error: { code?: string }) => error.code === 'CODEX_HOOK_TRUST_FAILED');
    assert.equal(model.requests.length, before, 'no model request was made');
  });
});
