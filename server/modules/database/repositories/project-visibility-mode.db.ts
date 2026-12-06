/**
 * project-visibility-mode repository (ADR-233, T-2123).
 *
 * One fact lives here and nowhere else: app_config `project_visibility.mode`,
 * the platform owner's runtime choice between 'all' (ADR-089: every member sees
 * every project) and 'members' (ADR-172: members see the projects they were
 * added to). The key sits under a reserved prefix (app-config-reserved.ts), so
 * the generic appConfigDb writer refuses it and only this repository changes it.
 *
 * Reads are STRICT and RAW: they throw on a database fault and return the
 * stored text unvalidated, so the service can fail closed on both. The write is
 * a plain statement meant to run inside the caller's transaction together with
 * the strict audit row.
 */

import { getConnection } from '@/modules/database/connection.js';

export type ProjectVisibilityMode = 'all' | 'members';

/** app_config key of the owner's project visibility mode. */
export const PROJECT_VISIBILITY_MODE_KEY = 'project_visibility.mode';

/** Type guard for the two stored literals. */
export function isProjectVisibilityMode(value: unknown): value is ProjectVisibilityMode {
  return value === 'all' || value === 'members';
}

export const projectVisibilityModeDb = {
  /** The stored text, or null when the key was never written. Throws on a DB fault. */
  readStoredMode(): string | null {
    const row = getConnection()
      .prepare('SELECT value FROM app_config WHERE key = ?')
      .get(PROJECT_VISIBILITY_MODE_KEY) as { value?: string } | undefined;
    return typeof row?.value === 'string' ? row.value : null;
  },

  /** Upserts the mode. Run inside the caller's transaction. */
  writeStoredMode(mode: ProjectVisibilityMode): void {
    if (!isProjectVisibilityMode(mode)) throw new Error('PROJECT_VISIBILITY_MODE_INVALID');
    getConnection().prepare(
      `INSERT INTO app_config (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(PROJECT_VISIBILITY_MODE_KEY, mode);
  },
};
