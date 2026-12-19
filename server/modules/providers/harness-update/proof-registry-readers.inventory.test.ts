/**
 * ADR-269 (owner decision 2026-12-19): no runtime path may refuse, disable, hide or hold a
 * feature because of a harness version string. The proven-version registries stay as data
 * written by the proof scripts and are read only for diagnostics.
 *
 * This inventory fails when a proven-registry reader is referenced by a runtime source file
 * outside the proof modules themselves, the proof scripts (`scripts/`) and a diagnostics
 * module (a path segment `diagnostics`).
 *
 * KNOWN_GATES is TEMPORARY: the version gates ADR-269 still has to remove, one stage each.
 * Each stage deletes its entry with the gate; the list must end empty. An entry whose file
 * no longer references a reader fails too, so a removed gate cannot leave a stale exemption.
 */
// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = process.cwd();

/**
 * Every function that answers "is this CLI version listed in a proof registry" or returns
 * a registry, and any static or dynamic import of a `*-proven-versions.json` file.
 */
const READER = new RegExp([
  String.raw`\b(?:isSharedResumeModeProven|isLocalCliVersionProven|isClaudeLocalVersionProven|isRefreshLockVersionProven`,
  String.raw`|checkPluginEngines|readProvenVersions|readSharedResumeProven|readRefreshLockProvenVersions)\b`,
  String.raw`|(?:\bfrom|\bimport\s*\()\s*['"][^'"]*-proven-versions\.json['"]`,
].join(''), 'u');

/** The modules that define the readers (and the proof data they read). */
const DEFINITIONS = new Set([
  'server/services/isolation/claude-shared-resume-proof.js',
  'server/services/isolation/claude-local-cli-proof.js',
  'server/services/isolation/claude-refresh-lock-proof.js',
  'server/services/permission-parity/dsh-contract-suite.js',
]);

/** Temporary: gates still to be removed by later ADR-269 stages (must end empty). */
const KNOWN_GATES = new Map<string, string>([
]);

const SOURCE = /\.(?:[cm]?js|ts|tsx)$/u;
const TEST_FILE = /(?:\.test\.|\.spec\.|\.bundle\.test\.)/u;

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(full);
    else if (SOURCE.test(entry.name) && !TEST_FILE.test(entry.name)) yield full;
  }
}

function isExempt(rel: string): boolean {
  return DEFINITIONS.has(rel) || rel.split('/').includes('diagnostics');
}

function readerReferences(): string[] {
  const found: string[] = [];
  for (const file of sourceFiles(path.join(ROOT, 'server'))) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    if (!isExempt(rel) && READER.test(fs.readFileSync(file, 'utf8'))) found.push(rel);
  }
  return found.sort();
}

test('ADR-269: no runtime path reads a proven-version registry (diagnostics and proof scripts only)', () => {
  const unexpected = readerReferences().filter((rel) => !KNOWN_GATES.has(rel));
  assert.deepEqual(unexpected, [], 'a version-registry reader is referenced from a runtime path');
});

test('ADR-269: every temporary known gate still exists (remove its entry with the gate)', () => {
  const found = new Set(readerReferences());
  const stale = [...KNOWN_GATES.keys()].filter((rel) => !found.has(rel));
  assert.deepEqual(stale, [], 'a removed gate left its KNOWN_GATES entry behind');
});

test('qa item 5: the inventory catches every registry reader and any import of a registry file', () => {
  for (const line of [
    "const v = readProvenVersions(undefined, 'claude');",
    'Object.keys(readSharedResumeProven());',
    'readRefreshLockProvenVersions()',
    "import registry from './claude-refresh-lock-proven-versions.json' with { type: 'json' };",
    "const data = await import('../isolation/codex-local-proven-versions.json', { with: { type: 'json' } });",
  ]) assert.ok(READER.test(line), `not caught: ${line}`);
  assert.ok(!READER.test(' * the registry (claude-refresh-lock-proven-versions.json) is data only'), 'a comment is not a reader');
});
