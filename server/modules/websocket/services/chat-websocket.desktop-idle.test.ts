/**
 * chat-websocket.desktop-idle.test.ts — T-2255 S7b1 (ADR-276 D8, A7/A7b).
 *
 * Through the REAL handleChatConnection and the REAL desktop gate: a message of any harness, and a
 * `/btw`, is running work from before its preparation to its end; once the gate closed for an
 * update, neither starts and the sender is told. The harnesses are recorders the test finishes.
 */
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { TERMINAL_WRITER_KINDS } from '@/services/update-writer-lease.js';
import { closeDesktopGateIfIdle, createDesktopUpdateGate, readDesktopActivity } from '@/platform/desktop-update-gate.js';

import { chatImageStoreDatabaseLinkStubs } from '../../../../tests/helpers/chat-image-store-link-stubs.js';
import { reviewEnvelopeDatabaseLinkStubs } from '../../../../tests/helpers/review-envelope-link-stubs.js';

import { mockProjectFolders } from './__tests__/mock-project-folders.js';
import { createPermissionTestWorkspaceModule } from './chat-websocket.permission-test-helper.js';

const USER = 1;
const FOLDER = process.cwd();
await mockProjectFolders(() => ({ project_id: 'p1' }));
mock.module('@/modules/database/index.js', {
  namedExports: {
    ...reviewEnvelopeDatabaseLinkStubs(),
    ...chatImageStoreDatabaseLinkStubs(),
    sessionsDb: { getSessionById: (id: string) => (id === 'live' ? { session_id: id, provider: 'claude', project_path: FOLDER } : null) },
    projectsDb: {
      getProjectPath: () => ({ project_id: 'p1' }), isProjectVisibleToUser: () => true,
      isProjectWritableByUser: () => true, getVisibleProjectPaths: () => [],
    },
    participantsDb: { isParticipant: () => true, getOwnersBySessionIds: () => [] },
    userDb: { getUserById: () => null, getFirstUser: () => null },
    sessionOutcomesDb: { getOutcomeForBroadcast: () => null },
    sessionWorkspaceModesDb: { readLegacyEligibility: () => ({ eligible: true }), markOverlay: () => undefined },
  },
});
// Without this a message makes a real session workspace, below the .git of this very repository.
mock.module('@/modules/session-workspaces/index.js', { namedExports: createPermissionTestWorkspaceModule() });
const { handleChatConnection } = await import('./chat-websocket.service.js');

type Frame = Record<string, unknown>;
const SOURCES = { terminalKinds: TERMINAL_WRITER_KINDS, countSessions: () => 0 };
const isBusy = () => readDesktopActivity(SOURCES).busy;
const gate = createDesktopUpdateGate({ projectPath: FOLDER });

/** One connected user; `started` names the harnesses that ran and `finish` ends the one running. */
function connect() {
  const listeners = new Map<string, (value: unknown) => unknown>();
  const sent: Frame[] = [];
  const started: string[] = [];
  const whilePreparing: boolean[] = [];
  let finish = () => {};
  const run = (name: string) => () => {
    started.push(name);
    return new Promise<void>((resolve) => { finish = resolve; });
  };
  const sideQuery = async (_question: unknown, callbacks: { onComplete(answer: string): void }) => {
    started.push('btw');
    finish = () => callbacks.onComplete('not far');
  };
  const execution = {
    decisionId: 'decision', leaseId: 'lease', mode: 'legacy', consume: () => ({}), markStarted: () => undefined,
    settle: () => undefined, notStarted: () => undefined,
  };
  const dependencies = {
    acquireWriterLease: (kind: string) => gate.acquireWriterLease({ kind }),
    authorizeProviderExecution: () => {
      whilePreparing.push(isBusy());
      return { kind: 'authorized', execution };
    },
    admitCredentialTurn: () => ({ principalId: USER, grantedBy: null }),
    personNoteGuard: () => null, getSessionProvider: (id: string) => (id === 'live' ? 'claude' : null),
    queryClaudeSDK: run('claude'), queryCodex: run('codex'), spawnAntigravity: run('antigravity'),
    spawnOpenCode: run('opencode'), spawnDsh: run('dsh'), spawnClaudeSideQuery: sideQuery,
  };
  /** Every other question of the handler: no session is active anywhere. */
  const quiet = new Proxy(dependencies, {
    get: (known, name) => Reflect.get(known, name)
      ?? (/^getActive/.test(String(name)) ? () => [] : /^is[A-Z]/.test(String(name)) ? () => false : undefined),
  });
  const socket = {
    readyState: 1, send: (data: string) => { sent.push(JSON.parse(data)); }, close: () => undefined,
    on: (event: string, listener: (value: unknown) => unknown) => { listeners.set(event, listener); },
    once: () => undefined,
  };
  const user = { id: USER, role: 'owner', authenticationKind: 'session', authorizationGeneration: 1 };
  handleChatConnection(socket as never, { user } as never, quiet as never);
  const say = (message: Frame) => listeners.get('message')?.(JSON.stringify(message)) as Promise<void>;
  return { say, sent, started, whilePreparing, finish: () => finish() };
}

async function until(condition: () => boolean, what: () => string) {
  for (const deadline = Date.now() + 5_000; !condition();) {
    assert.ok(Date.now() < deadline, what());
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
}

const newChat = (harness: string): Frame => ({
  type: `${harness}-command`, command: 'hello', options: { projectPath: FOLDER, cwd: FOLDER, clientMsgId: `c-${harness}` },
});
const byTheWay: Frame = { type: 'btw-query', btwId: 'b-1', sessionId: 'live', question: 'how far?' };
const MESSAGES: Record<string, Frame> = {
  ...Object.fromEntries(['claude', 'codex', 'antigravity', 'opencode', 'dsh'].map((name) => [name, newChat(name)])),
  btw: byTheWay,
};

for (const [name, message] of Object.entries(MESSAGES)) {
  test(`${name}: work from its preparation to its end`, async () => {
    const chat = connect();
    assert.equal(isBusy(), false);
    const turn = chat.say(message);
    await until(() => chat.started.length === 1, () => JSON.stringify(chat.sent));
    assert.deepEqual([chat.started, chat.whilePreparing, isBusy()], [[name], [true], true]);
    chat.finish();
    await turn;
    await until(() => !isBusy(), () => 'the lease was not released');
  });
}

test('after the gate closed no harness starts and the sender is told that nothing did', async () => {
  assert.equal(closeDesktopGateIfIdle(SOURCES), true);
  for (const [name, message] of Object.entries(MESSAGES)) {
    const chat = connect();
    chat.sent.length = 0;
    await chat.say(message);
    assert.deepEqual(chat.started, [], name);
    const refusal = chat.sent.find((frame) => frame.code === 'update_maintenance_active');
    assert.ok(refusal, `${name}: ${JSON.stringify(chat.sent)}`);
    if (name === 'btw') assert.equal(refusal.type, 'btw-error');
    else assert.deepEqual([refusal.notStarted, refusal.clientMsgId], [true, `c-${name}`]);
  }
});
