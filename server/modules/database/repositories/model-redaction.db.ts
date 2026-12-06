/**
 * model-redaction repository (T-1801 M2, ADR-236 decision 2).
 *
 * Two app_config rows under the reserved `model_redaction.` prefix, so the
 * generic appConfigDb writer refuses them and only this repository writes them:
 *  - `model_redaction.switch`: the owner switch as JSON `{enabled, atMs, by, mac}`;
 *    the MAC is computed by the service with the host key. A missing row is ON.
 *  - `model_redaction.provisioned_at`: when this node first wrote its host set (R1).
 *
 * Reads are strict (a database fault throws; callers fail safe to ON). Writes are
 * plain statements meant to run inside the caller's transaction with the audit row.
 */
import { getConnection } from '@/modules/database/connection.js';

export const MODEL_REDACTION_SWITCH_KEY = 'model_redaction.switch';
export const MODEL_REDACTION_PROVISIONED_KEY = 'model_redaction.provisioned_at';

function read(key: string): string | null {
  const row = getConnection().prepare('SELECT value FROM app_config WHERE key = ?').get(key) as
    { value?: string } | undefined;
  return typeof row?.value === 'string' ? row.value : null;
}

function write(key: string, value: string): void {
  getConnection().prepare(
    'INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

export const modelRedactionDb = {
  /** The stored switch record as raw JSON text, or null when never set. */
  getSwitchRecord(): string | null {
    return read(MODEL_REDACTION_SWITCH_KEY);
  },

  /** Stores the switch record (JSON text). Run inside the caller's transaction. */
  setSwitchRecord(recordJson: string): void {
    write(MODEL_REDACTION_SWITCH_KEY, recordJson);
  },

  /** When this node was first provisioned (ms epoch), or null. */
  getProvisionedAt(): number | null {
    const value = Number(read(MODEL_REDACTION_PROVISIONED_KEY));
    return Number.isFinite(value) && value > 0 ? value : null;
  },

  /** Records the first provisioning of this node. */
  setProvisionedAt(atMs: number): void {
    write(MODEL_REDACTION_PROVISIONED_KEY, String(Math.trunc(atMs)));
  },
};
