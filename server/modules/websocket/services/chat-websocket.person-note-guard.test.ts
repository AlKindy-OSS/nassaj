/**
 * ADR-243 §4 (M2, H1): a message addressed to a person never reaches a
 * provider. The guard is the first check of the provider dispatch: before the
 * retired-provider, shared-writing, credential and context refusals, with or
 * without a clientMsgId, fail-closed when the classifier is missing or throws.
 * The database is module-mocked; the classifier is the injected port.
 */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { WebSocketWriter } from '@/modules/websocket/services/websocket-writer.service.js';

import { reviewEnvelopeDatabaseLinkStubs } from '../../../../tests/helpers/review-envelope-link-stubs.js';
import { chatImageStoreDatabaseLinkStubs } from '../../../../tests/helpers/chat-image-store-link-stubs.js';

import { mockProjectFolders } from './__tests__/mock-project-folders.js';
import { createPermissionTestWorkspaceModule, dispatchAuthorizedProviderCommand } from './chat-websocket.permission-test-helper.js';

await mockProjectFolders(() => ({ project_id: 'test-project' }));
mock.module('@/modules/database/index.js', {
  namedExports: {
    ...reviewEnvelopeDatabaseLinkStubs(),
    ...chatImageStoreDatabaseLinkStubs(),
    projectsDb: {
      getProjectPath: () => ({ project_id: 'test-project' }),
      isProjectVisibleToUser: () => true,
      isProjectWritableByUser: () => true,
    },
    sessionsDb: {
      getSessionById: (sessionId: string) => ({ session_id: sessionId, provider: 'claude', project_path: process.cwd() }),
    },
    participantsDb: { isParticipant: () => true, getOwnersBySessionIds: () => [{ userId: 99, username: 'creator' }] },
    sessionWorkspaceModesDb: { readLegacyEligibility: () => ({ eligible: true }), markOverlay: () => undefined },
    sessionOutcomesDb: { getOutcomeForBroadcast: () => null },
    userDb: { getUserById: () => null, getFirstUser: () => null },
  },
});
mock.module('@/modules/session-workspaces/index.js', { namedExports: createPermissionTestWorkspaceModule() });

const { dispatchProviderCommand: rawDispatch } = await import('./chat-websocket.service.js');
const dispatch = dispatchAuthorizedProviderCommand.bind(null, rawDispatch as never);

const INCIDENT = '@ayat الصور كثيرة، اختاري أفضلها';
type Frame = Record<string, unknown>;
type Guard = (input: { command: string; userId: number; sessionId: string | null }) => unknown;

/** The note classifier as the composition root wires it, scripted per test. */
const noteGuard: Guard = ({ command }) => (command.startsWith('@ayat')
  ? { code: 'addressed_to_person', error: 'ملاحظة إلى @ayat — لا تصل إلى النموذج', addressees: ['ayat'] }
  : null);

function harness(guard: Guard | undefined = noteGuard) {
  const sent: Frame[] = [];
  const inputs: Array<{ provider: string; command: unknown }> = [];
  const writer = { send: (payload: unknown) => { sent.push(payload as Frame); } } as unknown as WebSocketWriter;
  const spawn = (provider: string) => async (command: unknown) => { inputs.push({ provider, command }); };
  const dependencies: Record<string, unknown> = {
    queryClaudeSDK: spawn('claude'), queryCodex: spawn('codex'), spawnAntigravity: spawn('antigravity'),
    spawnOpenCode: spawn('opencode'),
    getSessionProvider: () => null,
  };
  if (guard) dependencies.personNoteGuard = guard;
  return { sent, inputs, writer, dependencies };
}

function refusal(sent: Frame[]): Frame {
  assert.equal(sent.length, 1, 'exactly one frame');
  assert.equal(sent[0].kind, 'complete');
  assert.equal(sent[0].success, false);
  assert.equal(sent[0].notStarted, true);
  return sent[0];
}

test('(a/e) the field incident text starts no turn on Claude, Codex and a vendor provider', async () => {
  for (const type of ['claude-command', 'codex-command', 'antigravity-command', 'opencode-command']) {
    const h = harness();
    await dispatch(type, { command: INCIDENT, options: { sessionId: 's-1', clientMsgId: 'c-1' } }, h.writer, h.dependencies);
    assert.deepEqual(h.inputs, [], `${type}: nothing spawned`);
    const frame = refusal(h.sent);
    assert.equal(frame.code, 'addressed_to_person', type);
    assert.deepEqual(frame.addressees, ['ayat']);
    assert.equal(frame.clientMsgId, 'c-1', 'N1: the refusal echoes the clientMsgId');
    assert.equal(frame.sessionId, 's-1', 'qa M1: the refusal names the target session');
  }
});

test('guard order: fires before the retired-provider and shared-writing refusals, with and without clientMsgId', async () => {
  for (const options of [{ sessionId: 's-1' }, { sessionId: 's-1', clientMsgId: 'c-2' }]) {
    for (const type of ['cursor-command', 'codex-command']) {
      const h = harness();
      await dispatch(type, { command: INCIDENT, options }, h.writer, h.dependencies);
      assert.deepEqual(h.inputs, []);
      assert.equal(refusal(h.sent).code, 'addressed_to_person', `${type} ${JSON.stringify(options)}`);
    }
  }
});

test('fail-closed: a missing or throwing classifier refuses a person-addressed text', async () => {
  for (const guard of [undefined, () => { throw new Error('no such table: session_chat_notes'); }]) {
    const h = harness(guard as Guard | undefined);
    if (!guard) delete h.dependencies.personNoteGuard;
    await dispatch('claude-command', { command: INCIDENT, options: { sessionId: 's-1' } }, h.writer, h.dependencies);
    assert.deepEqual(h.inputs, []);
    assert.equal(refusal(h.sent).code, 'notes_unavailable');
  }
});

test('(d) canary: a following normal prompt carries nothing of the note', async () => {
  const h = harness();
  const canary = '@ayat CANARY-7f3a الصور';
  await dispatch('claude-command', { command: canary, options: { sessionId: 's-1' } }, h.writer, h.dependencies);
  await dispatch('claude-command', { command: 'اكمل العمل', options: { sessionId: 's-1' } }, h.writer, h.dependencies);
  assert.equal(h.inputs.length, 1, 'only the normal prompt ran');
  assert.equal(JSON.stringify(h.inputs).includes('CANARY-7f3a'), false);
});

test('(f/g) a prompt verdict (mid-text, unknown name, flag off) reaches the model', async () => {
  const h = harness(() => null);
  await dispatch('claude-command', { command: 'راجع ما كتبته @ayat', options: { sessionId: 's-1' } }, h.writer, h.dependencies);
  await dispatch('claude-command', { command: '@nobody نص', options: { sessionId: 's-1' } }, h.writer, h.dependencies);
  assert.equal(h.inputs.length, 2);
});

test('exemption: a non-interactive principal (peer relay, scheduled) is not classified here', async () => {
  const h = harness();
  await rawDispatch('claude-command', { command: INCIDENT, options: { sessionId: 's-1', cwd: process.cwd() } } as never,
    h.writer, { ...h.dependencies, authorizeProviderExecution: () => ({ allowed: true }) } as never, 1,
    { id: 1, authenticationKind: 'internal_service' });
  assert.equal(h.sent.some(frame => frame.code === 'addressed_to_person'), false);
});

test('qa M1: a top-level sessionId is carried too; a new conversation has none', async () => {
  const top = harness();
  await dispatch('claude-command', { command: INCIDENT, sessionId: 's-top' }, top.writer, top.dependencies);
  assert.equal(refusal(top.sent).sessionId, 's-top');
  const fresh = harness(() => ({ code: 'note_needs_session', error: 'ابدأ المحادثة أولاً', names: [] }));
  await dispatch('claude-command', { command: INCIDENT }, fresh.writer, fresh.dependencies);
  assert.equal(refusal(fresh.sent).code, 'note_needs_session');
  assert.ok(!refusal(fresh.sent).sessionId, 'no session id for a conversation not created yet');
});
