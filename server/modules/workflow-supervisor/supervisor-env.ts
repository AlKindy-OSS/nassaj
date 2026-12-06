/**
 * B-1838 — boot-time database preflight for the standalone workflow supervisor.
 *
 * The supervisor only READS the application database (ownership and transcript
 * checks); it must never create one. Its env comes from server/load-env.js, the
 * same loader the app uses. If that still does not yield an existing database
 * file, every ownership check would fail, so the supervisor refuses to start.
 */

import fs from 'node:fs';

// eslint-disable-next-line boundaries/dependencies -- the resolver load-env uses, as a leaf: the barrel would open DB code.
import { resolveDatabaseFilePath } from '../database/database-path.js';

export type SupervisorDatabase =
  | { ok: true; path: string }
  | { ok: false; reason: string };

/** Resolve the database the app uses and confirm the file exists. */
export function resolveSupervisorDatabase(
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = fs.existsSync,
): SupervisorDatabase {
  if (!env.DATABASE_PATH) {
    return { ok: false, reason: 'DATABASE_PATH is not set after loading the app .env' };
  }
  const dbPath = resolveDatabaseFilePath(env);
  if (!exists(dbPath)) {
    return { ok: false, reason: `DATABASE_PATH points at a missing file: ${dbPath}` };
  }
  return { ok: true, path: dbPath };
}
