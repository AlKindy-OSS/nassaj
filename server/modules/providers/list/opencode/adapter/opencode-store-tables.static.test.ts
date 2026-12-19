/**
 * ADR-268 §5: table names never cross generations. A migrated store keeps its legacy tables
 * frozen (reading them returns stale rows with no error), so:
 *  - no gen-2 module names a legacy table (`session`, `message`, `part`) in SQL;
 *  - no gen-1 module names a gen-2 table (`session_v2`, `session_message`, `session_part`);
 *  - no OpenCode reader outside the adapter seam names either: it reads `store.relations.*`,
 *    which the store generation resolver picks.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { OPENCODE_GEN1_STORE_RELATIONS } from './gen1/store-relations.js';
import { OPENCODE_GEN2_STORE_RELATIONS } from './gen2/store-relations.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../../../../..');
const ADAPTER = path.relative(ROOT, HERE);
const SOURCE = /\.(?:[cm]?js|tsx?)$/u;
const SKIPPED_DIRS = new Set(['node_modules', '__tests__', '__fixtures__', 'dist', 'dist-server']);
const SQL_TABLE = String.raw`\b(?:FROM|JOIN|INTO|UPDATE|TABLE|EXISTS)\s+["\x60]?`;
/** A legacy table in SQL position (not `session_v2`, `sessions`, `session_message` …). */
const LEGACY_SQL = new RegExp(`${SQL_TABLE}(?:session|message|part)\\b(?![\\w-])|table_info\\(\\s*(?:session|message|part)\\s*\\)`, 'u');
const GEN2_TABLE = /\b(?:session_v2|session_message|session_part)\b/u;
const GEN2_SQL = new RegExp(`${SQL_TABLE}(?:session_v2|session_message|session_part)\\b`, 'u');

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) sourceFiles(abs, out);
    } else if (SOURCE.test(entry.name) && !/\.test\.|\.test-harness\./u.test(entry.name)) {
      out.push(path.relative(ROOT, abs));
    }
  }
  return out;
}

type Source = { file: string; text: string };

/** The files that break the rule, with what they name. */
function tableMixViolations(files: readonly Source[]): string[] {
  const violations: string[] = [];
  for (const { file, text } of files) {
    const inGen1 = file.startsWith(`${ADAPTER}/gen1/`);
    const inGen2 = file.startsWith(`${ADAPTER}/gen2/`);
    const outside = !file.startsWith(`${ADAPTER}/`);
    if (inGen1 && GEN2_TABLE.test(text)) violations.push(`${file}: gen-1 module names a gen-2 table`);
    if (inGen2 && LEGACY_SQL.test(text)) violations.push(`${file}: gen-2 module names a legacy table`);
    if (outside && /opencode/iu.test(file + text) && (LEGACY_SQL.test(text) || GEN2_SQL.test(text))) {
      violations.push(`${file}: OpenCode store read outside the store relations`);
    }
  }
  return violations;
}

test('the detector catches planted mixes and spares the relations', () => {
  assert.deepEqual(tableMixViolations([
    { file: `${ADAPTER}/gen2/store.ts`, text: 'db.prepare("SELECT data FROM message WHERE id = ?")' },
    { file: `${ADAPTER}/gen1/store.ts`, text: "const t = 'session_v2';" },
    { file: 'server/modules/providers/list/opencode/opencode-home.ts', text: '`SELECT 1 FROM session WHERE id = ?`' },
    { file: 'server/modules/cost/opencode-usage.ts', text: 'SELECT * FROM session_part' },
    { file: `${ADAPTER}/gen2/store-relations.ts`, text: 'FROM session_message AS m, FROM session_part' },
    { file: 'server/modules/database/sessions.ts', text: 'SELECT * FROM sessions WHERE id = ?' },
  ]), [
    `${ADAPTER}/gen2/store.ts: gen-2 module names a legacy table`,
    `${ADAPTER}/gen1/store.ts: gen-1 module names a gen-2 table`,
    'server/modules/providers/list/opencode/opencode-home.ts: OpenCode store read outside the store relations',
    'server/modules/cost/opencode-usage.ts: OpenCode store read outside the store relations',
  ]);
});

test('the relations of each generation name only that generation\'s tables', () => {
  for (const relation of Object.values(OPENCODE_GEN2_STORE_RELATIONS)) assert.doesNotMatch(relation, LEGACY_SQL);
  for (const relation of Object.values(OPENCODE_GEN1_STORE_RELATIONS)) assert.doesNotMatch(relation, GEN2_TABLE);
});

test('no table name crosses generations anywhere in the server', () => {
  const files = ['server', 'shared'].flatMap((dir) => sourceFiles(path.join(ROOT, dir)))
    .map((file) => ({ file, text: fs.readFileSync(path.join(ROOT, file), 'utf8') }));
  assert.ok(files.some(({ file }) => file === `${ADAPTER}/gen2/store-relations.ts`), 'the gen-2 relations are scanned');
  assert.deepEqual(tableMixViolations(files), []);
});
