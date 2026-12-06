/** ADR-242 D1: the single-statement DDL the admitted catch-up shares with the ordinary migrations. */
import assert from 'node:assert/strict';
import test from 'node:test';

import Database from 'better-sqlite3';

import { CONNECTOR_PROVISIONING_STATEMENTS } from './connector-provisioning.migration.js';
// eslint-disable-next-line boundaries/dependencies -- the canonical provisioning blob is the reference.
import { CONNECTOR_PROVISIONING_SCHEMA_SQL } from '../connectors/connector-provisioning.service.js';
import { addColumnSql, splitSqlScript } from './schema-statements.js';
import {
  USAGE_STATISTICS_V3_OWNED_OBJECTS,
  USAGE_STATISTICS_V3_STATEMENTS,
  USAGE_STATISTICS_V3_TABLES_SCHEMA_SQL,
} from './usage-statistics-v3.migration.js';

const schemaOf = (db: Database.Database) => db.prepare(`SELECT type, name, sql FROM sqlite_schema
  ORDER BY type, name`).all();
const withoutLiterals = (sql: string) => sql.replace(/'(?:''|[^'])*'/g, "''");

/** Executing the statements one by one builds exactly what the reviewed blob builds. */
function assertSameSchema(blob: string, statements: readonly string[]): void {
  const whole = new Database(':memory:');
  const split = new Database(':memory:');
  try {
    whole.exec(blob);
    for (const statement of statements) split.exec(statement);
    assert.deepEqual(schemaOf(split), schemaOf(whole));
  } finally {
    whole.close();
    split.close();
  }
}

test('splitSqlScript keeps trigger bodies whole and strips each trailing semicolon', () => {
  const script = `
-- a leading comment; with a semicolon
CREATE TABLE t (a INTEGER);

CREATE TRIGGER g BEFORE INSERT ON t
  BEGIN SELECT RAISE(ABORT, 'x;y'); END;
CREATE INDEX i
  ON t(a);
`;
  assert.deepEqual(splitSqlScript(script), [
    'CREATE TABLE t (a INTEGER)',
    "CREATE TRIGGER g BEFORE INSERT ON t\n  BEGIN SELECT RAISE(ABORT, 'x;y'); END",
    'CREATE INDEX i\n  ON t(a)',
  ]);
  assert.throws(() => splitSqlScript('CREATE TABLE t (a INTEGER)'), /sql_script_unterminated_statement/);
});

test('usage v3: one statement per owned object, same schema as the reviewed blob', () => {
  assert.equal(USAGE_STATISTICS_V3_STATEMENTS.length, USAGE_STATISTICS_V3_OWNED_OBJECTS.length);
  for (const statement of USAGE_STATISTICS_V3_STATEMENTS) {
    const isTrigger = /^\s*CREATE TRIGGER\b/.test(statement);
    assert.equal(withoutLiterals(statement).includes(';'), isTrigger, statement.slice(0, 60));
    assert.equal(/;\s*$/.test(statement), false);
  }
  assertSameSchema(USAGE_STATISTICS_V3_TABLES_SCHEMA_SQL, USAGE_STATISTICS_V3_STATEMENTS);
});

test('connector provisioning: five single statements, same schema as the reviewed blob', () => {
  assert.equal(CONNECTOR_PROVISIONING_STATEMENTS.length, 5);
  for (const statement of CONNECTOR_PROVISIONING_STATEMENTS) assert.equal(withoutLiterals(statement).includes(';'), false);
  assertSameSchema(CONNECTOR_PROVISIONING_SCHEMA_SQL, CONNECTOR_PROVISIONING_STATEMENTS);
});

test('addColumnSql builds the exact ordinary-path ALTER text', () => {
  assert.equal(addColumnSql({ table: 'projects', column: 'link_url', definition: 'TEXT' }),
    'ALTER TABLE projects ADD COLUMN link_url TEXT');
});
