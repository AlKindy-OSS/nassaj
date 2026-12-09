/**
 * ADR-249 integration tests on a real SQLite database: retry reuse (M3) through
 * the chat chokepoint, the context guard on the delivered text, the ingress and
 * audit schema (M4), purge of audit rows, and the history matcher.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import { withCoordinationDirective } from '../../../shared/coordinationDirectives.js';
import {
  createPermissionTestWorkspaceModule, dispatchAuthorizedProviderCommand,
// eslint-disable-next-line boundaries/dependencies -- the chat chokepoint's own test harness.
} from '../websocket/services/chat-websocket.permission-test-helper.js';

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(process.env.NASSAJ_TEST_TMP || os.tmpdir(), 'excerpt-int-')));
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
// eslint-disable-next-line boundaries/dependencies -- the purge is internal to the database module.
const { purgeSessionContent } = await import('../database/session-content-purge.js');
// eslint-disable-next-line boundaries/dependencies -- the chokepoint under test is internal to websocket.
const { dispatchProviderCommand: rawDispatch } = await import('../websocket/services/chat-websocket.service.js');
const { applyMessageCoordination } = await import('@/modules/providers/index.js');
const { createSessionExcerptService } = await import('./index.js');

closeConnection();
await initializeDatabase();

const OWNER = 1;
const OTHER_USER = 2;
const PROJECT = path.join(ROOT, 'proj');
const OTHER = path.join(ROOT, 'other');
for (const dir of [PROJECT, OTHER]) fs.mkdirSync(dir, { recursive: true });
const REQUESTER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SOURCE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const db = getConnection();
db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, 'owner', 'x', 'owner')").run(OWNER);
db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, 'other', 'x', 'user')").run(OTHER_USER);
db.prepare('INSERT INTO projects (project_id, project_path, created_by) VALUES (?, ?, ?)').run('p1', PROJECT, OWNER);
db.prepare('INSERT INTO projects (project_id, project_path, created_by) VALUES (?, ?, ?)').run('p2', OTHER, OWNER);
const addSession = db.prepare('INSERT INTO sessions (session_id, provider, project_path, custom_name) VALUES (?, ?, ?, ?)');
addSession.run(REQUESTER, 'claude', PROJECT, 'requester');
addSession.run(SOURCE, 'claude', PROJECT, 'source');

type Frame = Record<string, unknown>;
let sourceTurns = 1;
let historyReads = 0;
const sessionExcerpts = createSessionExcerptService({
  readHistory: async () => {
    historyReads += 1;
    return { messages: Array.from({ length: sourceTurns }, (_, i) => ({ kind: 'text', role: 'user', content: `turn ${i}` })) };
  },
});

async function send(clientMsgId: string, guardSeen: string[] = [], include: string[] | null = [SOURCE]) {
  const sent: Frame[] = [];
  const prompts: string[] = [];
  const writer = { send: (frame: Frame) => sent.push(frame), setSessionId: () => undefined };
  await dispatchAuthorizedProviderCommand(rawDispatch as never, 'claude-command', {
    command: `see ${SOURCE}`,
    options: { cwd: PROJECT, sessionId: REQUESTER, resume: true, clientMsgId, ...(include ? { excerptInclude: include } : {}) },
  }, writer as never, {
    getSessionProvider: () => 'claude',
    getActiveClaudeSDKSessions: () => [],
    sessionExcerpts,
    contextGuard: { checkTurn: async ({ command }: { command: string }) => { guardSeen.push(command); return null; } },
    queryClaudeSDK: async (prompt: string, _options: Frame, runtime: { send(frame: Frame): void }) => {
      prompts.push(prompt);
      runtime.send({ kind: 'complete', success: true, sessionId: REQUESTER });
    },
  }, OWNER);
  return { sent, prompts };
}

test('the context guard measures the delivered text (excerpt included)', async () => {
  const guardSeen: string[] = [];
  const { prompts } = await send('int-guard', guardSeen);
  assert.equal(prompts.length, 1);
  assert.deepEqual(guardSeen, prompts, 'the guard saw exactly what the provider received');
  assert.match(guardSeen[0], /^<nassaj-session-excerpt /u);
});

test('M3: a retry after the source grew reuses the stored text and reads nothing', async () => {
  sourceTurns = 1;
  const first = await send('int-retry');
  const stored = messageCoordinationDb.findDelivered('int-retry', OWNER);
  assert.equal(stored?.deliveredContent, first.prompts[0]);
  sourceTurns = 5;
  const readsBefore = historyReads;
  const retry = await send('int-retry');
  assert.equal(historyReads, readsBefore, 'the source is not re-read');
  assert.deepEqual(retry.prompts, [], 'never dispatched twice');
  assert.equal(messageCoordinationDb.findDelivered('int-retry', OWNER)?.deliveredContent, first.prompts[0]);
  assert.equal(messageCoordinationDb.findDelivered('int-retry', OTHER_USER), null, 'keyed by (clientMsgId, userId)');
});

test('M3: a not_started row re-checks access; a now-failing check refuses with notStarted', async () => {
  sourceTurns = 1;
  const first = await send('int-revoked');
  db.prepare("UPDATE message_coordination_ingress SET lifecycle_status = 'not_started' WHERE client_msg_id = ?")
    .run('int-revoked');
  const readsBefore = historyReads;
  db.prepare('UPDATE sessions SET project_path = ? WHERE session_id = ?').run(OTHER, SOURCE);
  try {
    const retry = await send('int-revoked');
    const refusal = retry.sent.find(frame => frame.kind === 'complete' && frame.success === false);
    assert.equal(refusal?.code, 'excerpt_not_same_project');
    assert.equal(refusal?.notStarted, true);
    assert.deepEqual(retry.prompts, []);
  } finally {
    db.prepare('UPDATE sessions SET project_path = ? WHERE session_id = ?').run(PROJECT, SOURCE);
  }
  const again = await send('int-revoked');
  assert.deepEqual(again.prompts, first.prompts, 'access restored: the stored text is reused byte-for-byte');
  assert.equal(historyReads, readsBefore, 'no source read on either retry');
});

test('M3: a retry that omits excerptInclude still resends the stored delivered text', async () => {
  sourceTurns = 1;
  const first = await send('int-no-include');
  db.prepare("UPDATE message_coordination_ingress SET lifecycle_status = 'not_started' WHERE client_msg_id = ?")
    .run('int-no-include');
  const retry = await send('int-no-include', [], null);
  assert.deepEqual(retry.prompts, first.prompts, 'byte-for-byte, so history coordination still matches');
});

test('M4: ingress excerpt columns and the audit table exist after migrations', () => {
  const columns = (db.prepare("SELECT name FROM pragma_table_info('message_coordination_ingress')").all() as Array<{ name: string }>)
    .map(row => row.name);
  assert.ok(columns.includes('delivered_content') && columns.includes('excerpt_refs_json'));
  const audit = (db.prepare("SELECT name FROM pragma_table_info('session_excerpt_audit')").all() as Array<{ name: string }>)
    .map(row => row.name);
  assert.deepEqual(audit.sort(), ['client_msg_id', 'created_at', 'id', 'outcome', 'requester_session_id',
    'sender_user_id', 'source_session_id', 'token_estimate', 'turns_included', 'turns_omitted']);
});

test('purge removes audit rows that name the deleted session on either side', () => {
  const count = (id: string) => (db.prepare(
    'SELECT COUNT(*) AS n FROM session_excerpt_audit WHERE source_session_id = ? OR requester_session_id = ?',
  ).get(id, id) as { n: number }).n;
  assert.ok(count(SOURCE) > 0);
  db.transaction(() => { purgeSessionContent(db, [SOURCE]); })();
  assert.equal(count(SOURCE), 0);
});

test('history: rows with excerpts match with and without the coordination directive; others stay plain', () => {
  const typed = 'my text';
  const delivered = `<nassaj-session-excerpt source="x" title="t" turns="1" omitted="0">\n[user] a\n</nassaj-session-excerpt>\n\n${typed}`;
  const refs = [{ sourceSessionId: 'x', title: 't', turns: 1, omitted: 0 }];
  const row = (level: 'direct' | 'delegate', id: string) => ({
    clientMsgId: id, sessionId: 's', userId: OWNER, provider: 'claude', canonicalContent: typed, contentHash: 'h',
    coordinationLevel: level, createdAt: new Date().toISOString(), deliveredContent: delivered, excerptRefs: refs,
  });
  const message = (content: string) => ({
    id: content.slice(0, 8), sessionId: 's', timestamp: new Date().toISOString(), provider: 'claude' as const,
    kind: 'text' as const, role: 'user' as const, content,
  });
  const direct = [message(delivered)];
  applyMessageCoordination(direct as never, [row('direct', 'r1')]);
  assert.deepEqual([direct[0].content, (direct[0] as Frame).excerptRefs], [typed, refs]);

  const delegated = [message(withCoordinationDirective(delivered, 'delegate'))];
  assert.notEqual(delegated[0].content, delivered, 'the directive changes the transcript text');
  applyMessageCoordination(delegated as never, [row('delegate', 'r2')]);
  assert.deepEqual([delegated[0].content, (delegated[0] as Frame).coordinationLevel, (delegated[0] as Frame).excerptRefs],
    [typed, 'delegate', refs]);

  const unmatched = [message('something else entirely')];
  applyMessageCoordination(unmatched as never, [row('direct', 'r3')]);
  assert.equal(unmatched[0].content, 'something else entirely');
  assert.equal((unmatched[0] as Frame).excerptRefs, undefined);
});

test('the orphan cleanup script removes audit rows orphaned on either side', async () => {
  const { applyPlan, planCleanup } = await import('../../../scripts/purge-orphan-session-content.mjs');
  const old = new Date(Date.now() - 90 * 86_400_000).toISOString();
  const insert = db.prepare(`INSERT INTO session_excerpt_audit (requester_session_id, source_session_id, sender_user_id,
    outcome, created_at) VALUES (?, ?, ?, 'attached', ?)`);
  insert.run('gone-requester', REQUESTER, OWNER, old);
  insert.run(REQUESTER, 'gone-source', OWNER, old);
  insert.run(REQUESTER, REQUESTER, OWNER, old);
  const plan = planCleanup(db, { nowMs: Date.now(), graceDays: 30, includeUntimed: false });
  assert.deepEqual(plan.unknownColumns, []);
  const counts = applyPlan(db, plan, 'test');
  assert.equal(counts['session_excerpt_audit.requester_session_id'], 1);
  assert.equal(counts['session_excerpt_audit.source_session_id'], 1);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM session_excerpt_audit WHERE created_at = ?").get(old) as { n: number }).n, 1);
});
