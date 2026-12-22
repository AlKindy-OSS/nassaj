import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import os from 'node:os';
import { once } from 'node:events';
import { test } from 'node:test';

import express from 'express';

import { auditLogDb, closeConnection, getConnection, initializeDatabase } from '@/modules/database/index.js';
import { createTurnMonitor } from '@/modules/websocket/services/maintenance-runtime.js';

import router from './maintenance-notifications.js';

test('maintenance inbox survives reconnect, hides private details, and reads are personal', async t => {
  closeConnection();
  process.env.DATABASE_PATH = os.homedir() + '/maintenance.db';
  await initializeDatabase();
  getConnection().prepare("INSERT INTO users (username,password_hash) VALUES (?,?), (?,?)").run('first','disabled','second','disabled');
  t.after(() => closeConnection());
  auditLogDb.record('harness_version_drift', {metadata:{provider:'codex',private:'never expose'}});
  const app = express();
  let user = {id:1,role:'user'};
  app.use(express.json(), (req,_res,next) => { Object.assign(req,{user}); next(); });
  app.use('/api/maintenance/notifications',router);
  const server = app.listen(0,'127.0.0.1');
  t.after(() => server.close());
  await once(server,'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const url = 'http://127.0.0.1:' + addr.port + '/api/maintenance/notifications';
  assert.equal((await fetch(url)).status,403);
  user.role = 'admin';
  const get = async () => (await fetch(url)).json();
  const page = await get();
  assert.ok(page.unreadCount > 0);
  assert.ok(!JSON.stringify(page).includes('never expose'));
  const id = page.items.find((e:{kind:string}) => e.kind === 'harness_version_drift').id;
  const read = (ids: unknown) => fetch(url + '/read', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }),
  });
  assert.equal((await read([id])).ok,true);
  closeConnection();
  await initializeDatabase();
  assert.equal((await get()).unreadCount,page.unreadCount-1);
  assert.equal((await read(['bad'])).status,400);
  user = {id:2,role:'owner'};
  assert.equal((await get()).unreadCount,page.unreadCount);
  await verifyTransitions(get, page.unreadCount);
  user.role = 'user';
  assert.equal((await read([id])).status, 403);
});

type TestPage = { items: {status: string; kind: string; detail: string}[]; unreadCount: number };

async function verifyTransitions(get: () => Promise<TestPage>, initial: number) {
  const completion = (code?: string) => createTurnMonitor('codex', 'probe').observe({
    kind: 'complete', provider: 'codex', sessionId: 'probe', code, success: !code,
  });
  completion('shared_writing_unsupported');
  assert.equal((await get()).unreadCount,initial);
  completion('codex_runtime_incompatible');
  completion('codex_runtime_incompatible');
  assert.equal((await get()).items[0].status,'open');
  assert.equal((await get()).unreadCount, initial + 1);
  for (let i = 0; i < 125; i++) auditLogDb.record('harness_runtime_failed', { metadata: { provider: 'claude' } });
  auditLogDb.record('harness_runtime_resumed', { metadata: { provider: 'claude' } });
  for (let i = 0; i < 520; i++) auditLogDb.record('role_changed');
  const flood = await get();
  assert.ok(flood.items.some(item => item.status === 'open'));
  assert.equal(flood.items.length, 100);
  completion();
  assert.equal((await get()).items[0].status,'resolved');
  assert.equal((await get()).items[0].detail,'Codex');
  const history = await get();
  assert.ok(history.items.some(item => item.kind === 'harness_live_resume_failed' && item.detail === 'Codex'));
  assert.ok(!history.items.some(item => item.status === 'open'));
}
