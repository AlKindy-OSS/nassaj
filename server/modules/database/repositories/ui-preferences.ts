/**
 * UI preferences repository.
 *
 * Stores per-user UI preferences as a single opaque JSON blob so they can be
 * synced across devices (replacing localStorage-only storage). The frontend
 * owns the schema/contract: the server stores any valid JSON object as-is and
 * does NOT enforce a fixed set of keys, which keeps new preferences additive
 * without a server change. Mirrors notification-preferences in lifecycle.
 */

import { getConnection } from '@/modules/database/connection.js';

export type UiPreferences = Record<string, unknown>;

/** Effective steer consent and whether the member ever chose it (T-2125). */
export type SteerConsentRead = { value: boolean; source: 'default' | 'explicit' };

// Upper bound on the serialized stored blob. Guards against a runaway/abusive
// payload bloating the row; 64KB is far larger than any realistic UI-prefs set.
const MAX_PREFERENCES_BYTES = 64 * 1024;

/** True for a plain JSON object (not null, not an array). */
function isPlainObject(value: unknown): value is UiPreferences {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertWithinSizeLimit(serialized: string): void {
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > MAX_PREFERENCES_BYTES) {
    throw new Error(
      `UI preferences payload too large: ${bytes} bytes (max ${MAX_PREFERENCES_BYTES})`
    );
  }
}

export const uiPreferencesDb = {
  /** Returns the stored preferences object for a user, or {} when none exist. */
  getUiPreferences(userId: number): UiPreferences {
    const db = getConnection();
    const row = db
      .prepare('SELECT preferences_json FROM user_ui_preferences WHERE user_id = ?')
      .get(userId) as { preferences_json: string } | undefined;

    if (!row) {
      return {};
    }

    try {
      const parsed = JSON.parse(row.preferences_json);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      // Corrupt/legacy value: behave as if unset rather than throwing.
      return {};
    }
  },

  /**
   * Shallow-merges `partial` over the stored preferences (a partial PUT keeps
   * keys it does not mention), upserts the merged object, and returns it.
   * Throws if `partial` is not a plain object or the merged blob exceeds the
   * size limit.
   */
  updateUiPreferences(userId: number, partial: unknown): UiPreferences {
    if (!isPlainObject(partial)) {
      throw new TypeError('UI preferences must be a JSON object');
    }

    const current = uiPreferencesDb.getUiPreferences(userId);
    const merged = preserveSteerConsent({ ...current, ...partial }, current);
    return writePreferences(userId, merged);
  },

  /**
   * T-1903: the ONLY writer of `collab.allowSteerOnMyRuns` (the generic PUT
   * above preserves the stored value). Strict boolean; stored under `collab`.
   */
  setSteerConsent(userId: number, allow: boolean): boolean {
    if (typeof allow !== 'boolean') throw new TypeError('allowSteerOnMyRuns must be a boolean');
    const current = uiPreferencesDb.getUiPreferences(userId);
    const collab = isPlainObject(current.collab) ? current.collab : {};
    writePreferences(userId, { ...current, collab: { ...collab, [STEER_CONSENT_KEY]: allow } });
    return allow;
  },

  /**
   * T-2125 (owner 2026-12-01): steering is ON unless the member opted out.
   * No row, or a readable object without the key → true ('default'); a stored
   * boolean → itself ('explicit'). Corrupt JSON, a non-object blob, a non-object
   * `collab` or a non-boolean value → false ('explicit', fail-closed). Database
   * errors propagate; the policy layer reads them as false.
   */
  readSteerConsent(userId: number): SteerConsentRead {
    const row = getConnection()
      .prepare('SELECT preferences_json FROM user_ui_preferences WHERE user_id = ?')
      .get(userId) as { preferences_json: string } | undefined;
    if (!row) return { value: true, source: 'default' };
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.preferences_json);
    } catch {
      return { value: false, source: 'explicit' };
    }
    if (!isPlainObject(parsed)) return { value: false, source: 'explicit' };
    if (parsed.collab === undefined) return { value: true, source: 'default' };
    if (!isPlainObject(parsed.collab)) return { value: false, source: 'explicit' };
    const stored = parsed.collab[STEER_CONSENT_KEY];
    if (stored === undefined) return { value: true, source: 'default' };
    return { value: stored === true, source: 'explicit' };
  },

  /** The effective consent as a boolean (see readSteerConsent). */
  getSteerConsent(userId: number): boolean {
    return uiPreferencesDb.readSteerConsent(userId).value;
  },
};

const STEER_CONSENT_KEY = 'allowSteerOnMyRuns';

/** Keeps the stored steer consent whatever a generic preferences write carries. */
function preserveSteerConsent(merged: UiPreferences, current: UiPreferences): UiPreferences {
  const storedCollab = isPlainObject(current.collab) ? current.collab : null;
  const stored = storedCollab ? storedCollab[STEER_CONSENT_KEY] : undefined;
  if (merged.collab === undefined) return merged;
  const incoming = isPlainObject(merged.collab) ? { ...merged.collab } : {};
  delete incoming[STEER_CONSENT_KEY];
  if (typeof stored === 'boolean') incoming[STEER_CONSENT_KEY] = stored;
  return { ...merged, collab: incoming };
}

function writePreferences(userId: number, merged: UiPreferences): UiPreferences {
  const serialized = JSON.stringify(merged);
  assertWithinSizeLimit(serialized);

  const db = getConnection();
  db.prepare(
    `INSERT INTO user_ui_preferences (user_id, preferences_json, updated_at)
     VALUES (?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(user_id) DO UPDATE SET
       preferences_json = excluded.preferences_json,
       updated_at = CURRENT_TIMESTAMP`
  ).run(userId, serialized);

  return merged;
}
