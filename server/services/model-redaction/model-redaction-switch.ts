/**
 * model-redaction-switch (T-1801 M2, ADR-236 decision 2): the owner switch as
 * stored in the database, with a MAC made with the host key. A missing record is
 * ON; a malformed record, a missing MAC or a MAC that fails is also ON
 * (`macOk: false`), so a forged or damaged OFF never disables redaction.
 * The same-uid limit applies: the MAC deters casual edits, it is not a boundary.
 */
import { modelRedactionDb } from '@/modules/database/index.js';

import { switchMac } from './host-fingerprint-set.js';

export type StoredSwitch = { enabled: boolean; macOk: boolean; updatedAt: string | null };

type SwitchRecord = { enabled: boolean; atMs: number; by: number | null; mac: string };

function parseRecord(raw: string): SwitchRecord | null {
  try {
    const value = JSON.parse(raw) as Partial<SwitchRecord>;
    if (typeof value?.enabled !== 'boolean' || !Number.isFinite(value.atMs) || typeof value.mac !== 'string') return null;
    return value as SwitchRecord;
  } catch {
    return null;
  }
}

/**
 * The stored switch, MAC-checked with `key`. Without a host key a stored record
 * cannot be verified, so it reads as ON with `macOk: false`. Throws only when the
 * database read fails.
 */
export function readStoredSwitch(key: Buffer | null): StoredSwitch {
  const raw = modelRedactionDb.getSwitchRecord();
  if (raw === null) return { enabled: true, macOk: true, updatedAt: null };
  const record = parseRecord(raw);
  if (!record) return { enabled: true, macOk: false, updatedAt: null };
  const updatedAt = new Date(record.atMs).toISOString();
  if (!key || record.mac !== switchMac(key, record.enabled, record.atMs)) return { enabled: true, macOk: false, updatedAt };
  return { enabled: record.enabled, macOk: true, updatedAt };
}

/** The JSON record to store for a switch change. */
export function buildSwitchRecord(key: Buffer, enabled: boolean, by: number | null, atMs: number): string {
  return JSON.stringify({ enabled, atMs, by, mac: switchMac(key, enabled, atMs) });
}
