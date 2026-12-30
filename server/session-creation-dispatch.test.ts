import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { mock } from 'node:test';

import { reviewEnvelopeDatabaseLinkStubs } from '../tests/helpers/review-envelope-link-stubs.js';
import { chatImageStoreDatabaseLinkStubs } from '../tests/helpers/chat-image-store-link-stubs.js';
import { authorizeTestProviderExecution, createPermissionTestWorkspaceModule } from './modules/websocket/services/chat-websocket.permission-test-helper.js';
import { createRunPrincipalCheck } from './modules/session-control/session-control-gates.js';
import { SESSION_CONTROL_TURN } from './modules/session-control/session-control.contract.js';
import { CREATION_GUARD } from './modules/session-control/session-creation-guard.js';
import { createCreationPrincipalCheck, createSessionDispatcher } from './modules/session-control/session-creation-dispatch.js';
import type { CreationDispatch } from './modules/session-control/session-creation.js';

const cwd = process.cwd();
const scratch = mkdtempSync(join(tmpdir(), 'creation-receipts-'));
const previous = process.env.DATABASE_PATH;
process.env.DATABASE_PATH = join(scratch, 'receipts.db');
const { closeConnection, getConnection } = await import('./modules/database/connection.js');
const { migrateMessageCoordination } = await import('./modules/database/migrations.js');
const { messageCoordinationDb } = await import('./modules/database/repositories/message-coordination.db.js');
const { revokedTokenSidsDb } = await import('./modules/database/repositories/revoked-token-sids.db.js');
const { ssoDeviceSessionIdleExpired, ssoDeviceSessionsDb } = await import('./modules/database/repositories/sso-device-sessions.db.js');
const { migrateAuthTokenEpoch } = await import('./modules/database/auth-token-epoch.migration.js');
const { migrateSsoLinkedSessions } = await import('./modules/database/sso-linked-sessions.migration.js');
const db = getConnection();
migrateSsoLinkedSessions(db);
db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (42)');
migrateAuthTokenEpoch(db);
migrateMessageCoordination(db);
test.after(() => {
  closeConnection();
  if (previous === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = previous;
  rmSync(scratch, { recursive: true, force: true });
});
mock.module('@/modules/database/index.js', {
  namedExports: {
    ...reviewEnvelopeDatabaseLinkStubs(),
    ...chatImageStoreDatabaseLinkStubs(),
    messageCoordinationDb, revokedTokenSidsDb, ssoDeviceSessionsDb, ssoDeviceSessionIdleExpired,
    projectsDb: { createProjectPath: () => undefined, getProjectPath: () => ({ project_id: 'p' }), isProjectVisibleToUser: () => true, isProjectWritableByUser: () => true },
    sessionsDb: { getSessionById: () => null },
    sessionWorkspaceModesDb: { markOverlay: () => undefined },
    sessionOutcomesDb: {},
    userDb: { getUserById: () => null, getFirstUser: () => null },
  },
});
mock.module('@/modules/session-workspaces/index.js', { namedExports: createPermissionTestWorkspaceModule() });
const { dispatchProviderCommand } = await import('./modules/websocket/services/chat-websocket.service.js');

type Frame = Record<string, unknown>;
type Writer = { send(frame: unknown): void; setSessionId(id: string): void };
const userId = 42;
function rig(provider: 'codex' | 'claude') {
  const model = provider === 'codex' ? 'gpt-5.5' : 'claude-opus-5-6';
  const state = { current: true, held: false, model, mode: 'default', path: cwd, outcome: 'ok' };
  const events: string[] = [];
  const frames: Frame[] = [];
  const ctx: CreationDispatch = {
    userId, sourceId: 'parent', clientMsgId: randomUUID(), task: { provider, model, prompt: 'test task' },
    run: { userId, principal: { id: userId }, liveSessionId: () => 'parent', originDenial: () => null, permissionMode: 'default' },
    isAuthorized: () => state.current,
    onCreated: id => events.push('created:' + id), onAccepted: id => events.push('accepted:' + id),
    onFailed: code => events.push('failed:' + code), onCompleted: () => events.push('completed'),
  };
  const launch = async (text: string, options: Record<PropertyKey, any>, writer: Writer) => {
    assert.equal(text, ctx.task.prompt);
    assert.equal(options.authenticatedPrincipal.id, userId);
    assert.equal(options.authenticatedPrincipal.authenticationKind, 'internal_service');
    assert.equal(options[SESSION_CONTROL_TURN], undefined);
    assert.equal(options.sessionId, undefined);
    assert.equal(options.model, model);
    assert.equal(options.permissionMode, 'default');
    assert.equal(options.cwd, cwd);
    options[CREATION_GUARD](state.model, state.mode);
    events.push('launched');
    writer.send({ kind: 'session_created', provider, sessionId: 'child' });
    const scope = { clientMsgId: ctx.clientMsgId, provider, userId, sessionId: 'child' };
    assert.equal(messageCoordinationDb.readDelivery(scope)?.acceptedAt, null);
    if (provider === 'claude') {
      writer.send({ kind: 'text', role: 'assistant', provider, sessionId: 'child' });
      assert.deepEqual(events, ['launched', 'created:child'], 'a normalized Claude frame alone is no receipt');
      // Simulate Claude's trusted raw SDK activity.
      assert.ok(messageCoordinationDb.markStarted(scope));
    }
    writer.send({ kind: 'text', role: 'assistant', provider, sessionId: 'child' });
    assert.equal(state.held, true);
    assert.equal(events.at(-1), 'accepted:child');
    if (state.outcome === 'error') writer.send({ kind: 'error', provider, sessionId: 'child' });
    if (state.outcome === 'ok') writer.send({ kind: 'complete', provider, sessionId: 'child', success: true, exitCode: 0 });
    if (state.outcome === 'bare') writer.send({ kind: 'complete', provider, sessionId: 'child', actualSessionId: 'child' });
  };
  const deps = {
    getProjectPath: () => state.path,
    getUser: () => ({ id: userId, role: 'user', authorization_generation: 2 }),
    getModels: async () => ({ models: { OPTIONS: [{ value: model }] } }),
    acquireWriterLease: async () => { state.held = true; return { release() { state.held = false; } }; },
    createWriter: () => ({ send: (f: unknown) => { frames.push(f as Frame); }, setSessionId() {} }),
    accepted: (scope: Parameters<typeof messageCoordinationDb.readDelivery>[0]) =>
      Boolean(messageCoordinationDb.readDelivery(scope)?.acceptedAt),
    dispatchProviderCommand: (type: string, data: Frame, writer: Writer, actor: number, principal: unknown) =>
      dispatchProviderCommand(type, data as never, writer as never, {
        authorizeProviderExecution: authorizeTestProviderExecution,
        admitCredentialTurn: (req: Frame) => { assert.equal(req.actor, userId); return { principalId: userId }; },
        getSessionProvider: () => null, getActiveClaudeSDKSessions: () => [],
        queryClaudeSDK: launch, queryCodex: launch,
      } as never, actor, principal),
  };
  return { state, ctx, deps, events, frames };
}

for (const provider of ['claude', 'codex'] as const) {
  test(provider + ' new session uses normal dispatch, exact model, member identity, independent lease and durable acceptance', async () => {
    const r = rig(provider);
    await createSessionDispatcher(r.deps)(r.ctx);
    assert.deepEqual(r.events, ['launched', 'created:child', 'accepted:child', 'completed'], JSON.stringify(r.frames));
    assert.equal(r.state.held, false);
  });
}

test('no launch after account revocation, changed path, model substitution or permission escalation', async () => {
  for (const scenario of ['revoked', 'changed', 'substitution', 'escalation', 'unknown', 'plan']) {
    const r = rig('codex');
    if (scenario === 'revoked' || scenario === 'changed') {
      const acquire = r.deps.acquireWriterLease;
      r.deps.acquireWriterLease = async () => {
        if (scenario === 'changed') r.state.path = '/wrong-project';
        else r.state.current = false;
        return acquire();
      };
    }
    if (scenario === 'substitution') r.state.model = 'default';
    if (scenario === 'escalation') r.state.mode = 'bypassPermissions';
    if (scenario === 'unknown') r.ctx.task.model = 'gpt-unknown';
    if (scenario === 'plan') r.ctx.run.permissionMode = 'plan';
    await createSessionDispatcher(r.deps)(r.ctx);
    assert.equal(r.events.some(e => e === 'launched'), false, scenario);
    assert.equal(r.events[0]?.startsWith('failed:'), true, scenario);
    assert.equal(r.state.held, false);
  }
});

test('source frames and conflicting ids cannot bind a new writer, creation alone is unconfirmed', async () => {
  const r = rig('claude');
  r.deps.dispatchProviderCommand = async (_type, data, writer) => {
    (data.options as Record<PropertyKey, any>)[CREATION_GUARD](r.state.model, 'default');
    for (const sessionId of ['parent', 'child', 'other']) {
      writer.send({ kind: 'session_created', provider: 'claude', sessionId });
    }
    writer.send({ kind: 'complete', success: true, provider: 'claude', sessionId: 'child' });
  };
  await createSessionDispatcher(r.deps)(r.ctx);
  assert.deepEqual(r.events, ['created:child', 'failed:acceptance_unconfirmed']);
  assert.deepEqual(r.frames.map(frame => frame.sessionId), ['child', 'child']);
});

test('completion needs a positive terminal verdict, and a later failure keeps its acceptance', async () => {
  for (const outcome of ['missing', 'error', 'bare']) {
    const r = rig('codex');
    r.state.outcome = outcome;
    await createSessionDispatcher(r.deps)(r.ctx);
    assert.deepEqual(r.events, ['launched', 'created:child', 'accepted:child',
      ...(outcome === 'error' ? ['failed:provider_failed'] : [])]);
  }
});

const { isSsoSessionIdleExpired, isTokenSidRevoked, mintTokenSid, tokenSidOf } = await import('./modules/account-wallet/token-session.js');
const base = createRunPrincipalCheck({
  isActiveUser: id => id === userId,
  isAuthorizationCurrent: (id, gen) => id === userId && gen === 2,
  isDevicePrincipalCurrent: () => true,
});
const { userDb } = await import('./modules/database/repositories/users.js');
const creationCurrent = createCreationPrincipalCheck({
  isPrincipalCurrent: base, getTokenEpoch: id => userDb.getTokenEpoch(id),
  isSsoSessionIdleExpired, isTokenSidRevoked, tokenSidOf,
});

test('T-2294: missing or malformed token SID and idle SSO sessions cannot launch, wallet checks remain separate', () => {
  const principal = { userId, authenticationKind: 'session', tokenEpoch: 0, authorizationGeneration: 2 };
  const tokenSid = mintTokenSid();
  assert.ok(creationCurrent({ ...principal, tokenSid }, userId));
  assert.ok(!creationCurrent(principal, userId));
  assert.ok(!creationCurrent({ ...principal, tokenSid: 'bad' }, userId));
  ssoDeviceSessionsDb.bind({ userId, refreshSid: tokenSid, issuer: 'https://example.invalid', loginHint: null, ownerTier: false,
    idpSid: null, nowMs: Date.now() - 25 * 3_600_000, pruneAfter: Date.now() + 60_000 });
  assert.ok(!creationCurrent({ ...principal, tokenSid }, userId));
  assert.ok(creationCurrent({ ...principal, authenticationKind: 'device_session', deviceSessionId: 'd',
    slotId: 's', deviceGeneration: 1 }, userId));
});

test('T-2294: device logout while loading models or before spawn blocks new sessions with unchanged account generation', async () => {
  for (const phase of ['catalog', 'spawn']) {
    const r = rig('codex');
    const tokenSid = mintTokenSid();
    const principal = { userId, authenticationKind: 'session', tokenEpoch: 0, authorizationGeneration: 2, tokenSid };
    r.ctx.run.principal = principal;
    r.ctx.isAuthorized = () => creationCurrent(principal, userId);
    const logout = () => revokedTokenSidsDb.revoke({ sid: tokenSid, userId, revokedAt: Date.now(), expiresAt: Date.now() + 60_000 });
    if (phase === 'catalog') {
      const models = r.deps.getModels;
      r.deps.getModels = async () => { const result = await models(); logout(); return result; };
    } else {
      const dispatch = r.deps.dispatchProviderCommand;
      r.deps.dispatchProviderCommand = (...args) => { logout(); return dispatch(...args); };
    }
    assert.ok(r.ctx.isAuthorized());
    await createSessionDispatcher(r.deps)(r.ctx);
    assert.ok(base(principal, userId), 'auth generation did not change');
    assert.deepEqual(r.events, ['failed:source_unavailable']);
    assert.equal(r.state.held, false);
  }
});

test('T-2294: global sign-out revokes a running creator even with an unrevoked SID and same generation', async () => {
  const r = rig('claude');
  const tokenSid = mintTokenSid();
  const principal = { userId, authenticationKind: 'session', authorizationGeneration: 2, tokenSid, tokenEpoch: 0 };
  r.ctx.run.principal = principal;
  r.ctx.isAuthorized = () => creationCurrent(principal, userId);
  assert.ok(r.ctx.isAuthorized());
  const models = r.deps.getModels;
  r.deps.getModels = async () => {
    const result = await models();
    userDb.bumpTokenEpoch(userId);
    return result;
  };
  await createSessionDispatcher(r.deps)(r.ctx);
  assert.ok(base(principal, userId));
  assert.equal(isTokenSidRevoked(tokenSid), false);
  assert.deepEqual(r.events, ['failed:source_unavailable']);
  assert.ok(!creationCurrent({ ...principal, tokenEpoch: undefined }, userId));
  assert.ok(creationCurrent({ ...principal, tokenEpoch: 1 }, userId));
});
