/**
 * ADR-241 D11 / qa condition R2-H1 — deleting an OpenCode conversation from the
 * user's `opencode.db`, BEFORE our DB transaction, with a hardened spawn:
 *  - read-only lookup first: absent from every readable opencode.db → nothing to do, no CLI
 *    needed; an unreadable or unlistable DB is `unknown` → 409, nothing changed;
 *  - a present session's id must match `^ses_[A-Za-z0-9]+$` (children too), else 409;
 *  - fixed binary (OPENCODE_PATH or ~/.opencode/bin/opencode via the harness
 *    resolver, realpath recorded), `execFile` (no shell), no plugins: ADR-268 the installed
 *    generation picks argv and env (gen 1 `--pure`; gen 2 `--standalone`, empty `plugins`,
 *    project config off, TMPDIR in the scratch dir);
 *  - ADR-268 §5: every read goes through the store generation resolver; a store migrated by a
 *    newer OpenCode than the installed one is refused (409), never read from its frozen tables;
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

import { assertAnthropicBaseUrlAllowed } from '@/services/isolation/anthropic-base-url-guard.js';
import { isProviderCredentialEnvName } from '@/services/isolation/provider-credential-env.js';
import { tryResolveHarnessBinary } from '@/shared/harness-binaries.js';
import { AppError } from '@/shared/utils.js';

import type { OpenCodeAdapter } from '../list/opencode/adapter/opencode-adapter.js';
import { locateOpenCodeSessionForDelete } from '../list/opencode/opencode-home.js';
import { type OpenCodeStoreHandle, openOpenCodeStore } from '../list/opencode/opencode-store.js';

const run = promisify(execFile);
const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9]+$/;
const DELETE_TIMEOUT_MS = 30_000;
const NEUTRAL_ROOT = '/var/tmp';
const EXPLICIT_STATE_ROOTS: ReadonlySet<string> = new Set(['XDG_DATA_HOME', 'XDG_CONFIG_HOME']);

export type OpenCodeDeleteOutcome = { state: 'deleted' | 'absent'; children: number; binary: string | null };

const retry = (why: string) => new AppError(`The OpenCode conversation could not be deleted (${why}). Nothing was changed; please try again.`, {
  code: 'OPENCODE_DELETE_RETRY', statusCode: 409,
});

/** Runs `read` on the store of `dbPath` read with `installedMajor`'s reader; 409 when refused. */
function readStore<T>(dbPath: string, read: (store: OpenCodeStoreHandle) => T, installedMajor?: number): T {
  const opened = openOpenCodeStore(dbPath, installedMajor);
  if (!opened.ok) throw retry(opened.refusal);
  try {
    return read(opened.store);
  } finally {
    opened.store.db.close();
  }
}

/** Child session ids (recursive), deepest first, read-only. */
function listChildren(dbPath: string, sessionId: string): string[] {
  return readStore(dbPath, ({ db, relations }) => (db.prepare(`WITH RECURSIVE tree(id, depth) AS (
        SELECT id, 1 FROM ${relations.sessions} AS c WHERE parent_id = ?
        UNION SELECT s.id, t.depth + 1 FROM ${relations.sessions} AS s JOIN tree t ON s.parent_id = t.id)
      SELECT id FROM tree ORDER BY depth DESC, id`).all(sessionId) as Array<{ id: string }>).map((row) => row.id));
}

/**
 * The ids of `ids` still present in `dbPath` (read-only); unreadable or refused counts as
 * present. The reader is picked again: a gen-2 delete migrates a gen-1 store on its way.
 */
function stillPresent(dbPath: string, ids: readonly string[]): string[] {
  try {
    return readStore(dbPath, ({ db, relations }) => (db.prepare(
      `SELECT id FROM ${relations.sessions} AS s WHERE id IN (SELECT value FROM json_each(?))`,
    ).all(JSON.stringify(ids)) as Array<{ id: string }>).map((row) => row.id));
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

async function runDeletes(
  binary: string, adapter: OpenCodeAdapter, ids: readonly string[], env: NodeJS.ProcessEnv, cwd: string,
): Promise<void> {
  for (const id of ids) {
    try {
      await run(binary, adapter.sessionDelete.argv(id), { cwd, env, timeout: DELETE_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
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
 * The installed generation's adapter (B-2078 version gate); 409 when that generation is not
 * supported. Loaded lazily: the gate and its runner reach back into the provider registry.
 */
async function installedAdapter(binary: string): Promise<OpenCodeAdapter> {
  const [{ resolveOpenCodeAdapter }, { defaultRunVersion }] = await Promise.all([
    import('../list/opencode/opencode-version-gate.js'),
    import('../harness-update/run-command.js'),
  ]);
  const { adapter } = await resolveOpenCodeAdapter({ resolveBinary: () => binary, runVersion: defaultRunVersion });
  if (!adapter) throw retry('unsupported OpenCode version');
  return adapter;
}

/**
 * Deletes an OpenCode session and all its children from the opencode.db that holds
 * it, verified read-only afterwards. The lookup comes first and is read-only, so a
 * session absent from every opencode.db is `absent` without the CLI and whatever its
 * id shape (legacy ids cannot block a project). A present session needs a safe id
 * (`^ses_[A-Za-z0-9]+$`, children too) and the CLI, else 409 with the reason.
 */
export async function removeOpenCodeSession(
  sessionId: string,
  adapterFor: (binary: string) => Promise<OpenCodeAdapter> = installedAdapter,
): Promise<OpenCodeDeleteOutcome> {
  const lookup = locateOpenCodeSessionForDelete(sessionId);
  if (lookup.state === 'absent') return { state: 'absent', children: 0, binary: null };
  // qa round 2: an unreadable DB is never taken as "absent" (the tombstone would hide the content).
  if (lookup.state === 'unknown') throw retry(lookup.reason);
  const dbPath = lookup.dbPath;
  if (!OPENCODE_SESSION_ID.test(sessionId)) throw retry('unexpected session id');
  const children = listChildren(dbPath, sessionId);
  if (children.some((id) => !OPENCODE_SESSION_ID.test(id))) throw retry('unexpected child session id');
  const binary = resolveBinary();
  const adapter = await adapterFor(binary);
  // The installed generation, not the cached hint, decides whether this store may be touched.
  readStore(dbPath, () => undefined, adapter.generation);
  const scratch = fs.mkdtempSync(path.join(NEUTRAL_ROOT, 'nassaj-opencode-delete-'));
  try {
    const env = { ...deleteEnv(dbPath, scratch), ...adapter.sessionDelete.env(scratch) };
    assertAnthropicBaseUrlAllowed(env);
    await runDeletes(binary, adapter, [...children, sessionId], env, scratch);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  if (stillPresent(dbPath, [...children, sessionId]).length > 0) throw retry('still present after the delete');
  return { state: 'deleted', children: children.length, binary };
}
