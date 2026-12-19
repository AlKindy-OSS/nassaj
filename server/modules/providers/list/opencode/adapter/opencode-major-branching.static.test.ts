/**
 * ADR-268 §2: no file outside the adapter seam branches on the OpenCode major. Two checks
 * over every server and shared source file:
 *  - the major helpers (`openCodeMajorOf`, `openCodeAdapterFor`, `OPENCODE_SUPPORTED_MAJOR`)
 *    are named only inside `adapter/` and the version gate, which reads `--version` and
 *    hands the parsed major to the selector without comparing it;
 *  - no OpenCode-owned file outside `adapter/` compares a `major` identifier.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../../../../..');
const ADAPTER_DIR = path.relative(ROOT, HERE);
const VERSION_GATE = 'server/modules/providers/list/opencode/opencode-version-gate.ts';
const SOURCE = /\.(?:[cm]?js|tsx?)$/u;
const SKIPPED_DIRS = new Set(['node_modules', '__tests__', 'dist', 'dist-server']);
const MAJOR_HELPERS = /\b(?:openCodeMajorOf|openCodeAdapterFor|OPENCODE_SUPPORTED_MAJOR)\b/u;
/** An identifier that holds a major (`major`, `installedMajor`, `SUPPORTED_MAJOR`) beside a comparison. */
const MAJOR_ID = String.raw`\b(?:major|\w*Major|\w*_MAJOR)\b`;
const COMPARE = String.raw`(?:[<>]=?|[!=]==?)`;
const MAJOR_COMPARISON = new RegExp(`${MAJOR_ID}\\s*${COMPARE}|${COMPARE}\\s*${MAJOR_ID}`, 'u');

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) sourceFiles(abs, out);
    } else if (SOURCE.test(entry.name) && !/\.test\.|\.test-harness\./u.test(entry.name)) {
      out.push(path.relative(ROOT, abs));
    }
  }
  return out;
}

/** The files outside the seam that break the rule, with the offending text. */
function majorBranchingViolations(files: ReadonlyArray<{ file: string; text: string }>): string[] {
  const violations: string[] = [];
  for (const { file, text } of files) {
    if (file.startsWith(`${ADAPTER_DIR}/`)) continue;
    if (file !== VERSION_GATE && MAJOR_HELPERS.test(text)) violations.push(`${file}: names a major helper`);
    const comparison = /opencode/iu.test(file) ? text.match(MAJOR_COMPARISON) : null;
    if (comparison) violations.push(`${file}: compares a major (${comparison[0].trim()})`);
  }
  return violations;
}

test('the detector catches a planted branch and spares the seam', () => {
  assert.deepEqual(majorBranchingViolations([
    { file: 'server/opencode-cli.js', text: 'if (major >= 2) launchGen2();' },
    { file: 'server/routes/agent.js', text: 'const m = openCodeMajorOf(raw);' },
    { file: `${ADAPTER_DIR}/opencode-adapter.ts`, text: 'major <= OPENCODE_SUPPORTED_MAJOR' },
    { file: 'server/claude-sdk.js', text: 'if (major > 4) {}' },
    { file: 'server/opencode-cli.js', text: 'Promise<OpenCodeMajorUnsupportedError | null>' },
  ]), [
    'server/opencode-cli.js: compares a major (major >=)',
    'server/routes/agent.js: names a major helper',
  ]);
});

test('nothing outside the adapter seam branches on the OpenCode major', () => {
  const files = ['server', 'shared'].flatMap((dir) => sourceFiles(path.join(ROOT, dir)))
    .map((file) => ({ file, text: fs.readFileSync(path.join(ROOT, file), 'utf8') }));
  assert.ok(files.some(({ file }) => file === 'server/opencode-cli.js'), 'the launcher is scanned');
  assert.deepEqual(majorBranchingViolations(files), []);
});
