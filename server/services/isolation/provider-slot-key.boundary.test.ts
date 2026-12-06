/**
 * The boundary guard for the operator-wide vendor slot (T-1260).
 *
 * WHY A TEST AND NOT A REVIEW NOTE. Renaming `SYSTEM_SCOPE` broke every one of
 * the eighteen unconverted call sites at once — that is what forced the reads
 * behind a single resolver instead of trusting a reviewer to spot them. But a
 * rename only bites once. Nothing stops the nineteenth site from importing
 * `getSharedVendorKey` directly and rebuilding the undeclared org-key fallback
 * that made the run path and the catalog path disagree (B-436 / T-1208), and
 * wave B's sharing DECLARATION is worth exactly as much as the narrowest door
 * into the store. So the door is asserted, continuously, by machine.
 *
 * WHY NOT ESLINT. `no-restricted-imports` with `importNames` is the natural home
 * for this, but eslint.config.js is protected by a repo hook (config-protection)
 * that refuses edits from an agent. This test is the same guarantee on the same
 * CI run; moving it into the lint config later is a pure upgrade.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** The accessors that reach the operator-wide vendor slot without a resolver. */
const RESTRICTED = ['getSharedVendorKey', 'setSharedVendorKey', 'deleteSharedVendorKey'];

/**
 * Paths allowed to name them, relative to `server/`, each with the accessors it may use:
 *   • the store that defines them;
 *   • the ONE write door — the service that stores a vendor key;
 *   • the display mask, which READS the inert install-wide keys only to redact
 *     them from text (ADR-152 A1 §3.8: no run spends them any more);
 *   • the model-input known values (ADR-236, T-1801 M2), which READ them for the same
 *     reason: to remove them from tool results before the model sees them.
 * The resolver no longer reads the install-wide slot at all (D1). Tests are
 * allowed too: proving the slot is inert requires arranging a key in it.
 */
const READ_ONLY = ['getSharedVendorKey'];
const ALLOWED: ReadonlyMap<string, readonly string[]> = new Map([
  ['services/isolation/provider-secrets-store.js', RESTRICTED],
  ['modules/providers/services/provider-secrets.service.ts', ['setSharedVendorKey', 'deleteSharedVendorKey']],
  ['services/display-secret-mask.ts', READ_ONLY],
  ['services/model-redaction/known-value-runtime.ts', READ_ONLY],
]);

const isTestFile = (relative: string): boolean =>
  /\.test\.(ts|js)$/.test(relative)
  || relative.split(path.sep).includes('__tests__')
  || relative.split(path.sep).includes('tests');

/** `file → name` for each restricted accessor `source` names that `relative` (posix) may not use. */
function offendersIn(relative: string, source: string): string[] {
  const allowed = ALLOWED.get(relative) ?? [];
  // Match the identifier in code, not the word inside prose: an import or a
  // call, both of which are followed by a delimiter a comment rarely uses.
  return RESTRICTED
    .filter((name) => !allowed.includes(name) && new RegExp(`\\b${name}\\s*[(,}]`).test(source))
    .map((name) => `${relative} → ${name}`);
}

function* walk(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walk(full);
    } else if (/\.(ts|js)$/.test(entry.name)) {
      yield full;
    }
  }
}

test('T-1260 / ADR-152 A1 §3.8: no runtime path reads the install-wide vendor slot', () => {
  const offenders: string[] = [];

  for (const file of walk(SERVER_ROOT)) {
    const relative = path.relative(SERVER_ROOT, file);
    if (isTestFile(relative)) continue;
    offenders.push(...offendersIn(relative.split(path.sep).join('/'), fs.readFileSync(file, 'utf8')));
  }

  assert.deepEqual(
    offenders,
    [],
    'These files reach the install-wide vendor slot directly. It is inert '
      + '(ADR-152 A1 §3.8): use resolveSlotKey(principal, slot) for a member\'s own key.',
  );
});

test('a read-only allowed file may not write or delete the install-wide slot', () => {
  for (const relative of ['services/display-secret-mask.ts', 'services/model-redaction/known-value-runtime.ts']) {
    assert.deepEqual(offendersIn(relative, 'getSharedVendorKey(slot);'), [], relative);
    assert.deepEqual(offendersIn(relative, 'setSharedVendorKey(slot, v); deleteSharedVendorKey(slot);'),
      [`${relative} → setSharedVendorKey`, `${relative} → deleteSharedVendorKey`], relative);
  }
  assert.deepEqual(offendersIn('services/isolation/provider-secrets-store.js', 'deleteSharedVendorKey(s)'), []);
  assert.deepEqual(offendersIn('services/other.ts', 'getSharedVendorKey(s)'), ['services/other.ts → getSharedVendorKey']);
});
