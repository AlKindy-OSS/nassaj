/**
 * openai-codex.permission-ceiling.test.ts — T-884 (committee decision 2026-07-14):
 * proves the Codex sandbox CEILING at the one place both live spawn paths funnel
 * through (server/openai-codex.js: mapPermissionModeToCodexOptions), plus a
 * behavioural regression driving queryCodex end-to-end with @openai/codex-sdk mocked
 * at the module boundary — no real `codex` binary, no network — asserting the actual
 * threadOptions handed to the SDK.
 *
 * The danger it locks down: the interactive WS path forwards CLIENT-supplied options
 * straight into queryCodex, so before this fix a client could pick
 * permissionMode:'bypassPermissions' and get sandboxMode:'danger-full-access' — full
 * disk + network on a shared uid. After the fix, danger-full-access is reachable ONLY
 * behind the operator env flag CODEX_ALLOW_FULL_ACCESS==='true'.
 *
 * T-895/B-169 extends the same lockdown to the network channel: the WS-forwarded
 * client options `networkAccess` / `networkAccessEnabled` used to enable outbound
 * network under workspace-write, which on a shared uid (reads still open until T-893)
 * let any authenticated user exfiltrate another user's auth.json in one turn. The
 * client opt-in is now IGNORED; network is enabled EXCLUSIVELY by the server flag
 * CODEX_WORKSPACE_NETWORK==='true'. Web search is additionally pinned OFF at launch.
 *
 * Runner: node:test + node:assert/strict via
 *   npx tsx --experimental-test-module-mocks --tsconfig server/tsconfig.json --test <this file>
 */

import assert from 'node:assert/strict';
import { after, describe, it, mock } from 'node:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { acceptFixtureRuntimeCompat, createCodexMachineFixture } from './shared/tests/codex-release-fixture.js';
// Pure string/path helpers (no module-level home read), safe before the bootstrap below.
import { codexHeaderLine } from './modules/providers/services/cost/__tests__/bound-transcripts.js';

// ---------------------------------------------------------------------------
// Bootstrap — MUST run before importing any project module (mirrors
// codex-spawn-isolation.test.ts): the DB singleton resolves DATABASE_PATH on first
// use, and the governance gate reads os.homedir()/.claude/AGENTS.md.
// ---------------------------------------------------------------------------
const sandbox = fs.mkdtempSync('/var/tmp/nassaj-codex-ceiling-');
const ORIGINAL_HOME = process.env.HOME;
const ORIGINAL_DB = process.env.DATABASE_PATH;
const ORIGINAL_FULL_ACCESS = process.env.CODEX_ALLOW_FULL_ACCESS;
const ORIGINAL_WS_NETWORK = process.env.CODEX_WORKSPACE_NETWORK;

const sandboxHome = path.join(sandbox, 'home');
const sandboxCwd = path.join(sandbox, 'project'); // a real cwd so checkCwdExists passes
fs.mkdirSync(path.join(sandboxHome, '.claude'), { recursive: true });
fs.mkdirSync(sandboxCwd, { recursive: true });
// Seed neutral governance so the fail-closed Codex governance gate (ADR-057 §5)
// passes and the spawn proceeds to build threadOptions — this test is about the
// sandbox ceiling, not the gate.
fs.writeFileSync(
  path.join(sandboxHome, '.claude', 'AGENTS.md'),
  '# AGENTS.md — neutral nassaj governance\nplatform-agnostic instructions.\n',
);
process.env.HOME = sandboxHome;
// T-1872: a machine Codex release fixture stands in for ~/.local/bin/codex.
const codexMachine = createCodexMachineFixture(path.join(sandbox, 'codex-machine'));
await acceptFixtureRuntimeCompat();
process.env.CODEX_PATH = codexMachine.launcher;
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');
// Start from a known-clean flag state; individual cases opt in explicitly.
delete process.env.CODEX_ALLOW_FULL_ACCESS;
delete process.env.CODEX_WORKSPACE_NETWORK;

assert.equal(os.homedir(), sandboxHome, 'os.homedir() must honor the sandboxed $HOME');

// Neutralize module-level setInterval (openai-codex.js's session-cleanup timer) so
// the runner is not held alive after assertions complete.
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = function patchedSetInterval(this: unknown, ...callArgs: unknown[]) {
  const timer = (realSetInterval as unknown as (...a: unknown[]) => NodeJS.Timeout)(...callArgs);
  timer.unref();
  return timer;
} as unknown as typeof globalThis.setInterval;

// --- Mock the Codex SDK: capture the options handed to startThread/resumeThread
// (the ceiling under test) and return a thread whose event stream is empty so
// queryCodex runs cleanly to completion without a real subprocess. ---
type ThreadOptions = {
  sandboxMode?: string;
  approvalPolicy?: string;
  networkAccessEnabled?: boolean;
  webSearchEnabled?: boolean;
  webSearchMode?: string;
  modelReasoningEffort?: string;
  [k: string]: unknown;
};
type ThreadStart = { method: 'start' | 'resume'; options: ThreadOptions | undefined };
const threadStarts: ThreadStart[] = [];
const codexStarts: Array<Record<string, any>> = [];
let runStreamedFailure: Error | null = null;
let runStreamedEvents: (() => AsyncGenerator<unknown, void, unknown>) | null = null;

let lastRunSignal: AbortSignal | undefined;

class FakeThread {
  async runStreamed(_input?: unknown, turnOptions?: { signal?: AbortSignal }): Promise<{ events: AsyncGenerator<unknown, void, unknown> }> {
    lastRunSignal = turnOptions?.signal;
    if (runStreamedFailure) {
      const error = runStreamedFailure;
      runStreamedFailure = null;
      throw error;
    }
    if (runStreamedEvents) return { events: runStreamedEvents() };
    async function* noEvents(): AsyncGenerator<unknown, void, unknown> {
      // intentionally empty — the assertion target is the captured threadOptions
    }
    return { events: noEvents() };
  }
}

class FakeCodex {
  constructor(options?: Record<string, any>) {
    codexStarts.push(options ?? {});
  }

  startThread(options?: ThreadOptions): FakeThread {
    threadStarts.push({ method: 'start', options });
    return new FakeThread();
  }

  resumeThread(_id: string, options?: ThreadOptions): FakeThread {
    threadStarts.push({ method: 'resume', options });
    return new FakeThread();
  }
}

mock.module('@openai/codex-sdk', { namedExports: { Codex: FakeCodex } });

// Now safe to import the modules under test (they pick up the tmp DB + HOME + mock).
const { initializeDatabase, closeConnection, participantsDb, sessionsDb, userDb, credentialRegistryDb, projectsDb, getConnection } = await import('@/modules/database/index.js');
const codexModule = await import('@/openai-codex.js');
// ADR-206 S1: a busy CI host must not flip the per-turn helpers switch in this suite.
const { codexHelpersRuntime } = await import('@/modules/providers/list/codex/codex-helpers-switch.js');
codexHelpersRuntime.cpu = () => ({ percent: 10, source: 'window' });
// ADR-206 S3/S4: no real /proc scan, signal or oom write from the launch path in this suite.
const { codexTurnProcessRuntime } = await import('@/modules/providers/list/codex/codex-memory-breaker.js');
type BreakerTurnSpy = { tag: string; launchMs: number; helpers: boolean; abort(reason: string): void; unregistered?: boolean };
type CleanupSpyResult = { outcome: 'absent' | 'present' | 'hidden' | 'uncertain'; stopped: Array<{ pid: number; comm: string }> };
const processCalls = {
  cleanup: [] as Array<{ tag: string; launchMs: number }>,
  protect: [] as string[],
  registered: [] as BreakerTurnSpy[],
};
let cleanupResult: CleanupSpyResult = { outcome: 'absent', stopped: [] };
let breachValue: { memoryPercent: number; treeKb: number; totalKb: number } | null = null;
codexTurnProcessRuntime.cleanup = async (input) => { processCalls.cleanup.push(input); return cleanupResult; };
codexTurnProcessRuntime.protectExecChild = (tag) => { processCalls.protect.push(tag); return true; };
codexTurnProcessRuntime.breaker = {
  register: (turn) => {
    const spy = turn as unknown as BreakerTurnSpy;
    processCalls.registered.push(spy);
    return { unregister: () => { spy.unregistered = true; }, breach: () => breachValue };
  },
};
// ADR-206 S2: the helpers lease runtime is spied; the real memory check is S2's own suite.
const { codexHelpersLeaseRuntime } = await import('@/modules/providers/list/codex/codex-helpers-lease.js');
type LeaseEndSpy = { started: boolean; succeeded: boolean; cleanup: { outcome: string } | null; notBeforeMs: number | null };
const leaseCalls = {
  reserve: [] as Array<{ tag: string; userId: number | null }>,
  first: [] as Array<{ tag: string; notBeforeMs: number }>,
  finish: [] as Array<{ tag: string; end: LeaseEndSpy; cleanupsSoFar: number }>,
};
let reserveResult: boolean | 'throw' = true;
codexHelpersLeaseRuntime.leases = {
  reserve: async (ctx) => {
    leaseCalls.reserve.push(ctx);
    if (reserveResult === 'throw') throw new Error('SQLITE_BUSY');
    return reserveResult;
  },
  firstStreamEvent: (tag, notBeforeMs) => { leaseCalls.first.push({ tag, notBeforeMs }); },
  finish: (tag, end) => {
    leaseCalls.finish.push({ tag, end: end as LeaseEndSpy, cleanupsSoFar: processCalls.cleanup.length });
    return 'released';
  },
};
const {
  queryCodex, mapPermissionModeToCodexOptions, resolveCodexNetworkAccess, resolveCodexReasoningEffort,
  transformCodexEvent, abortCodexSession,
} =
  codexModule as unknown as {
    queryCodex: (command: string, options: unknown, ws: unknown) => Promise<void>;
    abortCodexSession: (sessionId: string) => boolean;
    transformCodexEvent: (event: unknown, turnNonce: string) => { uuid?: string };
    mapPermissionModeToCodexOptions: (
      mode: string | undefined,
      env?: Record<string, string | undefined>,
      execution?: { mode: string; effectivePolicy: { profileId: string } | null },
    ) => { sandboxMode: string; approvalPolicy: string };
    resolveCodexNetworkAccess: (
      options?: Record<string, unknown>,
      env?: Record<string, string | undefined>,
    ) => true | undefined;
    resolveCodexReasoningEffort: (reasoningEffort: unknown) => string | undefined;
  };

// Restore the real setInterval now that the import graph's timers are unref'd.
globalThis.setInterval = realSetInterval;

await initializeDatabase();
const permissionTestUser = userDb.createUser('codex-ceiling-user', 'hash', 'user');
const fakeRolloutPath = path.join(
  sandboxHome,
  '.nassaj-users',
  String(permissionTestUser.id),
  '.codex',
  'sessions',
  // ADR-201 A1: a rollout is read only when named after its thread and opened by its session_meta.
  'rollout-2026-07-26T04-12-29-fake-thread-id.jsonl',
);
const FAKE_ROLLOUT_HEADER = codexHeaderLine('fake-thread-id');
fs.mkdirSync(path.dirname(fakeRolloutPath), { recursive: true });
fs.writeFileSync(fakeRolloutPath, FAKE_ROLLOUT_HEADER);
// ADR-282: resuming a chat needs being added to its project; its creator is.
projectsDb.createProjectPath(sandboxCwd, null, permissionTestUser.id);
sessionsDb.createSession('fake-thread-id', 'codex', sandboxCwd, undefined, undefined, undefined, fakeRolloutPath);
participantsDb.recordSpawn('fake-thread-id', permissionTestUser.id);

after(() => {
  globalThis.setInterval = realSetInterval;
  closeConnection();
  const restore = (key: string, original: string | undefined): void => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  };
  restore('HOME', ORIGINAL_HOME);
  restore('DATABASE_PATH', ORIGINAL_DB);
  restore('CODEX_ALLOW_FULL_ACCESS', ORIGINAL_FULL_ACCESS);
  restore('CODEX_WORKSPACE_NETWORK', ORIGINAL_WS_NETWORK);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

/** Minimal ws stub carrying the spawner's userId. */
function makeWs(userId: number | null): { userId: number | null; send: (m: unknown) => void; sent: unknown[] } {
  const sent: unknown[] = [];
  return { userId, send: (message) => { sent.push(message); }, sent };
}

/** Runs a fn with temporary process.env overrides, restoring them after. */
async function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Drives queryCodex once (as the test member) and returns the captured threadOptions. */
async function spawnAndCapture(options: Record<string, unknown>): Promise<ThreadOptions | undefined> {
  const before = threadStarts.length;
  await queryCodex(
    'ping',
    { cwd: sandboxCwd, model: 'gpt-5-codex', ...options },
    makeWs(permissionTestUser.id),
  );
  assert.equal(
    threadStarts.length,
    before + 1,
    'queryCodex must start/resume exactly one thread per spawn',
  );
  return threadStarts[threadStarts.length - 1].options;
}

// ===========================================================================
// Part 1 — Pure unit tests of the parser + network resolver (env injected).
// ===========================================================================
describe('mapPermissionModeToCodexOptions — sandbox ceiling (T-884)', () => {
  it('caps bypassPermissions to workspace-write by DEFAULT (no flag)', () => {
    assert.deepEqual(mapPermissionModeToCodexOptions('bypassPermissions', {}), {
      sandboxMode: 'workspace-write',
      approvalPolicy: 'never',
    });
  });

  it('caps bypassPermissions even when the flag is present-but-not-"true"', () => {
    for (const bad of ['1', 'yes', 'TRUE', 'on', '']) {
      assert.equal(
        mapPermissionModeToCodexOptions('bypassPermissions', { CODEX_ALLOW_FULL_ACCESS: bad })
          .sandboxMode,
        'workspace-write',
        `flag value ${JSON.stringify(bad)} must NOT unlock danger-full-access`,
      );
    }
  });

  it('unlocks danger-full-access ONLY with CODEX_ALLOW_FULL_ACCESS==="true"', () => {
    assert.deepEqual(
      mapPermissionModeToCodexOptions('bypassPermissions', { CODEX_ALLOW_FULL_ACCESS: 'true' }),
      { sandboxMode: 'danger-full-access', approvalPolicy: 'never' },
    );
  });

  it('acceptEdits is workspace-write/never with NO flag (fleet default)', () => {
    assert.deepEqual(mapPermissionModeToCodexOptions('acceptEdits', {}), {
      sandboxMode: 'workspace-write',
      approvalPolicy: 'never',
    });
  });

  it('default (and an absent mode) is workspace-write/on-request with NO flag', () => {
    for (const mode of ['default', undefined] as (string | undefined)[]) {
      const r = mapPermissionModeToCodexOptions(mode, {});
      assert.equal(r.sandboxMode, 'workspace-write');
      assert.equal(r.approvalPolicy, 'on-request');
    }
  });

  // B-2043: a scheduled Codex `plan` used to fall to `default`, which is
  // danger-full-access on a host with the parity flag. Plan and any unknown
  // mode now refuse before launch, under either flag value.
  it('refuses plan and unknown modes instead of running them as default (fail closed)', () => {
    for (const env of [{}, { CODEX_ALLOW_FULL_ACCESS: 'true' }]) {
      for (const mode of ['plan', 'auto', 'nonsense', 'coordinator', '', null]) {
        assert.throws(
          () => mapPermissionModeToCodexOptions(mode as string, env),
          (error: { code?: string; message?: string }) => error.code === 'codex_permission_mode_unsupported'
            && /CODEX_PERMISSION_MODE_UNSUPPORTED/u.test(String(error.message)),
          `${JSON.stringify(mode)} with ${JSON.stringify(env)}`,
        );
      }
    }
  });
});

// ===========================================================================
// Part 1b — Owner parity override (B-603, 2026-08-10). CODEX_ALLOW_FULL_ACCESS
// no longer unlocks ONE mode: it declares the deployment unsandboxed for Codex,
// so EVERY write-capable mode drops the OS wall — matching Claude, which runs
// with no sandbox at all. What it must NOT do is drop the CONSENT layer: each
// mode keeps its own approvalPolicy. These two facts are the whole contract.
// ===========================================================================
describe('mapPermissionModeToCodexOptions — parity override (B-603)', () => {
  it('enforce consumes the server-resolved policy instead of client mode or legacy env flags', () => {
    assert.deepEqual(mapPermissionModeToCodexOptions('default', {}, {
      mode: 'enforce', effectivePolicy: { profileId: 'full_delegation' },
    }), { sandboxMode: 'danger-full-access', approvalPolicy: 'never' });
    assert.throws(
      () => mapPermissionModeToCodexOptions('bypassPermissions', {}, {
        mode: 'enforce', effectivePolicy: null,
      }),
      /PERMISSION_EFFECTIVE_POLICY_REQUIRED/u,
    );
  });
  const ON = { CODEX_ALLOW_FULL_ACCESS: 'true' };

  it('every write-capable mode is unsandboxed when the flag is on', () => {
    for (const mode of ['default', 'acceptEdits', 'bypassPermissions', undefined] as (string | undefined)[]) {
      assert.equal(
        mapPermissionModeToCodexOptions(mode, ON).sandboxMode,
        'danger-full-access',
        `mode ${JSON.stringify(mode)} must lose the OS wall under the parity override`,
      );
    }
  });

  it('KEEPS the per-mode consent layer — the wall goes, the prompt stays', () => {
    // The regression this guards: reading the override as "Codex may now do anything
    // unattended". 'default' means the user is asked; that is Claude's default too,
    // and the override is about the sandbox dimension ONLY.
    assert.equal(mapPermissionModeToCodexOptions('default', ON).approvalPolicy, 'on-request');
    assert.equal(mapPermissionModeToCodexOptions('acceptEdits', ON).approvalPolicy, 'never');
    assert.equal(mapPermissionModeToCodexOptions('bypassPermissions', ON).approvalPolicy, 'never');
  });

  it('is strict-"true" only — no other value unsandboxes any mode', () => {
    for (const bad of ['1', 'yes', 'TRUE', 'on', '', undefined]) {
      for (const mode of ['default', 'acceptEdits', 'bypassPermissions']) {
        assert.equal(
          mapPermissionModeToCodexOptions(mode, { CODEX_ALLOW_FULL_ACCESS: bad }).sandboxMode,
          'workspace-write',
          `flag ${JSON.stringify(bad)} must leave mode ${mode} sandboxed`,
        );
      }
    }
  });
});

describe('resolveCodexNetworkAccess — server-flag-ONLY, client opt-in removed (T-895/B-169)', () => {
  it('returns undefined (OFF) with no flag and no client fields', () => {
    assert.equal(resolveCodexNetworkAccess({}, {}), undefined);
  });

  it('IGNORES a client per-session networkAccess:true (the B-169 hole)', () => {
    assert.equal(
      resolveCodexNetworkAccess({ networkAccess: true }, {}),
      undefined,
      'client-supplied networkAccess must NOT enable the network',
    );
  });

  it('IGNORES the client alias networkAccessEnabled:true', () => {
    assert.equal(
      resolveCodexNetworkAccess({ networkAccessEnabled: true }, {}),
      undefined,
      'client-supplied networkAccessEnabled must NOT enable the network',
    );
  });

  it('IGNORES client opt-in even when both network keys are set', () => {
    assert.equal(
      resolveCodexNetworkAccess({ networkAccess: true, networkAccessEnabled: true }, {}),
      undefined,
    );
  });

  it('enables ONLY via the operator flag CODEX_WORKSPACE_NETWORK==="true"', () => {
    assert.equal(resolveCodexNetworkAccess({}, { CODEX_WORKSPACE_NETWORK: 'true' }), true);
  });

  it('operator flag owns the switch regardless of client fields', () => {
    assert.equal(
      resolveCodexNetworkAccess({ networkAccess: false }, { CODEX_WORKSPACE_NETWORK: 'true' }),
      true,
    );
  });

  it('ignores a falsey/non-"true" flag (and client opt-in cannot substitute)', () => {
    assert.equal(resolveCodexNetworkAccess({}, { CODEX_WORKSPACE_NETWORK: '1' }), undefined);
    assert.equal(resolveCodexNetworkAccess({}, { CODEX_WORKSPACE_NETWORK: 'TRUE' }), undefined);
    assert.equal(
      resolveCodexNetworkAccess({ networkAccess: true }, { CODEX_WORKSPACE_NETWORK: '' }),
      undefined,
    );
  });
});

describe('resolveCodexReasoningEffort — SDK-enum validation + clamp (T-905)', () => {
  it('passes through the SDK-native values unchanged', () => {
    for (const value of ['minimal', 'low', 'medium', 'high', 'xhigh']) {
      assert.equal(resolveCodexReasoningEffort(value), value);
    }
  });

  it('is case-insensitive', () => {
    assert.equal(resolveCodexReasoningEffort('HIGH'), 'high');
    assert.equal(resolveCodexReasoningEffort('Medium'), 'medium');
  });

  it('clamps the Claude-only tiers (no ModelReasoningEffort equivalent) to xhigh', () => {
    assert.equal(resolveCodexReasoningEffort('max'), 'xhigh');
    assert.equal(resolveCodexReasoningEffort('ultracode'), 'xhigh');
  });

  it('omits the field (undefined) for "none", empty, missing, or unknown values', () => {
    for (const bad of ['none', '', undefined, null, 'nonsense', 123, {}]) {
      assert.equal(
        resolveCodexReasoningEffort(bad as unknown as string),
        undefined,
        `${JSON.stringify(bad)} must NOT be forwarded raw to the SDK`,
      );
    }
  });
});

// ===========================================================================
// Part 2 — Behavioural regression: NO live path reaches danger-full-access
// without the explicit flag (qa-critic veto requirement). Drives queryCodex and
// asserts the actual threadOptions the SDK would receive.
// ===========================================================================
describe('queryCodex live spawn — sandbox ceiling regression (T-884)', () => {
  it('ADR-134 consumes, starts, and settles the execution handle around the SDK seam', async () => {
    const trace: string[] = [];
    await spawnAndCapture({
      permissionExecution: {
        launchIdentity: (await import('./shared/codex-executable.js')).acquireCodexLaunchIdentity(),
        consume: () => { trace.push('consume'); },
        markStarted: () => { trace.push('started'); },
        settle: (outcome: string) => { trace.push(`settle:${outcome}`); },
        notStarted: () => { trace.push('not-started'); },
      },
    });
    assert.deepEqual(trace, ['consume', 'started', 'settle:succeeded']);
  });

  it('records durable start before an SDK seam that then fails', async () => {
    const trace: string[] = [];
    runStreamedFailure = new Error('ambiguous SDK start');
    await spawnAndCapture({
      permissionExecution: {
        launchIdentity: (await import('./shared/codex-executable.js')).acquireCodexLaunchIdentity(),
        consume: () => { trace.push('consume'); },
        markStarted: () => { trace.push('started'); },
        settle: (outcome: string) => { trace.push(`settle:${outcome}`); },
        notStarted: () => { trace.push('not-started'); },
      },
    });
    assert.deepEqual(trace, ['consume', 'started', 'settle:failed']);
  });

  it('T-1872: the SDK runs exactly the launch identity the admission fingerprinted', async () => {
    const { acquireCodexLaunchIdentity } = await import('./shared/codex-executable.js');
    const identity = acquireCodexLaunchIdentity();
    const trace: string[] = [];
    await spawnAndCapture({
      permissionExecution: {
        launchIdentity: identity,
        consume: () => { trace.push('consume'); },
        markStarted: () => { trace.push('started'); },
        settle: (outcome: string) => { trace.push(`settle:${outcome}`); },
        notStarted: () => { trace.push('not-started'); },
      },
    });
    assert.equal(codexStarts.at(-1)?.codexPathOverride, identity.executablePath);
    assert.equal(identity.executablePath, path.join(fs.realpathSync(codexMachine.release), 'bin', 'codex'));
    assert.ok(String(codexStarts.at(-1)?.env?.PATH).startsWith(identity.pathDirs[0]));
    assert.deepEqual(trace, ['consume', 'started', 'settle:succeeded']);
  });

  it('T-1872: a release changed after admission refuses before the start fence', async () => {
    const { acquireCodexLaunchIdentity } = await import('./shared/codex-executable.js');
    const identity = acquireCodexLaunchIdentity();
    const trace: string[] = [];
    const bwrap = path.join(codexMachine.release, 'codex-resources', 'bwrap');
    const original = fs.readFileSync(bwrap);
    fs.appendFileSync(bwrap, 'tampered');
    const ws = makeWs(permissionTestUser.id);
    try {
      await queryCodex('ping', { cwd: sandboxCwd, model: 'gpt-5-codex', permissionExecution: {
        launchIdentity: identity,
        consume: () => { trace.push('consume'); },
        markStarted: () => { trace.push('started'); },
        settle: (outcome: string) => { trace.push(`settle:${outcome}`); },
        notStarted: () => { trace.push('not-started'); },
      } }, ws);
    } finally { fs.writeFileSync(bwrap, original); }
    assert.deepEqual(trace, ['consume', 'settle:spawn_failed'], 'never marked started');
    const frames = ws.sent.map((frame) => JSON.parse(String(frame)) as { code?: string });
    assert.ok(frames.some((frame) => frame.code === 'codex_runtime_changed'));
  });

  it('T-1872: a missing machine Codex reports the install hint and never constructs the SDK', async () => {
    const saved = process.env.CODEX_PATH;
    process.env.CODEX_PATH = path.join(sandbox, 'absent', 'codex');
    const before = codexStarts.length;
    const trace: string[] = [];
    const ws = makeWs(permissionTestUser.id);
    try {
      await queryCodex('ping', { cwd: sandboxCwd, model: 'gpt-5-codex', permissionExecution: {
        launchIdentity: null,
        launchIdentityError: Object.assign(new Error('CODEX_MACHINE_CLI_MISSING'), { code: 'CODEX_MACHINE_CLI_MISSING' }),
        consume: () => { trace.push('consume'); },
        markStarted: () => { trace.push('started'); },
        settle: (outcome: string) => { trace.push(`settle:${outcome}`); },
        notStarted: () => { trace.push('not-started'); },
      } }, ws);
    } finally { process.env.CODEX_PATH = saved; }
    assert.equal(codexStarts.length, before);
    assert.deepEqual(trace, ['not-started']);
    const frame = ws.sent.map((item) => JSON.parse(String(item)) as { code?: string; content?: string })
      .find((item) => item.code === 'cli_not_installed');
    assert.match(String(frame?.content), /Codex غير مثبّت على الجهاز؛ ثبّته بالطريقة الرسمية/u);
  });

  it('T-1872 M1: an admission without an identity never re-acquires one, even when it would resolve', async () => {
    const before = codexStarts.length;
    const trace: string[] = [];
    const ws = makeWs(permissionTestUser.id);
    // CODEX_PATH points at a valid fixture release: a re-acquisition here would succeed.
    await queryCodex('ping', { cwd: sandboxCwd, model: 'gpt-5-codex', permissionExecution: {
      launchIdentity: null,
      launchIdentityError: Object.assign(new Error('CODEX_MACHINE_CLI_MISSING'), { code: 'CODEX_MACHINE_CLI_MISSING' }),
      consume: () => { trace.push('consume'); },
      markStarted: () => { trace.push('started'); },
      settle: (outcome: string) => { trace.push(`settle:${outcome}`); },
      notStarted: () => { trace.push('not-started'); },
    } }, ws);
    assert.equal(codexStarts.length, before, 'no SDK constructed');
    assert.deepEqual(trace, ['not-started']);
    const frames = ws.sent.map((item) => JSON.parse(String(item)) as { code?: string });
    assert.ok(frames.some((frame) => frame.code === 'cli_not_installed'));
  });

  it('pins MCP empty and delegation depth zero in parent-controlled config', async () => {
    await spawnAndCapture({});
    const config = codexStarts.at(-1)?.config;
    assert.deepEqual(config?.mcp_servers, {});
    assert.equal(config?.['features.multi_agent'], true, 'ADR-206 S9: v1 on for a B = 1 turn');
  });

  it('ADR-134 A2 / T-2279: the SDK adds only the required stdio helper with five tools, never a bearer', async () => {
    const { armCrossHarnessRelay } = await import('@/modules/peer-relay/index.js');
    armCrossHarnessRelay({});
    try { await spawnAndCapture({}); } finally { armCrossHarnessRelay(null); }
    const { config, env } = codexStarts.at(-1)!;
    const names = Object.keys(config.mcp_servers);
    assert.equal(names.length, 1);
    assert.match(names[0]!, /^nassaj_relay_[a-f0-9]{24}$/u);
    const entry = config.mcp_servers[names[0]!];
    assert.equal(entry.required, true);
    assert.equal(entry.command, process.execPath);
    assert.equal(entry.args[1], '--codex');
    assert.equal(entry.url, undefined);
    assert.equal(entry.http_headers, undefined);
    assert.deepEqual(entry.enabled_tools, ['list_sessions', 'send_message', 'set_reminder', 'list_reminders', 'cancel_reminder']);
    assert.ok(env.NASSAJ_RELAY_ENROLMENT?.startsWith('npre_'));
    assert.ok(!JSON.stringify(env).includes('nprt_'));
    assert.ok(!/npr[te]_/u.test(JSON.stringify(config)));
  });

  // B-1616, owner decision 2026-10-13: Nassaj applies no sub-agent count cap. Every launch
  // path has features.multi_agent=true for B = 1 (ADR-206 S9) and sends NO thread-cap key unless an operator
  // sets NASSAJ_CODEX_AGENT_CAP, in which case both keys are pinned (the v2 key binds on v2).
  const CAP_KEYS = ['agents.max_concurrent_threads_per_session', 'features.multi_agent_v2.max_concurrent_threads_per_session'];
  it('B-1616: the default launch carries no thread-cap key on any launch path', async () => {
    const paths: Array<Record<string, unknown>> = [
      {}, { permissionMode: 'bypassPermissions' }, { permissionMode: 'acceptEdits' },
      { permissionMode: 'default' }, { sessionId: 'fake-thread-id', permissionMode: 'bypassPermissions' },
    ];
    for (const options of paths) {
      await spawnAndCapture(options);
      const config = codexStarts.at(-1)?.config ?? {};
      assert.equal(config['features.multi_agent'], true, JSON.stringify(options));
      assert.equal(config['agents.max_depth'], 10, `ADR-206 S1 depth ${JSON.stringify(options)}`);
      for (const key of CAP_KEYS) assert.equal(Object.hasOwn(config, key), false, `${key} ${JSON.stringify(options)}`);
    }
    await withEnv({ CODEX_ALLOW_FULL_ACCESS: 'true' }, async () => {
      await spawnAndCapture({ permissionMode: 'bypassPermissions' });
      for (const key of CAP_KEYS) assert.equal(Object.hasOwn(codexStarts.at(-1)?.config ?? {}, key), false);
    });
  });

  it('B-1616: an operator NASSAJ_CODEX_AGENT_CAP override still pins both keys; invalid means none', async () => {
    const cases: Array<[string, number | null]> = [['5', 5], ['1', 1], ['40', 40], ['0', null], ['abc', null], ['2.5', null], ['-1', null], ['', null]];
    for (const [value, children] of cases) {
      for (const options of [{}, { sessionId: 'fake-thread-id' }]) {
        await withEnv({ NASSAJ_CODEX_AGENT_CAP: value }, async () => {
          await spawnAndCapture(options);
          const config = codexStarts.at(-1)?.config ?? {};
          if (children === null) {
            for (const key of CAP_KEYS) assert.equal(Object.hasOwn(config, key), false, `cap ${JSON.stringify(value)}`);
          } else {
            assert.equal(config['agents.max_concurrent_threads_per_session'], children, `cap ${JSON.stringify(value)}`);
            assert.equal(config['features.multi_agent_v2.max_concurrent_threads_per_session'], children + 1, `cap ${JSON.stringify(value)}`);
          }
        });
      }
    }
  });

  it('B-2043: a plan turn (e.g. a saved schedule) starts no Codex thread, even unsandboxed', async () => {
    await withEnv({ CODEX_ALLOW_FULL_ACCESS: 'true' }, async () => {
      const before = threadStarts.length;
      await assert.rejects(
        queryCodex('ping', { cwd: sandboxCwd, model: 'gpt-5-codex', permissionMode: 'plan' }, makeWs(permissionTestUser.id)),
        (error: { code?: string }) => error.code === 'codex_permission_mode_unsupported',
      );
      assert.equal(threadStarts.length, before, 'plan must not launch as danger-full-access');
    });
  });

  it('WS default (no permissionMode) → workspace-write, network OFF', async () => {
    const opts = await spawnAndCapture({});
    assert.equal(opts?.sandboxMode, 'workspace-write');
    assert.equal(opts?.approvalPolicy, 'on-request');
    assert.equal(opts?.networkAccessEnabled, undefined, 'network field must be omitted (OFF)');
  });

  it('WS client sending bypassPermissions → CAPPED to workspace-write (no flag)', async () => {
    const opts = await spawnAndCapture({ permissionMode: 'bypassPermissions' });
    assert.equal(
      opts?.sandboxMode,
      'workspace-write',
      'a client-chosen bypassPermissions must NOT reach danger-full-access',
    );
    assert.equal(opts?.approvalPolicy, 'never');
  });

  it('acceptEdits (what /api/agent now pins) → workspace-write', async () => {
    const opts = await spawnAndCapture({ permissionMode: 'acceptEdits' });
    assert.equal(opts?.sandboxMode, 'workspace-write');
    assert.equal(opts?.approvalPolicy, 'never');
  });

  it('resume path is capped identically (bypassPermissions, no flag)', async () => {
    const opts = await spawnAndCapture({ sessionId: 'fake-thread-id', permissionMode: 'bypassPermissions' });
    assert.equal(threadStarts[threadStarts.length - 1].method, 'resume');
    assert.equal(opts?.sandboxMode, 'workspace-write');
  });

  it('danger-full-access reachable ONLY behind CODEX_ALLOW_FULL_ACCESS (escape hatch works)', async () => {
    await withEnv({ CODEX_ALLOW_FULL_ACCESS: 'true' }, async () => {
      const opts = await spawnAndCapture({ permissionMode: 'bypassPermissions' });
      assert.equal(opts?.sandboxMode, 'danger-full-access');
    });
    // ...and the moment the flag is gone, the very same request is capped again.
    const opts = await spawnAndCapture({ permissionMode: 'bypassPermissions' });
    assert.equal(opts?.sandboxMode, 'workspace-write');
  });

  // spawnAndCapture forwards its argument straight into queryCodex as the run
  // options — exactly what the interactive WS path does with client-supplied
  // data.options (chat-websocket.service.ts → queryCodex(command, data.options, …)).
  // So passing networkAccess/networkAccessEnabled here models a hostile client at
  // the WS boundary.
  it('network enabled ONLY by the operator flag; CLIENT opt-in is IGNORED (T-895/B-169)', async () => {
    const off = await spawnAndCapture({ permissionMode: 'bypassPermissions' });
    assert.equal(off?.networkAccessEnabled, undefined, 'default: no network field');

    // The B-169 exploit: a client forwards networkAccess:true through the WS path.
    // It must NOT enable the network any more.
    const clientSession = await spawnAndCapture({ permissionMode: 'bypassPermissions', networkAccess: true });
    assert.equal(
      clientSession?.networkAccessEnabled,
      undefined,
      'client-supplied networkAccess must NOT enable network (B-169 closed)',
    );
    const clientAlias = await spawnAndCapture({ permissionMode: 'acceptEdits', networkAccessEnabled: true });
    assert.equal(
      clientAlias?.networkAccessEnabled,
      undefined,
      'client-supplied networkAccessEnabled alias must NOT enable network',
    );

    // ONLY the operator flag turns it on...
    await withEnv({ CODEX_WORKSPACE_NETWORK: 'true' }, async () => {
      const onFlag = await spawnAndCapture({ permissionMode: 'acceptEdits' });
      assert.equal(onFlag?.networkAccessEnabled, true, 'operator flag enables network');
      // ...and the server owns the switch even against a client trying to disable it.
      const onFlagClientOff = await spawnAndCapture({ permissionMode: 'acceptEdits', networkAccess: false });
      assert.equal(onFlagClientOff?.networkAccessEnabled, true);
    });

    // Under danger-full-access the workspace-write network field is NOT emitted
    // (network is already implied by full access; the config key would be inert).
    await withEnv({ CODEX_ALLOW_FULL_ACCESS: 'true' }, async () => {
      const danger = await spawnAndCapture({ permissionMode: 'bypassPermissions' });
      assert.equal(danger?.sandboxMode, 'danger-full-access');
      assert.equal(danger?.networkAccessEnabled, undefined);
    });
  });

  it('web search is pinned OFF at launch on every spawn (defense in depth, T-895)', async () => {
    const base = await spawnAndCapture({ permissionMode: 'default' });
    assert.equal(base?.webSearchEnabled, false, 'webSearchEnabled must be pinned false');
    assert.equal(base?.webSearchMode, 'disabled', "webSearchMode must be pinned 'disabled'");

    // Stays disabled even where the operator has enabled outbound network.
    await withEnv({ CODEX_WORKSPACE_NETWORK: 'true' }, async () => {
      const withNet = await spawnAndCapture({ permissionMode: 'acceptEdits' });
      assert.equal(withNet?.networkAccessEnabled, true, 'sanity: operator flag on');
      assert.equal(withNet?.webSearchEnabled, false, 'web search stays off under operator network');
      assert.equal(withNet?.webSearchMode, 'disabled');
    });

    // A client cannot re-open web search either.
    const hostile = await spawnAndCapture({
      permissionMode: 'bypassPermissions',
      webSearchEnabled: true,
      webSearchMode: 'live',
    });
    assert.equal(hostile?.webSearchEnabled, false, 'client webSearchEnabled:true must NOT stick');
    assert.equal(hostile?.webSearchMode, 'disabled', 'client webSearchMode:live must NOT stick');
  });
});

describe('queryCodex live spawn — modelReasoningEffort forwarding (T-905)', () => {
  it('omits modelReasoningEffort entirely when no reasoningEffort is sent', async () => {
    const opts = await spawnAndCapture({});
    assert.equal(opts?.modelReasoningEffort, undefined);
  });

  it('forwards a valid reasoningEffort as modelReasoningEffort', async () => {
    const opts = await spawnAndCapture({ reasoningEffort: 'high' });
    assert.equal(opts?.modelReasoningEffort, 'high');
  });

  it('clamps a hostile/stale max|ultracode client value to xhigh', async () => {
    const maxOpts = await spawnAndCapture({ reasoningEffort: 'max' });
    assert.equal(maxOpts?.modelReasoningEffort, 'xhigh');
    const ucOpts = await spawnAndCapture({ reasoningEffort: 'ultracode' });
    assert.equal(ucOpts?.modelReasoningEffort, 'xhigh');
  });

  it('omits the field for "none" or any unrecognized value — never forwarded raw', async () => {
    const noneOpts = await spawnAndCapture({ reasoningEffort: 'none' });
    assert.equal(noneOpts?.modelReasoningEffort, undefined);
    const junkOpts = await spawnAndCapture({ reasoningEffort: 'not-a-real-effort' });
    assert.equal(junkOpts?.modelReasoningEffort, undefined);
  });

  it('is forwarded identically on the resume path', async () => {
    const opts = await spawnAndCapture({ sessionId: 'fake-thread-id', reasoningEffort: 'xhigh' });
    assert.equal(threadStarts[threadStarts.length - 1].method, 'resume');
    assert.equal(opts?.modelReasoningEffort, 'xhigh');
  });
});

describe('queryCodex post-turn context refresh', () => {
  it('reads the native token_count through authorized history after the stream ends', async () => {
    fs.writeFileSync(fakeRolloutPath, FAKE_ROLLOUT_HEADER);
    runStreamedEvents = async function* persistedContextEvents() {
      yield { type: 'item.completed', item: { type: 'agent_message', id: 'item_1', text: 'done' } };
      const observedAt = new Date(Date.now() + 1000).toISOString();
      const resolvedModel = String(threadStarts.at(-1)?.options?.model);
      fs.appendFileSync(fakeRolloutPath, [
        { timestamp: observedAt, type: 'turn_context', payload: { turn_id: 'turn-context', model: resolvedModel } },
        { timestamp: observedAt, type: 'event_msg', payload: { type: 'token_count', info: {
          model_context_window: 258400,
          last_token_usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 },
          total_token_usage: { input_tokens: 800, output_tokens: 200, total_tokens: 1000 },
        } } },
        { timestamp: observedAt, type: 'response_item', payload: {
          type: 'message', id: 'msg_final', role: 'assistant', phase: 'final_answer',
          content: [{ type: 'output_text', text: 'done' }],
          internal_chat_message_metadata_passthrough: { turn_id: 'turn-context' },
        } },
        { timestamp: observedAt, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-context' } },
      ].map((row) => JSON.stringify(row)).join('\n') + '\n');
      yield { type: 'turn.completed', usage: { input_tokens: 80, output_tokens: 20 } };
    };
    const ws = makeWs(permissionTestUser.id);
    try {
      await queryCodex('ping', {
        cwd: sandboxCwd,
        model: 'gpt-5-codex',
        sessionId: 'fake-thread-id',
      }, ws);
    } finally {
      runStreamedEvents = null;
    }
    const messages = ws.sent.map((message) => typeof message === 'string' ? JSON.parse(message) : message) as any[];
    const native = messages.find((message) =>
      message?.kind === 'status'
      && message?.tokenBudget?.contextSnapshot?.usageKind === 'native_reported_context');
    assert.ok(native, `post-turn native context status must be emitted: ${JSON.stringify(messages)}`);
    assert.equal(native.tokenBudget.used, 100);
    assert.equal(native.tokenBudget.total, 258400);
    assert.equal(native.tokenBudget.contextSnapshot.source, 'codex.token_count');
  });
});

describe('queryCodex on an account the provider refuses (T-2260)', () => {
  const REFUSED = 'unexpected status 401 Unauthorized: Incorrect API key provided: sk-fake***0000. You can find your API key at https://platform.openai.com/account/api-keys., url: http://127.0.0.1:39401/v1/responses';
  /** What Codex 0.179.0 streams, then how its process ends; returns the frames that end the turn. */
  const endOf = async (events: object[], exits = true) => {
    const ws = makeWs(permissionTestUser.id);
    runStreamedEvents = async function* refusedTurn() {
      yield* events;
      if (exits) throw new Error('Codex Exec exited with code 1: Reading prompt from stdin...');
    };
    try { await queryCodex('ping', { cwd: sandboxCwd, model: 'gpt-5-codex', sessionId: 'fake-thread-id', clientMsgId: 'c1' }, ws); } finally { runStreamedEvents = null; }
    return (ws.sent.map((m) => typeof m === 'string' ? JSON.parse(m) : m) as any[]).filter((m) => m?.kind === 'error' || m?.kind === 'complete');
  };
  const refused = (message: string) => [
    ...[1, 2, 3, 4, 5].map((attempt) => ({ type: 'error', message: `Reconnecting... ${attempt}/5 (${message})` })),
    { type: 'error', message }, { type: 'turn.failed', error: { message } },
  ];
  const withFlag = async (run: () => Promise<void>) => {
    process.env.NASSAJ_MULTI_CREDENTIALS = '1';
    try { await run(); } finally {
      delete process.env.NASSAJ_MULTI_CREDENTIALS;
      getConnection().prepare('DELETE FROM session_credential_pins WHERE session_id = ?').run('fake-thread-id');
    }
  };

  it('ends the turn with one error in OpenAI\'s words and one normal end, however the process ends', () => withFlag(async () => {
    const thrown = async () => { runStreamedFailure = new Error(REFUSED); return endOf([]); };
    for (const frames of [await endOf(refused(REFUSED)), await endOf(refused(REFUSED), false), await thrown()]) {
      assert.deepEqual(frames.map(({ kind, code, reason, exitCode, success, clientMsgId }) => ({ kind, code, reason, exitCode, success, clientMsgId })), [
        { kind: 'error', code: 'credential_rejected', reason: REFUSED, exitCode: undefined, success: undefined, clientMsgId: 'c1' },
        { kind: 'complete', code: undefined, reason: undefined, exitCode: 1, success: false, clientMsgId: 'c1' },
      ]);
    }
  }));

  it('goes on when a retry works, as when a login was renewed', () => withFlag(async () => {
    const frames = await endOf([
      refused(REFUSED)[0], { type: 'item.completed', item: { type: 'agent_message', id: 'item_1', text: 'done' } },
      { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
    ], false);
    assert.deepEqual(frames.map(({ kind, exitCode }) => [kind, exitCode]), [['complete', undefined]]);
  }));

  it('an MCP 401 and the flag off end as before', async () => {
    const codes = (frames: any[]) => frames.map(({ kind, code }) => [kind, code]);
    const off = await endOf(refused(REFUSED));
    assert.deepEqual(codes(off)[0], ['error', 'authentication_required']);
    assert.equal(off.some(({ kind }) => kind === 'complete'), false);
    await withFlag(async () => {
      const frames = await endOf([{ type: 'turn.failed', error: { message: 'MCP client for `github` failed to start: 401 Unauthorized' } }]);
      assert.equal(frames.some(({ code }) => code === 'credential_rejected'), false);
    });
  });
});

describe('queryCodex live row ids — turn-scoped (B-1489)', () => {
  /** One turn as the SDK streams it: per-turn counters restart at every turn. */
  async function* turnEvents(): AsyncGenerator<unknown, void, unknown> {
    const command = (id: string) => ({
      type: 'command_execution', id, command: `echo ${id}`, aggregated_output: '', exit_code: 0,
      status: 'completed',
    });
    yield { type: 'item.started', item: { ...command('item_1'), status: 'in_progress' } };
    yield { type: 'item.completed', item: command('item_1') };
    yield { type: 'item.completed', item: command('item_3') };
    yield { type: 'item.completed', item: { type: 'agent_message', id: 'item_5', text: 'done' } };
    yield { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } };
  }

  it('keeps one id across started/completed of an item and distinct ids across turns', () => {
    const started = transformCodexEvent({ type: 'item.started', item: { type: 'agent_message', id: 'item_1' } }, 'n1');
    const completed = transformCodexEvent({ type: 'item.completed', item: { type: 'agent_message', id: 'item_1' } }, 'n1');
    const nextTurn = transformCodexEvent({ type: 'item.completed', item: { type: 'agent_message', id: 'item_1' } }, 'n2');
    assert.equal(started.uuid, 'codex-n1-item_1');
    assert.equal(completed.uuid, started.uuid);
    assert.notEqual(nextTurn.uuid, started.uuid);
    const ids = ['n1', 'n2', 'n3'].flatMap((nonce) => ['item_1', 'item_3', 'item_5'].map((id) =>
      transformCodexEvent({ type: 'item.completed', item: { type: 'command_execution', id } }, nonce).uuid));
    assert.equal(new Set(ids).size, 9);
  });

  it('three resumed turns emitting item_1/item_3/item_5 yield nine distinct live rows', async () => {
    const ws = makeWs(permissionTestUser.id);
    runStreamedEvents = turnEvents;
    try {
      for (let turn = 0; turn < 3; turn += 1) {
        await queryCodex('ping', { cwd: sandboxCwd, model: 'gpt-5-codex', sessionId: 'fake-thread-id' }, ws);
      }
    } finally {
      runStreamedEvents = null;
    }
    const rows = (ws.sent.map((m) => typeof m === 'string' ? JSON.parse(m) : m) as any[])
      .filter((m) => m?.kind === 'tool_use' || (m?.kind === 'text' && m?.role === 'assistant'));
    assert.equal(rows.length, 9, JSON.stringify(rows.map((row) => row.id)));
    assert.equal(new Set(rows.map((row) => row.id)).size, 9, 'a later turn must not reuse an earlier row id');
    assert.ok(rows.every((row) => /^codex-[0-9a-f-]{36}-item_[135]$/.test(row.id)));
  });
});

// ===========================================================================
// Part 3 — /api/agent no longer forces bypassPermissions for Codex (structural).
// Importing the Express handler would drag in auth/DB/GitHub; instead assert the
// codex dispatch block's source directly — the committee's explicit requirement.
// ===========================================================================
describe('/api/agent codex dispatch — no pinned bypass (T-884)', () => {
  it('the codex branch pins acceptEdits, not bypassPermissions', () => {
    const src = fs.readFileSync(
      path.join(import.meta.dirname, 'routes', 'agent.js'),
      'utf8',
    );
    const start = src.indexOf("} else if (provider === 'codex')");
    const end = src.indexOf("} else if (provider === 'opencode')", start);
    assert.ok(start !== -1 && end !== -1 && end > start, 'could not locate the codex dispatch block');
    const codexBlock = src.slice(start, end);
    assert.ok(codexBlock.includes('queryCodex('), 'codex block must call queryCodex');
    assert.ok(
      !codexBlock.includes("permissionMode: 'bypassPermissions'"),
      '/api/agent must NOT pin permissionMode:bypassPermissions for codex',
    );
    assert.ok(
      codexBlock.includes("permissionMode: 'acceptEdits'"),
      '/api/agent codex path must pin the safe acceptEdits mode',
    );
  });
});

// ===========================================================================
// T-1910 S2 (B-1202): a new Codex chat binds its decision to the thread id at
// thread.started, and the CLI carries the durable run tag pe-<decisionId>.
// ===========================================================================
describe('queryCodex new-chat session bind (T-1910 S2)', () => {
  const THREAD = '11111111-2222-7333-8444-555555555555';
  const handle = async (trace: string[], bind: (sid: string) => void) => {
    let bound = false;
    return {
      decisionId: '7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d',
      launchIdentity: (await import('./shared/codex-executable.js')).acquireCodexLaunchIdentity(),
      consume: () => { trace.push('consume'); },
      markStarted: () => { trace.push('started'); },
      bindSession: (sid: string) => { trace.push(`bind:${sid}`); bind(sid); bound = true; },
      isSessionBound: () => bound,
      settle: (outcome: string) => { trace.push(`settle:${outcome}`); },
      notStarted: () => { trace.push('not-started'); },
    };
  };

  it('binds once at thread.started, after the start fence, and tags the CLI durably', async () => {
    const trace: string[] = [];
    runStreamedEvents = async function* started() { yield { type: 'thread.started', thread_id: THREAD }; };
    try {
      await spawnAndCapture({ permissionExecution: await handle(trace, () => {}) });
    } finally { runStreamedEvents = null; }
    assert.deepEqual(trace, ['consume', 'started', `bind:${THREAD}`, 'settle:succeeded']);
    assert.equal(codexStarts.at(-1)?.env?.CCUI_PROCESS_TAG, 'pe-7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d');
  });

  it('a refused bind stops the turn in-process like any other mid-turn failure', async () => {
    const trace: string[] = [];
    const ws = makeWs(permissionTestUser.id);
    runStreamedEvents = async function* started() {
      yield { type: 'thread.started', thread_id: THREAD };
      yield { type: 'item.completed', item: { type: 'agent_message', id: 'item_1', text: 'never seen' } };
    };
    try {
      await queryCodex('ping', { cwd: sandboxCwd, model: 'gpt-5-codex', permissionExecution: await handle(trace,
        () => { throw Object.assign(new Error('SESSION_FOREIGN'), { code: 'SESSION_FOREIGN' }); }) }, ws);
    } finally { runStreamedEvents = null; }
    assert.deepEqual(trace, ['consume', 'started', `bind:${THREAD}`, 'settle:failed']);
    const frames = ws.sent.map((item) => (typeof item === 'string' ? JSON.parse(item) : item)) as Array<{ kind?: string }>;
    assert.equal(frames.some((frame) => frame.kind === 'session_created'), false);
  });
});

// ===========================================================================
// ADR-206 S3 (breaker abort) and S4 (abort-path cleanup) on the live launch path.
// The process runtime is spied above: nothing real is scanned, signalled or written.
// ===========================================================================
describe('queryCodex turn processes (ADR-206 S3/S4)', () => {
  const THREAD = '22222222-3333-7444-8555-666666666666';
  const DECISION = '0f1e2d3c-4b5a-4968-8776-655443322110';
  const TAG = `pe-${DECISION}`;
  const abortError = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  const reply = { type: 'item.completed', item: { type: 'agent_message', id: 'item_1', text: 'done' } };
  const failed = { type: 'turn.failed', error: { message: 'model overloaded' } };

  const handle = async (trace: string[], consume: () => void = () => { trace.push('consume'); }) => {
    let bound = false;
    return {
      decisionId: DECISION,
      launchIdentity: (await import('./shared/codex-executable.js')).acquireCodexLaunchIdentity(),
      consume,
      markStarted: () => { trace.push('started'); },
      bindSession: () => { bound = true; },
      isSessionBound: () => bound,
      settle: (outcome: string) => { trace.push(`settle:${outcome}`); },
      notStarted: () => { trace.push('not-started'); },
    };
  };

  const runTurn = async (events: () => AsyncGenerator<unknown, void, unknown>) => {
    const trace: string[] = [];
    const ws = makeWs(permissionTestUser.id);
    const before = { ...processCalls, cleanup: processCalls.cleanup.length, registered: processCalls.registered.length };
    runStreamedEvents = events;
    try {
      await queryCodex('ping', { cwd: sandboxCwd, model: 'gpt-5-codex', permissionExecution: await handle(trace) }, ws);
    } finally { runStreamedEvents = null; }
    const frames = ws.sent.map((item) => (typeof item === 'string' ? JSON.parse(item) : item)) as Array<Record<string, unknown>>;
    return {
      trace,
      frames,
      cleanups: processCalls.cleanup.slice(before.cleanup),
      registered: processCalls.registered.slice(before.registered),
    };
  };

  it('success: cleanup never runs, the turn is registered with the breaker and the exec child protected', async () => {
    const { trace, cleanups, registered } = await runTurn(async function* ok() {
      yield { type: 'thread.started', thread_id: THREAD };
      yield reply;
      yield { type: 'turn.completed', usage: null };
    });
    assert.deepEqual(cleanups, []);
    assert.equal(trace.at(-1), 'settle:succeeded');
    assert.equal(registered.length, 1);
    assert.equal(registered[0].tag, TAG);
    assert.equal(typeof registered[0].helpers, 'boolean');
    assert.equal(registered[0].unregistered, true);
    assert.ok(processCalls.protect.includes(TAG), 'oom_score_adj on the codex exec at the first event');
  });

  it('an error after a completed reply never cleans up (background work survives)', async () => {
    const { trace, cleanups } = await runTurn(async function* late() {
      yield { type: 'thread.started', thread_id: THREAD };
      yield reply;
      yield failed;
    });
    assert.deepEqual(cleanups, []);
    assert.equal(trace.at(-1), 'settle:failed');
  });

  it('a provider error that merely says "aborted" after a reply is not a stop: no cleanup (C1)', async () => {
    for (const error of [
      () => new Error('upstream stream aborted by provider'),
      () => Object.assign(new Error('request failed'), { name: 'AbortError' }),
    ]) {
      const { trace, cleanups } = await runTurn(async function* providerAbortText() {
        yield { type: 'thread.started', thread_id: THREAD };
        yield reply;
        throw error();
      });
      assert.deepEqual(cleanups, [], 'a background server the user asked for must survive');
      assert.equal(trace.at(-1), 'settle:failed');
    }
  });

  it('a turn.failed before the first completed reply cleans up once, with the turn tag and launch time', async () => {
    const startedAt = Date.now();
    const { trace, cleanups } = await runTurn(async function* early() {
      yield { type: 'thread.started', thread_id: THREAD };
      yield failed;
    });
    assert.equal(cleanups.length, 1);
    assert.equal(cleanups[0].tag, TAG);
    // The launch mark is in the /proc start-time clock (btime + uptime), within drift of the wall clock.
    assert.ok(Math.abs(cleanups[0].launchMs - startedAt) < 5_000);
    assert.equal(trace.at(-1), 'settle:failed');
  });

  it('a thrown non-zero exit before any reply cleans up; hidden survivors settle reconciled_unknown', async () => {
    cleanupResult = { outcome: 'hidden', stopped: [] };
    try {
      const { trace, cleanups } = await runTurn(async function* exits() {
        yield { type: 'thread.started', thread_id: THREAD };
        throw new Error('Codex Exec exited with code 1: boom');
      });
      assert.equal(cleanups.length, 1);
      assert.equal(trace.at(-1), 'settle:reconciled_unknown');
    } finally { cleanupResult = { outcome: 'absent', stopped: [] }; }
  });

  it('user stop: cleanup runs, the turn settles cancelled and the user sees the stopped processes', async () => {
    cleanupResult = { outcome: 'absent', stopped: [{ pid: 4321, comm: 'sleep' }] };
    try {
      const { trace, cleanups, frames } = await runTurn(async function* stopped() {
        yield { type: 'thread.started', thread_id: THREAD };
        yield reply;
        assert.equal(abortCodexSession(THREAD), true);
        throw abortError();
      });
      assert.equal(cleanups.length, 1, 'user stop cleans up even after a completed reply');
      assert.equal(trace.at(-1), 'settle:cancelled');
      const notice = frames.find(frame => frame.code === 'codex_processes_stopped');
      // B-1624: the user's own stop is a neutral notice, never an error frame.
      assert.equal(notice?.kind, 'notice', 'a user stop is a neutral notice');
      assert.match(String(notice?.content), /sleep \(4321\)/u);
    } finally { cleanupResult = { outcome: 'absent', stopped: [] }; }
  });

  it('user stop with an uncertain cleanup settles reconciled_unknown (T-1910 fence path)', async () => {
    cleanupResult = { outcome: 'uncertain', stopped: [] };
    try {
      const { trace } = await runTurn(async function* stopped() {
        yield { type: 'thread.started', thread_id: THREAD };
        abortCodexSession(THREAD);
        throw abortError();
      });
      assert.equal(trace.at(-1), 'settle:reconciled_unknown');
    } finally { cleanupResult = { outcome: 'absent', stopped: [] }; }
  });

  it('breaker abort: through the turn abortController, settles cancelled and names the processes', async () => {
    cleanupResult = { outcome: 'absent', stopped: [{ pid: 777, comm: 'node' }] };
    breachValue = { memoryPercent: 94.2, treeKb: 2_000_000, totalKb: 8_000_000 };
    try {
      const { trace, cleanups, frames, registered } = await runTurn(async function* breached() {
        yield { type: 'thread.started', thread_id: THREAD };
        processCalls.registered.at(-1)!.abort('codex_resource_breach');
        assert.equal(lastRunSignal?.aborted, true, 'the SDK signal is the turn abortController');
        throw abortError();
      });
      assert.equal(registered.length, 1);
      assert.equal(cleanups.length, 1);
      assert.equal(trace.at(-1), 'settle:cancelled');
      const notice = frames.find(frame => frame.code === 'codex_resource_breach');
      assert.equal(notice?.kind, 'error', 'the breaker stays an error');
      assert.match(String(notice?.content), /قاطع الذاكرة/u);
      assert.match(String(notice?.content), /94%/u);
      assert.match(String(notice?.content), /node \(777\)/u);
    } finally {
      cleanupResult = { outcome: 'absent', stopped: [] };
      breachValue = null;
    }
  });

  it('pe-<decisionId> is used by exactly one launch: a consumed decision cannot start a second', async () => {
    const trace: string[] = [];
    let consumed = false;
    const once = await handle(trace, () => {
      if (consumed) throw Object.assign(new Error('PERMIT_REPLAYED'), { code: 'PERMIT_REPLAYED' });
      consumed = true;
      trace.push('consume');
    });
    const tagged = () => codexStarts.filter(start => start.env?.CCUI_PROCESS_TAG === TAG).length;
    const before = tagged();
    await queryCodex('ping', { cwd: sandboxCwd, model: 'gpt-5-codex', permissionExecution: once }, makeWs(permissionTestUser.id));
    await queryCodex('ping', { cwd: sandboxCwd, model: 'gpt-5-codex', permissionExecution: once }, makeWs(permissionTestUser.id));
    assert.equal(tagged() - before, 1);
    assert.deepEqual(trace.filter(entry => entry === 'consume'), ['consume']);
  });

  it('launches without a decision get distinct codex-<uuid> tags', async () => {
    const first = codexStarts.length;
    await spawnAndCapture({});
    await spawnAndCapture({});
    const tags = codexStarts.slice(first).map(start => String(start.env?.CCUI_PROCESS_TAG));
    assert.equal(new Set(tags).size, 2);
    for (const tag of tags) assert.match(tag, /^codex-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  });
});

// ===========================================================================
// ADR-206 S2: the helpers lease on the live launch path (memory check → lease → proof).
// ===========================================================================
describe('queryCodex helpers lease (ADR-206 S2)', () => {
  const THREAD = '33333333-4444-7555-8666-777777777777';
  const DECISION = '1a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9';
  const TAG = `pe-${DECISION}`;
  const reply = { type: 'item.completed', item: { type: 'agent_message', id: 'item_1', text: 'done' } };
  const abortError = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });

  const handle = async (trace: string[], overrides: Record<string, unknown> = {}) => {
    let bound = false;
    return {
      decisionId: DECISION,
      launchIdentity: (await import('./shared/codex-executable.js')).acquireCodexLaunchIdentity(),
      consume: () => { trace.push('consume'); },
      markStarted: () => { trace.push('started'); },
      bindSession: () => { bound = true; },
      isSessionBound: () => bound,
      settle: (outcome: string) => { trace.push(`settle:${outcome}:finish=${leaseCalls.finish.length}`); },
      notStarted: () => { trace.push('not-started'); },
      ...overrides,
    };
  };

  const runTurn = async (
    events: (() => AsyncGenerator<unknown, void, unknown>) | null,
    overrides: Record<string, unknown> = {},
  ) => {
    const trace: string[] = [];
    const before = { reserve: leaseCalls.reserve.length, first: leaseCalls.first.length, finish: leaseCalls.finish.length };
    const cleanupsBefore = processCalls.cleanup.length;
    runStreamedEvents = events;
    try {
      await queryCodex('ping', { cwd: sandboxCwd, model: 'gpt-5-codex', permissionExecution: await handle(trace, overrides) },
        makeWs(permissionTestUser.id));
    } finally { runStreamedEvents = null; }
    return {
      trace,
      reserve: leaseCalls.reserve.slice(before.reserve),
      first: leaseCalls.first.slice(before.first),
      finish: leaseCalls.finish.slice(before.finish),
      cleanups: processCalls.cleanup.slice(cleanupsBefore),
    };
  };

  it('normal end: one reserve with the turn tag, baseline at the first event, process_exit proof', async () => {
    const { trace, reserve, first, finish, cleanups } = await runTurn(async function* ok() {
      yield { type: 'thread.started', thread_id: THREAD };
      yield reply;
      yield { type: 'turn.completed', usage: null };
    });
    assert.deepEqual(reserve, [{ tag: TAG, userId: permissionTestUser.id }]);
    assert.equal(first.length, 1);
    assert.equal(first[0].tag, TAG);
    assert.equal(finish.length, 1);
    assert.deepEqual([finish[0].tag, finish[0].end.started, finish[0].end.succeeded, finish[0].end.cleanup], [TAG, true, true, null]);
    assert.deepEqual(cleanups, []);
    assert.equal(trace.at(-1), 'settle:succeeded:finish=' + leaseCalls.finish.length, 'lease released before settle');
  });

  it('user stop: the lease is released after cleanup, with the cleanup result as proof', async () => {
    cleanupResult = { outcome: 'absent', stopped: [] };
    const { finish, cleanups } = await runTurn(async function* stopped() {
      yield { type: 'thread.started', thread_id: THREAD };
      abortCodexSession(THREAD);
      throw abortError();
    });
    assert.equal(cleanups.length, 1);
    assert.equal(finish.length, 1);
    assert.equal(finish[0].end.succeeded, false);
    assert.equal(finish[0].end.started, true);
    assert.deepEqual(finish[0].end.cleanup, { outcome: 'absent', stopped: [] });
    assert.equal(finish[0].cleanupsSoFar, processCalls.cleanup.length, 'finish runs after cleanup');
    assert.equal(typeof finish[0].end.notBeforeMs, 'number');
  });

  it('error after a completed reply: no cleanup, the lease waits for the tag scan', async () => {
    const { finish, cleanups } = await runTurn(async function* late() {
      yield { type: 'thread.started', thread_id: THREAD };
      yield reply;
      yield { type: 'turn.failed', error: { message: 'model overloaded' } };
    });
    assert.deepEqual(cleanups, []);
    assert.deepEqual([finish.length, finish[0].end.succeeded, finish[0].end.cleanup], [1, false, null]);
  });

  it('a throw before runStreamed still finishes the lease (no effect, tag scan proof)', async () => {
    const { finish, first, trace } = await runTurn(null, {
      markStarted: () => { throw Object.assign(new Error('START_FENCE'), { code: 'START_FENCE' }); },
    });
    assert.deepEqual(first, []);
    assert.equal(finish.length, 1);
    assert.deepEqual([finish[0].end.succeeded, finish[0].end.cleanup, finish[0].end.notBeforeMs], [false, null, null]);
    assert.equal(finish[0].end.started, false, 'never started: released at once, not held for 120 s');
    assert.ok(trace.includes('consume'));
  });

  it('B = 0 from the memory check: helpers off for this turn, the turn still runs', async () => {
    for (const result of [false, 'throw'] as const) {
      reserveResult = result;
      try {
        const { trace, reserve } = await runTurn(async function* ok() {
          yield { type: 'thread.started', thread_id: THREAD };
          yield reply;
        });
        assert.equal(reserve.length, 1);
        assert.match(String(trace.at(-1)), /^settle:succeeded/u, 'never a refusal');
        const config = (codexStarts.at(-1)?.config ?? {}) as Record<string, unknown>;
        assert.equal(config['features.multi_agent_v2.max_concurrent_threads_per_session'], 1, `${result}: root only`);
      } finally { reserveResult = true; }
    }
  });
});

describe('ADR-273 P3: a Codex chat keeps the credential it started on', () => {
  const user = permissionTestUser.id;
  const own = `p${user}-codex`;
  const flagOn = { NASSAJ_MULTI_CREDENTIALS: '1' };
  const started = (threadId: string) => async function* events() {
    yield { type: 'thread.started', thread_id: threadId };
    yield { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'ok' } };
  };
  const pinOf = (sessionId: string) => credentialRegistryDb.getPin(sessionId, user, 'codex');
  const run = async (threadId: string, options: Record<string, unknown> = {}) => {
    const ws = makeWs(user);
    runStreamedEvents = started(threadId);
    try { await queryCodex('ping', { cwd: sandboxCwd, model: 'gpt-5-codex', ...options }, ws); } finally { runStreamedEvents = null; }
    return ws.sent.map((frame) => (typeof frame === 'string' ? JSON.parse(frame) : frame)) as Array<Record<string, any>>;
  };

  it('pins a new chat at thread.started, and writes nothing with the flag off', async () => {
    await run('pin-thread-off');
    assert.equal(pinOf('pin-thread-off'), null);
    await withEnv(flagOn, async () => { await run('pin-thread-on'); });
    assert.equal(pinOf('pin-thread-on'), own);
  });

  it('refuses another credential on an existing chat before anything starts, and offers a new chat', async () => {
    await withEnv({ ...flagOn, NASSAJ_PROVIDER_SECRETS_KEY: Buffer.alloc(32, 7).toString('base64') }, async () => {
      const { namedCredentialsService } = await import('@/modules/providers/services/named-credentials.service.js');
      const caller = { userId: user, ipAddress: null };
      const extra = namedCredentialsService.create(caller, { unit: 'codex', kind: 'api_key', displayName: 'Work' }).id;
      await namedCredentialsService.setSecret(caller, extra, 'sk-codex-work-0123456789');
      const { resolveCredentialChoice, CREDENTIAL_HANDLE } = await import('@/services/isolation/credential-choice.js');
      const credential = resolveCredentialChoice({ user, unit: 'codex', sessionId: 'fake-thread-id', requestedCredentialId: extra });
      const before = threadStarts.length;
      const frames = await run('never', { sessionId: 'fake-thread-id', [CREDENTIAL_HANDLE]: credential });
      assert.equal(threadStarts.length, before, 'no thread started');
      const refusal = frames.find((frame) => frame.code === 'CREDENTIAL_SWITCH_NEEDS_NEW_CHAT');
      assert.deepEqual([refusal?.kind, refusal?.notStarted, refusal?.credential?.action, refusal?.credential?.credentialId],
        ['complete', true, 'start_new_chat', extra]);
      assert.equal(pinOf('fake-thread-id'), null);
    });
  });
});

describe('T-2294: only an attested Codex completion finishes a created session', () => {
  for (const scenario of ['EOF', 'hookStopped', 'abort', 'success']) {
    it('Codex creation terminal evidence on live and replay — ' + scenario, async () => {
      const { CREATION_GUARD } = await import('@/modules/session-control/index.js');
      const { messageCoordinationDb } = await import('@/modules/database/index.js');
      const sessionId = 'creation-' + scenario;
      const scope = { clientMsgId: 'client-' + scenario, userId: permissionTestUser.id, provider: 'codex', sessionId };
      const claim = { ...scope, canonicalContent: 'task', coordinationLevel: 'direct' as const };
      assert.equal(messageCoordinationDb.claim(claim).action, 'dispatch');
      const ws = makeWs(permissionTestUser.id);
      runStreamedEvents = async function* events() {
        yield { type: 'thread.started', thread_id: sessionId };
        yield { type: 'turn.started' };
        yield { type: 'item.completed', item: { type: 'agent_message', id: 'item_1', text: 'working' } };
        if (scenario !== 'EOF') yield { type: 'turn.completed', hookStopped: scenario === 'hookStopped', usage: null };
        if (scenario === 'abort') abortCodexSession(sessionId);
      };
      try {
        await queryCodex('task', { cwd: sandboxCwd, model: 'gpt-5-codex', clientMsgId: scope.clientMsgId, [CREATION_GUARD]: () => {} }, ws);
      } finally { runStreamedEvents = null; }
      const frames = ws.sent.map(m => typeof m === 'string' ? JSON.parse(m) : m);
      const terminals = frames.filter(m => m.kind === 'complete');
      assert.equal(terminals.length, 1, JSON.stringify(frames.map(m => [m.kind, m.code])));
      const success = scenario === 'success';
      const expected = [sessionId, scope.clientMsgId, success, success ? 0 : 1];
      const fields = (m: Record<string, unknown>) => [m.sessionId, m.clientMsgId, m.success, m.exitCode];
      assert.deepEqual(fields(terminals[0]), expected);
      messageCoordinationDb.recordVerdict(scope, 'terminal', terminals[0]);
      const replay = messageCoordinationDb.claim(claim);
      assert.equal(replay.action, 'replay_verdict');
      assert.deepEqual(fields(replay.verdict), expected);
    });
  }
});
