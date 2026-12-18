/**
 * B-2038 Stage 1: cross-harness parity guards over the capability matrix
 * (shared/harness-capabilities.contract.ts). Static or table tests only: no
 * model, no network, no child process.
 *
 *   G3  registration parity — the ids passed to a capability registrar in
 *       non-test server code equal the matrix cells that declare it.
 *   G4a generic-module rule — the files that serve every harness (an explicit
 *       list of real paths) hold no harness-id literal, in code or in SQL text.
 *   G6  mode mapping — the scheduled validator accepts every mode a harness
 *       declares and refuses every other one (owner 2026-12-17: a schedule
 *       offers exactly the composer bar's modes), and the harness
 *       mapper never turns two declared modes into the same launch options unless
 *       EQUIVALENT_MODES says why. G6, not G4a, is what catches a mode gap.
 *
 * KNOWN_GAPS is a ratchet (reviewer I-3): each guard asserts EXACTLY the listed
 * violations. A new one fails; a listed one that disappears also fails until it
 * is removed here, in the same change that fixed it.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';

import ts from 'typescript';

import { BODY_AXIS_IDS, type BodyAxisId } from '../../shared/bodyEngineMatrix.js';
import { OWNER_TOGGLEABLE_HARNESS_IDS } from '../../shared/harness-availability.contract.js';
import {
  HARNESS_CAPABILITIES,
  HARNESS_ID_LITERALS,
  type HarnessCapabilities,
  type HarnessPermissionMode,
} from '../../shared/harness-capabilities.contract.js';

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.dirname(SERVER_ROOT);

// ---------------------------------------------------------------------------
// Source scanning helpers
// ---------------------------------------------------------------------------

const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts']);
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

function serverSourceFiles(directory = SERVER_ROOT): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return ['node_modules', '__tests__', 'tests', 'fixtures'].includes(entry.name) ? [] : serverSourceFiles(absolute);
    }
    return SOURCE_EXTENSIONS.has(path.extname(entry.name)) && !TEST_FILE.test(entry.name) ? [absolute] : [];
  });
}

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
}

const relative = (file: string): string => path.relative(REPO_ROOT, file);

// ---------------------------------------------------------------------------
// G3 registration parity
// ---------------------------------------------------------------------------

/** One row per capability registrar: the call that wires a harness, and the matrix cell that must agree. */
const REGISTRARS: ReadonlyArray<{ name: string; declares: (cell: HarnessCapabilities) => boolean }> = [
  { name: 'registerMidTurnInjection', declares: cell => cell.steer.midTurn === 'native' },
];

/** `registrar → harness ids` seen in `files`; a non-literal first argument is reported as `<dynamic>`. */
function registeredIds(files: readonly string[], registrar: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes(registrar)) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === registrar) {
        const first = node.arguments[0];
        const id = first && ts.isStringLiteralLike(first) ? first.text : '<dynamic>';
        found.set(id, [...(found.get(id) ?? []), relative(file)]);
      }
      ts.forEachChild(node, visit);
    };
    visit(parse(file));
  }
  return found;
}

/** G3 violations: every registered id the matrix does not declare, and every declared id with no registration. */
function registrationViolations(files: readonly string[]): string[] {
  const violations: string[] = [];
  for (const { name, declares } of REGISTRARS) {
    const registered = registeredIds(files, name);
    const declared = BODY_AXIS_IDS.filter(id => declares(HARNESS_CAPABILITIES[id]));
    for (const [id, where] of registered) {
      if (!declared.some(d => d === id)) violations.push(`G3:${name}:registered-not-declared:${id}@${where.join(',')}`);
    }
    for (const id of declared) {
      if (!registered.has(id)) violations.push(`G3:${name}:declared-not-registered:${id}`);
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// G4a generic-module rule
// ---------------------------------------------------------------------------

/**
 * Files that serve every harness and must ask the matrix instead of naming one
 * (reviewer I-5: real paths, not folders). A new non-test file in a listed
 * folder fails the completeness test below until it is added here.
 */
const GENERIC_FILES: readonly string[] = Object.freeze([
  'server/modules/session-steer/index.ts',
  'server/modules/session-steer/steer-delivery.ts',
  'server/modules/session-steer/steer-files.ts',
  'server/modules/session-steer/steer-policy.ts',
  'server/modules/session-steer/steer-registry.ts',
  'server/modules/session-steer/steer-run.ts',
  'server/modules/session-steer/steer-service.ts',
  'server/modules/session-steer/steer-text.ts',
  'server/modules/session-steer/steer-view.ts',
  'server/modules/session-steer/steer.routes.ts',
  'server/modules/scheduled-messages/index.ts',
  'server/modules/scheduled-messages/scheduled-messages.dispatch.ts',
  'server/modules/scheduled-messages/scheduled-messages.routes.ts',
  'server/modules/scheduled-messages/scheduled-messages.service.ts',
  'server/modules/database/repositories/message-coordination.db.ts',
  // Attachment admission.
  'server/utils/attachment-helpers.js',
  'server/utils/attachment-inbox.js',
  'server/services/attachment-limits.js',
  'shared/attachment-limits.ts',
]);

/** Folders whose every non-test source file must appear in GENERIC_FILES. */
const GENERIC_FOLDERS: readonly string[] = ['server/modules/session-steer', 'server/modules/scheduled-messages'];

const QUOTED_ID = new RegExp(`'(${HARNESS_ID_LITERALS.join('|')})'`, 'gu');

/** `file:id×count` for every harness id written as a literal, or quoted inside SQL/template text. */
function genericLiteralViolations(files: readonly string[]): string[] {
  const violations: string[] = [];
  for (const file of files) {
    const counts = new Map<string, number>();
    const bump = (id: string) => counts.set(id, (counts.get(id) ?? 0) + 1);
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
        if (HARNESS_ID_LITERALS.some(id => id === node.text)) bump(node.text);
        else for (const match of node.text.matchAll(QUOTED_ID)) bump(match[1]);
      }
      ts.forEachChild(node, visit);
    };
    visit(parse(path.join(REPO_ROOT, file)));
    for (const [id, count] of [...counts].sort()) violations.push(`G4a:${file}:${id}×${count}`);
  }
  return violations;
}

// ---------------------------------------------------------------------------
// G6 mode mapping
// ---------------------------------------------------------------------------

/**
 * Declared modes a harness maps to the same launch options on purpose, with the
 * reason. Anything else that collapses is a silent widening or narrowing.
 */
const EQUIVALENT_MODES: Readonly<Partial<Record<BodyAxisId, ReadonlyArray<readonly [HarnessPermissionMode, HarnessPermissionMode]>>>> = {
  // T-884: without CODEX_ALLOW_FULL_ACCESS, bypassPermissions is capped to the acceptEdits ceiling.
  codex: [['acceptEdits', 'bypassPermissions']],
};

type ModeMapper = (mode: HarnessPermissionMode) => unknown;

/** Harness mappers from a permission mode to launch options (fleet default environment). */
async function modeMappers(): Promise<Partial<Record<BodyAxisId, ModeMapper>>> {
  const codex = await import('../openai-codex.js') as unknown as {
    mapPermissionModeToCodexOptions: (mode: string, env: Record<string, string | undefined>) => unknown;
  };
  return { codex: mode => codex.mapPermissionModeToCodexOptions(mode, {}) };
}

/** Every permission mode any harness may declare (the HarnessPermissionMode union). */
const ALL_PERMISSION_MODES: readonly HarnessPermissionMode[] = ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'];

function mapperViolations(harness: BodyAxisId, mapper: ModeMapper): string[] {
  const modes = HARNESS_CAPABILITIES[harness].permissionModes;
  const allowed = EQUIVALENT_MODES[harness] ?? [];
  const violations: string[] = [];
  for (let i = 0; i < modes.length; i += 1) {
    for (let j = i + 1; j < modes.length; j += 1) {
      const [a, b] = [modes[i], modes[j]];
      if (JSON.stringify(mapper(a)) !== JSON.stringify(mapper(b))) continue;
      const listed = allowed.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
      if (!listed) violations.push(`G6:mapper:${harness}:${[a, b].sort().join('≡')}`);
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Ratchets
// ---------------------------------------------------------------------------

const KNOWN_GAPS = {
  G3: [] as string[],
  // Stage 4 (B-2038) replaced the store's claude-only steer set with a matrix lookup.
  // Reviewer I-5: the identity-only SQL (Claude receipt identity, Codex verdicts) stays as listed debt.
  G4a: [
    'G4a:server/modules/database/repositories/message-coordination.db.ts:claude×3',
    'G4a:server/modules/database/repositories/message-coordination.db.ts:codex×1',
  ],
  G6: [] as string[],
} as const;

describe('B-2038 harness capability parity guards', () => {
  const sources = serverSourceFiles();

  test('G3: registrars agree with the matrix (ratchet)', () => {
    assert.deepEqual(registrationViolations(sources).sort(), [...KNOWN_GAPS.G3].sort());
  });

  test('G3 fails naming the harness and file when a harness is registered without a matrix cell', () => {
    const scratch = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/var/tmp', 'b2038-g3-'));
    try {
      const probe = path.join(scratch, 'probe.ts');
      fs.writeFileSync(probe, "registerMidTurnInjection('opencode', {});\nregisterMidTurnInjection('claude', {});\n"
        + "registerMidTurnInjection('codex', {});\n");
      const violations = registrationViolations([probe]);
      assert.equal(violations.length, 1);
      assert.match(violations[0], /^G3:registerMidTurnInjection:registered-not-declared:opencode@/u);
      assert.match(violations[0], /probe\.ts$/u);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('G4a: every listed generic file exists', () => {
    for (const file of GENERIC_FILES) assert.ok(fs.existsSync(path.join(REPO_ROOT, file)), file);
  });

  test('G4a: every non-test source file in a generic folder is listed', () => {
    for (const folder of GENERIC_FOLDERS) {
      const files = serverSourceFiles(path.join(REPO_ROOT, folder)).map(relative);
      for (const file of files) assert.ok(GENERIC_FILES.includes(file), `${file} is generic but not listed`);
    }
  });

  test('G4a: generic files name no harness (ratchet)', () => {
    assert.deepEqual(genericLiteralViolations(GENERIC_FILES).sort(), [...KNOWN_GAPS.G4a].sort());
  });

  test('G4a fails naming the file and harness for a claude-only line in a generic file', () => {
    const scratch = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/var/tmp', 'b2038-g4a-'));
    try {
      const probe = path.join(scratch, 'probe.ts');
      fs.writeFileSync(probe, "import x from 'claude';\nexport const f = (provider: string) => provider === 'claude';\n"
        + 'export const sql = `WHERE provider = \'codex\'`;\n// a comment about cursor\n');
      assert.deepEqual(genericLiteralViolations([path.relative(REPO_ROOT, probe)]), [
        `G4a:${path.relative(REPO_ROOT, probe)}:claude×1`,
        `G4a:${path.relative(REPO_ROOT, probe)}:codex×1`,
      ]);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('G4b: the literal inventory script counts the same harness ids as the matrix', async () => {
    const script = path.join(REPO_ROOT, 'scripts/harness-literal-inventory.mjs');
    const { HARNESS_IDS } = await import(script) as { HARNESS_IDS: Set<string> };
    assert.deepEqual([...HARNESS_IDS].sort(), [...HARNESS_ID_LITERALS].sort());
  });

  test('I-4: the server reads shared writing from the matrix, not its own harness set', () => {
    const file = path.join(SERVER_ROOT, 'modules/websocket/services/chat-websocket.service.ts');
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /SHARED_WRITING_UNSUPPORTED_PROVIDERS/u);
    assert.match(text, /sharedWritingOf\(provider\) === 'creator_only'/u);
  });

  test('G6: no declared mode collapses into another without a reason (ratchet)', async () => {
    const mappers = await modeMappers();
    const violations = Object.entries(mappers).flatMap(([harness, mapper]) => mapperViolations(harness as BodyAxisId, mapper!));
    assert.deepEqual(violations.sort(), [...KNOWN_GAPS.G6].sort());
  });

  test('G6: the scheduled validator accepts exactly the modes each harness declares', async () => {
    const { scheduledTurnOptions, UNSUPPORTED_PERMISSION_MODE } = await import('../modules/scheduled-messages/scheduled-messages.service.js');
    const violations: string[] = [];
    for (const harness of OWNER_TOGGLEABLE_HARNESS_IDS) {
      const declared: readonly string[] = HARNESS_CAPABILITIES[harness].permissionModes;
      for (const mode of ALL_PERMISSION_MODES) {
        let refusal: string | null = null;
        try {
          scheduledTurnOptions(harness, { permissionMode: mode });
        } catch (error) {
          refusal = (error as Error).message;
        }
        if (declared.includes(mode) && refusal !== null) violations.push(`G6:scheduled-refuses:${harness}:${mode}:${refusal}`);
        if (!declared.includes(mode) && refusal !== UNSUPPORTED_PERMISSION_MODE) {
          violations.push(`G6:scheduled-accepts-undeclared:${harness}:${mode}:${refusal ?? 'accepted'}`);
        }
      }
    }
    assert.deepEqual(violations, []);
  });
});
