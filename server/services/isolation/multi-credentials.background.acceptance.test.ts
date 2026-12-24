/**
 * ADR-273 M5 acceptance, in the owner's terms:
 *
 *   «المهمة الخلفية والرسالة المجدولة تحفظان الاعتماد عند إنشائهما، فتغيير اختياري بعدها لا ينقلهما؛
 *    والمهام القديمة التي لم تحفظ شيئاً تعمل كما تعمل اليوم تماماً؛ وما دامت الميزة مطفأة لا يتغيّر شيء.»
 *
 * Drives the REAL repositories, migration, gate, workflow env resolver and the scheduled-message
 * service and dispatcher in a sandboxed HOME with a throwaway DB (os.tmpdir(), run with
 * TMPDIR=/var/tmp). Runner: node:test.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-adr273-m5-'));
const ORIGINAL = { HOME: process.env.HOME, DB: process.env.DATABASE_PATH, FLAG: process.env.NASSAJ_MULTI_CREDENTIALS };
const sandboxHome = path.join(sandbox, 'home');
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.HOME = sandboxHome;
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');
process.env.NASSAJ_PROVIDER_SECRETS_KEY = crypto.randomBytes(32).toString('base64');
delete process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR;
delete process.env.NASSAJ_MULTI_CREDENTIALS;

const {
  initializeDatabase, closeConnection, userDb, credentialGrantsDb, getConnection, scheduledMessagesDb, projectsDb, credentialRegistryDb,
} = await import('@/modules/database/index.js');
// eslint-disable-next-line boundaries/dependencies -- the additive column migration is the unit under test.
const { migrateScheduledMessages } = await import('@/modules/database/migrations.js');
const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
const { credentialToStore } = await import('@/services/isolation/credential-gate.js');
const { STORED_CREDENTIAL_REQUEST } = await import('@/services/isolation/credential-handle-key.js');
const { storedCredentialRequest } = await import('@/services/isolation/multi-credentials-flag.js');
// eslint-disable-next-line boundaries/dependencies -- the background task env resolver is the unit under test.
const { resolveBackgroundTaskEnv } = await import('@/modules/workflow-supervisor/background-env.js');
// eslint-disable-next-line boundaries/dependencies -- the on-disk intent contract is the unit under test.
const { validateIntent } = await import('@/modules/workflow-supervisor/intent.js');
// eslint-disable-next-line boundaries/dependencies -- the env seam the guard calls is the unit under test.
const { authorizeLaunch } = await import('@/modules/workflow-supervisor/ownership-guard.js');
// eslint-disable-next-line boundaries/dependencies -- the credential a scheduled message stores is the unit under test.
const { scheduledCredentialOf } = await import('@/modules/providers/services/session-credential.service.js');
const { createScheduledMessagesService, createScheduledTurnDispatcher } = await import('@/modules/scheduled-messages/index.js');

await initializeDatabase();

const member = (name: string): number => Number(userDb.createUser(name, 'hash', 'user').id);
const linkClaude = (id: number) => {
  const file = path.join(userConfigDir(id, '.claude'), '.credentials.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(
    { claudeAiOauth: { accessToken: `at-${id}`, refreshToken: `rt-${id}`, expiresAt: Date.now() + 3_600_000 } }));
};
const flag = (on: boolean) => {
  if (on) process.env.NASSAJ_MULTI_CREDENTIALS = '1';
  else delete process.env.NASSAJ_MULTI_CREDENTIALS;
};
const tree = (id: number) => userConfigDir(id, '.claude');

after(() => {
  closeConnection();
  for (const [key, value] of [['HOME', ORIGINAL.HOME], ['DATABASE_PATH', ORIGINAL.DB],
    ['NASSAJ_MULTI_CREDENTIALS', ORIGINAL.FLAG]]) {
    if (value === undefined) delete process.env[key as string];
    else process.env[key as string] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

/** A grantee who runs Claude on grantor A by default, with an own link too. */
const grantor = member('m5-grantor');
const grantee = member('m5-grantee');
linkClaude(grantor); linkClaude(grantee);
credentialGrantsDb.grant(grantor, grantee, 'claude');
credentialGrantsDb.select(grantee, 'claude', grantor);
const OWN = `p${grantee}-claude`;
const GRANT = `p${grantor}-claude`;

const backgroundTree = (credentialId: string | null) =>
  resolveBackgroundTaskEnv(grantee, 'claude', { PATH: process.env.PATH }, { credentialId }).CLAUDE_CONFIG_DIR;

describe('M5 workflow tasks: the credential stored at creation', () => {
  it('creation stores the credential the member runs on then', () => {
    assert.equal(credentialToStore({ actor: grantee, provider: 'claude', mode: 'agent' }), GRANT);
    assert.equal(credentialToStore({ actor: null, provider: 'claude' }), null, 'not a member: nothing stored');
  });

  for (const on of [false, true]) {
    it(`flag ${on ? 'on' : 'off'}: a legacy task (nothing stored) runs exactly as today, on the member's default`, () => {
      flag(on);
      try { assert.equal(backgroundTree(null), tree(grantor)); } finally { flag(false); }
    });
  }

  it('flag off: a stored credential changes nothing (the default decides, as today)', () => {
    assert.equal(storedCredentialRequest(OWN), null);
    assert.equal(backgroundTree(OWN), tree(grantor));
  });

  it('flag on: the stored credential runs, not the default chosen later', () => {
    flag(true);
    try {
      assert.equal(storedCredentialRequest(OWN), OWN);
      assert.equal(backgroundTree(OWN), tree(grantee), 'stored own, default is the grant');
      credentialGrantsDb.select(grantee, 'claude', null);
      assert.equal(backgroundTree(GRANT), tree(grantor), 'stored grant, default moved to own');
    } finally {
      credentialGrantsDb.select(grantee, 'claude', grantor);
      flag(false);
    }
  });

  it('the intent file carries the stored id through the strict validator and the guard', () => {
    const task = {
      schema_version: '2', taskId: 'm5-task', userId: grantee, projectPath: sandbox, conversationId: 'm5-conv',
      originMessageId: 'm5-msg', credentialId: GRANT,
      spec: { scriptOrPrompt: 'x', model: null, effort: null, handoffPolicy: 'card-only', leafOnly: true },
      requestedAt: new Date().toISOString(),
    };
    const valid = validateIntent(task);
    assert.equal(valid.ok && valid.intent.credentialId, GRANT);
    assert.equal(validateIntent({ ...task, credentialId: '../x' }).ok, false, 'strict charset');
    const legacy = validateIntent({ ...task, credentialId: undefined });
    assert.equal(legacy.ok && legacy.intent.credentialId, null, 'a legacy task stores nothing');
    const seen: unknown[] = [];
    authorizeLaunch(task, {
      isOwnedOrMembered: () => true,
      resolveEnv: (_user, _provider, baseEnv, stored) => { seen.push(stored); return baseEnv; },
    });
    assert.deepEqual(seen, [{ credentialId: GRANT }]);
  });
});

describe('M5 scheduled messages: the credential stored when scheduled', () => {
  it('the additive column reaches a table created before it', () => {
    const db = getConnection();
    db.exec('ALTER TABLE scheduled_messages RENAME TO scheduled_messages_now');
    db.exec(`CREATE TABLE scheduled_messages AS SELECT id, user_id, session_id, content, options_json, scheduled_for,
      available_at, status FROM scheduled_messages_now WHERE 0`);
    migrateScheduledMessages(db);
    const columns = (db.prepare('PRAGMA table_info(scheduled_messages)').all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(columns.includes('credential_id'));
    db.exec('DROP TABLE scheduled_messages');
    db.exec('ALTER TABLE scheduled_messages_now RENAME TO scheduled_messages');
  });

  const sessionId = 'm5-session';
  const service = () => createScheduledMessagesService({
    repository: scheduledMessagesDb,
    getActiveUser: () => undefined,
    sessionExists: () => true,
    getSessionProvider: () => 'claude',
    canWriteSession: () => true,
    dispatch: async () => ({ success: true, retryable: false }),
    audit: () => undefined,
    credentialAtCreation: scheduledCredentialOf,
  } as never);

  it('creation stores the member\'s credential of that moment', () => {
    // Bare rows: the sandbox is a protected root for session discovery; only the FKs need them here.
    projectsDb.createProjectPath(sandbox, 'M5', grantee);
    getConnection().prepare('INSERT INTO sessions (session_id, provider, project_path) VALUES (?, ?, ?)')
      .run(sessionId, 'claude', sandbox);
    const created = service().create(grantee, {
      sessionId, content: 'later', scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
      options: { sessionTarget: 'new' },
    }) as { id: string };
    assert.equal(scheduledMessagesDb.getOwned(created.id, grantee)?.credentialId, GRANT);
  });

  const schedule = (input: Record<string, unknown>) => service().create(grantee, {
    sessionId, content: 'later', scheduledFor: new Date(Date.now() + 3_600_000).toISOString(), ...input,
  }) as { id: string; credentialId?: string };
  const storedOf = (id: string) => scheduledMessagesDb.getOwned(id, grantee)?.credentialId ?? null;

  it('flag on: a new chat keeps the credential I pick for it, and an edit of anything else leaves it', () => {
    flag(true);
    try {
      const picked = schedule({ options: { sessionTarget: 'new' }, credentialId: OWN });
      assert.deepEqual([picked.credentialId, storedOf(picked.id)], [OWN, OWN], 'the default is the grant');
      const kept = service().update(grantee, picked.id, { content: 'edited' }) as { credentialId?: string };
      assert.deepEqual([kept.credentialId, storedOf(picked.id)], [OWN, OWN]);
      service().update(grantee, picked.id, { credentialId: GRANT });
      assert.equal(storedOf(picked.id), GRANT);
      const moved = schedule({ options: { sessionTarget: 'current' } });
      assert.equal(moved.credentialId, undefined, 'a message in this chat follows the chat');
      service().update(grantee, moved.id, { options: { sessionTarget: 'new' }, credentialId: OWN });
      assert.equal(storedOf(moved.id), OWN);
    } finally { flag(false); }
  });

  it('flag on: a credential I may not use, or one for this same chat, is refused and nothing is stored', () => {
    flag(true);
    try {
      const refused = (input: Record<string, unknown>) => { try { schedule(input); return null; } catch (error) { return (error as { code: string }).code; } };
      assert.equal(refused({ options: { sessionTarget: 'new' }, credentialId: `p${member('m5-other')}-claude` }), 'CREDENTIAL_NOT_FOUND');
      assert.equal(refused({ options: { sessionTarget: 'new' }, credentialId: 7 }), 'CREDENTIAL_NOT_FOUND');
      assert.equal(refused({ options: { sessionTarget: 'new' }, credentialId: `p${grantee}-glm` }), 'CREDENTIAL_UNIT_MISMATCH');
      assert.equal(refused({ credentialId: OWN }), 'credential_needs_new_chat');
    } finally { flag(false); }
  });

  it('flag off: the answer carries no credential', () => {
    assert.equal('credentialId' in schedule({ options: { sessionTarget: 'new' } }), false);
  });

  /** The data the dispatcher hands to the chat entry point for one stored message. */
  async function dispatched(credentialId: string | null, sessionTarget: 'new' | 'current' = 'new') {
    const sent: Array<Record<PropertyKey, unknown>> = [];
    const dispatch = createScheduledTurnDispatcher({
      hasCredentialPin: (session: string, user: number) => credentialRegistryDb.hasPin(session, user),
      getSession: () => ({ provider: 'claude', project_path: sandbox }),
      canWriteProject: () => true,
      acquireWriterLease: async () => ({ release() {} }),
      createWriter: () => ({ send(_frame: unknown) {} }),
      isAcceptanceFrame: () => false,
      dispatchProviderCommand: async (_type: string, data: { options: Record<PropertyKey, unknown> }, sink: { send(f: unknown): void }) => {
        sent.push(data.options);
        sink.send({ kind: 'complete', success: true });
      },
    } as never);
    const message = {
      id: `m5-${Math.random()}`, userId: grantee, sessionId, content: 'x', options: { sessionTarget },
      credentialId, scheduledFor: new Date().toISOString(),
    };
    await dispatch(message as never, { id: grantee, username: 'g', role: 'user' } as never);
    return sent[0];
  }

  for (const on of [false, true]) {
    it(`flag ${on ? 'on' : 'off'}: a legacy message (nothing stored) sends no credential request`, async () => {
      flag(on);
      try { assert.equal((await dispatched(null))?.[STORED_CREDENTIAL_REQUEST], undefined); } finally { flag(false); }
    });
  }

  it('flag off: a stored message sends no request either; flag on: it sends the stored id', async () => {
    assert.equal((await dispatched(OWN))?.[STORED_CREDENTIAL_REQUEST], undefined);
    flag(true);
    try { assert.equal((await dispatched(OWN))?.[STORED_CREDENTIAL_REQUEST], OWN); } finally { flag(false); }
  });

  it('flag on: a message in an existing chat follows that chat\'s pin, even when it moved since (§3.5)', async () => {
    flag(true);
    try {
      assert.equal((await dispatched(GRANT, 'current'))?.[STORED_CREDENTIAL_REQUEST], GRANT, 'a chat with no pin yet');
      credentialRegistryDb.pinSession(sessionId, grantee, 'claude', OWN);
      assert.equal((await dispatched(GRANT, 'current'))?.[STORED_CREDENTIAL_REQUEST], undefined, 'the pin decides');
      assert.equal((await dispatched(GRANT, 'new'))?.[STORED_CREDENTIAL_REQUEST], GRANT, 'a new chat is not that chat');
    } finally { flag(false); }
  });
});
