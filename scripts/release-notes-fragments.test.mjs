// release-notes-fragments.test.mjs — T-2213 phase 3 acceptance tests: release notes
// and the "What's new" entry travel with each feature commit as one fragment,
// docs/releases/next/<ID>.md. The release builds both from the fragments in G's tree;
// open-next removes only the fragments consumed at G; a warn-first accuracy gate
// flags commits without a fragment or a `Release-Notes: none` trailer.
// Real git repositories in a TMPDIR sandbox.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { TEST_RELEASE_NODE } from './fixtures/release-node-fixture.mjs';
import path from 'node:path';
import test from 'node:test';

import {
    FRAGMENT_DIR, combineWhatsNew, fragmentId, parseFragment, renderReleaseNotes,
} from '../shared/release-note-fragments.js';
import { HIGHLIGHTS_PATH, runWhatsNewGate } from './release-whats-new-gate.mjs';
import { isPublicExportPath } from './operator-gate/export-allow-paths.mjs';
import {
    fragmentsAt, notesAccuracyFindings, PHASE_FUNCTIONS, releaseCandidateProblems, resolveReleaseNotes,
} from './lib/release-orchestrator-phases.mjs';

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

function git(cwd, ...args) {
    const result = spawnSync('git', args, { cwd, env: ENV, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
}

const capture = cwd => (args, { allowFail = false } = {}) => {
    const result = spawnSync('git', args, { cwd, env: ENV, encoding: 'utf8' });
    if (result.status !== 0) {
        if (allowFail) return '';
        throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    }
    return result.stdout.trim();
};

/** A fragment: notes lines and What's-new items. */
function fragment({ notes = ['سطر الملاحظات.', 'The notes line.'], ar = [], en = [] } = {}) {
    const section = (title, lines) => (lines.length ? `## ${title}\n\n${lines.map(line => `- ${line}`).join('\n')}\n\n` : '');
    return `${section('notes', notes)}${section('ar', ar)}${section('en', en)}`;
}

const HIGHLIGHTS = `export interface WhatsNewEntry { ar: readonly string[]; en: readonly string[]; }
export const WHATS_NEW: Readonly<Record<string, WhatsNewEntry>> = {
  '2.3.3.18': { ar: ['قديم.'], en: ['Old.'] },
};
export function getWhatsNew(version: string | null | undefined, language: string): readonly string[] | null {
  if (!version) return null;
  const entry = Object.prototype.hasOwnProperty.call(WHATS_NEW, version) ? WHATS_NEW[version] : undefined;
  if (!entry) return null;
  const items = language.toLowerCase().startsWith('ar') ? entry.ar : entry.en;
  return items.length > 0 ? items : null;
}
`;

function write(repo, file, text) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
}

function commitFiles(repo, message, files = {}, { trailer = null } = {}) {
    for (const [file, text] of Object.entries(files)) write(repo, file, text);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '--allow-empty', '-m', message, ...(trailer ? ['-m', trailer] : []));
    return git(repo, 'rev-parse', 'HEAD');
}

/**
 * base (v2.3.3.18) → c1 feat T-1 (+fragment) → c2 fix B-2 (+fragment) → c3 chore → G=c3;
 * then H: c4 feat T-4 (+fragment, after G).
 */
function sandbox(t) {
    const root = mkdtempSync(path.join(process.env.TMPDIR || '/var/tmp', 'release-fragments-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const repo = path.join(root, 'source');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    const base = commitFiles(repo, 'chore(release): base', { 'package.json': '{"version":"2.3.3.18"}\n',
        [HIGHLIGHTS_PATH]: HIGHLIGHTS });
    git(repo, 'tag', 'v2.3.3.18');
    commitFiles(repo, 'chore(release): open 2.3.3.19 development cycle', { 'package.json': '{"version":"2.3.3.19"}\n',
        'scripts/build-public-installer.mjs': '' });
    const c1 = commitFiles(repo, 'feat(chat): a new button (T-1)', { [`${FRAGMENT_DIR}/T-1.md`]:
        fragment({ notes: ['زر جديد (T-1).', 'A new button (T-1).'], ar: ['زر جديد في الإعدادات.'], en: ['A new button in Settings.'] }) });
    const c2 = commitFiles(repo, 'fix(sync): keep the draft (B-2)', { [`${FRAGMENT_DIR}/B-2.md`]:
        fragment({ notes: ['إصلاح المسودة (B-2).', 'Draft fix (B-2).'] }) });
    const c3 = commitFiles(repo, 'chore: tidy');
    const c4 = commitFiles(repo, 'feat(ui): later work (T-4)', { [`${FRAGMENT_DIR}/T-4.md`]:
        fragment({ notes: ['لاحق.', 'Later.'], ar: ['لاحق.'], en: ['Later.'] }) });
    return { root, repo, base, c1, c2, c3, c4, G: c3, H: c4 };
}

// ── the fragment format ───────────────────────────────────────────────────────

test('T-2213: a fragment holds the notes lines and the What\'s-new items; its name is its ID', () => {
    const parsed = parseFragment(fragment({ notes: ['a', 'b'], ar: ['أ'], en: ['A', 'B\n  continued'] }));
    assert.deepEqual(parsed, { notes: ['a', 'b'], ar: ['أ'], en: ['A', 'B continued'] });
    assert.equal(fragmentId(`${FRAGMENT_DIR}/T-2213.md`), 'T-2213');
    assert.equal(fragmentId(`${FRAGMENT_DIR}/B-1980.md`), 'B-1980');
    assert.equal(fragmentId(`${FRAGMENT_DIR}/README.md`), null, 'not a fragment');
    assert.throws(() => parseFragment('## notes\n\n'), /no notes line/);
    assert.throws(() => parseFragment(fragment({ ar: ['أ'] })), /ar and en/);
    assert.throws(() => parseFragment('## other\n- x\n'), /unknown section/);
});

test('T-2213: the What\'s-new entry is every fragment\'s items, in ID order', () => {
    const entry = combineWhatsNew([
        { id: 'T-9', ar: ['ت٩'], en: ['T9'], notes: ['n'] },
        { id: 'B-2', ar: [], en: [], notes: ['n'] },
        { id: 'T-10', ar: ['ت١٠'], en: ['T10'], notes: ['n'] },
    ]);
    assert.deepEqual(entry, { ar: ['ت٩', 'ت١٠'], en: ['T9', 'T10'] });
});

// ── the release builds the notes and What's new from G's fragments ─────────────

test('T-2213: a G..H fragment is absent from the release body; G\'s fragments are all in it', async (t) => {
    const box = sandbox(t);
    const gitAt = capture(box.repo);
    const fragments = fragmentsAt(gitAt, box.G);
    assert.deepEqual(fragments.map(entry => entry.id), ['B-2', 'T-1']);
    const notes = renderReleaseNotes({ version: '2.3.3.19', date: '2026-12-14', fragments });
    assert.match(notes, /A new button \(T-1\)/);
    assert.match(notes, /Draft fix \(B-2\)/);
    assert.match(notes, /A new button in Settings\./);
    assert.doesNotMatch(notes, /Later/, 'the fragment added after G is not in this release');
    const outDir = path.join(box.root, 'work');
    mkdirSync(outDir);
    const resolved = await resolveReleaseNotes({ runner: { gitCapture: (a, o = {}) => gitAt(a, o), log() {} },
        paths: { sourceRoot: box.repo, worktreeRoot: path.join(box.root, 'none'), workRoot: outDir },
        frozenSha: box.G, version: '2.3.3.19' });
    assert.equal(resolved.source, 'fragments');
    assert.equal(readFileSync(resolved.file, 'utf8'), renderReleaseNotes({ version: '2.3.3.19',
        date: git(box.repo, 'log', '-1', '--format=%cs', box.G), fragments }));
});

test('T-2213: a hand-written docs/releases/<v>.md in the frozen tree still wins (legacy)', async (t) => {
    const box = sandbox(t);
    const frozen = path.join(box.root, 'frozen');
    write(frozen, 'docs/releases/2.3.3.19.md', '# hand written\n');
    const resolved = await resolveReleaseNotes({ runner: { gitCapture: capture(box.repo), log() {} },
        paths: { sourceRoot: box.repo, worktreeRoot: frozen, workRoot: box.root }, frozenSha: box.G, version: '2.3.3.19' });
    assert.equal(resolved.source, 'legacy');
    assert.equal(resolved.file, path.join(frozen, 'docs/releases/2.3.3.19.md'));
});

test('T-2213: the What\'s-new gate and the release candidate check read the fragments at the ref', async (t) => {
    const box = sandbox(t);
    const run = (cmd, args) => spawnSync(cmd, args, { env: ENV, encoding: 'utf8' });
    const counts = await runWhatsNewGate({ sourceRoot: box.repo, ref: box.G, version: '2.3.3.19', run, log() {} });
    assert.deepEqual(counts, { version: '2.3.3.19', ar: 1, en: 1 });
    assert.deepEqual(await releaseCandidateProblems({ git: capture(box.repo), sha: box.G, version: '2.3.3.19' }), []);
    const bare = await releaseCandidateProblems({ git: capture(box.repo), sha: box.base, version: '2.3.3.18' });
    assert.match(bare.join('\n'), /release notes are missing/);
    assert.match(bare.join('\n'), /install file builder is missing/, 'an older commit cannot ship the install files (ADR-277)');
});

// ── open-next consumes only G's fragments ───────────────────────────────────────

function openNextCtx(box, calls) {
    const runner = {
        dryRun: false,
        gitCapture: (args, opts = {}) => capture(opts.cwd ?? box.repo)(args, opts),
        log: line => calls.push({ log: line }),
        async exec(command, args, options = {}) {
            calls.push({ command, args });
            if (command === TEST_RELEASE_NODE.path) { // the version bump script
                write(box.repo, 'package.json', '{"version":"2.3.3.20"}\n');
                write(box.repo, 'package-lock.json', '{"version":"2.3.3.20"}\n');
                return { status: 0, stdout: '', stderr: '' };
            }
            const result = spawnSync(command, args, { cwd: options.cwd ?? box.repo, env: ENV, encoding: 'utf8' });
            if (result.status !== 0 && !options.allowFail) throw new Error(`${command} ${args.join(' ')}: ${result.stderr}`);
            return { status: result.status, stdout: result.stdout, stderr: result.stderr };
        },
    };
    const notes = path.join(box.root, 'release-notes.md');
    writeFileSync(notes, '# generated notes\n');
    return { runner, paths: { sourceRoot: box.repo, workRoot: box.root, worktreeRoot: path.join(box.root, 'none') },
        frozenSha: box.G, version: '2.3.3.19', dryRun: false, notesFile: notes, releaseNode: TEST_RELEASE_NODE };
}

test('T-2213: open-next removes the fragments consumed at G; a G..H fragment survives into the next version', async (t) => {
    const box = sandbox(t);
    write(box.repo, 'package-lock.json', '{"version":"2.3.3.19"}\n');
    commitFiles(box.repo, 'chore: lockfile');
    const calls = [];
    await PHASE_FUNCTIONS['open-next'](openNextCtx(box, calls));
    assert.match(git(box.repo, 'log', '-1', '--format=%s'), /open 2\.3\.3\.20 development cycle/);
    const tracked = git(box.repo, 'ls-tree', '--name-only', 'HEAD', `${FRAGMENT_DIR}/`).split('\n');
    assert.deepEqual(tracked, [`${FRAGMENT_DIR}/T-4.md`], 'only the G..H fragment is left');
    assert.equal(existsSync(path.join(box.repo, FRAGMENT_DIR, 'T-1.md')), false);
    assert.equal(git(box.repo, 'show', 'HEAD:docs/releases/2.3.3.19.md'), '# generated notes');
    assert.equal(git(box.repo, 'status', '--porcelain'), '', 'nothing else staged or left over');
});

test('T-2213: another session\'s uncommitted edits survive open-next byte for byte', async (t) => {
    const box = sandbox(t);
    write(box.repo, 'package-lock.json', '{"version":"2.3.3.19"}\n');
    commitFiles(box.repo, 'chore: lockfile');
    const edited = `${fragment({ notes: ['edited by another session'] })}‏ trailing bytes\n`;
    write(box.repo, `${FRAGMENT_DIR}/T-1.md`, edited);
    write(box.repo, HIGHLIGHTS_PATH, `${HIGHLIGHTS}// another session's uncommitted edit\n`);
    write(box.repo, `${FRAGMENT_DIR}/T-77.md`, fragment({ notes: ['new and untracked'] }));
    const calls = [];
    await PHASE_FUNCTIONS['open-next'](openNextCtx(box, calls));
    assert.equal(readFileSync(path.join(box.repo, FRAGMENT_DIR, 'T-1.md'), 'utf8'), edited);
    assert.equal(readFileSync(path.join(box.repo, HIGHLIGHTS_PATH), 'utf8'), `${HIGHLIGHTS}// another session's uncommitted edit\n`);
    assert.equal(readFileSync(path.join(box.repo, FRAGMENT_DIR, 'T-77.md'), 'utf8'), fragment({ notes: ['new and untracked'] }));
    assert.ok(calls.some(call => /kept .*T-1\.md.*uncommitted/.test(call.log ?? '')), 'it warns instead of deleting');
    assert.equal(git(box.repo, 'ls-tree', '--name-only', 'HEAD', `${FRAGMENT_DIR}/T-1.md`), `${FRAGMENT_DIR}/T-1.md`,
        'T-1 stays tracked');
});

test('T-2213: a consumed fragment edited in G..H is kept with a warning, not deleted', async (t) => {
    const box = sandbox(t);
    write(box.repo, 'package-lock.json', '{"version":"2.3.3.19"}\n');
    commitFiles(box.repo, 'docs: refine T-1 notes', { [`${FRAGMENT_DIR}/T-1.md`]: fragment({ notes: ['refined'] }) });
    const calls = [];
    await PHASE_FUNCTIONS['open-next'](openNextCtx(box, calls));
    assert.equal(git(box.repo, 'show', `HEAD:${FRAGMENT_DIR}/T-1.md`), fragment({ notes: ['refined'] }).trim());
    assert.ok(calls.some(call => /kept .*T-1\.md.*edited after the release commit/.test(call.log ?? '')));
    assert.equal(git(box.repo, 'ls-tree', '--name-only', 'HEAD', `${FRAGMENT_DIR}/B-2.md`), '', 'the untouched B-2 is consumed');
});

test('T-2213: a dry-run open-next only prints its removals', async (t) => {
    const box = sandbox(t);
    const calls = [];
    const ctx = openNextCtx(box, calls);
    const exec = ctx.runner.exec;
    ctx.runner.exec = async (command, args, options = {}) => (options.mutating
        ? (calls.push({ skipped: [command, ...args].join(' ') }), { status: 0, stdout: '', stderr: '' })
        : exec(command, args, options));
    ctx.dryRun = true;
    await PHASE_FUNCTIONS['open-next'](ctx);
    assert.ok(calls.some(call => /git rm .*T-1\.md/.test(call.skipped ?? '')));
    assert.equal(existsSync(path.join(box.repo, FRAGMENT_DIR, 'T-1.md')), true);
});

// ── the notes accuracy gate (warn in the first cycle) ───────────────────────────

test('T-2213: the trailer gate flags a commit with neither a fragment nor a Release-Notes: none trailer', (t) => {
    const box = sandbox(t);
    const bare = commitFiles(box.repo, 'feat(api): undocumented change (T-5)');
    const opted = commitFiles(box.repo, 'fix(api): internal only (B-6)', {}, { trailer: 'Release-Notes: none' });
    commitFiles(box.repo, 'test: more tests');
    commitFiles(box.repo, 'docs: a doc');
    const head = commitFiles(box.repo, 'chore: x', { [`${FRAGMENT_DIR}/T-99.md`]: fragment() });
    const findings = notesAccuracyFindings(capture(box.repo), 'v2.3.3.18', head);
    assert.deepEqual(findings.commits.map(entry => entry.sha), [bare]);
    assert.match(findings.commits[0].subject, /undocumented change/);
    assert.ok(!findings.commits.some(entry => entry.sha === opted));
    assert.deepEqual(findings.fragments, ['T-99'], 'a fragment whose ID no commit subject names');
});

test('T-2213: the fragments ship in the public export (the public build reads them); released notes do not', () => {
    assert.equal(isPublicExportPath(`${FRAGMENT_DIR}/T-2213.md`), true);
    assert.equal(isPublicExportPath(`${FRAGMENT_DIR}/README.md`), true);
    assert.equal(isPublicExportPath('docs/releases/2.3.3.18.md'), false);
    assert.equal(isPublicExportPath('shared/release-note-fragments.js'), true, 'the client imports the parser');
});
