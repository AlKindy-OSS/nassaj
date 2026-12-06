import type { Database } from 'better-sqlite3';

/**
 * ADR-240 D1 (B-1881): an API-key change no longer moves the login generation.
 *
 * Older builds bumped `users.authorization_generation` from three triggers on
 * `api_keys`, so creating, toggling or deleting a key ended every login of its
 * owner. Every `ck` principal is revalidated against its exact key row
 * (apiKeyCredentialState and the lease-claim key check), so the triggers only
 * added the lockout. The frozen forward snapshot still carries them, which is
 * why both boot paths run this drop.
 *
 * One statement per exec; each is a reviewed startup effect
 * (`__tests__/startup-sql-trace-contract.mjs`). Idempotent; changes no row.
 */
export const API_KEY_GENERATION_DECOUPLING_SQL = [
  'DROP TRIGGER IF EXISTS trg_api_keys_authorization_generation_insert',
  'DROP TRIGGER IF EXISTS trg_api_keys_authorization_generation_update',
  'DROP TRIGGER IF EXISTS trg_api_keys_authorization_generation_delete',
] as const;

/** Drops the three API-key generation triggers (no-op when absent). */
export function migrateApiKeyGenerationDecoupling(db: Database): void {
  for (const sql of API_KEY_GENERATION_DECOUPLING_SQL) db.exec(sql);
}
