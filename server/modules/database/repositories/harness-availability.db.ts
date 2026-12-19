/**
 * harness-availability repository (ADR-258 D1, T-2231).
 *
 * One app_config row, `harness_availability.v1`, under the reserved
 * `harness_availability.` prefix (app-config-reserved.ts): the generic appConfigDb
 * writer refuses it and only this repository writes it. The value is the JSON of
 * `{ disabled, defaultHarness, revision }`; an absent row means every harness is
 * enabled at revision 0. A second row, `harness_availability.default_confirmed.v1`,
 * holds the time the owner first chose the default agent (T-2237).
 *
 * Reads are STRICT and synchronous (a database fault throws; spawn admission
 * turns that into the retryable `harness_availability_unavailable`). The write
 * is a plain statement meant to run inside the caller's transaction with the
 * strict audit row.
 */
import { getConnection } from '@/modules/database/connection.js';

import {
  HARNESS_AVAILABILITY_KEY,
  HARNESS_DEFAULT_CONFIRMED_KEY,
} from '../../../../shared/harness-availability.contract.js';

function readValue(key: string): string | null {
  const row = getConnection().prepare('SELECT value FROM app_config WHERE key = ?')
    .get(key) as { value?: unknown } | undefined;
  if (row === undefined) return null;
  return typeof row.value === 'string' ? row.value : '';
}

export const harnessAvailabilityDb = {
  /** The stored value as raw JSON text, or null when the owner never saved one. */
  readRaw(): string | null {
    return readValue(HARNESS_AVAILABILITY_KEY);
  },

  /** True once the owner chose the default agent on this node (T-2237). */
  isDefaultConfirmed(): boolean {
    return readValue(HARNESS_DEFAULT_CONFIRMED_KEY) !== null;
  },

  /** Records the first default-agent choice; a later one keeps the first time. */
  markDefaultConfirmed(isoTime: string): void {
    getConnection().prepare('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING')
      .run(HARNESS_DEFAULT_CONFIRMED_KEY, isoTime);
  },

  /** Stores the value (JSON text). Run inside the caller's transaction. */
  writeRaw(valueJson: string): void {
    getConnection().prepare(
      'INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(HARNESS_AVAILABILITY_KEY, valueJson);
  },
};
