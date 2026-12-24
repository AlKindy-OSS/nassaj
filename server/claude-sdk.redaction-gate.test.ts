/**
 * T-2273 stage 2a acceptance, in the owner's terms: when the check that hides secrets from the model
 * does not work, a Claude chat or a /btw question sends nothing and says why.
 *
 * Drives the production `queryClaudeSDK` and `spawnClaudeSideQuery`. Only the Agent SDK (Claude itself)
 * and the engine profile are stand-ins; the bundle, the hook, the host set and the database are real, in
 * the throwaway HOME of the isolated runner.
 *
 * Runner: node:test with --experimental-test-module-mocks (npm run test:server).
 */
// T-1873: harness CLIs resolve to sandbox stubs, never the host's installs.
import './shared/__tests__/stub-harness-binaries.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, it, mock } from 'node:test';

type Payload = Record<string, unknown>;

/** What reached Claude: one entry per started chat or side question. */
let sent: Array<{ resume?: string }> = [];
/** Runs when Claude starts: what is on disk at that moment. */
let atStart: () => void = () => {};

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: ({ options }: { options: Payload & { sessionId?: string; resume?: string } }) => {
      const real = typeof options?.canUseTool === 'function';
      if (real) {
        sent.push(options);
        atStart();
      }
      return {
        async *[Symbol.asyncIterator]() {
          if (!real) return;
          const sid = options.sessionId ?? options.resume ?? 'fork';
          yield { type: 'system', subtype: 'init', session_id: sid };
          yield { type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'done', session_id: sid };
        },
        interrupt: async () => {},
        supportedCommands: async () => [],
        supportedModels: async () => [],
      };
    },
    createSdkMcpServer: () => ({}),
    tool: () => ({}),
  },
});
mock.module('./services/isolation/resolve-claude-run-profile.js', {
  namedExports: {
    resolveClaudeRunProfileOrThrow: async ({ baseEnv = process.env } = {}) => ({
      env: { ...baseEnv }, effectiveEngine: null, engineHosts: null, pin: {}, credential: null,
    }),
  },
});

const { getConnection, initializeDatabase, modelRedactionDb, userDb } = await import('@/modules/database/index.js');
await initializeDatabase();
for (const id of [1, 2]) if (!userDb.getUserById(id)) userDb.createUser(`member-${id}`, 'hash', 'user');
const { resetClaudeRedactionGateForTests } = await import('./services/model-redaction/claude-redaction-gate.js');
const { resetClaudeHookDriftForTests } = await import('./services/model-redaction/claude-hook-drift.js');
const { defaultRedactionDir, ensureHostKey, readHostSet } = await import('./services/model-redaction/host-fingerprint-set.js');
const { startModelRedactionBundle } = await import('./services/model-redaction/known-value-runtime.js');
const { buildSwitchRecord } = await import('./services/model-redaction/model-redaction-switch.js');
const { defaultBundleSource, lastRedactionBundle, startRedactionBundleDeploy, stopRedactionBundleDeployForTests } =
  await import('./services/model-redaction/redaction-bundle-deploy.js');
const { queryClaudeSDK, spawnClaudeSideQuery } = (await import('./claude-sdk.js')) as unknown as {
  queryClaudeSDK: (command: string, options: Payload, ws: unknown) => Promise<unknown>;
  spawnClaudeSideQuery: (params: Payload, callbacks: {
    onError: (code: string, message: string, extra?: { reason?: string }) => void; onComplete: (answer: string) => void;
  }) => Promise<void>;
};

const work = fs.mkdtempSync(path.join(os.tmpdir(), 't2273-chat-'));
const cwd = path.join(work, 'project');
fs.mkdirSync(cwd);
after(() => fs.rmSync(work, { recursive: true, force: true }));
const memberSettings = (id: number) => path.join(os.homedir(), '.nassaj-users', String(id), '.claude', 'settings.json');

/** One chat turn of member `id`: its error frame (if any), the notices, and the permission steps taken. */
async function chat(id = 1) {
  const frames: Payload[] = [];
  const steps: string[] = [];
  const step = (name: string) => () => { steps.push(name); };
  await queryClaudeSDK('hello', { cwd, permissionExecution: {
    decisionId: '5d1c2b3a-0f9e-4d8c-b7a6-112233445566', bindSession: step('bind'), isSessionBound: () => true,
    consume: step('consume'), markStarted: step('started'), attachChildIdentity: step('child'),
    settle: step('settle'), notStarted: step('not-started'),
  } }, { userId: id, ws: { readyState: 1 }, send: (frame: Payload) => { frames.push(frame); } });
  const notice = frames.find((frame) => frame.kind === 'notice' && frame.noticeCode === 'redaction_hook_drift');
  return { steps, error: frames.find((frame) => frame.kind === 'error'), warned: Boolean(notice), why: notice?.noticeReason };
}

/** One /btw question of member `id`: the outcome the client gets. */
async function sideQuestion(id = 1) {
  const outcome: string[] = [];
  await spawnClaudeSideQuery({ sessionId: 'live-1', question: 'why?', userId: id, cwd }, {
    onError: (code, _message, extra) => { outcome.push(extra?.reason ? `${code}:${extra.reason}` : code); }, onComplete: () => { outcome.push('answered'); },
  });
  assert.equal(outcome.length, 1);
  return outcome[0];
}

/** The deployed bundle is gone and this server cannot deploy it again (a damaged installation). */
function breakCheckForGood() {
  const { dir } = lastRedactionBundle() as { dir: string };
  const source = fs.mkdtempSync(path.join(work, 'damaged-'));
  fs.cpSync(defaultBundleSource(), source, { recursive: true });
  fs.appendFileSync(path.join(source, 'hook.js'), '\n// damaged\n');
  fs.rmSync(dir, { recursive: true });
  startRedactionBundleDeploy({ sourceDir: source, logger: { warn() {} } });
}

function switchOff() {
  modelRedactionDb.setSwitchRecord(buildSwitchRecord(ensureHostKey(defaultRedactionDir(os.homedir())), false, 1, Date.now()));
}

beforeEach(() => {
  sent = [];
  atStart = () => {};
  stopRedactionBundleDeployForTests();
  getConnection().prepare("DELETE FROM app_config WHERE key LIKE 'model_redaction.%'").run();
  fs.rmSync(path.join(os.homedir(), '.nassaj-users'), { recursive: true, force: true });
  resetClaudeHookDriftForTests();
  resetClaudeRedactionGateForTests();
});

/** A server that was updated to this release: member 1 already used Claude on it. */
function updatedServer() {
  fs.mkdirSync(path.dirname(memberSettings(1)), { recursive: true });
  fs.writeFileSync(memberSettings(1), '{"theme":"dark"}');
  startModelRedactionBundle();
}

describe('T-2273 acceptance', () => {
  it('(a)(g) the check is broken: the chat sends nothing, returns the code and leaves no started permission', async () => {
    startModelRedactionBundle();
    breakCheckForGood();
    const { error, steps } = await chat();
    assert.equal(sent.length, 0, 'nothing reached Claude');
    assert.equal(error?.code, 'claude_redaction_unavailable');
    assert.match(String(error?.content), /nothing was sent/);
    assert.equal(error?.reason, undefined);
    assert.deepEqual(steps, ['not-started']);
  });

  it('(b) the owner switch is off: the chat starts', async () => {
    startModelRedactionBundle();
    breakCheckForGood();
    switchOff();
    const { error, warned } = await chat();
    assert.deepEqual([sent.length, error, warned], [1, undefined, false]);
  });

  it('(c) a break the server can repair: the chat starts, protected', async () => {
    startModelRedactionBundle();
    await chat();
    fs.writeFileSync(path.join(defaultRedactionDir(os.homedir()), 'host.fp'), 'garbage');
    fs.rmSync((lastRedactionBundle() as { dir: string }).dir, { recursive: true });
    fs.writeFileSync(memberSettings(1), '{}');
    let state = '';
    atStart = () => {
      state = readHostSet(defaultRedactionDir(os.homedir())).state;
      const { dir } = lastRedactionBundle() as { dir: string };
      assert.ok(fs.existsSync(path.join(dir, 'hook.js')));
      assert.ok(fs.readFileSync(memberSettings(1), 'utf8').includes(dir));
    };
    const { error, warned } = await chat();
    assert.deepEqual([sent.length, error, warned, state], [2, undefined, false, 'ok']);
  });

  it('(d) a server that never passed starts with a warning; after one pass a break stops the next chat', async () => {
    updatedServer();
    breakCheckForGood();
    const first = await chat();
    assert.deepEqual([sent.length, first.error, first.warned, first.why], [1, undefined, true, 'unprotected']);
    startRedactionBundleDeploy();
    await chat();
    assert.equal(sent.length, 2);
    breakCheckForGood();
    const { error } = await chat();
    assert.equal(error?.code, 'claude_redaction_unavailable');
    assert.equal(sent.length, 2);
  });

  it('(e) one member who turned hooks off does not stop another', async () => {
    startModelRedactionBundle();
    fs.mkdirSync(path.dirname(memberSettings(1)), { recursive: true });
    fs.writeFileSync(memberSettings(1), '{"disableAllHooks":true}');
    const refused = await chat(1);
    assert.equal(refused.error?.code, 'claude_redaction_unavailable');
    assert.match(String(refused.error?.content), /disableAllHooks \(user settings\)/);
    assert.equal(refused.error?.reason, 'hooks_disabled');
    assert.equal(await sideQuestion(1), 'claude_redaction_unavailable:hooks_disabled');
    assert.equal(sent.length, 0);
    assert.equal((await chat(2)).error, undefined);
    assert.equal(sent.length, 1);
  });

  it('(f) a /btw question behaves the same', async () => {
    startModelRedactionBundle();
    assert.equal(await sideQuestion(), 'answered');
    breakCheckForGood();
    assert.equal(await sideQuestion(), 'claude_redaction_unavailable');
    assert.equal(sent.length, 1);
    switchOff();
    assert.equal(await sideQuestion(), 'answered');
  });

  it('(f) a /btw question on a server that never passed is answered', async () => {
    updatedServer();
    breakCheckForGood();
    assert.equal(await sideQuestion(), 'answered');
    // /btw cannot show the warning, so it must not use it up.
    const { warned, why } = await chat();
    assert.deepEqual([warned, why], [true, 'unprotected']);
  });
});
