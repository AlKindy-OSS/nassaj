/**
 * ADR-242 C-1 static guard: every server file whose SQL touches an admitted
 * catch-up group's objects must refuse through the group registry (or carry a
 * reviewed exemption). The object lists come from the same constants the
 * catch-up executes, so a new column or table cannot slip past unguarded.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ADMITTED_GROUP_OBJECTS } from './admitted-schema-catchup.js';
import { SCHEMA_GROUPS, type SchemaGroup } from './schema-catchup-registry.js';

const SERVER_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Files that define the DDL itself or only inventory column names; never runtime SQL. */
const DDL_OWNERS: Readonly<Record<string, string>> = Object.freeze({
  'modules/database/migrations.ts': 'ordinary migrations own the DDL constants',
  'modules/database/schema.ts': 'schema constants',
  'modules/database/admitted-schema-catchup.ts': 'the catch-up itself',
  'modules/database/schema-catchup-registry.ts': 'the group names; one group is named after its first table',
  'modules/database/deletion-dependency-manifest.ts': 'ADR-241 column inventory, no SQL on these columns',
});

/** Reviewed per-group exemptions: the file is safe without the registry, with the reason. */
const EXEMPT: Readonly<Partial<Record<SchemaGroup, Readonly<Record<string, string>>>>> = Object.freeze({
  ingress_delivery: {
    'modules/database/session-content-purge.ts': 'probes columnExists(ingress, turn_id) before its DELETE',
    'modules/turn-supervisor/repository.ts': 'turn_id is its own tables\' column; reads only fingerprint/session from ingress',
  },
  user_identities: {
    'modules/database/repositories/api-key-sso-window.ts': 'probes the schema itself (attestationSchemaMode, fails closed)',
  },
});

const listSourceFiles = (directory: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!['node_modules', '__tests__', 'fixtures'].includes(entry.name)) listSourceFiles(file, out);
    } else if (/\.(ts|js|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      out.push(file);
    }
  }
  return out;
};

const STRING_LITERAL = /`(?:\\[\s\S]|[^`\\])*`|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g;
const word = (name: string) => new RegExp(`\\b${name}\\b`);
/** A one-word object name (`credentials`) is also ordinary prose, so it counts only as an SQL operand. */
const objectReference = (name: string) => (name.includes('_')
  ? word(name)
  : new RegExp(`\\b(?:FROM|JOIN|INTO|UPDATE|TABLE|ON)\\s+${name}\\b`));

/** True when the file's string literals name one of the group's objects. */
const touchesGroup = (literals: string, group: SchemaGroup): boolean => {
  const objects = ADMITTED_GROUP_OBJECTS[group];
  if (objects.names.some(name => objectReference(name).test(literals))) return true;
  return objects.columns.some(spec => word(spec.table).test(literals) && word(spec.column).test(literals));
};

const guardsGroup = (source: string, group: SchemaGroup): boolean =>
  [`guardSchemaGroup('${group}'`, `assertSchemaGroup('${group}')`, `isSchemaGroupAvailable('${group}')`]
    .some(text => source.includes(text));

test('ADR-242 C-1: every file touching a catch-up group refuses through the registry', () => {
  const violations: string[] = [];
  const touched = new Map<SchemaGroup, number>();
  for (const file of listSourceFiles(SERVER_ROOT)) {
    const relative = path.relative(SERVER_ROOT, file);
    if (relative in DDL_OWNERS || /\.migration\.ts$/.test(relative)) continue;
    const source = readFileSync(file, 'utf8');
    const literals = (source.match(STRING_LITERAL) ?? []).join('\n');
    for (const group of SCHEMA_GROUPS) {
      if (!ADMITTED_GROUP_OBJECTS[group] || !touchesGroup(literals, group)) continue;
      touched.set(group, (touched.get(group) ?? 0) + 1);
      if (EXEMPT[group]?.[relative] || guardsGroup(source, group)) continue;
      violations.push(`${group}: ${relative}`);
    }
  }
  assert.deepEqual(violations, [], `unguarded files:\n${violations.join('\n')}`);
  for (const group of Object.keys(ADMITTED_GROUP_OBJECTS) as SchemaGroup[]) {
    if (ADMITTED_GROUP_OBJECTS[group].guarded) assert.ok(touched.get(group), `the scan found no reader of ${group}`);
  }
});

test('ADR-242 C-1: every exemption still names a real reader (stale entries fail)', () => {
  for (const [group, files] of Object.entries(EXEMPT) as Array<[SchemaGroup, Record<string, string>]>) {
    for (const relative of Object.keys(files)) {
      const literals = (readFileSync(path.join(SERVER_ROOT, relative), 'utf8').match(STRING_LITERAL) ?? []).join('\n');
      assert.equal(touchesGroup(literals, group), true, `${group}: ${relative} no longer touches the group`);
    }
  }
});

test('ADR-242 D7: the admitted catch-up takes its DDL only from the ordinary migration constants', () => {
  const source = readFileSync(path.join(SERVER_ROOT, 'modules/database/admitted-schema-catchup.ts'), 'utf8');
  const literals = source.match(STRING_LITERAL) ?? [];
  const own = literals.filter(text => /\b(?:CREATE|ALTER|DROP)\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)\b/i.test(text));
  assert.deepEqual(own, []);
});
