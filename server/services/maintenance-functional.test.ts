import '@/shared/__tests__/sandbox-home.js';
import { homedir } from 'node:os';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { appConfigDb, closeConnection, initializeDatabase } from '@/modules/database/index.js';
import { maintenanceInbox } from '@/services/maintenance-inbox.js';
import { createTurnMonitor } from '@/modules/websocket/services/maintenance-runtime.js';

import { runFunctionalChecks } from './maintenance-selfcheck.js';

test('maintenance distinguishes real resume failures from fresh starts and local self checks', async t => {
  closeConnection();
  process.env.DATABASE_PATH = homedir() + '/maintenance.db';
  await initializeDatabase();
  t.after(closeConnection);
  const frame = { provider: 'codex', sessionId: 'secret-session' };
  const resume = () => createTurnMonitor('codex', frame.sessionId);
  const failed = { ...frame, kind: 'error', code: 'codex_runtime_incompatible' };
  resume().observe(failed);
  const unresolved = () => maintenanceInbox(1).items.filter(e => e.status === 'open');
  assert.equal(unresolved().length, 1);
  assert.match(unresolved()[0].title, /استئناف/);
  const complete = { ...frame, kind: 'complete', success: true };
  const fresh = createTurnMonitor('codex', null);
  fresh.observe({ ...frame, kind: 'session_created' });
  fresh.observe(complete);
  resume().observe({ ...complete, sessionId: 'different' });
  resume().observe({ ...complete, sessionId: '' });
  for (const agent of ['claude', 'codex', 'antigravity', 'dsh', 'opencode']) {
    const result = await runFunctionalChecks(agent);
    assert.ok(result.every(item => item.ok), agent + JSON.stringify(result));
  }
  assert.equal(unresolved().length, 1);
  assert.ok(!JSON.stringify(maintenanceInbox(1)).includes(frame.sessionId));
  resume().observe(complete);
  assert.equal(unresolved().length, 0);
  await runFunctionalChecks('codex', true);
  assert.equal(appConfigDb.getStrict('maintenance:live:resume:codex'), 'pending');
  const actual = resume();
  actual.observe({ ...frame, kind: 'text', role: 'assistant' });
  actual.observe({ ...frame, kind: 'complete', actualSessionId: frame.sessionId });
  assert.equal(appConfigDb.getStrict('maintenance:live:resume:codex'), 'verified');
  assert.equal(appConfigDb.getStrict('maintenance:live:tools:codex'), 'pending');
});

test('tool recovery requires a matched pair, permission recovery requires explicit admission', () => {
  const evidence: string[] = [];
  const observe = () => createTurnMonitor('claude', 's', (feature, ok) => evidence.push(feature + ':' + ok));
  const turn = observe();
  const frame = {provider:'claude',sessionId:'s'};
  const complete = { ...frame, kind: 'complete', success: true };
  turn.observe({...frame, kind:'tool_use',toolId:'a'});
  turn.observe({...frame, kind:'tool_result',toolId:'b'});
  turn.observe(complete);
  assert.deepEqual(evidence,['resume:true']);
  const actual = observe();
  actual.permission(true);
  actual.observe({...frame, kind:'tool_use',toolId:'a'});
  actual.observe({...frame, kind:'tool_result',toolId:'a',isError:false});
  actual.observe(complete);
  assert.ok(evidence.includes('tools:true'));
  assert.ok(evidence.includes('permissions:true'));
  const count = evidence.length;
  observe().observe({...frame, kind:'complete',code:'permission_denied',notStarted:true});
  assert.equal(evidence.length,count);
});

test('resources alert only after sustained pressure and recover below separate thresholds', async () => {
  const { pressureTransition } = await import('@/services/maintenance-resources.js');
  const first = pressureTransition({ count: 0, open: false }, 96);
  assert.equal(first.open, false);
  const second = pressureTransition(first, 99);
  assert.equal(second.open, false);
  const third = pressureTransition(second, 95);
  assert.equal(third.open, true);
  assert.equal(pressureTransition(third, 90).open, true);
  assert.equal(pressureTransition(second, null).count, 0);
  assert.equal(pressureTransition(pressureTransition(third, 80), 80).open, false);
});

test('only correlated startup failures are evidence before session creation', () => {
  const evidence: string[] = [];
  const turn = () => createTurnMonitor('codex', null, (feature, ok) => evidence.push(feature + ':' + ok));
  const failure = { kind: 'error', provider: 'codex', code: 'cli_not_installed', clientMsgId: 'request', sessionId: '' };
  turn().observe(failure);
  turn().observe(failure, 'other');
  turn().observe({ ...failure, clientMsgId: undefined }, 'request');
  turn().observe({ ...failure, code: 'permission_denied' }, 'request');
  turn().observe({ ...failure, kind: 'complete', success: true, code: undefined }, 'request');
  turn().observe({ ...failure, provider: 'claude' }, 'request');
  assert.deepEqual(evidence, []);
  const first = turn();
  first.observe(failure, 'request');
  first.observe(failure, 'request');
  turn().observe({ ...failure, code: 'codex_runtime_incompatible' }, 'request');
  assert.deepEqual(evidence, ['start:false', 'start:false']);
});
