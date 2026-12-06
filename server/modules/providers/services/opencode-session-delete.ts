/**
 * ADR-241 D11 / qa condition R2-H1 — deleting an OpenCode conversation from the
 * user's `opencode.db`, BEFORE our DB transaction, with a hardened spawn:
 *  - read-only lookup first: absent from every readable opencode.db → nothing to do, no CLI
 *    needed; an unreadable or unlistable DB is `unknown` → 409, nothing changed;
 *  - a present session's id must match `^ses_[A-Za-z0-9]+$` (children too), else 409;
 *  - fixed binary (OPENCODE_PATH or ~/.opencode/bin/opencode via the harness
 *    resolver, realpath recorded), `execFile` (no shell), `--pure` (no plugins);
 *  - neutral cwd: a fresh empty directory under /var/tmp (the CLI scopes `session
 *    list` by cwd, so nothing may depend on it) that is also HOME, so caches land
 *    there and are removed;
 *  - minimal env: HOME, PATH, XDG_DATA_HOME (the data home that holds the session),
 *    XDG_CONFIG_HOME (empty), LANG — no credential variable passes the sanitizer
 *    (isProviderCredentialEnvName) and the iron-rule guard vets it;
 *  - children (`parent_id`, recursive) are counted read-only from opencode.db and
 *    deleted deepest first, then the parent;
 *  - success is decided ONLY by a read-only look at that opencode.db afterwards: the
 *    parent and every child must be gone. The CLI's exit code or "not found" message
 *    is never trusted on its own. Otherwise 409 OPENCODE_DELETE_RETRY, our DB unchanged.
 *
 * The `--` separator from the ADR text is NOT used: measured on CLI 1.19.5, yargs then
 * rejects the positional and prints help (exit 1). The id regex already excludes a
 * leading `-`, which is what the separator protected against.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import Database from 'better-sqlite3';

import { assertAnthropicBaseUrlAllowed } from '@/services/isolation/anthropic-base-url-guard.js';
import { isProviderCredentialEnvName } from '@/services/isolation/provider-credential-env.js';
import { tryResolveHarnessBinary } from '@/shared/harness-binaries.js';
import { AppError } from '@/shared/utils.js';

import { locateOpenCodeSessionForDelete } from '../list/opencode/opencode-home.js';

const run = promisify(execFile);
const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9]+$/;
const DELETE_TIMEOUT_MS = 30_000;
const NEUTRAL_ROOT = '/var/tmp';
const EXPLICIT_STATE_ROOTS: ReadonlySet<string> = new Set(['XDG_DATA_HOME', 'XDG_CONFIG_HOME']);

export type OpenCodeDeleteOutcome = { state: 'deleted' | 'absent'; children: number; binary: string | null };

const retry = (why: string) => new AppError(`The OpenCode conversation could not be deleted (${why}). Nothing was changed; please try again.`, {
  code: 'OPENCODE_DELETE_RETRY', statusCode: 409,
});

/** Child session ids (recursive), deepest first, read-only. */
function listChildren(dbPath: string, sessionId: string): string[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare(`WITH RECURSIVE tree(id, depth) AS (
        SELECT id, 1 FROM session WHERE parent_id = ?
        UNION SELECT s.id, t.depth + 1 FROM session s JOIN tree t ON s.parent_id = t.id)
      SELECT id FROM tree ORDER BY depth DESC, id`).all(sessionId) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  } finally {
    db.close();
  }
}

/** The ids of `ids` still present in `dbPath` (read-only); unreadable counts as present. */
function stillPresent(dbPath: string, ids: readonly string[]): string[] {
  try {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const rows = db.prepare('SELECT id FROM session WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as Array<{ id: string }>;
      return rows.map((row) => row.id);
    } finally {
      db.close();
    }
  } catch {
    return [...ids];
  }
}

/** The minimal, vetted child env. */
function deleteEnv(dbPath: string, scratch: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: scratch,
    PATH: '/usr/bin:/bin',
    XDG_DATA_HOME: path.dirname(path.dirname(dbPath)),
    XDG_CONFIG_HOME: path.join(scratch, '.config'),
    LANG: 'C.UTF-8',
  };
  // Built from nothing (no process.env spread), so no inherited secret can be present.
  // The sanitizer still drops any credential name except the two state roots set
  // explicitly above to the session's own data home and an empty config dir.
  for (const name of Object.keys(env)) {
    if (isProviderCredentialEnvName(name) && !EXPLICIT_STATE_ROOTS.has(name)) delete env[name];
  }
  assertAnthropicBaseUrlAllowed(env);
  return env;
}

async function runDeletes(binary: string, ids: readonly string[], env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  for (const id of ids) {
    try {
      await run(binary, ['session', 'delete', '--pure', id], { cwd, env, timeout: DELETE_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
    } catch (error) {
      // Exit codes are not trusted either way; the read-only verification decides.
      const failure = error as { code?: unknown; signal?: unknown; stderr?: unknown };
      console.warn('[ADR-241] opencode session delete exited non-zero', {
        code: failure.code ?? null, signal: failure.signal ?? null,
        stderr: typeof failure.stderr === 'string' ? failure.stderr.slice(0, 200) : null,
      });
    }
  }
}

/** The resolved CLI realpath; 409 when the CLI is missing (only asked when the session exists). */
function resolveBinary(): string {
  const binary = tryResolveHarnessBinary('opencode');
  if (!binary) throw retry('opencode CLI not found');
  try { return fs.realpathSync(binary); } catch { throw retry('opencode CLI not found'); }
}

/**
 * Deletes an OpenCode session and all its children from the opencode.db that holds
 * it, verified read-only afterwards. The lookup comes first and is read-only, so a
 * session absent from every opencode.db is `absent` without the CLI and whatever its
 * id shape (legacy ids cannot block a project). A present session needs a safe id
 * (`^ses_[A-Za-z0-9]+$`, children too) and the CLI, else 409 with the reason.
 */
export async function removeOpenCodeSession(sessionId: string): Promise<OpenCodeDeleteOutcome> {
  const lookup = locateOpenCodeSessionForDelete(sessionId);
  if (lookup.state === 'absent') return { state: 'absent', children: 0, binary: null };
  // qa round 2: an unreadable DB is never taken as "absent" (the tombstone would hide the content).
  if (lookup.state === 'unknown') throw retry(lookup.reason);
  const dbPath = lookup.dbPath;
  if (!OPENCODE_SESSION_ID.test(sessionId)) throw retry('unexpected session id');
  const children = listChildren(dbPath, sessionId);
  if (children.some((id) => !OPENCODE_SESSION_ID.test(id))) throw retry('unexpected child session id');
  const binary = resolveBinary();
  const scratch = fs.mkdtempSync(path.join(NEUTRAL_ROOT, 'nassaj-opencode-delete-'));
  try {
    await runDeletes(binary, [...children, sessionId], deleteEnv(dbPath, scratch), scratch);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  if (stillPresent(dbPath, [...children, sessionId]).length > 0) throw retry('still present after the delete');
  return { state: 'deleted', children: children.length, binary };
}
