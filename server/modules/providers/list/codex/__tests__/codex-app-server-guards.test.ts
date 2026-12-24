/**
 * B-2038 stage 3, reviewer condition I-1 — one deny per guard of nassaj-core's
 * dist/codex/hooks.json on the App Server transport (fake App Server).
 *
 * The fake runs the member home's PreToolUse hooks the way Codex does (`sh -c`, the
 * recorded 0.177 payload shape on stdin, exit 2 = deny) under the env this transport
 * hands the child, so a guard that does not deny here would not deny on the real
 * App Server either. Every tool call is only judged: the fake never executes it.
 * The real-CLI proof is codex-app-server-transport.real-cli.test.ts.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createFakeRun, fakeSpawn, sdkThreadStub, type FakeRun } from './codex-app-server.fixture-helper.js';

const { codexAppServerRuntime, createCodexAppServerThread } = await import('../codex-app-server-run.js');

const CORE = process.env.NASSAJ_TEST_CORE_DIR ?? path.join(os.userInfo().homedir, 'nassaj-core');
const DIST = path.join(CORE, 'dist', 'codex', 'hooks.json');
const SKIP = fs.existsSync(DIST) ? false : 'nassaj-core dist/codex/hooks.json not on this host';

/** One judged tool call per guard that this guard (and no earlier one) denies. */
const ACCOUNT_HOME = os.userInfo().homedir;
const DENY_CASES: Record<string, { name: string; input: Record<string, unknown> }> = {
  'service-gate': { name: 'Bash', input: { command: 'pm2 restart nassaj-dev' } },
  'live-root-guard': { name: 'Bash', input: { command: `echo x > ${ACCOUNT_HOME}/nassaj-online/b2038-probe` } },
  'tmpfs-guard': { name: 'Bash', input: { command: 'cd /tmp && npm ci' } },
  'zero-rule-guard': { name: 'Bash', input: { command: 'npm run build' } },
  'config-protection': { name: 'apply_patch', input: { command: '*** Begin Patch\n*** Delete File: .eslintrc.json\n*** End Patch\n' } },
  'key-path-guard': { name: 'Bash', input: { command: `cat ${ACCOUNT_HOME}/.config/numan/api.env` } },
  'harness-catalog-guard': { name: 'b2038_unknown_tool', input: {} },
};

let fake: FakeRun;
let codexHome: string;
const saved = { ...codexAppServerRuntime };

before(async () => {
  fake = await createFakeRun('b2038-guards');
  codexHome = path.join(fake.dir, 'codex-home');
  fs.mkdirSync(codexHome);
  if (!SKIP) fs.writeFileSync(path.join(codexHome, 'hooks.json'), fs.readFileSync(DIST, 'utf8').replaceAll('@NASSAJ_CORE@', CORE));
  Object.assign(codexAppServerRuntime, { spawn: fakeSpawn, termGraceMs: 300, interruptGraceMs: 300, exitGraceMs: 300 });
});
after(() => { Object.assign(codexAppServerRuntime, saved); fake.cleanup(); });

/** The trust entries ensureCodexHomeHookTrust would hand the run (the fake's key/hash form). */
function expectedTrust() {
  const file = path.join(codexHome, 'hooks.json');
  const hooks = JSON.parse(fs.readFileSync(file, 'utf8')).hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  return Object.entries(hooks).flatMap(([event, groups]) => groups.flatMap((group, i) => group.hooks.map((handler, j) => ({
    key: `${file}:${event}:${i}:${j}`, hash: `sha256:${crypto.createHash('sha256').update(handler.command).digest('hex')}`,
  }))));
}

function thread(env: Record<string, string>, tool?: { name: string; input: Record<string, unknown> }) {
  const steps = tool ? [{ tool: { ...tool, id: 'call_g1' } }] : [];
  return createCodexAppServerThread({
    policy: null,
    identity: fake.identity,
    env: { PATH: '/usr/bin:/bin', HOME: fake.dir, CODEX_HOME: codexHome, FAKE_CODEX_DIR: fake.dir,
      FAKE_CODEX_SCRIPT: fake.writeScript(steps), NASSAJ_TMPFS_GUARD_ENFORCE: '1', NASSAJ_ZERO_RULE_ENFORCE: '1', ...env },
    config: { mcp_servers: {} },
    relay: { url: 'http://127.0.0.1:9/mcp', token: 'nprt_fixture', toolNames: ['list_sessions', 'send_message'] },
    threadOptions: { workingDirectory: fake.dir, sandboxMode: 'workspace-write', approvalPolicy: 'on-request' },
    resumeThreadId: null,
    codexHome,
    expectedHookTrust: expectedTrust(),
    sdkThread: sdkThreadStub(),
  });
}

async function run(t: ReturnType<typeof thread>) {
  const events: Array<Record<string, any>> = [];
  for await (const event of (await t.runStreamed('go')).events) events.push(event);
  return events;
}

describe('I-1: every nassaj guard denies on the App Server transport', { skip: SKIP }, () => {
  it('the dist declares exactly the guards this test covers', () => {
    const engines = [...fs.readFileSync(DIST, 'utf8').matchAll(/hooks\/([a-z-]+)\.js; l=/gu)].map(match => match[1]);
    assert.deepEqual([...new Set(engines)].sort(), Object.keys(DENY_CASES).sort());
  });

  for (const [guard, tool] of Object.entries(DENY_CASES)) {
    it(`${guard} denies its call; the tool reports failed`, async () => {
      const before = fake.trace().length;
      const events = await run(thread({}, tool));
      const denied = fake.trace().slice(before).filter(row => row.event === 'hook-denied');
      assert.equal(denied.length, 1, 'the call was denied');
      assert.ok(denied[0].engines.includes(guard), `${guard} denied it (deniers: ${denied[0].engines})`);
      const start = fake.trace().slice(before).find(row => row.method === 'thread/start');
      assert.deepEqual(Object.keys(start?.params.config.mcp_servers), ['nassaj_relay'], 'with the relay attached, and only it');
      const done = events.find(event => event.type === 'item.completed' && event.item?.type === 'command_execution');
      assert.equal(done?.item.status, 'failed');
      assert.equal(events.at(-1)?.type, 'turn.completed');
    });
  }

  it('the relay\'s own tools pass every guard', async () => {
    const before = fake.trace().length;
    await run(thread({}, { name: 'mcp__nassaj_relay__send_message', input: { to: 'nassaj:x', message: 'hi' } }));
    assert.equal(fake.trace().slice(before).filter(row => row.event === 'hook-denied').length, 0);
  });

  it('a listed but untrusted nassaj hook refuses the run (Codex would skip it silently)', async () => {
    const before = fake.trace().length;
    await assert.rejects(run(thread({ FAKE_TRUST: 'none' }, DENY_CASES['service-gate'])),
      (error: { code?: string; message: string }) => error.code === 'CODEX_HOOK_TRUST_FAILED' && /not trusted/u.test(error.message));
    const rpcs = fake.trace().slice(before).filter(row => row.event === 'rpc').map(row => row.method);
    assert.ok(!rpcs.includes('turn/start'), 'no turn ran without its guards');
  });
});
