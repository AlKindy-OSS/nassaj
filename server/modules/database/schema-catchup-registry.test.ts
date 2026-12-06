/** ADR-242 D2/C-1/C-2: degrade-per-group registry, repository guard and timer wrapper. */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import Database from 'better-sqlite3';

import { runCatchupGroup } from './admitted-schema-catchup.js';
import {
  assertSchemaGroup,
  guardSchemaGroup,
  isSchemaGroupAvailable,
  isSchemaGroupUnavailableError,
  reportSchemaGroupRefusal,
  resetSchemaCatchupRegistryForTests,
  runSchemaGuardedTick,
  schemaCatchupStatus,
  SchemaGroupUnavailableError,
} from './schema-catchup-registry.js';

test.beforeEach(() => resetSchemaCatchupRegistryForTests());

test('a failed group rolls back, is reported by code only and never throws', () => {
  const db = new Database(':memory:');
  const errors = mock.method(console, 'error', () => undefined);
  try {
    db.exec('CREATE TABLE t (a INTEGER)');
    const ok = runCatchupGroup(db, 'projects_link', (database) => {
      database.exec('ALTER TABLE t ADD COLUMN b TEXT');
      database.exec("INSERT INTO t VALUES ('secret-value-1', 'x', 'extra')");
    });
    assert.equal(ok, false);
    assert.deepEqual(db.prepare('SELECT name FROM pragma_table_info(?)').all('t'), [{ name: 'a' }], 'rolled back');
    assert.deepEqual(schemaCatchupStatus(), { ready: false, failed: ['projects_link'] });
    assert.equal(errors.mock.callCount(), 1);
    const line = String(errors.mock.calls[0].arguments[0]);
    assert.equal(line, 'ADMITTED_SCHEMA_CATCHUP_FAILED group=projects_link code=SQLITE_ERROR');
    assert.equal(runCatchupGroup(db, 'projects_link', () => undefined), true, 'a later success clears the group');
    assert.equal(isSchemaGroupAvailable('projects_link'), true);
  } finally {
    errors.mock.restore();
    db.close();
  }
});

test('guarded methods refuse with the typed 503 error before running; others still run', () => {
  let calls = 0;
  const repository = guardSchemaGroup('local_models', {
    touch() { calls += 1; return 'touched'; },
    other() { return 'other'; },
  }, ['touch']);
  assert.equal(repository.touch(), 'touched');
  runCatchupGroup(new Database(':memory:'), 'local_models', () => { throw Object.assign(new Error('x'), { code: 'SQLITE_FULL' }); });
  assert.throws(() => repository.touch(), (error: unknown) => error instanceof SchemaGroupUnavailableError
    && error.statusCode === 503 && error.code === 'SCHEMA_GROUP_UNAVAILABLE' && error.group === 'local_models');
  assert.equal(calls, 1, 'the refused call ran no repository code');
  assert.equal(repository.other(), 'other');
  assert.throws(() => assertSchemaGroup('local_models'), SchemaGroupUnavailableError);
});

test('timer ticks: a refusal is logged once per source and group; other errors keep their behaviour', async () => {
  const errors = mock.method(console, 'error', () => undefined);
  try {
    runCatchupGroup(new Database(':memory:'), 'update_jobs', () => { throw Object.assign(new Error('x'), { code: 'SQLITE_FULL' }); });
    errors.mock.resetCalls();
    const refuse = () => { throw new SchemaGroupUnavailableError('update_jobs'); };
    runSchemaGuardedTick('worker', refuse);
    runSchemaGuardedTick('worker', refuse);
    runSchemaGuardedTick('worker', async () => refuse());
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(errors.mock.calls.map(call => call.arguments[0]),
      ['SCHEMA_GROUP_UNAVAILABLE_SKIPPED source=worker group=update_jobs']);
    assert.throws(() => runSchemaGuardedTick('worker', () => { throw new Error('other'); }), /other/);
    assert.equal(reportSchemaGroupRefusal('uncaught', new Error('other')), false);
  } finally {
    errors.mock.restore();
  }
});

test('M-1: only the typed refusal of a group failed in this process counts', () => {
  const forged = Object.assign(new Error('remote 503'), { code: 'SCHEMA_GROUP_UNAVAILABLE', group: 'local_models' });
  assert.equal(isSchemaGroupUnavailableError(forged), false, 'code alone, healthy node');
  const typed = new SchemaGroupUnavailableError('local_models');
  assert.equal(isSchemaGroupUnavailableError(typed), false, 'typed but the group is not failed here');
  runCatchupGroup(new Database(':memory:'), 'local_models', () => { throw Object.assign(new Error('x'), { code: 'SQLITE_FULL' }); });
  assert.equal(isSchemaGroupUnavailableError(forged), false, 'code alone, even while the group is failed');
  assert.equal(isSchemaGroupUnavailableError(typed), true);
  assert.equal(reportSchemaGroupRefusal('uncaught', forged), false);
});
