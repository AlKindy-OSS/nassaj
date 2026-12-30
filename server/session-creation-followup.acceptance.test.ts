/** T-2294: use the address returned by creation in the same member's next relay call. */
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import test, { mock } from 'node:test';

import {
  messageCoordinationDb, participantsDb, peerMessagesDb, projectMembersDb, projectsDb, sessionCreationDb,
  sessionsDb, userDb,
} from './modules/database/index.js';
import { createPeerWorld } from './modules/peer-relay/__tests__/peer-world.test.fixture.js';
import { createPeerRunState, markPeerRunEnded, recordSessionMode, resetPeerRelayForTests } from './modules/peer-relay/index.js';
import { listSessions, sendMessage } from './modules/peer-relay/relay-tools.service.js';
import { configureCreation, CREATION_GUARD, handleCreation } from './modules/session-control/index.js';
import { createSessionDispatcher, validateCreationModel } from './modules/session-control/session-creation-dispatch.js';
import { authorizeTestProviderExecution, createPermissionTestWorkspaceModule } from './modules/websocket/services/chat-websocket.permission-test-helper.js';

mock.module('@/modules/session-workspaces/index.js', { namedExports: createPermissionTestWorkspaceModule() });
const { dispatchProviderCommand, isSessionVisibleToUser, isSharedSessionWriter } =
  await import('./modules/websocket/services/chat-websocket.service.js');

const task = { provider: 'codex', model: 'gpt-5.5', prompt: 'Review the first draft' };
const child = 'new-codex-session';
const permissionMode = 'default';
type Writer = { userId: number; send(frame: unknown): void; setSessionId(id: string): void };
type LaunchOptions = { model: string; permissionMode: string; cwd: string; [CREATION_GUARD](model: string, mode: string): void };

async function queryCodex(_command: string, options: LaunchOptions, writer: Writer) {
  options[CREATION_GUARD](options.model, options.permissionMode);
  const identity = { provider: task.provider, sessionId: child };
  // Same registration as a native Codex spawn, before the first session_created frame.
  recordSessionMode(child, writer.userId, options.permissionMode);
  participantsDb.recordSpawn(child, writer.userId, { provider: 'codex', projectPath: options.cwd });
  writer.send({ ...identity, kind: 'session_created' });
  writer.send({ ...identity, kind: 'text', role: 'assistant', content: 'Reviewed' });
  writer.send({ ...identity, kind: 'complete', success: true, exitCode: 0 });
}

function wireCreation() {
  configureCreation({
    ledger: sessionCreationDb,
    authorize: (run, sourceId) => isSharedSessionWriter(sourceId, run.userId),
    isPrincipalCurrent: (_principal, id) => Boolean(userDb.getUserById(id)),
    validateModel: validateCreationModel,
    readDelivery: scope => messageCoordinationDb.readDelivery(scope),
    audit() {},
    dispatch: createSessionDispatcher({
      getProjectPath: id => sessionsDb.getSessionById(id)?.project_path,
      getUser: id => userDb.getUserById(id),
      getModels: async () => ({ models: { OPTIONS: [{ value: task.model }] } }),
      acquireWriterLease: async () => ({ release() {} }),
      createWriter: (userId): Writer => ({ userId, send() {}, setSessionId() {} }),
      accepted: scope => Boolean(messageCoordinationDb.readDelivery(scope)?.acceptedAt),
      dispatchProviderCommand: (type, data, writer, actor, principal) =>
        dispatchProviderCommand(type, data, writer as never, {
          authorizeProviderExecution: authorizeTestProviderExecution,
          admitCredentialTurn: () => ({ principalId: actor }),
          getSessionProvider: () => null, getActiveClaudeSDKSessions: () => [], queryCodex,
        } as never, actor, principal),
    }),
  });
}

test('a member can find a newly created session and queue a follow-up using its returned address', async t => {
  const world = await createPeerWorld(tmpdir());
  t.after(world.close);
  const { alice: userId, a: source } = world;
  const cwd = world.root + '/project';
  const project = projectsDb.createProjectPath(cwd, 'Draft', userId).project!;
  projectMembersDb.add(project.project_id, userId);
  resetPeerRelayForTests({ canReadSession: isSessionVisibleToUser, isProjectMember: isSharedSessionWriter });
  t.after(() => resetPeerRelayForTests());
  const run = createPeerRunState({ activeMemberCount: 2, userId, sessionId: source, permissionMode });
  t.after(() => markPeerRunEnded(run));
  const grant = { run, cwd };
  const message = 'Check the second draft too';
  assert.equal(sendMessage(grant, { to: 'nassaj:' + child, message }).isError, true);
  wireCreation();

  const response = await handleCreation('create_session', { request_id: 'draft-review', task }, {
    userId, principal: { id: userId, authenticationKind: 'session', authorizationGeneration: 1 },
    liveSessionId: () => source, originDenial: () => null, permissionMode,
  });
  const body = response.content[0].text;
  assert.equal(response.isError, false, body);
  const [result] = JSON.parse(body).results;
  assert.equal(result.accepted, true, body);
  assert.equal(result.session_id, child);
  assert.equal(sessionsDb.getSessionById(result.session_id)?.project_path, cwd);
  assert.equal(result.address, 'nassaj:' + child);
  const listing = listSessions(grant, {});
  assert.ok(listing.text.includes('- ' + result.address + ' | '), listing.text);

  const sent = sendMessage(grant, { to: result.address, message });
  assert.equal(sent.isError, false, sent.text);
  const rows = peerMessagesDb.listForSession(child, 10);
  assert.deepEqual(rows.map(row => [row.from_session_id, row.from_user_id, row.to_session_id, row.body, row.state]),
    [[source, userId, child, message, 'queued']]);
});
