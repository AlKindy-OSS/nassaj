#!/usr/bin/env node
// harness-literal-inventory.mjs — B-2038 guard G4b, the harness-literal ratchet.
//
// Counts, per file and harness id, the comparisons that special-case a harness
// by name (`provider === 'claude'`, `case 'codex':`) in non-test code outside
// the provider folders. The committed baseline is debt, not approval: a count
// may only fall. The definition (roots, exclusions, what counts) lives here.
//
//   node scripts/harness-literal-inventory.mjs            check against the baseline
//   node scripts/harness-literal-inventory.mjs --update   lower the baseline; refuses any increase
//   --root <dir>                                          scan another checkout (tests)
//
// A new comparison should ask the capability matrix
// (shared/harness-capabilities.contract.ts) instead. Keys are file + id
// multisets, never line numbers, so moving code does not churn the baseline.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/** The baseline, relative to the scanned root. */
export const INVENTORY_PATH = 'server/shared/harness-literal-inventory.json';

/** Harness ids: HARNESS_ID_LITERALS of the capability matrix (the server guard asserts they match). */
export const HARNESS_IDS = new Set([
  'claude', 'opencode', 'codex', 'antigravity', 'cursor', 'dsh', 'agy', 'glm', 'deepseek', 'sakana',
]);
const SCAN_ROOTS = ['server', 'src', 'shared'];
/** Folders that belong to one harness, where naming it is the point. */
const PROVIDER_FOLDERS = ['server/modules/providers/list/'];
const SKIPPED_DIRECTORIES = new Set(['node_modules', '__tests__', 'tests', 'fixtures', '__fixtures__']);
const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const EQUALITY = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
]);

const harnessLiteral = node => (ts.isStringLiteralLike(node) && HARNESS_IDS.has(node.text) ? node.text : null);

/** `{ id: count }` of harness-id comparisons in one source text. */
export function scanSource(fileName, text) {
  const counts = {};
  const bump = id => { counts[id] = (counts[id] ?? 0) + 1; };
  const visit = node => {
    if (ts.isBinaryExpression(node) && EQUALITY.has(node.operatorToken.kind)) {
      const id = harnessLiteral(node.left) ?? harnessLiteral(node.right);
      if (id) bump(id);
    } else if (ts.isCaseClause(node)) {
      const id = harnessLiteral(node.expression);
      if (id) bump(id);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true));
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

function sourceFiles(root, directory) {
  const absolute = path.join(root, directory);
  if (!fs.existsSync(absolute)) return [];
  return fs.readdirSync(absolute, { withFileTypes: true }).flatMap(entry => {
    const relative = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) return SKIPPED_DIRECTORIES.has(entry.name) ? [] : sourceFiles(root, relative);
    if (!SOURCE_EXTENSIONS.has(path.extname(entry.name)) || TEST_FILE.test(entry.name)) return [];
    return PROVIDER_FOLDERS.some(folder => relative.startsWith(folder)) ? [] : [relative];
  });
}

/** `{ file: { id: count } }` for every scanned file with at least one comparison. */
export function scanTree(root) {
  const inventory = {};
  for (const file of SCAN_ROOTS.flatMap(directory => sourceFiles(root, directory)).sort()) {
    const counts = scanSource(file, fs.readFileSync(path.join(root, file), 'utf8'));
    if (Object.keys(counts).length) inventory[file] = counts;
  }
  return inventory;
}

/** Increases (new debt) and decreases (stale baseline) between two inventories, as `file:id before→after`. */
export function compareInventory(baseline, current) {
  const increases = [];
  const decreases = [];
  const files = [...new Set([...Object.keys(baseline), ...Object.keys(current)])].sort();
  for (const file of files) {
    const ids = [...new Set([...Object.keys(baseline[file] ?? {}), ...Object.keys(current[file] ?? {})])].sort();
    for (const id of ids) {
      const before = baseline[file]?.[id] ?? 0;
      const after = current[file]?.[id] ?? 0;
      if (after > before) increases.push(`${file}:${id} ${before}→${after}`);
      if (after < before) decreases.push(`${file}:${id} ${before}→${after}`);
    }
  }
  return { increases, decreases };
}

function readBaseline(root) {
  const file = path.join(root, INVENTORY_PATH);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).files : null;
}

function writeBaseline(root, inventory) {
  const file = path.join(root, INVENTORY_PATH);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = { description: 'B-2038 G4b: harness-id comparisons per file; regenerate with scripts/harness-literal-inventory.mjs --update', files: inventory };
  fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
}

function parseArgs(argv) {
  const rootAt = argv.indexOf('--root');
  return { update: argv.includes('--update'), root: rootAt >= 0 ? path.resolve(argv[rootAt + 1]) : path.resolve(import.meta.dirname, '..') };
}

/** CLI entry; returns the exit code. */
export function main(argv) {
  const { update, root } = parseArgs(argv);
  const current = scanTree(root);
  const baseline = readBaseline(root);
  const { increases, decreases } = compareInventory(baseline ?? {}, current);
  if (update) {
    if (baseline && increases.length) {
      console.error(`harness-literal-inventory: refusing --update; new harness-id comparisons (ask the capability matrix instead):\n  ${increases.join('\n  ')}`);
      return 1;
    }
    writeBaseline(root, current);
    return 0;
  }
  if (!baseline) {
    console.error(`harness-literal-inventory: ${INVENTORY_PATH} is missing`);
    return 1;
  }
  if (increases.length) console.error(`harness-literal-inventory: new harness-id comparisons (ask shared/harness-capabilities.contract.ts instead):\n  ${increases.join('\n  ')}`);
  if (decreases.length) console.error(`harness-literal-inventory: the baseline is stale (debt fell); run with --update:\n  ${decreases.join('\n  ')}`);
  return increases.length || decreases.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
