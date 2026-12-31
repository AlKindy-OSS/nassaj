import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after, mock } from 'node:test';

import { acquireCodexLaunchIdentity } from '../shared/codex-executable.js';
import { acceptFixtureRuntimeCompat, createCodexMachineFixture, pointCurrent, writeCodexRelease } from '../shared/tests/codex-release-fixture.js';
import { resolveInstalledCodexBuildFingerprint } from '../modules/execution-permissions/capability-registry.js';

// T-1872: every App Server spawn runs the machine release, here a fixture.
const machineRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-app-server-machine-'));
const machine = createCodexMachineFixture(machineRoot);
await acceptFixtureRuntimeCompat();
process.env.CODEX_PATH = machine.launcher;
after(() => fs.rmSync(machineRoot, { recursive: true, force: true }));

function assertPackagedSpawn(command: string, options: { env: NodeJS.ProcessEnv }) {
  const identity = acquireCodexLaunchIdentity();
  assert.equal(command, identity.executablePath, 'PATH must not choose the App Server executable');
  assert.equal(command, path.join(fs.realpathSync(machine.release), 'bin', 'codex'));
  for (const directory of identity.pathDirs) assert.ok(options.env.PATH?.startsWith(directory));
}

// B-1575: the link-mode run gate is armed by default and its real leaf loads
// through a dynamic import, which under the tsx loader spans macrotasks and
// breaks this file's tick-exact protocol tests. It is replaced by a recorder
// that settles like the flag-off gate; the gate itself is covered elsewhere.
const gateCalls: Array<{ userId: unknown; provider: string }> = [];
let gateError: Error | null = null;
mock.module('./isolation/link-mode-run-gate.js', {
  namedExports: {
    assertLinkModeRunAllowed: async (userId: unknown, provider: string) => {
      gateCalls.push({ userId, provider });
      if (gateError) throw gateError;
    },
  },
});

const {
  assertCodexMessageForkRuntimeReady,
  assertCodexMessageForkRuntimeUnchanged,
  CODEX_SIDE_QUERY_MAX_ANSWER_BYTES,
  callCodexAppServer,
  isCodexCompactionActive,
  isCodexRpcActive,
  spawnCodexSideQuery,
  startCodexCompaction,
} = await import('./codex-app-server.js');

test('App Server binary is the machine release measured by permission capability admission', () => {
  const identity = acquireCodexLaunchIdentity();
  const fingerprint = resolveInstalledCodexBuildFingerprint(identity);
  assert.equal(fingerprint.cliFingerprint, `codex-cli@${identity.version}`);
  assert.ok(!identity.executablePath.includes('node_modules'));
});


test('Codex /btw answer byte ceiling accepts the boundary and stops before an overflowing delta', async () => {
  const run = async (deltas: string[]) => {
    const chunks: string[] = [];
    const errors: Array<[string, string]> = [];
    let completed: string | null = null;
    const child = createRpcChild((request) => {
      if (request.method === 'thread/fork') return { thread: { id: 'fork-limit' } };
      if (request.method === 'turn/start') {
        setImmediate(() => {
          for (const delta of deltas) {
            child.stdout.write(`${JSON.stringify({
              method: 'item/agentMessage/delta',
              params: { threadId: 'fork-limit', turnId: 'turn-limit', itemId: 'a', delta },
            })}\n`);
          }
          child.stdout.write(`${JSON.stringify({
            method: 'turn/completed',
            params: { threadId: 'fork-limit', turn: { id: 'turn-limit', status: 'completed' } },
          })}\n`);
        });
        return { turn: { id: 'turn-limit' } };
      }
      return {};
    });
    await spawnCodexSideQuery(
      { sessionId: 'source-limit', question: 'q', userId: 9 },
      {
        onChunk: (text: string) => chunks.push(text),
        onError: (code: string, message: string) => errors.push([code, message]),
        onComplete: (answer: string) => { completed = answer; },
      },
      {
        spawnImpl: () => child,
        authorizeImpl: () => ({ project_path: '/authorized/project', provider: 'codex' }),
        envResolver: () => process.env,
        governanceImpl: () => ({ ok: true }),
      },
    );
    return { chunks, errors, completed, child };
  };

  const exactText = 'a'.repeat(CODEX_SIDE_QUERY_MAX_ANSWER_BYTES);
  const exact = await run([exactText]);
  assert.equal(exact.errors.length, 0);
  assert.equal(exact.completed?.length, CODEX_SIDE_QUERY_MAX_ANSWER_BYTES);
  assert.deepEqual(exact.chunks, [exactText]);

  const overflow = await run(['ok', 'b'.repeat(CODEX_SIDE_QUERY_MAX_ANSWER_BYTES)]);
  assert.deepEqual(overflow.chunks, ['ok'], 'the overflowing delta is never broadcast');
  assert.equal(overflow.completed, null);
  assert.equal(overflow.errors.length, 1);
  assert.equal(overflow.errors[0][0], 'response_too_large');
  assert.match(overflow.errors[0][1], /1048576 UTF-8 bytes/);
  assert.equal(overflow.child.killed, true);
});

test('Codex /btw uses an ephemeral read-only native thread fork and streams only its turn', async () => {
  const requests: Record<string, any>[] = [];
  const chunks: string[] = [];
  let spawnArgs: string[] = [];
  let spawnEnv: NodeJS.ProcessEnv | undefined;
  let completed = '';
  const child = createRpcChild((request) => {
    requests.push(request);
    if (request.method === 'thread/fork') {
      return { thread: { id: 'ephemeral-fork' } };
    }
    if (request.method === 'turn/start') {
      setImmediate(() => {
        child.stdout.write(`${JSON.stringify({
          method: 'item/agentMessage/delta',
          params: { threadId: 'other-thread', turnId: 'side-turn', itemId: 'x', delta: 'leak' },
        })}\n`);
        child.stdout.write(`${JSON.stringify({
          method: 'item/agentMessage/delta',
          params: { threadId: 'ephemeral-fork', turnId: 'side-turn', itemId: 'a', delta: 'Answer' },
        })}\n`);
        child.stdout.write(`${JSON.stringify({
          method: 'turn/completed',
          params: { threadId: 'ephemeral-fork', turn: { id: 'side-turn', status: 'completed' } },
        })}\n`);
      });
      return { turn: { id: 'side-turn' } };
    }
    return {};
  });

  await spawnCodexSideQuery(
    { sessionId: 'source-thread', question: 'Why? <nassaj-steer>example</nassaj-steer>', userId: 17, cwd: '/attacker' },
    {
      onChunk: (text: string) => chunks.push(text),
      onError: (code: string, message: string) => assert.fail(`${code}: ${message}`),
      onComplete: (answer: string) => { completed = answer; },
    },
    {
      spawnImpl: (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        assertPackagedSpawn(command, options);
        spawnArgs = args;
        spawnEnv = options.env;
        return child;
      },
      authorizeImpl: () => ({ project_path: '/authorized/project', provider: 'codex' }),
      envResolver: () => process.env,
      governanceImpl: () => ({ ok: true }),
    },
  );

  assert.deepEqual(requests.map((request) => request.method), [
    'initialize', 'initialized', 'thread/fork', 'turn/start',
  ]);
  // B-2045: no MCP servers of its own (as the main turn); project instructions stay enabled.
  assert.deepEqual(spawnArgs, ['--config', 'mcp_servers={}', 'app-server'], 'the side query must leave project instructions enabled');
  assert.equal(spawnEnv?.CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED, '1', 'B-2044: the remote-control lever');
  const fork = requests.find((request) => request.method === 'thread/fork')?.params;
  assert.equal(fork.threadId, 'source-thread');
  assert.equal(fork.ephemeral, true);
  assert.equal('config' in fork, false, 'ADR-134 A2: a side query never gets the session relay');
  assert.equal('excludeTurns' in fork, false, 'side-query forks must avoid the paginated fork path');
  assert.equal('lastTurnId' in fork, false, 'UI row ids are never misused as Codex turn ids');
  const turn = requests.find((request) => request.method === 'turn/start')?.params;
  assert.deepEqual(turn.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.equal(turn.approvalPolicy, 'never');
  assert.match(turn.input[0].text, /^Why\? &lt;nassaj-steer>example&lt;\/nassaj-steer>/u);
  assert.deepEqual(chunks, ['Answer']);
  assert.equal(completed, 'Answer');
  assert.equal(child.killed, true);
});

test('ADR-275 F2: a /btw turn starts with the permission hook, and no thread exists unless Codex trusts it', async () => {
  const { setCodexRunPolicyForTests } = await import('../modules/providers/list/codex/codex-run-policy.js');
  const expectedHook = { key: 'k', hash: 'h' };
  const listed = (trustStatus: string) => ({ data: [{ hooks: [{ key: 'k', currentHash: 'h', enabled: true, source: 'sessionFlags', trustStatus }] }] });
  const ask = async (trustStatus: string) => {
    const seen = { methods: [] as string[], args: [] as string[], socket: '', input: null as Record<string, any> | null, confirmed: 0, ended: 0, errors: [] as string[] };
    setCodexRunPolicyForTests(async (input) => {
      seen.input = input;
      return { configLines: ['hooks.a=1'], env: { NASSAJ_CODEX_POLICY_SOCKET: '/s' }, expectedHook, unrestricted: false,
        confirm: () => { seen.confirmed += 1; }, setSession() {}, endTurn() {}, end: () => { seen.ended += 1; } };
    });
    const child = createRpcChild((request) => {
      seen.methods.push(request.method);
      if (request.method === 'hooks/list') return listed(trustStatus);
      if (request.method === 'thread/fork') return { thread: { id: 'f' } };
      if (request.method !== 'turn/start') return {};
      setImmediate(() => child.stdout.write(`${JSON.stringify({ method: 'turn/completed', params: { threadId: 'f', turn: { id: 't', status: 'completed' } } })}\n`));
      return { turn: { id: 't' } };
    });
    await spawnCodexSideQuery({ sessionId: 's', question: 'Why?', userId: 17 },
      { onChunk() {}, onComplete() {}, onError: (_code: string, message: string) => { seen.errors.push(message); } },
      { spawnImpl: (_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        Object.assign(seen, { args, socket: options.env.NASSAJ_CODEX_POLICY_SOCKET });
        return child;
      }, authorizeImpl: () => ({ project_path: '/authorized/project', provider: 'codex' }), envResolver: () => process.env, governanceImpl: () => ({ ok: true }) });
    return seen;
  };
  try {
    const guarded = await ask('trusted');
    assert.deepEqual([guarded.args.slice(0, 2), guarded.socket, guarded.input?.unattended], [['--config', 'hooks.a=1'], '/s', true]);
    assert.ok(guarded.methods.indexOf('hooks/list') < guarded.methods.indexOf('thread/fork'));
    assert.deepEqual([guarded.confirmed, guarded.ended > 0], [1, true]);
    const untrusted = await ask('untrusted');
    assert.equal(untrusted.methods.includes('thread/fork'), false);
    assert.deepEqual([untrusted.confirmed, untrusted.errors.length, untrusted.ended > 0], [0, 1, true]);
  } finally { setCodexRunPolicyForTests(async () => null); }
});

test('Codex /btw fails closed before spawning for an inaccessible session', async () => {
  let spawned = false;
  const errors: Array<[string, string]> = [];
  await spawnCodexSideQuery(
    { sessionId: 'hidden', question: 'q', userId: 4 },
    {
      onChunk: () => {},
      onError: (code: string, message: string) => errors.push([code, message]),
      onComplete: () => assert.fail('must not complete'),
    },
    {
      authorizeImpl: () => { throw new Error('not found'); },
      spawnImpl: () => { spawned = true; throw new Error('must not spawn'); },
      governanceImpl: () => ({ ok: true }),
    },
  );
  assert.equal(spawned, false);
  assert.deepEqual(errors, [['session_not_found', 'not found']]);
});

test('Codex /btw interrupt targets the forked turn and terminates App Server', async () => {
  const requests: Record<string, any>[] = [];
  let interrupt: (() => void) | null = null;
  let releaseTurnStarted: (() => void) | null = null;
  const turnStarted = new Promise<void>((resolve) => { releaseTurnStarted = resolve; });
  const child = createRpcChild((request) => {
    requests.push(request);
    if (request.method === 'thread/fork') return { thread: { id: 'fork-i' } };
    if (request.method === 'turn/start') {
      releaseTurnStarted?.();
      return { turn: { id: 'turn-i' } };
    }
    return {};
  });
  const running = spawnCodexSideQuery(
    { sessionId: 'source-i', question: 'stop', userId: 8 },
    {
      onStarted: (handle: { interrupt: () => void }) => { interrupt = handle.interrupt; },
      onChunk: () => assert.fail('no chunks expected'),
      onError: () => assert.fail('interrupt is not a model error'),
      onComplete: () => assert.fail('interrupted query must not complete'),
    },
    {
      spawnImpl: () => child,
      authorizeImpl: () => ({ project_path: '/authorized/project', provider: 'codex' }),
      envResolver: () => process.env,
      governanceImpl: () => ({ ok: true }),
    },
  );
  await turnStarted;
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(interrupt);
  interrupt!();
  await running;

  const request = requests.find((entry) => entry.method === 'turn/interrupt');
  assert.deepEqual(request?.params, { threadId: 'fork-i', turnId: 'turn-i' });
  assert.equal(child.killed, true);
});

const PAGINATED_FORK_ERROR = 'ephemeral paginated thread/fork requires `excludeTurns: true`';

/** Marks a mocked App Server response as a JSON-RPC error. */
class RpcFailure {
  constructor(readonly message: string) {}
}

async function runSideQueryAgainst(child: ReturnType<typeof createRpcChild>) {
  const chunks: string[] = [];
  const errors: Array<[string, string]> = [];
  let completed: string | null = null;
  await spawnCodexSideQuery(
    { sessionId: 'paginated-source', question: 'What did I ask?', userId: 21 },
    {
      onChunk: (text: string) => chunks.push(text),
      onError: (code: string, message: string) => errors.push([code, message]),
      onComplete: (answer: string) => { completed = answer; },
    },
    {
      spawnImpl: () => child,
      authorizeImpl: () => ({ project_path: '/authorized/project', provider: 'codex' }),
      envResolver: () => process.env,
      governanceImpl: () => ({ ok: true }),
    },
  );
  return { chunks, errors, completed };
}

test('Codex /btw retries a paginated source fork once with excludeTurns (B-1553)', async () => {
  const requests: Record<string, any>[] = [];
  const child = createRpcChild((request) => {
    requests.push(request);
    if (request.method === 'thread/fork') {
      return request.params.excludeTurns ? { thread: { id: 'paged-fork' } } : new RpcFailure(PAGINATED_FORK_ERROR);
    }
    if (request.method === 'turn/start') {
      setImmediate(() => {
        child.stdout.write(`${JSON.stringify({
          method: 'item/agentMessage/delta',
          params: { threadId: 'paged-fork', turnId: 'paged-turn', itemId: 'a', delta: 'Kept context' },
        })}\n`);
        child.stdout.write(`${JSON.stringify({
          method: 'turn/completed',
          params: { threadId: 'paged-fork', turn: { id: 'paged-turn', status: 'completed' } },
        })}\n`);
      });
      return { turn: { id: 'paged-turn' } };
    }
    return {};
  });

  const result = await runSideQueryAgainst(child);

  assert.deepEqual(requests.map((request) => request.method), [
    'initialize', 'initialized', 'thread/fork', 'thread/fork', 'turn/start',
  ]);
  const [first, retry] = requests.filter((request) => request.method === 'thread/fork').map((r) => r.params);
  assert.equal('excludeTurns' in first, false, 'the first attempt keeps the legacy-safe fork path');
  assert.deepEqual(retry, { threadId: 'paginated-source', ephemeral: true, excludeTurns: true });
  assert.equal(requests.find((request) => request.method === 'turn/start')?.params.threadId, 'paged-fork');
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.chunks, ['Kept context']);
  assert.equal(result.completed, 'Kept context');
});

test('Codex /btw does not retry other thread/fork errors', async () => {
  const requests: Record<string, any>[] = [];
  const child = createRpcChild((request) => {
    requests.push(request);
    if (request.method === 'thread/fork') return new RpcFailure('thread not found: paginated-source');
    return {};
  });

  const result = await runSideQueryAgainst(child);

  assert.deepEqual(requests.map((request) => request.method), ['initialize', 'initialized', 'thread/fork']);
  assert.deepEqual(result.errors, [['sdk_error', 'thread not found: paginated-source']]);
  assert.equal(result.completed, null);
  assert.equal(child.killed, true);
});

function createRpcChild(onRequest: (request: Record<string, any>) => unknown = () => ({})) {
  const child = new EventEmitter() as EventEmitter & Record<string, any>;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.killed = false;
  child.kill = () => { child.killed = true; return true; };
  child.stdin.on('data', (chunk: Buffer) => {
    for (const raw of chunk.toString().trim().split('\n')) {
      if (!raw) continue;
      const request = JSON.parse(raw) as Record<string, any>;
      const result = onRequest(request);
      if (request.id != null && result instanceof RpcFailure) {
        child.stdout.write(`${JSON.stringify({ id: request.id, error: { code: -32600, message: result.message } })}\n`);
      } else if (request.id != null) {
        child.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
      }
    }
  });
  return child;
}

test('bounded App Server RPC uses authorized session cwd and read access', async () => {
  const requests: Record<string, any>[] = [];
  let accessMode = '';
  const child = createRpcChild((request) => {
    requests.push(request);
    return request.method === 'skills/list' ? { data: [] } : {};
  });

  const result = await callCodexAppServer(
    'thread-read',
    7,
    'skills/list',
    { cwds: ['/attacker/path'], forceReload: false },
    {
      spawnImpl: (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        assertPackagedSpawn(command, options);
        assert.ok(options.env.PATH?.endsWith('/untrusted/path'));
        // B-2044 / B-2045: the remote-control lever and no MCP servers of its own.
        assert.equal(options.env.CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED, '1');
        assert.deepEqual(args, ['--config', 'mcp_servers={}', 'app-server']);
        return child;
      },
      authorizeImpl: (_sessionId: string, _userId: number, mode: string) => {
        accessMode = mode;
        return { project_path: '/authorized/project', provider: 'codex' };
      },
      envResolver: () => ({ PATH: '/untrusted/path' }),
    },
  );

  assert.equal(accessMode, 'read');
  assert.deepEqual(result, { data: [] });
  assert.deepEqual(requests.map((request) => request.method), [
    'initialize',
    'initialized',
    'skills/list',
  ]);
  assert.deepEqual(requests.at(-1)?.params.cwds, ['/authorized/project']);
  assert.equal(child.killed, true);
});

test('B-2045: the MCP status listing keeps the member\'s MCP config (its answer); the lever still applies', async () => {
  const child = createRpcChild(() => ({ data: [] }));
  let seen: { args: string[]; env: NodeJS.ProcessEnv } | null = null;
  await callCodexAppServer('thread-mcp', 7, 'mcpServerStatus/list', {}, {
    spawnImpl: (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      assertPackagedSpawn(command, options);
      seen = { args, env: options.env };
      return child;
    },
    authorizeImpl: () => ({ project_path: '/authorized/project', provider: 'codex' }),
    envResolver: () => ({ PATH: '/untrusted/path' }),
  });
  assert.deepEqual(seen!.args, ['app-server']);
  assert.equal(seen!.env.CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED, '1');
});

test('thread mutations require write access and bind the authorized thread id', async () => {
  let accessMode = '';
  let renameParams: Record<string, any> | null = null;
  const child = createRpcChild((request) => {
    if (request.method === 'thread/name/set') renameParams = request.params;
    return {};
  });

  await callCodexAppServer(
    'thread-owned',
    9,
    'thread/name/set',
    { threadId: 'foreign-thread', name: 'New title' },
    {
      accessMode: 'write',
      spawnImpl: () => child,
      authorizeImpl: (_sessionId: string, _userId: number, mode: string) => {
        accessMode = mode;
        return { project_path: process.cwd(), provider: 'codex' };
      },
      envResolver: () => process.env,
    },
  );

  assert.equal(accessMode, 'write');
  assert.deepEqual(renameParams, { threadId: 'thread-owned', name: 'New title' });
});

test('identical short RPCs are single-flight and release their lock after success', async () => {
  let spawned = 0;
  let finishUsage: (() => void) | null = null;
  const child = createRpcChild((request) => {
    if (request.method === 'account/usage/read') {
      return new Promise<void>((resolve) => { finishUsage = resolve; });
    }
    return {};
  });
  // Override request handling because createRpcChild serializes return values.
  child.stdin.removeAllListeners('data');
  child.stdin.on('data', (chunk: Buffer) => {
    for (const raw of chunk.toString().trim().split('\n')) {
      const request = JSON.parse(raw) as Record<string, any>;
      if (request.method === 'account/usage/read') {
        finishUsage = () => child.stdout.write(`${JSON.stringify({ id: request.id, result: { summary: {} } })}\n`);
      } else if (request.id != null) {
        child.stdout.write(`${JSON.stringify({ id: request.id, result: {} })}\n`);
      }
    }
  });
  const options = {
    spawnImpl: () => { spawned += 1; return child; },
    authorizeImpl: () => ({ project_path: process.cwd(), provider: 'codex' }),
    envResolver: () => process.env,
  };

  const first = callCodexAppServer(
    'rpc-thread', 11, 'account/usage/read', { b: 2, nested: { z: 4, a: 3 } }, options,
  );
  await new Promise((resolve) => setImmediate(resolve));
  const second = callCodexAppServer(
    'rpc-thread', 11, 'account/usage/read', { nested: { a: 3, z: 4 }, b: 2 }, options,
  );
  assert.equal(first, second);
  assert.equal(spawned, 1);
  assert.equal(isCodexRpcActive('rpc-thread', 11, 'account/usage/read'), true);
  assert.ok(finishUsage);
  finishUsage();
  await first;
  assert.equal(isCodexRpcActive('rpc-thread', 11, 'account/usage/read'), false);
});

test('short RPC lock is released after an App Server error', async () => {
  const child = createRpcChild();
  child.stdin.removeAllListeners('data');
  child.stdin.on('data', (chunk: Buffer) => {
    for (const raw of chunk.toString().trim().split('\n')) {
      const request = JSON.parse(raw) as Record<string, any>;
      if (request.id == null) continue;
      const response = request.method === 'account/usage/read'
        ? { id: request.id, error: { message: 'usage unavailable' } }
        : { id: request.id, result: {} };
      child.stdout.write(`${JSON.stringify(response)}\n`);
    }
  });

  await assert.rejects(
    callCodexAppServer('rpc-error', 12, 'account/usage/read', {}, {
      spawnImpl: () => child,
      authorizeImpl: () => ({ project_path: process.cwd(), provider: 'codex' }),
      envResolver: () => process.env,
    }),
    /usage unavailable/,
  );
  assert.equal(isCodexRpcActive('rpc-error', 12, 'account/usage/read'), false);
  assert.equal(child.killed, true);
});

test('one user cannot open more than three short App Server RPC processes', async () => {
  const finishers: Array<() => void> = [];
  const spawnImpl = () => {
    const child = createRpcChild();
    child.stdin.removeAllListeners('data');
    child.stdin.on('data', (chunk: Buffer) => {
      for (const raw of chunk.toString().trim().split('\n')) {
        const request = JSON.parse(raw) as Record<string, any>;
        if (request.id == null) continue;
        if (request.method === 'initialize') {
          child.stdout.write(`${JSON.stringify({ id: request.id, result: {} })}\n`);
        } else {
          finishers.push(() => child.stdout.write(`${JSON.stringify({ id: request.id, result: {} })}\n`));
        }
      }
    });
    return child;
  };
  const options = {
    spawnImpl,
    authorizeImpl: () => ({ project_path: process.cwd(), provider: 'codex' }),
    envResolver: () => process.env,
  };

  const running = [
    callCodexAppServer('limit-rpc-a', 77, 'account/usage/read', {}, options),
    callCodexAppServer('limit-rpc-b', 77, 'account/usage/read', {}, options),
    callCodexAppServer('limit-rpc-c', 77, 'account/usage/read', {}, options),
  ];
  await new Promise((resolve) => setImmediate(resolve));
  assert.throws(
    () => callCodexAppServer('limit-rpc-d', 77, 'account/usage/read', {}, options),
    (error: any) => error?.statusCode === 429 && error?.code === 'CODEX_RPC_LIMIT',
  );
  for (const finish of finishers.splice(0)) finish();
  await Promise.all(running);
  assert.equal(isCodexRpcActive('limit-rpc-a', 77, 'account/usage/read'), false);
  assert.equal(isCodexRpcActive('limit-rpc-b', 77, 'account/usage/read'), false);
  assert.equal(isCodexRpcActive('limit-rpc-c', 77, 'account/usage/read'), false);
});

function compactionItem(threadId: string, turnId = 'compact-turn', method = 'item/completed', id = 'compact-item') {
  return { method, params: { threadId, turnId, item: { type: 'contextCompaction', id } } };
}

function compactionTerminal(threadId: string, status = 'completed', turnId = 'compact-turn') {
  return { method: 'turn/completed', params: { threadId, turn: { id: turnId, status } } };
}

function emitRpc(child: Record<string, any>, ...messages: unknown[]) {
  child.stdout.write(messages.map(message => JSON.stringify(message)).join('\n') + '\n');
}

function compactionOptions(child: Record<string, any>) {
  return {
    spawnImpl: () => child,
    authorizeImpl: () => ({ project_path: process.cwd(), provider: 'codex' }),
    envResolver: () => process.env,
  };
}

test('manual compaction uses the native App Server RPC sequence', async () => {
  const methods: string[] = [];
  let childKilled = false;

  const spawnImpl = (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    assertPackagedSpawn(command, options);
    // B-2044 / B-2045: the remote-control lever and no MCP servers of its own.
    assert.equal(options.env.CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED, '1');
    assert.deepEqual(args, ['--config', 'mcp_servers={}', 'app-server']);
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      exitCode: number | null;
      killed: boolean;
      kill: () => boolean;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      childKilled = true;
      return true;
    };

    let buffered = '';
    child.stdin.on('data', (chunk) => {
      buffered += chunk.toString();
      while (buffered.includes('\n')) {
        const newline = buffered.indexOf('\n');
        const raw = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (!raw) continue;
        const message = JSON.parse(raw) as { id?: number; method: string };
        methods.push(message.method);
        if (message.id != null) {
          child.stdout.write(`${JSON.stringify({ id: message.id, result: {} })}\n`);
        }
        if (message.method === 'thread/compact/start') {
          // Deliberately emit completion immediately after the RPC response to
          // exercise the response/await race (cleanup may precede continuation).
          emitRpc(child, compactionItem('thread-1'), compactionTerminal('thread-1'));
        }
      }
    });
    return child;
  };

  const result = await startCodexCompaction('thread-1', 7, {
    spawnImpl,
    authorizeImpl: () => ({ project_path: process.cwd(), provider: 'codex' }),
    envResolver: () => process.env,
  });

  assert.deepEqual(methods, [
    'initialize',
    'initialized',
    'thread/resume',
    'thread/compact/start',
  ]);
  assert.deepEqual(result, { status: 'completed', alreadyRunning: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(childKilled, true);
  assert.equal(isCodexCompactionActive('thread-1', 7), false);
});

test('authorization happens before spawning App Server', async () => {
  let spawned = false;
  await assert.rejects(
    startCodexCompaction('foreign-thread', 7, {
      authorizeImpl: () => {
        throw new Error('not found');
      },
      spawnImpl: () => {
        spawned = true;
        throw new Error('must not spawn');
      },
    }),
    /not found/,
  );
  assert.equal(spawned, false);
});

test('B-1575: compaction passes the link-mode run gate, and a refusal stops it before spawning', async () => {
  gateCalls.length = 0;
  gateError = Object.assign(new Error('key missing'), { code: 'LINK_MODE_KEY_MISSING' });
  let spawned = false;
  try {
    await assert.rejects(
      startCodexCompaction('gated-thread', 7, {
        authorizeImpl: () => ({ provider: 'codex', projectPath: process.cwd() }),
        spawnImpl: () => {
          spawned = true;
          throw new Error('must not spawn');
        },
      }),
      (error: Error & { code?: string }) => error.code === 'LINK_MODE_KEY_MISSING',
    );
  } finally {
    gateError = null;
  }
  assert.equal(spawned, false);
  assert.deepEqual(gateCalls, [{ userId: 7, provider: 'codex' }]);
});

test('the same thread is single-flight across different authorized users', async () => {
  const children: Array<EventEmitter & Record<string, any>> = [];
  const spawnImpl = () => {
    const child = new EventEmitter() as EventEmitter & Record<string, any>;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.killed = false;
    child.kill = () => { child.killed = true; return true; };
    child.stdin.on('data', (chunk: Buffer) => {
      for (const raw of chunk.toString().trim().split('\n')) {
        if (!raw) continue;
        const request = JSON.parse(raw) as { id?: number };
        if (request.id != null) {
          child.stdout.write(`${JSON.stringify({ id: request.id, result: {} })}\n`);
        }
      }
    });
    children.push(child);
    return child;
  };
  const common = {
    spawnImpl,
    authorizeImpl: () => ({ project_path: process.cwd(), provider: 'codex' }),
    envResolver: () => process.env,
  };

  const firstPromise = startCodexCompaction('shared-thread', 7, common);
  await new Promise((resolve) => setImmediate(resolve));
  const secondPromise = startCodexCompaction('shared-thread', 8, common);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(children.length, 1);
  emitRpc(children[0], compactionItem('shared-thread'), compactionTerminal('shared-thread'));
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  assert.equal(first.alreadyRunning, false);
  assert.equal(second.alreadyRunning, true);
  assert.equal(children.length, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(isCodexCompactionActive('shared-thread', 7), false);
});

test('an accessible non-Codex session is rejected before spawning', async () => {
  let spawned = false;
  await assert.rejects(
    startCodexCompaction('claude-thread', 7, {
      authorizeImpl: () => ({ project_path: process.cwd(), provider: 'claude' }),
      spawnImpl: () => {
        spawned = true;
        throw new Error('must not spawn');
      },
    }),
    /not a Codex thread/,
  );
  assert.equal(spawned, false);
});

test('stdin EPIPE rejects the request and releases the thread lock', async () => {
  const spawnImpl = () => {
    const child = new EventEmitter() as EventEmitter & Record<string, any>;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.killed = false;
    child.kill = () => { child.killed = true; return true; };
    child.stdin.once('data', () => {
      const error = Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
      child.stdin.emit('error', error);
    });
    return child;
  };

  await assert.rejects(
    startCodexCompaction('epipe-thread', 7, {
      spawnImpl,
      authorizeImpl: () => ({ project_path: process.cwd(), provider: 'codex' }),
      envResolver: () => process.env,
    }),
    /broken pipe/,
  );
  assert.equal(isCodexCompactionActive('epipe-thread', 7), false);
});

test('one user cannot keep more than two App Server compactions open', async () => {
  const children = new Map<string, EventEmitter & Record<string, any>>();
  let nextSession = '';
  const spawnImpl = () => {
    const child = new EventEmitter() as EventEmitter & Record<string, any>;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.killed = false;
    child.kill = () => { child.killed = true; return true; };
    child.stdin.on('data', (chunk: Buffer) => {
      for (const raw of chunk.toString().trim().split('\n')) {
        if (!raw) continue;
        const request = JSON.parse(raw) as { id?: number };
        if (request.id != null) child.stdout.write(`${JSON.stringify({ id: request.id, result: {} })}\n`);
      }
    });
    children.set(nextSession, child);
    return child;
  };
  const options = {
    spawnImpl,
    authorizeImpl: () => ({ project_path: process.cwd(), provider: 'codex' }),
    envResolver: () => process.env,
  };

  nextSession = 'limit-a';
  const first = startCodexCompaction(nextSession, 55, options);
  // The spawn follows an awaited runtime-compat verdict; let it happen before re-pointing.
  await new Promise((resolve) => setImmediate(resolve));
  nextSession = 'limit-b';
  const second = startCodexCompaction(nextSession, 55, options);
  await new Promise((resolve) => setImmediate(resolve));
  nextSession = 'limit-c';
  await assert.rejects(startCodexCompaction(nextSession, 55, options), /maximum number/);

  for (const [threadId, child] of children) {
    emitRpc(child, compactionItem(threadId), compactionTerminal(threadId));
  }
  await Promise.all([first, second]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(isCodexCompactionActive('limit-a', 55), false);
  assert.equal(isCodexCompactionActive('limit-b', 55), false);
});

test('manual compaction rejects a failed completed turn with displayable detail', async () => {
  const child = createRpcChild();
  child.stdin.on('data', (chunk: Buffer) => {
    for (const raw of chunk.toString().trim().split('\n')) {
      const request = JSON.parse(raw) as Record<string, any>;
      if (request.method === 'thread/compact/start') {
        emitRpc(child, compactionItem('failed-compact', 'compact-turn', 'item/started'));
        child.stdout.write(`${JSON.stringify({
          method: 'turn/completed',
          params: {
            threadId: 'failed-compact',
            turn: { id: 'compact-turn', status: 'failed', error: { message: 'context summary failed' } },
          },
        })}\n`);
      }
    }
  });

  await assert.rejects(
    startCodexCompaction('failed-compact', 88, {
      spawnImpl: () => child,
      authorizeImpl: () => ({ project_path: process.cwd(), provider: 'codex' }),
      envResolver: () => process.env,
    }),
    /failed: context summary failed/,
  );
  assert.equal(isCodexCompactionActive('failed-compact', 88), false);
});

test('selected final native fork negotiates experimental capability and rechecks before exact mutation', async () => {
  const requests: Record<string, any>[] = [];
  const order: string[] = [];
  const child = createRpcChild(request => {
    requests.push(request);
    if (request.method === 'thread/fork') order.push('write');
    return { thread: { id: 'target' } };
  });
  await callCodexAppServer('source-native', 7, 'thread/fork', {
    threadId: 'untrusted', lastTurnId: 'selected', ephemeral: false, excludeTurns: true, threadSource: 'user',
  }, {
    spawnImpl: () => child, authorizeImpl: () => ({ provider: 'codex', project_path: process.cwd() }),
    envResolver: () => process.env, experimentalApi: true,
    beforeRequest: async () => { order.push('verify'); }, onRequestSent: () => order.push('submitted'),
  });
  assert.deepEqual(order, ['verify', 'submitted', 'write']);
  assert.deepEqual(requests.map(request => request.method), ['initialize', 'initialized', 'thread/fork']);
  assert.equal(requests[0].params.capabilities.experimentalApi, true);
  assert.deepEqual(requests[2].params, {
    threadId: 'source-native', lastTurnId: 'selected', ephemeral: false, excludeTurns: true, threadSource: 'user',
  });
});

test('RPC bounds incomplete frames before readline and never submits after initialization overflow', async () => {
  for (const totalOverflow of [false, true]) {
    let submitted = false;
    const child = createRpcChild(() => ({}));
    child.stdin.removeAllListeners('data');
    child.stdin.on('data', () => {
      if (totalOverflow) {
        const line = ' '.repeat(512 * 1024) + '\n';
        for (let i = 0; i < 9; i++) child.stdout.write(line);
      } else child.stdout.write('a'.repeat(1024 * 1024 + 1));
    });
    await assert.rejects(callCodexAppServer('overflow-' + totalOverflow, 7, 'thread/fork', {}, {
      spawnImpl: () => child, authorizeImpl: () => ({ provider: 'codex' }), envResolver: () => process.env,
      onRequestSent: () => { submitted = true; },
    }), /byte limit/);
    assert.equal(submitted, false);
    assert.equal(child.killed, true);
  }
});

test('failed pre-submission recheck does not write fork', async () => {
  const methods: string[] = [];
  const child = createRpcChild(request => { methods.push(request.method); return {}; });
  await assert.rejects(callCodexAppServer('denied-before-send', 7, 'thread/fork', {}, {
    spawnImpl: () => child, authorizeImpl: () => ({ provider: 'codex' }), envResolver: () => process.env,
    beforeRequest: () => { throw new Error('revoked'); },
  }), /revoked/);
  assert.deepEqual(methods, ['initialize', 'initialized']);
});

test('compaction ignores old turns, foreign terminals and cross-thread items before and after binding', async () => {
  const threadId = 'isolated-compaction';
  const child = createRpcChild();
  const running = startCodexCompaction(threadId, 90, compactionOptions(child));
  let resolved = false;
  running.then(() => { resolved = true; });
  await new Promise(resolve => setImmediate(resolve));
  emitRpc(child,
    { method: 'turn/started', params: { threadId, turn: { id: 'old-turn' } } },
    compactionTerminal(threadId, 'completed', 'old-turn'),
    compactionTerminal(threadId, 'interrupted', 'old-turn'),
    compactionItem('other-thread', 'wrong-turn'),
    compactionTerminal('other-thread', 'completed', 'wrong-turn'),
    { method: 'item/completed', params: { threadId, turnId: 'ordinary', item: { type: 'agentMessage', id: 'text' } } },
    compactionTerminal(threadId, 'completed', 'ordinary'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resolved, false);
  assert.equal(child.killed, false);
  assert.equal(isCodexCompactionActive(threadId, 90), true);
  emitRpc(child, compactionItem(threadId, 'own', 'item/started'),
    compactionItem(threadId, 'foreign'),
    compactionTerminal(threadId, 'completed', 'foreign'),
    compactionTerminal(threadId, 'interrupted', 'old-turn'),
    { method: 'error', params: { threadId, turnId: 'foreign', willRetry: false, error: { message: 'foreign failure' } } },
    { method: 'error', params: { threadId, turnId: 'own', willRetry: true, error: { message: 'retrying' } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resolved, false);
  assert.equal(child.killed, false);
  emitRpc(child, compactionItem(threadId, 'own'), compactionTerminal(threadId, 'completed', 'own'));
  assert.deepEqual(await running, { status: 'completed', alreadyRunning: false });
  assert.equal(child.killed, true);
  assert.equal(isCodexCompactionActive(threadId, 90), false);
});

for (const mode of ['before-ack', 'same-chunk', 'ack-error', 'ack-exit', 'ack-timeout']) {
  test(`compaction early notifications preserve the ACK contract for duplicate callers: ${mode}`, async t => {
    if (mode === 'ack-timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    const threadId = `early-${mode}`;
    const child = createRpcChild();
    child.stdin.removeAllListeners('data');
    let compactId: number | undefined;
    child.stdin.on('data', (chunk: Buffer) => {
      const request = JSON.parse(chunk.toString());
      if (request.method === 'thread/compact/start') compactId = request.id;
      else if (request.id != null) emitRpc(child, { id: request.id, result: {} });
    });
    const first = startCodexCompaction(threadId, 91, compactionOptions(child));
    await new Promise(resolve => setImmediate(resolve));
    const second = startCodexCompaction(threadId, 91, compactionOptions(child));
    const outcomes = Promise.allSettled([first, second]);
    let resolved = false;
    outcomes.then(() => { resolved = true; });
    assert.ok(compactId);
    const notifications = [compactionItem(threadId), compactionTerminal(threadId)];
    if (mode === 'same-chunk') {
      emitRpc(child, { id: compactId, result: {} }, ...notifications);
    } else {
      emitRpc(child, ...notifications);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(resolved, false, 'both callers must still wait for the ACK');
      assert.equal(child.killed, false, 'early terminal must not kill the process before its ACK');
      if (mode === 'ack-timeout') t.mock.timers.tick(20_000);
      else if (mode === 'ack-exit') child.emit('exit', 1, null);
      else emitRpc(child, mode === 'ack-error'
        ? { id: compactId, error: { message: 'compact request refused' } }
        : { id: compactId, result: {} });
    }
    const results = await outcomes;
    for (const result of results) {
      assert.equal(result.status, mode.startsWith('ack-') ? 'rejected' : 'fulfilled');
      if (result.status === 'rejected') assert.match(result.reason.message, /refused|exited before accepting|timed out during thread\/compact\/start/);
    }
    assert.equal(child.killed, true);
    assert.equal(isCodexCompactionActive(threadId, 91), false);
  });
}

for (const status of ['failed', 'interrupted', 'missing-item-completion']) {
  test(`compaction rejects its own ${status} terminal and releases duplicate callers`, async () => {
    const threadId = `own-${status}`;
    const child = createRpcChild();
    const first = startCodexCompaction(threadId, 92, compactionOptions(child));
    await new Promise(resolve => setImmediate(resolve));
    const second = startCodexCompaction(threadId, 92, compactionOptions(child));
    const outcomes = Promise.allSettled([first, second]);
    emitRpc(child, compactionItem(threadId, 'compact-turn', 'item/started'));
    if (status === 'missing-item-completion') {
      emitRpc(child, compactionItem(threadId, 'compact-turn', 'item/completed', 'wrong-item'));
    }
    emitRpc(child, compactionTerminal(threadId, status === 'missing-item-completion' ? 'completed' : status));
    for (const result of await outcomes) {
      assert.equal(result.status, 'rejected');
      if (result.status === 'rejected') assert.match(result.reason.message, /failed|interrupted|without a completed contextCompaction item/);
    }
    assert.equal(child.killed, true);
    assert.equal(isCodexCompactionActive(threadId, 92), false);
  });
}

for (const mode of ['timeout', 'exit', 'error']) {
  test(`compaction ${mode} without a terminal rejects and frees the thread`, async t => {
    if (mode === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    const threadId = `unfinished-${mode}`;
    const child = createRpcChild();
    const first = startCodexCompaction(threadId, 93, compactionOptions(child));
    const rejected = assert.rejects(first, /timed out before completion|exited before.*completed|child failed/);
    await new Promise(resolve => setImmediate(resolve));
    emitRpc(child, compactionItem(threadId, 'compact-turn', 'item/started'));
    if (mode === 'timeout') t.mock.timers.tick(5 * 60_000);
    if (mode === 'exit') child.emit('exit', 1, null);
    if (mode === 'error') child.emit('error', new Error('child failed'));
    await rejected;
    assert.equal(child.killed, true);
    assert.equal(isCodexCompactionActive(threadId, 93), false);
  });
}

test('T-1872: the native fork gate fails closed on a machine release without a reviewed fork test', () => {
  // No version literal: an unreviewed release tree stays closed whatever its version says.
  assert.throws(() => assertCodexMessageForkRuntimeReady(), (error: Error & { code?: string; reason?: string }) => (
    error.message === 'runtime_not_ready' && error.code === 'CODEX_FORK_UNREVIEWED'
    && /no reviewed real fork test/u.test(error.reason ?? '')));
  const fake = { treeDigest: 'sha256:unreviewed', version: '0.153.2' };
  assert.throws(() => assertCodexMessageForkRuntimeReady(() => fake as never), /runtime_not_ready/u);
});

test('T-1872: the fork pre-RPC re-check refuses a release that changed after the gate', () => {
  const identity = acquireCodexLaunchIdentity();
  assert.equal(assertCodexMessageForkRuntimeUnchanged(identity), identity);
  fs.appendFileSync(path.join(machine.release, 'codex-package.json'), ' ');
  try {
    assert.throws(() => assertCodexMessageForkRuntimeUnchanged(identity), /CODEX_RUNTIME_CHANGED/u);
  } finally {
    const manifest = path.join(machine.release, 'codex-package.json');
    fs.writeFileSync(manifest, fs.readFileSync(manifest, 'utf8').trimEnd());
  }
});

/** A permit handle carrying `launchIdentity` (or only the gateway's acquisition error). */
function permitWith(launchIdentity: unknown, trace: string[], launchIdentityError: Error | null = null) {
  return {
    launchIdentity, launchIdentityError,
    consume: () => { trace.push('consume'); }, markStarted: () => { trace.push('started'); },
    attachChildIdentity: () => {}, settle: (outcome: string) => { trace.push(`settle:${outcome}`); },
    notStarted: () => { trace.push('not-started'); },
  };
}

test('T-1872 M5: App Server rpc and compaction run the permit identity, never a fresh acquisition', async () => {
  const admitted = acquireCodexLaunchIdentity();
  // Re-point `current`: any re-acquisition would now resolve a different executable.
  pointCurrent(machine.pkg, writeCodexRelease(machine.pkg, '0.157.0'));
  const spawned: string[] = [];
  const base = {
    authorizeImpl: () => ({ project_path: process.cwd(), provider: 'codex' }), envResolver: () => process.env,
  };
  try {
    assert.notEqual(acquireCodexLaunchIdentity().executablePath, admitted.executablePath);
    const trace: string[] = [];
    await callCodexAppServer('m5-rpc', 7, 'skills/list', {}, { ...base, permissionExecution: permitWith(admitted, trace),
      spawnImpl: (command: string) => { spawned.push(command); return createRpcChild(() => ({ data: [] })); } });
    assert.deepEqual(spawned, [admitted.executablePath]);
    assert.deepEqual(trace, ['consume', 'started', 'settle:succeeded']);

    const child = createRpcChild();
    const compaction = startCodexCompaction('m5-compact', 7, { ...base, permissionExecution: permitWith(admitted, []),
      spawnImpl: (command: string) => { spawned.push(command); return child; } });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    emitRpc(child, compactionItem('m5-compact'), compactionTerminal('m5-compact'));
    await compaction;
    assert.deepEqual(spawned, [admitted.executablePath, admitted.executablePath]);
  } finally {
    pointCurrent(machine.pkg, machine.release);
  }
});

test('T-1872 M5: a release edited after admission refuses the App Server spawn', async () => {
  const admitted = acquireCodexLaunchIdentity();
  const manifest = path.join(machine.release, 'codex-package.json');
  const original = fs.readFileSync(manifest);
  let spawns = 0;
  const trace: string[] = [];
  fs.appendFileSync(manifest, ' ');
  try {
    await assert.rejects(callCodexAppServer('m5-changed', 7, 'skills/list', {}, {
      authorizeImpl: () => ({ project_path: process.cwd(), provider: 'codex' }), envResolver: () => process.env,
      permissionExecution: permitWith(admitted, trace),
      spawnImpl: () => { spawns += 1; return createRpcChild(); },
    }), /CODEX_RUNTIME_CHANGED/u);
  } finally { fs.writeFileSync(manifest, original); }
  assert.equal(spawns, 0);
  assert.ok(!trace.includes('settle:succeeded'));
});

test('T-1872 M1: a permit without an identity refuses with its cause even when acquisition would succeed', async () => {
  let spawns = 0;
  const trace: string[] = [];
  const cause = Object.assign(new Error('CODEX_MACHINE_CLI_MISSING'), { code: 'CODEX_MACHINE_CLI_MISSING' });
  assert.ok(acquireCodexLaunchIdentity(), 'a fresh acquisition would succeed here');
  await assert.rejects(callCodexAppServer('m1-missing', 7, 'skills/list', {}, {
    authorizeImpl: () => ({ project_path: process.cwd(), provider: 'codex' }), envResolver: () => process.env,
    permissionExecution: permitWith(null, trace, cause),
    spawnImpl: () => { spawns += 1; return createRpcChild(); },
  }), /Codex غير مثبّت على الجهاز/u);
  assert.equal(spawns, 0);
  assert.deepEqual(trace, ['not-started']);
});
