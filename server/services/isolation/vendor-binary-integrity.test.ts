/**
 * SL-7 / M-4 (OCC-15, ADR-062) — vendor binary sha256 pin + fail-closed launch
 * guard. Tests use REAL temp files hashed with REAL sha256 (no synthetic digest
 * fixtures — lesson feedback_synthetic_fixtures_false_confidence): the only
 * injected value is the EXPECTED pin for the positive/match case, which is
 * derived from the actual bytes on disk. The negative cases run against the real
 * shipped pins.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  PINNED_VENDOR_DIGESTS,
  VENDOR_BINARY_PIN_FLAG,
  VENDOR_BINARY_UNPINNED_AUDIT,
  computeFileSha256,
  isVendorBinaryPinEnabled,
  resolveExecutableForHashing,
  verifyVendorBinaryDigest,
} from '@/services/isolation/vendor-binary-integrity.js';
import { resolveOpenCodeBinaryPath } from '@/shared/utils.js';

/**
 * مجلّد مؤقّت **يُحذف عند خروج العملية**.
 *
 * ‏`os.tmpdir()` هنا نظام ملفات يعيش في الذاكرة، فمجلّدٌ لا يُحذف يحجز RAM إلى
 * الأبد لا قرصاً. وهذا الملف وحده كان قد خلّف **384 مجلّداً** مقيسة في
 * 2026-08-03 (‏B-419): ثمانية عشر في كل تشغيلة اختبارات، لا ينظّفها شيء —
 * وعتبة `systemd-tmpfiles` عشرة أيام فلا تصل إليها في أي أسبوع عملٍ عادي.
 */
const tmpDirs: string[] = [];

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbi-'));
  tmpDirs.push(dir);
  return dir;
}

process.on('exit', () => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // خروجُ العملية ليس مكانَ رمي الأخطاء؛ المجلّد يبقى وتلتقطه المكنسة.
    }
  }
});

/** Collects the warning lines and audit rows of one guard call (ADR-269 G5). */
function recorder() {
  const warnings: string[] = [];
  const audits: Array<{ action: string; metadata: Record<string, unknown> }> = [];
  return {
    warnings,
    audits,
    deps: {
      logWarn: (line: string) => warnings.push(line),
      audit: (action: string, metadata: Record<string, unknown>) => audits.push({ action, metadata }),
      seen: new Set<string>(),
    },
  };
}

function writeFileWith(dir: string, name: string, content: string): { file: string; sha256: string } {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  const sha256 = createHash('sha256').update(content).digest('hex');
  return { file, sha256 };
}

/** Snapshot + restore the two live env keys resolveOpenCodeBinaryPath reads. */
function withEnv(overrides: Record<string, string | undefined>, fn: () => void): void {
  const keys = ['OPENCODE_PATH', VENDOR_BINARY_PIN_FLAG];
  const prev: Record<string, string | undefined> = {};
  for (const k of keys) {
    prev[k] = process.env[k];
  }
  try {
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    fn();
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = prev[k];
      }
    }
  }
}

// ---------- the shipped pins are exactly the OCC-15/KG-1 root-of-trust values ----------

test('PINNED_VENDOR_DIGESTS: opencode carries the exact OCC-15 digest; kimi is unpinned (ADR-229)', () => {
  assert.equal(
    PINNED_VENDOR_DIGESTS.opencode.sha256,
    '513f500a1a5ea1dc7d865547ac87b32a8936334e8d5abd5b3ff585c45a170080',
  );
  assert.equal(PINNED_VENDOR_DIGESTS.opencode.version, '1.18.32');
  assert.deepEqual(Object.keys(PINNED_VENDOR_DIGESTS), ['opencode']);
});

// ---------- the arming flag ----------

test('isVendorBinaryPinEnabled: only explicit truthy strings arm the guard', () => {
  for (const v of ['1', 'true', 'TRUE', 'yes', 'on', ' On ']) {
    assert.equal(isVendorBinaryPinEnabled({ [VENDOR_BINARY_PIN_FLAG]: v }), true, `"${v}" arms`);
  }
  for (const v of [undefined, '', '0', 'false', 'no', 'off', 'enabled?']) {
    assert.equal(
      isVendorBinaryPinEnabled({ [VENDOR_BINARY_PIN_FLAG]: v as string }),
      false,
      `"${v}" does not arm`,
    );
  }
});

// ---------- DISABLED = strict no-op (literal opencode back-compat) ----------

test('verifyVendorBinaryDigest: DISABLED is a strict no-op — no hashing, no throw, path unchanged', () => {
  let hashed = false;
  const out = verifyVendorBinaryDigest('opencode', '/definitely/does/not/exist/opencode', {
    enforced: false,
    hashFile: () => {
      hashed = true;
      return 'x';
    },
  });
  assert.equal(out, '/definitely/does/not/exist/opencode');
  assert.equal(hashed, false, 'a disabled guard must not even read the binary');
});

// ---------- ENABLED + digest MATCH → path returned ----------

test('verifyVendorBinaryDigest: ENABLED + matching sha256 returns the path unchanged', () => {
  const dir = tmpDir();
  const { file, sha256 } = writeFileWith(dir, 'opencode', 'approved-bytes-v1');
  const out = verifyVendorBinaryDigest('opencode', file, {
    enforced: true,
    pins: { opencode: { sha256 } },
  });
  assert.equal(out, file);
});

// ---------- ADR-269 G5: ENABLED + digest MISMATCH → warn + audit, the spawn runs ----------

test('ADR-269 G5: OpenCode with a different build still runs, with a warning in the audit log', () => {
  const dir = tmpDir();
  // Real file, real hash — but the shipped opencode pin will not match it.
  const { file, sha256 } = writeFileWith(dir, 'opencode', 'a-newer-opencode-build');
  const rec = recorder();
  const out = verifyVendorBinaryDigest('opencode', file, { enforced: true, ...rec.deps });
  assert.equal(out, file, 'the spawn target is returned: never refused');
  assert.equal(rec.audits.length, 1);
  assert.equal(rec.audits[0].action, VENDOR_BINARY_UNPINNED_AUDIT);
  assert.deepEqual(rec.audits[0].metadata, {
    vendorId: 'opencode', reason: 'mismatch', pinnedVersion: PINNED_VENDOR_DIGESTS.opencode.version, actualSha256: sha256,
  });
  assert.equal(rec.warnings.length, 1);
  assert.match(rec.warnings[0], /not the reviewed opencode 1\.18\.32 build/u);
  verifyVendorBinaryDigest('opencode', file, { enforced: true, ...rec.deps });
  assert.equal(rec.audits.length, 1, 'one audit row per build, not one per spawn');
});

// ---------- ADR-269 G5: ENABLED + unverifiable → warn + audit, the spawn runs ----------

test('ADR-269 G5: an unreadable OpenCode binary is a warning, never a refusal', () => {
  const rec = recorder();
  assert.equal(verifyVendorBinaryDigest('opencode', '/no/such/opencode', { enforced: true, ...rec.deps }), '/no/such/opencode');
  assert.equal(rec.audits[0].metadata.reason, 'unverifiable');
  assert.equal(rec.audits[0].metadata.actualSha256, null);
  const throwing = recorder();
  const dir = tmpDir();
  const { file } = writeFileWith(dir, 'opencode', 'bytes');
  const hashFile = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
  assert.equal(verifyVendorBinaryDigest('opencode', file, { enforced: true, hashFile, ...throwing.deps }), file);
  assert.equal(throwing.audits[0].metadata.reason, 'unverifiable');
});

test('ADR-269 G5: a failing audit sink never blocks the spawn', () => {
  const dir = tmpDir();
  const { file } = writeFileWith(dir, 'opencode', 'other-build');
  const out = verifyVendorBinaryDigest('opencode', file, {
    enforced: true, logWarn: () => {}, seen: new Set(), audit: () => { throw new Error('db down'); },
  });
  assert.equal(out, file);
});

// ---------- ENABLED + unpinned vendor → out of mandate, pass-through ----------

test('verifyVendorBinaryDigest: ENABLED but vendor has no pin is a pass-through no-op', () => {
  const out = verifyVendorBinaryDigest('some-future-cli', '/whatever/bin', { enforced: true });
  assert.equal(out, '/whatever/bin');
});

// ---------- PATH-fallback resolution (M-4: covers the bare-`opencode` branch) ----------

test('resolveExecutableForHashing: a bare command name is resolved through $PATH', () => {
  const dir = tmpDir();
  const { file } = writeFileWith(dir, 'opencode', 'bytes');
  const resolved = resolveExecutableForHashing('opencode', { PATH: `/nope${path.delimiter}${dir}` });
  assert.equal(resolved, file);
});

test('resolveExecutableForHashing: an absolute path is used verbatim; a missing one is null', () => {
  const dir = tmpDir();
  const { file } = writeFileWith(dir, 'opencode', 'bytes');
  assert.equal(resolveExecutableForHashing(file, {}), file);
  assert.equal(resolveExecutableForHashing('/no/such/file', {}), null);
  assert.equal(resolveExecutableForHashing('bare-not-on-path', { PATH: dir }), null);
});

test('verifyVendorBinaryDigest: ENABLED verifies a bare command via $PATH, then matches', () => {
  const dir = tmpDir();
  const { sha256 } = writeFileWith(dir, 'opencode', 'path-resolved-bytes');
  const out = verifyVendorBinaryDigest('opencode', 'opencode', {
    enforced: true,
    env: { PATH: dir },
    pins: { opencode: { sha256 } },
  });
  assert.equal(out, 'opencode', 'returns the ORIGINAL spawn target, not the hashed absolute path');
});

test('computeFileSha256: matches node crypto over the same bytes', () => {
  const dir = tmpDir();
  const { file, sha256 } = writeFileWith(dir, 'blob', 'hello sl-7');
  assert.equal(computeFileSha256(file), sha256);
});

// ---------- M-4 wiring: the guard runs AFTER resolveOpenCodeBinaryPath resolves ----------

test('resolveOpenCodeBinaryPath: OPENCODE_PATH override is checked AFTER resolution and still runs (M-4, ADR-269)', () => {
  const dir = tmpDir();
  const { file } = writeFileWith(dir, 'opencode', 'override-bytes-not-pinned');
  // T-1873: the harness registry only accepts a runnable override.
  fs.chmodSync(file, 0o755);

  // Guard OFF → no hashing at all; the override is returned unchanged.
  withEnv({ OPENCODE_PATH: file, [VENDOR_BINARY_PIN_FLAG]: undefined }, () => {
    assert.equal(resolveOpenCodeBinaryPath(), file);
  });

  // Guard ON → the SAME override is hashed post-resolution (the pin cannot be routed
  // around by OPENCODE_PATH), and since ADR-269 G5 a deviation only warns: it still runs.
  withEnv({ OPENCODE_PATH: file, [VENDOR_BINARY_PIN_FLAG]: '1' }, () => {
    assert.equal(resolveOpenCodeBinaryPath(), file);
  });
});
