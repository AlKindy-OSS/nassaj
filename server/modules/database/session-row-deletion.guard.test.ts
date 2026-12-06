/**
 * ADR-241 D1 CI guard (acceptance test 15): "No new delete path can skip the purge."
 *
 * Scans server/ and scripts/ for a literal `DELETE FROM sessions` (any case and
 * spacing, optional quoting). Allowed only in the single delete point, in the T-1634
 * deletion repository (which must route through the same purge), or on a line that
 * carries `ADR-241-EXEMPT` (itself or the line above). Template- or concatenation-built
 * DELETE statements (`DELETE FROM ${…}`, `'DELETE FROM ' + …`) also fail unless marked
 * `ADR-241-DYNAMIC-OK`, because their table cannot be read from the source.
 *
 * Limitation (stated, not hidden): SQL assembled with no `DELETE FROM` literal at all
 * (e.g. joined from array parts) is invisible to a source scan. Test files, __tests__
 * and fixtures are excluded: they set up databases, they are not delete paths.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../..', import.meta.url));
// Matched over the whole file (\s spans newlines), so `DELETE\n FROM sessions` and a schema
// prefix (`main.sessions`) are caught too.
const LITERAL = /\bDELETE\s+FROM\s+(?:["`[]?\w+["`\]]?\s*\.\s*)?["`[]?sessions["`\]]?(?![\w$])/gi;
const DYNAMIC = /\bDELETE\s+FROM\s+(?:["`[]?\w+["`\]]?\s*\.\s*)?["`[]?\$\{|["'`]\s*DELETE\s+FROM\s*["'`]\s*\+/gi;
const ALLOWED_FILES = new Set([
  'server/modules/database/session-row-deletion.ts',
  'server/modules/database/deletion-operation.repository.ts',
]);

/** Source files under `dir` that are product code (not tests or fixtures). */
function productFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return ['node_modules', '__tests__', '__fixtures__', 'fixtures', 'dist', 'dist-server'].includes(entry.name) ? [] : productFiles(full);
    }
    return /\.(ts|js|mjs|cjs)$/.test(entry.name) && !entry.name.includes('.test.') ? [full] : [];
  });
}

/** Violations as `relative/path:line`. */
function scanForUnguardedSessionDeletes(files: string[], base: string): string[] {
  const violations: string[] = [];
  for (const file of files) {
    const relative = path.relative(base, file).split(path.sep).join('/');
    const source = readFileSync(file, 'utf8');
    const lines = source.split('\n');
    const lineOf = (index: number) => source.slice(0, index).split('\n').length;
    const marked = (line: number, marker: string) => lines[line - 1].includes(marker) || (line > 1 && lines[line - 2].includes(marker));
    for (const match of source.matchAll(LITERAL)) {
      const line = lineOf(match.index ?? 0);
      if (!ALLOWED_FILES.has(relative) && !marked(line, 'ADR-241-EXEMPT')) violations.push(`${relative}:${line}`);
    }
    for (const match of source.matchAll(DYNAMIC)) {
      const line = lineOf(match.index ?? 0);
      if (!marked(line, 'ADR-241-DYNAMIC-OK')) violations.push(`${relative}:${line} (dynamic)`);
    }
  }
  return violations;
}

test('every DELETE FROM sessions in server/ and scripts/ goes through the single delete point', () => {
  const files = [...productFiles(path.join(root, 'server')), ...productFiles(path.join(root, 'scripts'))];
  assert.deepEqual(scanForUnguardedSessionDeletes(files, root), []);
  const repository = readFileSync(path.join(root, 'server/modules/database/deletion-operation.repository.ts'), 'utf8');
  assert.match(repository, /purgeSessionContent/, 'the T-1634 repository routes through the same purge');
});

test('AT15: a fixture file with a raw DELETE FROM sessions fails the guard', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'b1880-guard-'));
  try {
    const files = [
      ['raw.ts', "db.prepare('DELETE FROM sessions WHERE session_id = ?').run(id);"],
      ['spaced.js', 'db.exec(`delete   from  "sessions" where 1`);'],
      ['dynamic.ts', 'db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(id);'],
      ['concat.mjs', "db.prepare('DELETE FROM ' + table).run();"],
      ['exempt.ts', "// ADR-241-EXEMPT: rename, not deletion\ndb.prepare('DELETE FROM sessions WHERE session_id = ?').run(stub);"],
      ['other.ts', "db.prepare('DELETE FROM sessions_archive WHERE 1').run();"],
      ['split.ts', "const x = 1;\ndb.prepare(`DELETE\n   FROM sessions WHERE 1`).run();"],
      ['schema.ts', "db.exec('DELETE FROM main.sessions');"],
      ['split-dynamic.ts', "db.prepare(`DELETE\n FROM ${table}`).run();"],
    ].map(([name, body]) => {
      const file = path.join(dir, name);
      writeFileSync(file, body, 'utf8');
      return file;
    });
    assert.deepEqual(scanForUnguardedSessionDeletes(files, dir), ['raw.ts:1', 'spaced.js:1', 'dynamic.ts:1 (dynamic)',
      'concat.mjs:1 (dynamic)', 'split.ts:2', 'schema.ts:1', 'split-dynamic.ts:1 (dynamic)']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
