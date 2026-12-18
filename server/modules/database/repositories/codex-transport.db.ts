/**
 * codex-transport repository (B-2038 stage 3, ADR-222 D11).
 *
 * One app_config row, `codex_transport`, under a reserved prefix
 * (app-config-reserved.ts): the generic appConfigDb writer refuses it and only
 * this repository writes it. The value is `app-server` or `sdk`; an absent row
 * means the default (`app-server`, owner decision 2026-12-17).
 *
 * Reads are strict and synchronous (a database fault throws; the service turns
 * it into the long-proven `sdk` path for launches). The write is a plain
 * statement meant to run inside the caller's transaction with the audit row.
 */
import { getConnection } from '@/modules/database/connection.js';

import { CODEX_TRANSPORT_KEY } from '../../../../shared/codex-transport.contract.js';

export const codexTransportDb = {
  /** The stored value as raw text, or null when the owner never saved one. */
  readRaw(): string | null {
    const row = getConnection().prepare('SELECT value FROM app_config WHERE key = ?')
      .get(CODEX_TRANSPORT_KEY) as { value?: unknown } | undefined;
    if (row === undefined) return null;
    return typeof row.value === 'string' ? row.value : '';
  },

  /** Stores the value. Run inside the caller's transaction. */
  writeRaw(value: string): void {
    getConnection().prepare(
      'INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(CODEX_TRANSPORT_KEY, value);
  },
};
