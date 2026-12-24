/** The throwaway passwd home of the redaction hook tests, provisioned as an operator's node is. */
import path from 'node:path';

import {
  buildHostSetDocument, ensureHostKey, writeHostSet, writeProvisionedMarker,
} from '../model-secret-redact/lib/services/model-redaction/host-fingerprint-set.js';

type Options = { values?: string[]; enabled?: boolean; now?: number; provisioned?: boolean };

/** Provisions the redaction dir of `home` (unless `provisioned: false`); returns both paths. */
export function provisionRedactionHome(home: string, { values = [], enabled = true, now = Date.now(), provisioned = true }: Options = {}) {
  const dir = path.join(home, '.config', 'nassaj', 'redaction');
  if (!provisioned) return { home, dir };
  const key = ensureHostKey(dir);
  writeHostSet(dir, buildHostSetDocument({ key, values, enabled, now }));
  writeProvisionedMarker(dir, now);
  return { home, dir };
}
