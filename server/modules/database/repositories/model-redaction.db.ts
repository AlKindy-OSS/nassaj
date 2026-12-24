/**
 * model-redaction repository (T-1801 M2, ADR-236 decision 2).
 *
 * Three app_config rows under the reserved `model_redaction.` prefix, so the
 * generic appConfigDb writer refuses them and only this repository writes them:
 *  - `model_redaction.switch`: the owner switch as JSON `{enabled, atMs, by, mac}`;
 *    the MAC is computed by the service with the host key. A missing row is ON.
 *  - `model_redaction.provisioned_at`: when this node first wrote its host set (R1).
 *  - `model_redaction.armed_at`: when this node's redaction check for Claude first passed (T-2273).
 *    From then on a chat whose check fails is refused; a missing row means it only warns.
 *
 * Reads are strict (a database fault throws; callers fail safe to ON). Writes are
 * plain statements meant to run inside the caller's transaction with the audit row.
 */
import { getConnection } from '@/modules/database/connection.js';

export const MODEL_REDACTION_SWITCH_KEY = 'model_redaction.switch';
export const MODEL_REDACTION_PROVISIONED_KEY = 'model_redaction.provisioned_at';
export const MODEL_REDACTION_ARMED_KEY = 'model_redaction.armed_at';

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

/** A stored ms-epoch time, or null when the row is missing or not a positive number. */
function readTime(key: string): number | null {
  const value = Number(read(key));
  return Number.isFinite(value) && value > 0 ? value : null;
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
    return readTime(MODEL_REDACTION_PROVISIONED_KEY);
  },

  /** Records the first provisioning of this node. */
  setProvisionedAt(atMs: number): void {
    write(MODEL_REDACTION_PROVISIONED_KEY, String(Math.trunc(atMs)));
  },

  /**
   * When this node started to refuse Claude chats whose redaction check fails (ms epoch), or null when it
   * has not. Throws on a stored value that is not a time: the caller must not take it for "has not".
   */
  getArmedAt(): number | null {
    const armedAt = readTime(MODEL_REDACTION_ARMED_KEY);
    if (armedAt === null && read(MODEL_REDACTION_ARMED_KEY) !== null) throw new Error('model_redaction.armed_at is damaged');
    return armedAt;
  },

  /** Makes this node refuse Claude chats whose redaction check fails. */
  setArmedAt(atMs: number): void {
    write(MODEL_REDACTION_ARMED_KEY, String(Math.trunc(atMs)));
  },
};
