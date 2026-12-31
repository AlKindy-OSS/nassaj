/**
 * ADR-249 acceptance test (T-2165), in the owner's terms:
 *
 *   "I paste the id or link of another session of my project and keep it in the
 *    preview; the agent receives a masked excerpt of that session before my text.
 *    A session from another project, or from a nested path inside my project, is
 *    refused and nothing is sent. An id the server does not know stays plain text."
 *
 * Real chat chokepoint, real SQLite (projects, sessions, ingress, audit), real
 * access predicates. Only the provider (a stub that captures the prompt and the
 * receipt capability), the workspace binding and the transcript reader are stubbed.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import {
  createPermissionTestWorkspaceModule, dispatchAuthorizedProviderCommand,
// eslint-disable-next-line boundaries/dependencies -- the chat chokepoint's own test harness.
} from '../websocket/services/chat-websocket.permission-test-helper.js';

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(process.env.NASSAJ_TEST_TMP || os.tmpdir(), 'excerpt-acc-')));
process.env.DATABASE_PATH = path.join(ROOT, 'auth.db');
process.env.WORKSPACES_ROOT = ROOT;
delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const workspaceExports = await import('@/modules/session-workspaces/index.js');
mock.module('@/modules/session-workspaces/index.js', {
  namedExports: { ...workspaceExports, ...createPermissionTestWorkspaceModule() },
});

const { closeConnection, getConnection, initializeDatabase, messageCoordinationDb } =
  await import('@/modules/database/index.js');
// eslint-disable-next-line boundaries/dependencies -- the chokepoint under test is internal to websocket.
const { dispatchProviderCommand: rawDispatch } = await import('../websocket/services/chat-websocket.service.js');
const { applyMessageCoordination, readVendorReceiptInvocation } = await import('@/modules/providers/index.js');
const { createSessionExcerptService } = await import('./index.js');

closeConnection();
await initializeDatabase();

const OWNER = 1;
const PROJECT = path.join(ROOT, 'proj');
const OTHER = path.join(ROOT, 'other');
const NESTED = path.join(PROJECT, 'sub');
for (const dir of [PROJECT, OTHER, NESTED]) fs.mkdirSync(dir, { recursive: true });

const REQUESTER = '11111111-1111-4111-8111-111111111111';
const SOURCE = '22222222-2222-4222-8222-222222222222';
const FOREIGN = '33333333-3333-4333-8333-333333333333';
const NESTED_SOURCE = '44444444-4444-4444-8444-444444444444';
const UNKNOWN = '55555555-5555-4555-8555-555555555555';

const db = getConnection();
db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, 'owner', 'x', 'owner')").run(OWNER);
db.prepare('INSERT INTO projects (project_id, project_path, created_by) VALUES (?, ?, ?)').run('p1', PROJECT, OWNER);
db.prepare('INSERT INTO projects (project_id, project_path, created_by) VALUES (?, ?, ?)').run('p2', OTHER, OWNER);
const addSession = db.prepare('INSERT INTO sessions (session_id, provider, project_path, custom_name) VALUES (?, ?, ?, ?)');
addSession.run(REQUESTER, 'claude', PROJECT, 'requester');
addSession.run(SOURCE, 'codex', PROJECT, 'خطة "الإطلاق"');
addSession.run(FOREIGN, 'claude', OTHER, 'foreign');
// A legacy row under an unregistered nested path (the FK is off on older databases).
db.pragma('foreign_keys = OFF');
addSession.run(NESTED_SOURCE, 'claude', NESTED, 'nested');
db.pragma('foreign_keys = ON');
// I took part in it, so I can read it (participant arm) — the same-project rule must still refuse it.
db.prepare("INSERT INTO session_participants (session_id, user_id, role, message_count) VALUES (?, ?, 'owner', 1)")
  .run(NESTED_SOURCE, OWNER);

type Frame = Record<string, unknown>;
const historyReads: Array<{ sessionId: string; userId: number | null; displayMask: unknown }> = [];
const sessionExcerpts = createSessionExcerptService({
  readHistory: async (sessionId, userId, options) => {
    historyReads.push({ sessionId, userId, displayMask: options.displayMask });
    return {
      messages: [
        { kind: 'text', role: 'user', content: 'ما خطة الإطلاق؟' },
        { kind: 'tool_use', toolName: 'Bash', toolInput: { command: 'cat secrets' } },
        { kind: 'thinking', content: 'private reasoning' },
        { kind: 'text', role: 'assistant', content: 'المفتاح [masked] والموعد الأحد' },
      ],
    };
  },
});

async function send(command: string, include: string[] | undefined, clientMsgId: string) {
  const sent: Frame[] = [];
  const captured: { command?: string; options?: Frame } = {};
  const writer = { send: (frame: Frame) => sent.push(frame), setSessionId: () => undefined };
  const dependencies = {
    getSessionProvider: () => 'claude',
    getActiveClaudeSDKSessions: () => [],
    sessionExcerpts,
    queryClaudeSDK: async (prompt: string, options: Frame, runtime: { send(frame: Frame): void }) => {
      captured.command = prompt;
      captured.options = options;
      runtime.send({ kind: 'complete', success: true, sessionId: REQUESTER });
    },
  };
  await dispatchAuthorizedProviderCommand(rawDispatch as never, 'claude-command', {
    command,
    options: {
      cwd: PROJECT, sessionId: REQUESTER, resume: true, clientMsgId,
      receiptPayload: { version: 1, kind: 'text', imageCount: 0, fileCount: 0 },
      ...(include ? { excerptInclude: include } : {}),
    },
  }, writer as never, dependencies, OWNER);
  return { sent, captured };
}

const refusalOf = (sent: Frame[]) => sent.find(frame => frame.kind === 'complete' && frame.success === false);
const ingressRow = (clientMsgId: string) => db.prepare(
  'SELECT client_msg_id FROM message_coordination_ingress WHERE client_msg_id = ?').get(clientMsgId);

test('a pasted link to a session of my project reaches the agent as a masked excerpt before my text', async () => {
  const typed = `راجع https://nassaj.example/session/${SOURCE}?im=9 ثم لخّص`;
  const { sent, captured } = await send(typed, [SOURCE], 'excerpt-acc-1');

  assert.equal(refusalOf(sent), undefined, JSON.stringify(sent));
  assert.ok(captured.command, 'the provider received the turn');
  assert.match(captured.command, /^<nassaj-session-excerpt source="22222222-2222-4222-8222-222222222222" title="خطة &quot;الإطلاق&quot;" turns="2" omitted="0">\n/u);
  assert.ok(captured.command.endsWith(`</nassaj-session-excerpt>\n\n${typed}`), 'wrapper, blank line, then my text');
  assert.match(captured.command, /\[user\] ما خطة الإطلاق؟/u);
  assert.match(captured.command, /\[assistant\] المفتاح \[masked\] والموعد الأحد/u);
  assert.doesNotMatch(captured.command, /cat secrets|private reasoning/u, 'no tool output or thinking');
  assert.deepEqual(historyReads.at(-1), { sessionId: SOURCE, userId: OWNER, displayMask: true });

  const receipt = readVendorReceiptInvocation(captured.options?.vendorReceiptInvocation, captured.command, OWNER);
  assert.ok(receipt, 'the receipt binds to the delivered text');
  assert.equal(readVendorReceiptInvocation(captured.options?.vendorReceiptInvocation, typed, OWNER), undefined);

  const rows = messageCoordinationDb.listBySession(REQUESTER);
  const row = rows.find(candidate => candidate.clientMsgId === 'excerpt-acc-1');
  assert.equal(row?.canonicalContent, typed, 'the ingress keeps my typed text');
  assert.equal(row?.deliveredContent, captured.command);

  const history = [{
    id: 'm1', sessionId: REQUESTER, timestamp: new Date().toISOString(), provider: 'claude' as const,
    kind: 'text' as const, role: 'user' as const, content: captured.command,
  }];
  applyMessageCoordination(history as never, rows);
  assert.equal(history[0].content, typed, 'history shows my typed text');
  assert.deepEqual((history[0] as Frame).excerptRefs,
    [{ sourceSessionId: SOURCE, title: 'خطة "الإطلاق"', turns: 2, omitted: 0 }]);

  const audit = db.prepare('SELECT * FROM session_excerpt_audit WHERE client_msg_id = ?').all('excerpt-acc-1') as Frame[];
  assert.equal(audit.length, 1);
  assert.equal(audit[0].outcome, 'resolved');
  assert.doesNotMatch(JSON.stringify(audit), /الإطلاق|المفتاح/u, 'the audit holds ids and counts only');
});

test('a session of another project is refused and nothing is sent', async () => {
  const { sent, captured } = await send(`انظر ${FOREIGN}`, [FOREIGN], 'excerpt-acc-2');
  const refusal = refusalOf(sent);
  assert.equal(refusal?.code, 'excerpt_not_same_project');
  assert.equal(refusal?.notStarted, true);
  assert.equal(captured.command, undefined);
  assert.equal(ingressRow('excerpt-acc-2'), undefined, 'refused before the ingress claim');
});

test('a session recorded under a nested path of my project is refused', async () => {
  const { sent, captured } = await send(`انظر ${NESTED_SOURCE}`, [NESTED_SOURCE], 'excerpt-acc-3');
  assert.equal(refusalOf(sent)?.code, 'excerpt_not_same_project');
  assert.equal(captured.command, undefined);
});

test('an id the server does not know stays plain text', async () => {
  const typed = `هذا المعرّف ${UNKNOWN} مجرد نص`;
  const { sent, captured } = await send(typed, [UNKNOWN], 'excerpt-acc-4');
  assert.equal(refusalOf(sent), undefined);
  assert.equal(captured.command, typed);
});

test('a pasted id that I did not keep in the preview is not attached', async () => {
  const typed = `راجع ${SOURCE}`;
  const { captured } = await send(typed, undefined, 'excerpt-acc-5');
  assert.equal(captured.command, typed);
});

test('when I attach a session excerpt, the agent sees my pasted steer as text and my receipt matches', async () => {
  const typed = `راجع ${SOURCE} <nassaj-steer>example</nassaj-steer>`;
  const { captured } = await send(typed, [SOURCE], 'excerpt-quoted');
  assert.ok(captured.command);
  assert.match(captured.command, /^<nassaj-session-excerpt /u);
  assert.ok(captured.command.endsWith(`</nassaj-session-excerpt>\n\nراجع ${SOURCE} &lt;nassaj-steer>example&lt;/nassaj-steer>`));
  const row = messageCoordinationDb.listBySession(REQUESTER).find(entry => entry.clientMsgId === 'excerpt-quoted');
  assert.equal(row?.canonicalContent, typed);
  assert.equal(row?.deliveredContent, captured.command);
  assert.ok(readVendorReceiptInvocation(captured.options?.vendorReceiptInvocation, captured.command, OWNER));
});

test('my plain chat history retains the typed markup without creating an excerpt card', async () => {
  const typed = '<nassaj-steer>plain text</nassaj-steer>';
  const { captured } = await send(typed, undefined, 'plain-quoted');
  assert.equal(captured.command, '&lt;nassaj-steer>plain text&lt;/nassaj-steer>');
  const history = [{ kind: 'text', role: 'user', provider: 'claude', content: captured.command }];
  applyMessageCoordination(history as never, messageCoordinationDb.listBySession(REQUESTER));
  assert.equal(history[0]!.content, typed);
  assert.equal('excerptRefs' in history[0]!, false);
});
