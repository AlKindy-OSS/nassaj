/**
 * ADR-240 D4 guard (B-1883): every SQL statement that writes users.password_hash
 * is a reviewed writer. A credential-changing writer must contain the call that
 * deletes the user's API keys in its own transaction; a non-credential write
 * (same password, new hash format, or the test/admin overwrite) must not.
 *
 * Limit: this is a source scan. It proves the revoke call is PRESENT in each
 * revoking writer, not that it runs unconditionally. Since T-2146 a self-service
 * change may skip it (`revokeApiKeys: false`); that branch, and "admin reset and
 * forced change always revoke", are proven by behaviour tests in
 * users.password-key-revocation.test.ts and
 * auth.password-change-keep-keys.acceptance.test.ts.
 *
 * Scope: every non-test `.ts` and `.js` file under `server/` (including
 * `server/scripts/`). The repository-level `scripts/` tree is excluded on
 * purpose: it holds release and test tooling that runs against copies, never a
 * runtime credential path.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const SERVER_ROOT = path.resolve(import.meta.dirname, '../..');
const REPO_ROOT = path.resolve(SERVER_ROOT, '..');

/** Writers that change the credential and must revoke every API key. */
const REVOKING_WRITERS = new Set([
  'server/modules/database/repositories/users.ts#changePassword',
  'server/modules/database/repositories/users.ts#resetPassword',
  'server/modules/database/repositories/device-account-sessions.ts#rotatePassword',
]);

/** Writers that keep the same credential and must not revoke keys. */
const NON_CREDENTIAL_WRITERS = new Set([
  'server/modules/database/repositories/users.ts#upgradePasswordHashIfUnchanged',
  'server/modules/database/repositories/users.ts#setPasswordHash',
]);

const REVOCATION_CALL = 'revokeApiKeysForCredentialChangeOn(';

/**
 * `UPDATE users ... SET ... password_hash =` inside one SQL literal, any column
 * order, across lines. The span may not contain a quote character (so it never
 * crosses a literal boundary) nor a WHERE (so a password_hash predicate is not
 * a write).
 */
const PASSWORD_HASH_WRITE = /UPDATE\s+users\b(?:(?!\bWHERE\b)[^'"`])*?\bSET\b(?:(?!\bWHERE\b)[^'"`])*?\bpassword_hash\s*=/giu;

const DECLARATION = /^\s*(?:export\s+)?(?:async\s+)?(?:function\s*\*?\s*)?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/u;
const NOT_A_NAME = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'await', 'typeof', 'new']);
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/u;

/** Name of the nearest declaration at or above `line` (0-based). */
function enclosingName(lines: string[], line: number): string {
  for (let index = line; index >= 0; index -= 1) {
    const match = DECLARATION.exec(lines[index]);
    if (match && !NOT_A_NAME.has(match[1])) return match[1];
  }
  return '<module>';
}

/** `file#name` for every SQL text in `source` that writes users.password_hash. */
function findPasswordHashWriters(file: string, source: string): string[] {
  const lines = source.split('\n');
  return [...source.matchAll(PASSWORD_HASH_WRITE)]
    .map((match) => source.slice(0, match.index).split('\n').length - 1)
    .filter((line) => !COMMENT_LINE.test(lines[line]))
    .map((line) => `${file}#${enclosingName(lines, line)}`);
}

function serverSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === '__tests__' ? [] : serverSourceFiles(full);
    if (!/\.(ts|js)$/u.test(entry.name) || /\.d\.ts$/u.test(entry.name)) return [];
    return /\.test\.|\.fixture\./u.test(entry.name) ? [] : [full];
  });
}

function allWriters(): Map<string, string> {
  const writers = new Map<string, string>();
  for (const file of serverSourceFiles(SERVER_ROOT)) {
    const relative = path.relative(REPO_ROOT, file).split(path.sep).join('/');
    const source = readFileSync(file, 'utf8');
    for (const writer of findPasswordHashWriters(relative, source)) writers.set(writer, source);
  }
  return writers;
}

/** Source text of method `name` up to the next sibling declaration, doc comment or object end. */
function methodBody(source: string, name: string): string {
  const lines = source.split('\n');
  const start = lines.findIndex((line) => DECLARATION.exec(line)?.[1] === name);
  assert.notEqual(start, -1, `declaration of ${name} not found`);
  const indentOf = (line: string) => /^\s*/u.exec(line)?.[0].length ?? 0;
  const indent = indentOf(lines[start]);
  const end = lines.findIndex((line, index) => index > start && line.trim() !== '' && indentOf(line) <= indent
    && (DECLARATION.test(line) || line.trim().startsWith('/**') || line.trim() === '};'));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

test('every users.password_hash writer under server/ is a reviewed writer', () => {
  const found = [...allWriters().keys()].sort();
  const unlisted = found.filter((writer) => !REVOKING_WRITERS.has(writer) && !NON_CREDENTIAL_WRITERS.has(writer));
  assert.deepEqual(unlisted, [], 'classify each new password_hash writer as revoking or non-credential');
  const missing = [...REVOKING_WRITERS, ...NON_CREDENTIAL_WRITERS].filter((writer) => !found.includes(writer));
  assert.deepEqual(missing, [], 'a listed writer no longer exists; update the lists');
});

test('revoking writers contain the key-revocation call; non-credential writers never do', () => {
  const writers = allWriters();
  for (const writer of REVOKING_WRITERS) {
    const body = methodBody(writers.get(writer) as string, writer.split('#')[1]);
    assert.ok(body.includes(REVOCATION_CALL),
      `${writer} must contain ${REVOCATION_CALL} (presence only, not that it is unconditional)`);
  }
  for (const writer of NON_CREDENTIAL_WRITERS) {
    const body = methodBody(writers.get(writer) as string, writer.split('#')[1]);
    assert.ok(!body.includes(REVOCATION_CALL), `${writer} must not contain ${REVOCATION_CALL}`);
  }
});

test('self-check: a multi-line writer with password_hash as the second column is caught', () => {
  const fake = [
    'export const sneaky = {',
    '  sneakyWriter(id: number, hash: string): void {',
    '    db.prepare(`UPDATE users',
    '      SET must_change_password = 0,',
    '          password_hash = ?',
    '      WHERE id = ?`).run(hash, id);',
    '  },',
    "  plainWriter(): void { db.prepare('UPDATE  users SET role = ?, password_hash = ? WHERE id = ?'); },",
    "  reader(): void { db.prepare('SELECT password_hash FROM users WHERE id = ?'); },",
    "  // UPDATE users SET password_hash = ? in a comment is not a writer",
    "  stamp(): void { db.prepare('UPDATE users SET password_changed_at = ? WHERE password_hash = ?'); },",
    '};',
  ].join('\n');
  const hits = findPasswordHashWriters('server/fake.ts', fake);
  assert.deepEqual(hits, ['server/fake.ts#sneakyWriter', 'server/fake.ts#plainWriter']);
  assert.ok(hits.some((hit) => !REVOKING_WRITERS.has(hit) && !NON_CREDENTIAL_WRITERS.has(hit)),
    'an unlisted writer fails the inventory');
});
