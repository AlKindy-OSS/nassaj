/** ADR-280, T-2279. A real one-use grant and SDK event sequences at the retry boundary. */
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';

import { initializeDatabase, closeConnection } from '@/modules/database/index.js';
import { armCrossHarnessRelay, stopRelayMcpListener } from '@/modules/peer-relay/index.js';

import { codexSdkRelayThread, stopCodexSdkRetries } from '../codex-sdk-relay.js';

before(async () => { await initializeDatabase(); armCrossHarnessRelay({}); });
after(async () => { armCrossHarnessRelay(null); await stopRelayMcpListener(); closeConnection(); });

type Launch = { env: Record<string, string>; config: Record<string, any> };
const post = (env: Launch['env'], token?: string) => fetch(new URL(token ? '/mcp' : '/enrol', env.NASSAJ_RELAY_URL!), {
  method: 'POST', headers: { authorization: 'Bearer ' + (token ?? env.NASSAJ_RELAY_ENROLMENT), 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: token ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) : '{}',
});
const start = { type: 'thread.started', thread_id: 'test' };

function fixture(kind: string) {
  const controller = new AbortController();
  const state = { attempts: 0, notices: 0, verified: 0, fenced: false, status: 0, name: '' };
  let env: Launch['env'];
  let token: string | undefined;
  async function* sequence(launch?: Launch) {
    state.attempts++;
    if (!launch) {
      state.status = (await post(env)).status;
      yield start;
      return;
    }
    env = launch.env;
    const [name] = Object.keys(launch.config.mcp_servers);
    state.name = name!;
    const server = launch.config.mcp_servers[name!];
    assert.equal(server.required, true);
    assert.equal(server.enabled_tools.length, 5);
    assert.ok(!JSON.stringify(launch.config).includes('npre_'));
    assert.equal(launch.config.shell_environment_policy.exclude, undefined);
    assert.deepEqual(Object.values(launch.config.shell_environment_policy.set), ['', '', '']);
    if (kind === 'ready' || kind === 'stop') {
      token = (await (await post(env)).json()).token;
      assert.ok(token);
      assert.equal((await post(env, token)).status, 200);
    }
    if (kind === 'stop') controller.abort();
    if (kind === 'fenced') state.fenced = true;
    if (kind === 'drain') stopCodexSdkRetries();
    if (kind === 'started') { yield start; state.status = (await post(env)).status; }
    if (kind === 'other-event') yield { type: 'turn.started' };
    if (kind === 'signal') throw new Error('Codex Exec exited with signal SIGTERM:');
    if (kind === 'unrelated') throw new Error('Codex Exec exited with code 1: unrelated');
    throw new Error('Codex Exec exited with code 1: required MCP servers failed to initialize: ' + name + ': closed');
  }
  const thread = codexSdkRelayThread({
    run: { userId: 1, sessionId: null, cwd: null, permissionMode: 'bypassPermissions', signal: controller.signal,
      delivery: null, foreignSenders: () => [] },
    create: (launch?: Launch) => ({ id: null, async runStreamed() { return { events: sequence(launch) }; } }),
    unavailable: () => { state.notices++; },
    verify: () => { state.verified++; if (kind === 'changed' && state.verified > 1) throw new Error('changed'); },
    active: () => !state.fenced,
  });
  async function collect() {
    const { events } = await thread.runStreamed('once', { signal: controller.signal });
    for await (const event of events) assert.ok(event.type);
  }
  return { state, collect, status: async () => (await post(env, token)).status };
}

it('one confirmed failed startup closes before a single plain retry, rechecking the executable', async () => {
  const { collect, state } = fixture('failed');
  await collect();
  assert.equal(state.attempts, 2);
  assert.equal(state.verified, 2);
  assert.equal(state.status, 401);
  assert.equal(state.notices, 1);
});

for (const kind of ['started', 'other-event', 'ready', 'stop', 'fenced', 'signal', 'unrelated', 'changed', 'drain']) {
  it('no second launch after ' + kind, async () => {
    const { collect, state, status } = fixture(kind);
    await assert.rejects(collect);
    assert.equal(state.attempts, 1);
    assert.equal(await status(), 401);
    if (kind === 'started') {
      assert.equal(state.status, 401);
      assert.equal(state.notices, 1);
    }
  });
}
