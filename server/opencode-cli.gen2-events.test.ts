/**
 * ADR-268 S3: the launcher with OpenCode 2's event module, on lines captured from the real
 * 2.6.4 binary (`adapter/gen2/__fixtures__/opencode-2.6.4/s3`):
 *  - three provider retries in a row end the turn at once with the vendor's message;
 *  - a refused argv shows one honest error, and the usage text on stdout is never a reply.
 * The harness is the launch-stream suite's (fake child, mocked services).
 */
// B-1544: must stay the first app-side import (HOME, DATABASE_PATH, harness roots).
import { removeSandbox } from './modules/providers/tests/helpers/hermetic-sandbox.js';
import './shared/__tests__/stub-harness-binaries.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after, beforeEach, mock } from 'node:test';

import Database from 'better-sqlite3';

import { fakeOpenCodeParityRuntime, fakeOpenCodePermissionParity } from './shared/__tests__/fake-opencode-parity.js';

const url = (relativePath: string) => new URL(relativePath, import.meta.url).href;
const MODEL = 'opencode/test-model';
const OVERFLOW_TEXT = 'request (40213 tokens) exceeds the available context size (32768 tokens)';

type FakeChild = EventEmitter & {
  stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; pid: number;
  exitCode: number | null; signalCode: string | null; kills: string[]; kill: (signal?: string) => boolean;
};
let spawned: Array<{ args: string[]; env: Record<string, string | undefined> }> = [];
let resolvedModel = MODEL;
let localWindow: number | null = null;
const LOCAL_MODEL = 'nassaj_local_1/qwen3-8b';
// The size of the live per-user governance copy the real overflow ran with (B-1754).
const GOVERNANCE_FILE = path.join(process.env.TMPDIR || os.tmpdir(), `b1755-agents-${process.pid}.md`);
writeFileSync(GOVERNANCE_FILE, 'g'.repeat(40_931));
// The slim local32 copy (S3 content at nassaj-core 3d0af49: 15,150 bytes).
const LOCAL_GOVERNANCE_FILE = path.join(process.env.TMPDIR || os.tmpdir(), `local32-agents-${process.pid}.md`);
writeFileSync(LOCAL_GOVERNANCE_FILE, 'l'.repeat(15_150));
const LOCAL_CONFIG_HOME = '/fake/users/7/.config-local';
let localTierError: (Error & { code?: string }) | null = null;
let localOutputReserve = 4096;
// A resumed session's opencode.db (B-1755 / I8): last assistant usage is the fill.
const DB_DIR = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ls-db-'));
const SESSION_DB = path.join(DB_DIR, 'opencode.db');
let sessionDbPath = '/nonexistent/opencode.db';
function seedSessionFill(input: number) {
  const db = new Database(SESSION_DB);
  db.exec('CREATE TABLE IF NOT EXISTS message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT); DELETE FROM message;');
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('m1', 'ses-ls', 1, JSON.stringify({ role: 'user' }));
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('m2', 'ses-ls', 2, JSON.stringify({
    role: 'assistant', providerID: 'glm', modelID: 'glm-5.2', tokens: { input, cache: { read: 0 } },
  }));
  db.close();
  sessionDbPath = SESSION_DB;
}
let child: FakeChild | null = null;

const spawnFake = (_cmd: string, args: string[], opts: { env?: Record<string, string | undefined> } = {}) => {
  const created = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 0,
    exitCode: null, signalCode: null, kills: [] as string[],
  }) as FakeChild;
  created.kill = (signal = 'SIGTERM') => {
    created.kills.push(signal);
    created.signalCode = signal;
    setImmediate(() => created.emit('close', null));
    return true;
  };
  child = created;
  spawned.push({ args, env: opts.env ?? {} });
  return created;
};

/** Mirrors the live branches of the real normalizer that this suite depends on. */
const fakeNormalize = (_provider: string, raw: Record<string, any>, sessionId: string | null) => {
  if (raw.type === 'text') return [{ id: raw.id, kind: 'stream_delta', content: raw.part.text, sessionId, provider: 'opencode' }];
  if (raw.type === 'step_finish') return [{ id: raw.id, kind: 'stream_end', sessionId, provider: 'opencode' }];
  if (raw.type === 'session.compacted') return [];
  if (raw.type === 'error') {
    const content = String(raw.error?.data?.message ?? raw.error?.message ?? 'error');
    return [{
      id: raw.id, kind: 'error', content, sessionId, provider: 'opencode',
      ...(/exceeds?[^.]*context/u.test(content) ? { code: 'provider_context_overflow' } : {}),
    }];
  }
  return [];
};

// The real guard, loaded under a distinct URL before shared/utils is mocked.
const realGuard = await import(`${url('./services/isolation/opencode-baseurl-guard.js')}?real`);
mock.module(url('./services/isolation/opencode-baseurl-guard.js'), { namedExports: realGuard });
const realLocal = await import(`${url('./services/isolation/local-model-config.js')}?real`);
const { default: _default, ...childProcess } = await import('node:child_process');
mock.module('child_process', { namedExports: { ...childProcess, spawn: spawnFake } });
mock.module('cross-spawn', { defaultExport: spawnFake });
mock.module(url('./modules/database/index.js'), {
  namedExports: {
    messageAuthorsDb: { recordUserMessage: () => undefined },
    participantsDb: { recordSpawn: () => undefined },
    sessionsDb: { getSessionEnginePin: () => null, setSessionEnginePin: () => undefined },
    auditLogDb: { record: () => undefined },
  },
});
mock.module(url('./modules/providers/services/sessions.service.js'), {
  namedExports: { sessionsService: { normalizeMessage: fakeNormalize } },
});
mock.module(url('./modules/providers/services/turn-timing.service.js'), {
  namedExports: {
    createTurnTimer: () => ({ markModelActivity: () => undefined, startedAt: () => new Date().toISOString() }),
    settleTurnTiming: () => ({}),
  },
});
mock.module(url('./modules/providers/services/provider-auth.service.js'), {
  namedExports: { providerAuthService: { isProviderInstalled: async () => true } },
});
mock.module(url('./modules/providers/services/provider-models.service.js'), {
  namedExports: { providerModelsService: { resolveResumeModel: async () => resolvedModel } },
});
mock.module(url('./modules/providers/services/provider-secrets.service.js'), {
  namedExports: { providerSecretsService: { getQwenProfile: () => null, getOwnVendorKey: () => null } },
});
mock.module(url('./modules/providers/list/opencode/opencode-redaction-secrets.js'), {
  namedExports: { collectOpenCodeTurnSecrets: () => [] },
});
mock.module(url('./services/notification-orchestrator.js'), {
  namedExports: { notifyRunFailed: () => undefined, notifyRunStopped: () => undefined, notifyPermissionRequired: () => undefined },
});
const realUtils = await import(`${url('./shared/utils.js')}?real`);
mock.module(url('./shared/utils.js'), {
  namedExports: {
    ...realUtils,
    createNormalizedMessage: (payload: object) => payload,
    stampCoordinatorId: (payload: object) => payload,
    resolveOpenCodeBinaryPath: () => '/fake/opencode',
  },
});
// ADR-280: the session relay is not under test here (its own suite: opencode-cli.peer-relay.acceptance.test.ts).
mock.module(url('./modules/peer-relay/index.js'), {
  namedExports: { attachRelayToRun: async () => null, readPeerDeliveryTurn: () => null, recordSessionMode: () => undefined },
});
mock.module(url('./shared/cwd-check.js'), {
  namedExports: { checkCwdExists: async () => ({ ok: true }), buildCwdMissingPayload: () => ({}) },
});
mock.module(url('./shared/spawn-error.js'), {
  namedExports: { mapSpawnError: (error: Error) => ({ code: 'spawn_error', fallbackMessage: error.message }) },
});
mock.module(url('./services/isolation/resolve-provider-env.js'), {
  namedExports: { resolveProviderEnv: () => ({ PATH: '/usr/bin', XDG_CONFIG_HOME: '/nonexistent-launch-stream', XDG_DATA_HOME: '/nonexistent-launch-stream-data' }) },
});
mock.module(url('./services/provider-run-presence.js'), {
  namedExports: { beginProviderRun: () => ({ end: () => undefined, rekey: () => undefined, setPid: () => undefined, clearPid: () => undefined }) },
});
mock.module(url('./modules/providers/harness-update/spawn-admission.js'), {
  namedExports: { refuseSpawnIfHarnessUpdating: () => false },
});
// B-2080: the OpenCode version gate's probe; a gen-1 answer keeps the real run-command
// (and its command-board/database imports) out of this unit's module graph.
mock.module(url('./modules/providers/harness-update/run-command.js'), {
  namedExports: { defaultRunVersion: async () => 'opencode v2.6.4' },
});
mock.module(url('./modules/providers/list/opencode/opencode-home.js'), {
  namedExports: {
    resolveOpenCodeDatabasePathForUser: () => sessionDbPath,
    isOpenCodeSessionOnlyOnGrantTree: () => false,
    openCodeDataHomeMayHold: () => true,
  },
});
mock.module(url('./services/isolation/local-model-config.js'), {
  namedExports: {
    assertLocalModelAvailable: () => undefined,
    authorizedLocalModelServers: () => [],
    isLocalModel: (model: unknown) => typeof model === 'string' && model.startsWith('nassaj_local_'),
    localModelsEnabled: () => true,
    localModelContextWindow: () => localWindow,
    localModelOutputReserve: () => localOutputReserve,
    LOCAL_MIN_WORKING_MARGIN_TOKENS: realLocal.LOCAL_MIN_WORKING_MARGIN_TOKENS,
    checkLocalModelContextFit: realLocal.checkLocalModelContextFit,
    estimatePromptTokens: realLocal.estimatePromptTokens,
    LOCAL_MODEL_CONTEXT_EXCEEDED: realLocal.LOCAL_MODEL_CONTEXT_EXCEEDED,
  },
});
mock.module(url('./services/isolation/local-model-timeout.js'), { namedExports: { watchLocalModelProgress: () => null } });
mock.module(url('./services/isolation/provision-user-dirs.js'), {
  namedExports: { provisionUserDirs: () => undefined, userConfigDir: () => '/fake/config' },
});
mock.module(url('./services/isolation/opencode-config-material.js'), { namedExports: { materializeOpenCodeConfig: () => true } });
mock.module(url('./modules/providers/list/opencode/opencode-local-tier.js'), {
  namedExports: {
    prepareOpenCodeLocalTier: () => {
      if (localTierError) throw localTierError;
      return { configHome: LOCAL_CONFIG_HOME, governance: { ok: true, governancePath: LOCAL_GOVERNANCE_FILE } };
    },
  },
});
mock.module(url('./modules/providers/list/opencode/opencode-governance.js'), {
  namedExports: { ensureOpenCodeGovernance: () => ({ ok: true, governancePath: GOVERNANCE_FILE }), OPENCODE_GOVERNANCE_MISSING_MESSAGE: 'governance missing' },
});
// ADR-226: the parity launch (Claude's mode, L1, engine) and the fd-3 runtime are not under test here.
const realPermissions = await import(url('./modules/providers/list/opencode/opencode-run-permissions.js'));
mock.module(url('./modules/providers/list/opencode/opencode-run-permissions.js'), {
  namedExports: { ...realPermissions, resolveOpenCodePermissionParity: fakeOpenCodePermissionParity },
});
mock.module(url('./modules/providers/list/opencode/opencode-parity-runtime.js'), { namedExports: fakeOpenCodeParityRuntime });
const { OPENCODE_GEN2_EVENTS } = await import(url('./modules/providers/list/opencode/adapter/gen2/events.js'));
mock.module(url('./modules/providers/list/opencode/opencode-version-gate.js'), {
  namedExports: { resolveOpenCodeAdapter: async () => ({ adapter: { ...(await import('./modules/providers/list/opencode/adapter/__tests__/single-child.js')).fixtureAdapter, events: OPENCODE_GEN2_EVENTS }, refusal: null, current: () => true }) },
});
const { spawnOpenCode } = await import('./opencode-cli.js');

after(() => {
  mock.restoreAll();
  removeSandbox();
});

beforeEach(() => {
  spawned = []; child = null; resolvedModel = MODEL; localWindow = null;
  localTierError = null; localOutputReserve = 4096; sessionDbPath = '/nonexistent/opencode.db';
});

const PNG = `data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`;

async function launch(prompt: string, options: Record<string, unknown> = {}) {
  const frames: Array<Record<string, any>> = [];
  const ws = { userId: 7, send: (frame: Record<string, any>) => { frames.push(frame); }, setSessionId: () => undefined };
  const run = spawnOpenCode(prompt, { cwd: process.cwd(), sessionId: 'ses-ls', ...options }, ws as never)
    .then(() => null, (error: unknown) => error);
  for (let i = 0; i < 20 && spawned.length === 0 && frames.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return { frames, run };
}


const FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname),
  'modules/providers/list/opencode/adapter/gen2/__fixtures__/opencode-2.6.4/s3');
const captured = (name: string) => JSON.parse(readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8'));
const jsonLine = (event: object) => `${JSON.stringify(event)}\n`;

test('S3: three provider retries in a row end the turn with the vendor\'s message', { timeout: 3000 }, async () => {
  const { frames, run } = await launch('hello');
  const fake = child as FakeChild;
  // The whole captured stream: 10 retries over 81 s, then the error. Nassaj stops at the 3rd.
  for (const event of captured('provider-500').events) fake.stdout.write(jsonLine(event));
  const started = Date.now();
  const outcome = await run;
  assert.ok(Date.now() - started < 1000, 'the run ends quickly');
  assert.ok(fake.kills.length >= 1, 'the child is killed');
  const errors = frames.filter((frame) => frame.kind === 'error');
  assert.equal(errors.length, 1, `error frames: ${JSON.stringify(errors)}`);
  assert.deepEqual([errors[0].code, errors[0].content], ['provider_retry_exhausted', 'fake provider error 500']);
  assert.ok(outcome instanceof Error);
  assert.equal((outcome as Error & { providerErrorCode?: string }).providerErrorCode, 'provider_retry_exhausted');
});

test('S3: a refused argv shows one error; the usage text on stdout is not a reply', { timeout: 3000 }, async () => {
  const { frames, run } = await launch('hello');
  const fake = child as FakeChild;
  const badArgv = captured('bad-argv');
  for (const event of badArgv.events) fake.stdout.write(`${event.unparsed}\n`);
  fake.stderr.write(badArgv.stderr);
  await new Promise((resolve) => setImmediate(resolve));
  fake.emit('close', 1);
  await run;
  assert.deepEqual(frames.filter((frame) => frame.kind === 'stream_delta'), [], 'no usage line as reply text');
  const errors = frames.filter((frame) => frame.kind === 'error');
  assert.deepEqual(errors.map((frame) => frame.code), ['opencode_cli_args_rejected']);
});
