import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import { reviewEnvelopeDatabaseLinkStubs } from '../../../../tests/helpers/review-envelope-link-stubs.js';
import { chatImageStoreDatabaseLinkStubs } from '../../../../tests/helpers/chat-image-store-link-stubs.js';

import { createPermissionTestWorkspaceModule, dispatchAuthorizedProviderCommand } from './chat-websocket.permission-test-helper.js';

let ingressClaim: () => { action: string } = () => ({ action: 'dispatch' });

/** ADR-273 pins written while the flag is on. */
const pins: unknown[][] = [];

mock.module('@/modules/database/index.js', {
  namedExports: {
    ...reviewEnvelopeDatabaseLinkStubs(),
    ...chatImageStoreDatabaseLinkStubs(),
    projectsDb: { getProjectPath: () => ({ project_id: 'test-project' }), isProjectVisibleToUser: () => true },
    sessionsDb: { getSessionById: () => null },
    sessionWorkspaceModesDb: { markOverlay: () => undefined },
    sessionOutcomesDb: {},
    credentialRegistryDb: {
      parityHolds: () => true, getPin: () => null,
      pinSession: (...pin: unknown[]) => { pins.push(pin); return true; },
    },
    messageCoordinationDb: {
      claim: () => ingressClaim(), bindSession: () => true,
      markStarted: () => undefined, recordVerdict: () => undefined,
    },
    userDb: { getUserById: () => null, getFirstUser: () => null },
  },
});
mock.module('@/modules/session-workspaces/index.js', { namedExports: createPermissionTestWorkspaceModule() });

const { abortHostedSupervisedTurn, dispatchProviderCommand: rawDispatchProviderCommand } = await import('./chat-websocket.service.js');
const dispatchProviderCommand = dispatchAuthorizedProviderCommand.bind(null, rawDispatchProviderCommand as never);

function harness(options: { enabled: boolean; supported: boolean }) {
  const sent: Record<string, unknown>[] = [];
  const calls = {
    legacy: 0, enabled: 0, supports: 0, execute: 0,
    input: null as Record<string, unknown> | null,
  };
  const writer = {
    sessionId: null as string | null,
    send(payload: unknown) { sent.push(payload as Record<string, unknown>); },
    setSessionId(sessionId: string) { this.sessionId = sessionId; },
  };
  const spawn = async () => { calls.legacy += 1; };
  const dependencies = {
    queryClaudeSDK: spawn, queryCodex: spawn,
    spawnAntigravity: spawn, spawnOpenCode: spawn,
    spawnKimi: spawn, spawnGlm: spawn,
    getSessionProvider: () => null,
    hostedTurnSupervisor: {
      enabled() { calls.enabled += 1; return options.enabled; },
      supports() { calls.supports += 1; return options.supported; },
      async execute(input: Record<string, unknown>) {
        calls.execute += 1;
        calls.input = input;
        const provider = String(input.provider);
        (input.onSession as (id: string, isNew: boolean) => void)(`${provider}_supervised_1`, true);
        return {
          text: 'final synthesis only', model: 'kimi-k2.6',
          sessionId: `${provider}_supervised_1`, isNewSession: true,
        };
      },
      cancel() { return false; },
    },
  };
  return { sent, calls, writer, dependencies };
}

// T-1953: the generic supervisor-wiring tests below ran on `kimi-command` until
// the kimi body was retired (its refusal precedes every supervisor cell). They
// now run on deepseek, a hosted id that is not retired in this step.
test('delegate hosted turn routes exclusively through supervisor and emits only outer result', async () => {
  const ctx = harness({ enabled: true, supported: true });
  await dispatchProviderCommand('deepseek-command', {
    command: 'outer user request',
    options: {
      clientMsgId: 'cmid-hosted-1', coordinationLevel: 'delegate',
      model: 'deepseek-v4-pro', mode: 'chat',
    },
  } as never, ctx.writer as never, ctx.dependencies as never, 77);

  assert.equal(ctx.calls.legacy, 0);
  assert.equal(ctx.calls.execute, 1);
  assert.equal(ctx.calls.input?.prompt, 'outer user request');
  assert.equal(ctx.sent[0]?.code, undefined, JSON.stringify(ctx.sent));
  assert.deepEqual(ctx.sent.map((frame) => frame.kind), ['session_created', 'text', 'complete']);
  assert.equal(ctx.sent[1].content, 'final synthesis only');
  assert.ok(ctx.sent.every((frame) => !JSON.stringify(frame).includes('worker-')));
  assert.ok(ctx.sent.every((frame) => !JSON.stringify(frame).includes('planner')));
});

test('unsupported delegated hosted turn fails closed with no textual or legacy fallback', async () => {
  const ctx = harness({ enabled: true, supported: false });
  await dispatchProviderCommand('deepseek-command', {
    command: 'request',
    options: { clientMsgId: 'cmid-hosted-2', coordinationLevel: 'delegate_review' },
  } as never, ctx.writer as never, ctx.dependencies as never, 77);

  assert.equal(ctx.calls.execute, 0);
  assert.equal(ctx.calls.legacy, 0);
  assert.equal(ctx.sent.length, 1);
  assert.equal(ctx.sent[0].code, 'hosted_turn_supervisor_unsupported');
  assert.equal(ctx.sent[0].notStarted, true);
});

test('an armed kimi cell is unreachable: the retired-body refusal precedes the supervisor (T-1953)', async () => {
  for (const mode of ['chat', 'agent']) {
    const ctx = harness({ enabled: true, supported: true });
    await dispatchProviderCommand('kimi-command', {
      command: 'direct request',
      options: { clientMsgId: `cmid-hosted-retired-kimi-${mode}`, coordinationLevel: 'direct', mode },
    } as never, ctx.writer as never, ctx.dependencies as never, 77);

    assert.equal(ctx.calls.enabled, 0, 'the cell is never consulted');
    assert.equal(ctx.calls.supports, 0);
    assert.equal(ctx.calls.execute, 0);
    assert.equal(ctx.calls.legacy, 0);
    assert.equal(ctx.sent.length, 1);
    assert.equal(ctx.sent[0]?.code, 'provider_removed');
    assert.equal(ctx.sent[0]?.notStarted, true);
  }
});

for (const provider of ['deepseek', 'glm'] as const) {
  test(`armed ${provider} direct turn routes through the mechanical supervisor`, async () => {
    const ctx = harness({ enabled: true, supported: true });
    await dispatchProviderCommand(`${provider}-command` as never, {
      command: 'direct request',
      options: {
        clientMsgId: `cmid-hosted-direct-${provider}`, coordinationLevel: 'direct',
      },
    } as never, ctx.writer as never, ctx.dependencies as never, 77);

    assert.equal(ctx.calls.enabled, 1);
    assert.equal(ctx.calls.supports, 1);
    assert.equal(ctx.calls.execute, 1);
    assert.equal(ctx.calls.legacy, 0);
    assert.equal(ctx.calls.input?.provider, provider);
    assert.equal(ctx.calls.input?.coordinationLevel, 'direct');
  });

  test(`flags OFF leaves ${provider} on its unchanged legacy policy path`, async () => {
    const ctx = harness({ enabled: false, supported: false });
    await dispatchProviderCommand(`${provider}-command` as never, {
      command: 'legacy request',
      options: {
        clientMsgId: `cmid-hosted-off-${provider}`, coordinationLevel: 'delegate',
      },
    } as never, ctx.writer as never, ctx.dependencies as never, 77);

    assert.equal(ctx.calls.enabled, 1);
    assert.equal(ctx.calls.supports, 0);
    assert.equal(ctx.calls.execute, 0);
    // Both are globally disabled: the legacy path is the disable wall, so
    // nothing launches.
    assert.equal(ctx.calls.legacy, 0);
    assert.match(String(ctx.sent[0]?.error), /disabled on this deployment/);
    assert.notEqual(ctx.sent[0]?.code, 'hosted_turn_supervisor_unsupported');
  });
}

// deepseek is disabled and has no agent launcher, so the legacy path an inert
// supervisor preserves is the disable wall's refusal.
test('hosted supervisor flag OFF in agent mode is inert and preserves legacy dispatch', async () => {
  const ctx = harness({ enabled: false, supported: false });
  await dispatchProviderCommand('deepseek-command', {
    command: 'agent request',
    options: {
      clientMsgId: 'cmid-hosted-4', coordinationLevel: 'delegate', mode: 'agent',
    },
  } as never, ctx.writer as never, ctx.dependencies as never, 77);

  assert.equal(ctx.calls.execute, 0);
  assert.equal(ctx.calls.supports, 0);
  assert.equal(ctx.calls.legacy, 0);
  assert.match(String(ctx.sent[0]?.error), /disabled on this deployment/);
  assert.notEqual(ctx.sent[0]?.code, 'hosted_turn_supervisor_unsupported');
});

test('abort bridge forwards authenticated ownership and falls back only on false', () => {
  const seen: unknown[] = [];
  const supervisor = {
    enabled: () => true,
    supports: () => true,
    execute: async () => { throw new Error('unused'); },
    cancel(input: unknown) { seen.push(input); return true; },
  };
  assert.equal(abortHostedSupervisedTurn(supervisor as never, 'kimi', 's-1', 77), true);
  assert.deepEqual(seen, [{ provider: 'kimi', sessionId: 's-1', userId: 77 }]);
  assert.equal(abortHostedSupervisedTurn(supervisor as never, 'claude', 's-1', 77), true);
  assert.deepEqual(seen[1], { provider: 'claude', sessionId: 's-1', userId: 77 });
  assert.equal(abortHostedSupervisedTurn(supervisor as never, 'kimi', '', 77), false);
  // T-2093: a turn-scoped stop forwards the turn's clientMsgId for the supervisor to compare.
  assert.equal(abortHostedSupervisedTurn(supervisor as never, 'claude', 's-2', 77, 'turn-key'), true);
  assert.deepEqual(seen.at(-1), { provider: 'claude', sessionId: 's-2', userId: 77, clientMsgId: 'turn-key' });
});

test('ambiguous hosted ingress reaches durable supervisor replay instead of dying at WS gate', async () => {
  ingressClaim = () => ({ action: 'ambiguous_started' });
  try {
    const ctx = harness({ enabled: true, supported: true });
    await dispatchProviderCommand('deepseek-command', {
      command: 'replay me',
      options: {
        clientMsgId: 'cmid-hosted-replay', coordinationLevel: 'delegate', mode: 'chat',
      },
    } as never, ctx.writer as never, ctx.dependencies as never, 77);
    assert.equal(ctx.calls.execute, 1);
    assert.equal(ctx.calls.legacy, 0);
    assert.equal(ctx.sent[0]?.code, undefined, JSON.stringify(ctx.sent));
    assert.deepEqual(ctx.sent.map((frame) => frame.kind), ['session_created', 'text', 'complete']);
  } finally {
    ingressClaim = () => ({ action: 'dispatch' });
  }
});

test('ADR-273 P3: the supervisor runs on the admitted credential and the chat is pinned to it, flag on only', async () => {
  const { ownCredentialHandle } = await import('@/services/isolation/credential-choice.js');
  const run = async (provider: string, handle: object) => {
    const ctx = harness({ enabled: true, supported: true });
    await dispatchProviderCommand(`${provider}-command` as never, {
      command: 'request', options: { clientMsgId: `cmid-pin-${provider}`, coordinationLevel: 'direct' },
    } as never, ctx.writer as never, { ...ctx.dependencies, admitCredentialTurn: () => handle } as never, 77);
    assert.equal(ctx.calls.input?.credential, handle);
    return pins.splice(0);
  };
  assert.deepEqual(await run('deepseek', ownCredentialHandle(77, 'deepseek')), [], 'flag off');
  process.env.NASSAJ_MULTI_CREDENTIALS = '1';
  try {
    for (const provider of ['deepseek', 'glm', 'claude']) {
      assert.deepEqual(await run(provider, ownCredentialHandle(77, provider)), [[`${provider}_supervised_1`, 77, provider, `p77-${provider}`]]);
    }
    assert.deepEqual(await run('claude', ownCredentialHandle(77, 'glm')), [], 'not what this role runs on');
  } finally { delete process.env.NASSAJ_MULTI_CREDENTIALS; }
});
