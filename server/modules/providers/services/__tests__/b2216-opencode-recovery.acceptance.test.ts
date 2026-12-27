/** B-2216 — rehearse content recovery into a detached archive, never a live row restore. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import {
  closeConnection, getConnection, participantsDb, projectMembersDb, projectsDb, sessionsDb, userDb,
} from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/no-unknown -- seed the real login verifier with a throwaway password hash.
import { hashPassword } from '@/services/password.service.js';
import { AppError } from '@/shared/utils.js';

import { writeMigratedStore } from '../../list/opencode/adapter/gen2/__tests__/store-fixture.js';
import { OPENCODE_GEN2_SESSION_DELETE } from '../../list/opencode/adapter/gen2/session-delete.js';
import { sessionsService } from '../sessions.service.js';

import { openCodeDeletePrelude } from './adr259-fixture.js';
import { bootDatabase, callJson } from './b1880-fixture.js';

const realBinary = process.env.NASSAJ_TEST_REAL_OPENCODE_BINARY?.trim();
const roots = Array.from({ length: 69 }, (_, i) => `ses_root${i}`);
const children = Array.from({ length: 13 }, (_, i) => ({
  id: `ses_child${i}`, parent_id: i === 12 ? 'ses_child0' : roots[i],
}));
const excluded = Array.from({ length: 12 }, (_, i) => `ses_skip${i}`);
const keep = 'ses_keep';
const targets = [...roots, ...children.map(row => row.id)];

test('authenticated bulk delete of 69 roots and 13 descendants allows detached recovery without rewinding newer work', async t => {
  const caseRoot = process.env.NASSAJ_HARNESS_DATA_HOME;
  assert.ok(caseRoot && os.homedir() === path.join(caseRoot, 'home'), 'use the isolated server test runner');
  const { dir } = await bootDatabase('b2216');
  process.env.WORKSPACES_ROOT = caseRoot;
  t.after(() => closeConnection());
  const project = await authenticatedProject(t, dir);
  const { id } = project;
  // Confine the service's fixed /var/tmp CLI scratch directory to this case.
  const mkdir = fs.mkdtempSync;
  t.mock.method(fs, 'mkdtempSync', (prefix: string) =>
    mkdir(prefix === '/var/tmp/nassaj-opencode-delete-' ? path.join(dir, 'scratch-') : prefix));
  if (!realBinary) {
    const { mockFixtureProbe } = await import('../../list/opencode/adapter/gen2/__tests__/credential-cli.js');
    await mockFixtureProbe(file => file === path.join(dir, 'fake-opencode.cjs'));
  }
  const provider = seedStore(dir, id);
  t.after(() => provider.close());
  const snapshot = path.join(dir, 'A.sqlite');
  const archive = path.join(dir, 'C.json');
  await provider.backup(snapshot);
  const original = fs.readFileSync(snapshot);

  await exerciseBulk(provider, project);
  sessionsService.renameSessionById(keep, id, 'newer title');
  provider.prepare("UPDATE session_message SET data = ? WHERE session_id = ? AND type = 'user'")
    .run('{"text":"newer edit"}', keep);
  const current = getConnection();
  current.prepare("INSERT INTO audit_log (user_id, action) VALUES (?, 'newer_edit')").run(id);
  assertSurvivors(provider, current, id);
  const before = [current.serialize(), provider.serialize()];

  assert.throws(() => recover(snapshot, archive, [...roots.slice(1), excluded[0]], children), /roots/);
  assert.throws(() => recover(snapshot, archive, roots, children.slice(1)), /descendants/);
  assert.throws(() => recover(snapshot, archive, roots, children.with(0, { ...children[0], parent_id: roots[1] })), /descendants/);
  assert.equal(fs.existsSync(archive), false);
  recover(snapshot, archive, roots, children);
  assert.deepEqual(JSON.parse(fs.readFileSync(archive, 'utf8')), expectedArchive());
  assert.deepEqual([current.serialize(), provider.serialize()], before);
  assert.deepEqual(fs.readFileSync(snapshot), original);
});

async function exerciseBulk(provider: Database.Database, project: Awaited<ReturnType<typeof authenticatedProject>>) {
  const { id, bulk, owner, member } = project;
  const strict = roots.filter(root => participantsDb.resolveStrictSpawnOwnerUserId(root) === id);
  assert.deepEqual(strict, roots.slice(0, 18));
  const inferred = getConnection().prepare(`SELECT session_id FROM session_participants
    WHERE user_id = ? AND attribution = 'provenance' ORDER BY session_id`).pluck().all(id);
  assert.deepEqual(inferred, roots.slice(18).sort());
  const beforeDenials = provider.serialize();
  assert.equal((await bulk()).status, 401);
  const mismatch = await bulk(owner, 'delete 68 conversations');
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.json.error.code, 'DELETE_CONFIRM_MISMATCH');
  const denied = await bulk(member);
  assert.equal(denied.status, 200);
  assert.deepEqual(denied.json.data.results.map((row: { id: string; error: { code: string } }) => [row.id, row.error.code]),
    roots.map(root => [root, 'session_delete_forbidden']));
  assert.equal(getConnection().prepare('SELECT count(*) FROM session_tombstones').pluck().get(), 0);
  assert.ok(roots.every(root => sessionsDb.getSessionById(root)));
  assert.deepEqual(provider.serialize(), beforeDenials);
  const deleted = await bulk(owner);
  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.json.data.results, roots.map(root => ({
    id: root, success: true, result: { sessionId: root, action: 'deleted', deletedFromDisk: true },
  })));
}

/** The opt-in real binary creates a fresh gen-2 store under the same isolated case as the fake CLI. */
function openStore(dir: string) {
  process.env.XDG_DATA_HOME = dir;
  const store = path.join(dir, 'opencode', 'opencode.db');
  assert.equal(fs.existsSync(store), false);
  if (realBinary) {
    process.env.OPENCODE_PATH = realBinary;
    const env = { HOME: dir, PATH: '/usr/bin:/bin', XDG_DATA_HOME: dir,
      XDG_CONFIG_HOME: path.join(dir, '.config'), ...OPENCODE_GEN2_SESSION_DELETE.env(dir) };
    const options = { env, cwd: dir, timeout: 30_000, encoding: 'utf8' as const };
    const version = execFileSync(realBinary, ['--version'], options).trim();
    console.log('B-2216 isolated binary', version);
    execFileSync(realBinary, ['session', 'list', '--standalone', '--format', 'json'], options);
    const db = new Database(store, { fileMustExist: true });
    assert.equal(db.prepare('SELECT count(*) FROM session_v2').pluck().get(), 0);
    return db;
  }
  process.env.OPENCODE_PATH = path.join(dir, 'fake-opencode.cjs');
  const driver = createRequire(import.meta.url).resolve('better-sqlite3');
  fs.writeFileSync(process.env.OPENCODE_PATH, openCodeDeletePrelude + `
    const db = new (require(${JSON.stringify(driver)}))(${JSON.stringify(store)}, { fileMustExist: true });
    try { db.prepare('DELETE FROM session_v2 WHERE id = ?').run(args[3]); } finally { db.close(); }
  `, { mode: 0o700 });

  const db = new Database(writeMigratedStore(store));
  db.exec('DELETE FROM session_v2');
  return db;
}

function seedStore(dir: string, owner: number): Database.Database {
  const provider = openStore(dir);
  provider.prepare(`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes)
    VALUES ('prj_b2216', ?, 1, 1, '[]')`).run(dir);
  const session = provider.prepare(`INSERT INTO session_v2
    (id, parent_id, project_id, slug, directory, title, version, time_created, time_updated)
    VALUES (?, ?, 'prj_b2216', 'fixture', ?, ?, '2.6.4', 1, 1)`);
  const message = provider.prepare(`INSERT INTO session_message
    (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, 1, 1, ?)`);
  const part = provider.prepare(`INSERT INTO session_part
    (message_id, session_id, ordinal, type, time_created, time_updated, data) VALUES (?, ?, ?, 'text', 1, 1, ?)`);
  provider.transaction(() => {
    for (const id of [...targets, ...excluded, keep]) {
      session.run(id, children.find(row => row.id === id)?.parent_id ?? null, dir, id);
      message.run('q' + id, id, 'user', 0, JSON.stringify({ text: 'question ' + id }));
      message.run('a' + id, id, 'assistant', 1, '{}');
      for (const n of [0, 1]) part.run('a' + id, id, n, JSON.stringify({ type: 'text', text: id + '-' + n }));
    }
  })();
  for (const [index, id] of [...roots, keep].entries()) {
    sessionsDb.createSession(id, 'opencode', dir, id);
    participantsDb.recordSpawn(id, owner, {
      provider: 'opencode', projectPath: dir, attribution: index < 18 || id === keep ? 'spawn' : 'provenance',
    });
  }
  return provider;
}

function assertSurvivors(provider: Database.Database, current: Database.Database, owner: number): void {
  const survivors = [...excluded, keep].sort();
  assert.equal(provider.prepare("SELECT data FROM session_message WHERE session_id = ? AND type = 'user'")
    .pluck().get(keep), '{"text":"newer edit"}');
  assert.deepEqual(provider.prepare('SELECT id FROM session_v2 ORDER BY id').pluck().all(), survivors);
  for (const table of ['session_message', 'session_part']) {
    const ids = provider.prepare(`SELECT session_id FROM ${table} ORDER BY session_id`).pluck().all();
    assert.deepEqual(ids, survivors.flatMap(id => [id, id]));
  }
  assert.deepEqual(current.prepare('SELECT session_id, custom_name FROM sessions').all(),
    [{ session_id: keep, custom_name: 'newer title' }]);
  assert.deepEqual(current.prepare('SELECT session_id FROM session_tombstones ORDER BY session_id').pluck().all(), [...roots].sort());
  assert.deepEqual(current.prepare(`SELECT json_extract(metadata,'$.sessionId') AS id FROM audit_log
    WHERE action='session_permanently_deleted' AND user_id = ? ORDER BY id`).pluck().all(owner), [...roots].sort());
  assert.ok(current.prepare("SELECT 1 FROM audit_log WHERE action='newer_edit'").get());
}

/** Test-only extraction from A. Only this rehearsal's approved IDs and parent links can enter C. */
function recover(snapshot: string, archive: string, selected: string[], links: typeof children): void {
  assert.deepEqual([...selected].sort(), [...roots].sort(), 'unauthorized roots');
  const source = new Database(snapshot, { readonly: true, fileMustExist: true });
  try {
    const tree = source.prepare(`WITH RECURSIVE picked(id, parent_id) AS (
      SELECT id, parent_id FROM session_v2 WHERE parent_id IS NULL AND id IN (SELECT value FROM json_each(?))
      UNION SELECT s.id, s.parent_id FROM session_v2 s JOIN picked p ON s.parent_id = p.id
    ) SELECT * FROM picked ORDER BY id`).all(JSON.stringify(selected)) as { id: string; parent_id: string | null }[];
    assert.deepEqual(tree.filter(row => !row.parent_id).map(row => row.id), [...roots].sort(), 'missing roots');
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
    assert.deepEqual(tree.filter(row => row.parent_id), [...links].sort(byId), 'unexpected descendants');
    const ids = JSON.stringify(tree.map(row => row.id));
    const messages = source.prepare(`SELECT session_id, id, type, seq, data FROM session_message
      WHERE session_id IN (SELECT value FROM json_each(?)) ORDER BY session_id, seq`).all(ids);
    const parts = source.prepare(`SELECT session_id, message_id, ordinal, data FROM session_part
      WHERE session_id IN (SELECT value FROM json_each(?)) ORDER BY session_id, message_id, ordinal`).all(ids);
    fs.writeFileSync(archive, JSON.stringify({ tree, messages, parts }), { mode: 0o600, flag: 'wx' });
  } finally {
    source.close();
  }
}

function expectedArchive() {
  const ids = [...targets].sort();
  return {
    tree: ids.map(id => ({ id, parent_id: children.find(row => row.id === id)?.parent_id ?? null })),
    messages: ids.flatMap(session_id => [
      { session_id, id: 'q' + session_id, type: 'user', seq: 0, data: JSON.stringify({ text: 'question ' + session_id }) },
      { session_id, id: 'a' + session_id, type: 'assistant', seq: 1, data: '{}' },
    ]),
    parts: ids.flatMap(session_id => [0, 1].map(ordinal => ({
      session_id, message_id: 'a' + session_id, ordinal, data: JSON.stringify({ type: 'text', text: session_id + '-' + ordinal }),
    }))),
  };
}

async function authenticatedProject(t: TestContext, dir: string) {
  process.env.MULTI_ACCOUNT_SWITCHING = 'false';
  process.env.PROJECT_MEMBERSHIP_ENFORCE = '1';
  // eslint-disable-next-line boundaries/no-unknown -- exercise the production HTTP identity fence.
  const { authenticateToken, validateApiKey } = await import('@/middleware/auth.js');
  // eslint-disable-next-line boundaries/no-unknown -- sign in through the real password route.
  const { default: auth } = await import('@/routes/auth.js');
  const { default: providers } = await import('../../provider.routes.js');
  const app = express();
  app.use('/api', validateApiKey);
  app.use('/api/auth', auth);
  app.use('/api/providers', authenticateToken, providers);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof AppError) res.status(err.statusCode).json({ error: { code: err.code } });
    else res.status(500).json({ error: { code: 'unexpected' } });
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const password = randomUUID();
  const hash = await hashPassword(password);
  const login = async (username: string) => {
    const { id } = userDb.createUser(username, hash, 'user');
    const response = await callJson(base, 'POST', '/api/auth/login', { username, password });
    assert.equal(response.status, 200);
    assert.equal(response.json.user.id, id);
    assert.equal(response.json.user.role, 'user');
    assert.equal(typeof response.json.token, 'string');
    return { id, token: response.json.token as string };
  };
  const owner = await login('b2216_owner');
  const member = await login('b2216_member');
  const project = projectsDb.createProjectPath(dir, 'Synthetic project', owner.id).project;
  assert.ok(project);
  projectMembersDb.add(project.project_id, member.id, 'member', owner.id);
  const bulk = (token?: string, confirm = 'delete 69 conversations') =>
    callJson(base, 'POST', '/api/providers/sessions/bulk', { ids: roots, action: 'delete_permanently', confirm },
      token ? { Authorization: `Bearer ${token}` } : {});
  return { id: owner.id, bulk, owner: owner.token, member: member.token };
}
