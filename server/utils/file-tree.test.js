import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';

import {
    FILE_TREE_TOO_LARGE,
    MAX_FILE_TREE_ENTRIES,
    buildProjectFileTreeResponse,
    createFileTreeBudget,
    getFileTree,
} from './file-tree.js';

// T-1896: entry cap shared across branches, streamed reads, no descent into
// absolute system directories. Fixtures live under /var/tmp (never tmpfs).
const fixtureRoot = fs.mkdtempSync(path.join('/var/tmp', 't1896-tree-'));
after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));

function makeFiles(dir, count, prefix = 'f') {
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < count; i += 1) fs.writeFileSync(path.join(dir, `${prefix}${i}`), '');
}

function countItems(items) {
    return items.reduce((sum, item) => sum + 1 + (item.children ? countItems(item.children) : 0), 0);
}

const exactDir = path.join(fixtureRoot, 'exact');
const overDir = path.join(fixtureRoot, 'over');
makeFiles(exactDir, MAX_FILE_TREE_ENTRIES);
makeFiles(overDir, MAX_FILE_TREE_ENTRIES + 1);

test('exactly MAX_FILE_TREE_ENTRIES entries returns 200 with the full tree', async () => {
    const { status, body } = await buildProjectFileTreeResponse(exactDir);
    assert.equal(status, 200);
    assert.equal(body.length, MAX_FILE_TREE_ENTRIES);
});

test('MAX_FILE_TREE_ENTRIES + 1 entries returns the fixed 413 contract', async () => {
    const { status, body } = await buildProjectFileTreeResponse(overDir);
    assert.equal(status, 413);
    assert.deepEqual(body, {
        error: 'Project file tree is too large to display',
        code: FILE_TREE_TOO_LARGE,
        limit: MAX_FILE_TREE_ENTRIES,
    });
});

test('the budget is shared across sibling branches', async () => {
    const dir = path.join(fixtureRoot, 'branches');
    makeFiles(path.join(dir, 'a'), 3);
    makeFiles(path.join(dir, 'b'), 3);
    // 2 directories + 6 files = 8 entries.
    const ok = await buildProjectFileTreeResponse(dir, 8);
    assert.equal(ok.status, 200);
    assert.equal(countItems(ok.body), 8);
    const tooLarge = await buildProjectFileTreeResponse(dir, 7);
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.body.limit, 7);
});

test('ignored directories such as node_modules are not counted', async () => {
    const dir = path.join(fixtureRoot, 'ignored');
    makeFiles(path.join(dir, 'node_modules', 'pkg'), 50);
    makeFiles(dir, 2, 'src');
    const budget = createFileTreeBudget(2);
    const items = await getFileTree(dir, 10, 0, true, budget);
    assert.deepEqual(items.map((item) => item.name).sort(), ['src0', 'src1']);
    assert.equal(budget.value, 2);
});

test('an exhausted budget stops later directory reads', async () => {
    const budget = createFileTreeBudget(1);
    budget.value = 2;
    budget.exhausted = true;
    await assert.rejects(getFileTree(exactDir, 1, 0, true, budget), { code: FILE_TREE_TOO_LARGE });
});

test('absolute system directories are listed but not descended into', async () => {
    const items = await getFileTree('/', 1, 0, false);
    const proc = items.find((item) => item.path === '/proc');
    assert.ok(proc, '/proc should be listed');
    assert.equal(proc.children, undefined);
    const etc = items.find((item) => item.path === '/etc');
    assert.equal(etc?.children, undefined);
});

test('a relative proc directory inside a project is descended normally', async () => {
    const dir = path.join(fixtureRoot, 'project-with-proc');
    makeFiles(path.join(dir, 'proc'), 2);
    const items = await getFileTree(dir, 10, 0, true, createFileTreeBudget());
    const proc = items.find((item) => item.name === 'proc');
    assert.equal(proc?.children?.length, 2);
});

test('folder suggestions (no budget) are not capped', async () => {
    const items = await getFileTree(overDir, 1, 0, false);
    assert.equal(items.length, MAX_FILE_TREE_ENTRIES + 1);
});

// Agent worktree checkouts under .claude/worktrees and release copies under
// .releases are whole duplicates of the repo; they must not eat the budget.
const duplicatesDir = path.join(fixtureRoot, 'duplicates');
makeFiles(path.join(duplicatesDir, '.claude', 'worktrees', 'agent-a'), MAX_FILE_TREE_ENTRIES);
makeFiles(path.join(duplicatesDir, '.releases', 'v1'), MAX_FILE_TREE_ENTRIES);
fs.writeFileSync(path.join(duplicatesDir, '.claude', 'settings.json'), '{}');
makeFiles(path.join(duplicatesDir, '.claude', 'agents'), 1, 'agent');
makeFiles(path.join(duplicatesDir, 'docs', 'worktrees'), 2, 'note');
makeFiles(path.join(duplicatesDir, 'src'), 3);

test('.claude/worktrees and .releases are skipped; the rest of .claude and other worktrees dirs stay', async () => {
    const { status, body } = await buildProjectFileTreeResponse(duplicatesDir);
    assert.equal(status, 200);
    assert.ok(!body.some((item) => item.name === '.releases'), '.releases must be skipped');
    const claude = body.find((item) => item.name === '.claude');
    assert.deepEqual(claude?.children?.map((item) => item.name), ['agents', 'settings.json']);
    const docs = body.find((item) => item.name === 'docs');
    assert.equal(docs?.children?.[0]?.name, 'worktrees');
    assert.equal(docs.children[0].children.length, 2);
    // .claude+agents+agent0+settings.json, docs+worktrees+2 notes, src+3 files.
    assert.equal(countItems(body), 12);
});

test('the partial listing skips .claude/worktrees and .releases too', async () => {
    const { buildPartialProjectFileTreeResponse } = await import('./file-tree-partial.js');
    const { body } = await buildPartialProjectFileTreeResponse(duplicatesDir);
    const names = JSON.stringify(body);
    assert.ok(!names.includes('.releases'));
    assert.ok(!names.includes('agent-a'));
    assert.ok(names.includes('settings.json'));
    assert.ok(names.includes(path.join('docs', 'worktrees', 'note1')));
});

// Tool output, local backups, alternate worktree roots, venvs with custom
// names and Next.js backup builds are skipped by name; look-alikes stay.
const toolOutputDir = path.join(fixtureRoot, 'tool-output');
const skippedNames = [
    '.artifacts', '.nassaj-local-preview', '.worktrees', '.backups', '.codex-tasks', 'graphify-out',
    '.venv-test', 'venv-py312', '.next.old.1', '.next.bak.2026',
];
for (const name of skippedNames) makeFiles(path.join(toolOutputDir, name), 5);
makeFiles(path.join(toolOutputDir, 'docs', 'artifacts'), 1, 'a');
makeFiles(path.join(toolOutputDir, 'src'), 1, 'graphify.ts');
makeFiles(path.join(toolOutputDir, 'nextjs'), 1, 'n');

test('tool output, backups, custom-named venvs and .next.* builds are skipped', async () => {
    const { status, body } = await buildProjectFileTreeResponse(toolOutputDir);
    assert.equal(status, 200);
    const names = body.map((item) => item.name);
    for (const name of skippedNames) assert.ok(!names.includes(name), `${name} must be skipped`);
    assert.deepEqual(names, ['docs', 'nextjs', 'src']);
    const docs = body.find((item) => item.name === 'docs');
    assert.equal(docs.children[0].name, 'artifacts');
    assert.equal(docs.children[0].children.length, 1);
    assert.equal(body.find((item) => item.name === 'src').children[0].name, 'graphify.ts0');
});

// Server build output and dated/backup build copies are skipped like `dist`.
const buildCopiesDir = path.join(fixtureRoot, 'build-copies');
const buildCopyNames = ['dist-server', 'dist-server.rollback-2.3.0.8', 'dist-server.bak-previous',
    'dist.rollback-2.3.0.8', 'dist.atomic.predeploy-previous-1-abc'];
for (const name of buildCopyNames) makeFiles(path.join(buildCopiesDir, name), 5);
makeFiles(path.join(buildCopiesDir, 'distribution'), 1, 'd');
makeFiles(path.join(buildCopiesDir, 'src'), 1, 'dist-utils.ts');

test('dist-server and dist./dist-server. build copies are skipped; look-alikes stay', async () => {
    const { status, body } = await buildProjectFileTreeResponse(buildCopiesDir);
    assert.equal(status, 200);
    assert.deepEqual(body.map((item) => item.name), ['distribution', 'src']);
    assert.equal(body[0].children.length, 1);
    assert.equal(body[1].children[0].name, 'dist-utils.ts0');
});
