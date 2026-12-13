/**
 * ADR-156 WI-13 (T-1728) — what the write-free plan (qa-critic H1) must refuse.
 *
 * `planDirection` promises that "every reason the write could stop half way is
 * decided here, before its first byte". These tests hold it to that promise
 * with obstacles on the real filesystem, and check that the refusal really
 * comes before any write.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
    existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, statfsSync, symlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { applySourceManifest, planSourceManifest, rollbackSourceManifest } from './source-update-activation.mjs';

function scratchParent() {
    const candidate = process.env.TMPDIR || '/var/tmp';
    try { if (Number(statfsSync(candidate).type) !== 0x01021994) return candidate; } catch { /* default below */ }
    return '/var/tmp';
}

/** original: a.txt; target: a.txt modified and added.txt added. */
function repository(t) {
    const root = mkdtempSync(path.join(scratchParent(), 'nassaj-plan-gaps-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'test');
    writeFileSync(path.join(root, 'a.txt'), 'a-original\n');
    git('add', '-A'); git('commit', '-q', '-m', 'original');
    const originalHead = git('rev-parse', 'HEAD');
    writeFileSync(path.join(root, 'a.txt'), 'a-target\n');
    writeFileSync(path.join(root, 'added.txt'), 'added\n');
    git('add', '-A'); git('commit', '-q', '-m', 'target');
    const targetCommit = git('rev-parse', 'HEAD');
    git('reset', '-q', '--hard', originalHead);
    return { root, originalHead, targetCommit };
}

test('a directory holding a foreign file where the release installs a file is refused by the plan', (t) => {
    const repo = repository(t);
    mkdirSync(path.join(repo.root, 'added.txt'));
    writeFileSync(path.join(repo.root, 'added.txt', 'foreign'), 'x');
    assert.throws(() => planSourceManifest({ projectRoot: repo.root, ...repo }), /path is occupied: added\.txt/);
});

/*
 * B-1128 (found by this test, T-1728). An EMPTY directory at a path the release
 * adds as a file used to pass the plan: nothing schedules an empty directory
 * for removal, so the apply wrote a.txt, then `renameSync` onto 'added.txt'
 * failed with EISDIR and leaked its temporary. `firstOccupant` now counts an
 * empty directory as an occupant, so the plan refuses before any write.
 */
test('an empty directory where the release installs a file is refused before any write', (t) => {
    const repo = repository(t);
    mkdirSync(path.join(repo.root, 'added.txt'));
    let planned = null;
    try { planned = planSourceManifest({ projectRoot: repo.root, ...repo }); } catch (error) { planned = error; }
    if (!(planned instanceof Error)) {
        let applied = null;
        try { applySourceManifest({ projectRoot: repo.root, ...repo }); } catch (error) { applied = error; }
        const written = readFileSync(path.join(repo.root, 'a.txt'), 'utf8') === 'a-target\n';
        const leaked = existsSync(path.join(repo.root, `added.txt.nassaj-update-${process.pid}`));
        assert.fail(`the plan accepted it; apply then failed (${applied?.code || applied?.message}) `
            + `after writing a.txt=${written}, leaking its temporary=${leaked}`);
    }
    assert.equal(readFileSync(path.join(repo.root, 'a.txt'), 'utf8'), 'a-original\n');
});

/*
 * ADR-252 S2 (T-2193): the in-gate per-path CAS and the apply are batched, so
 * the number of git processes does not grow with the number of changed paths.
 * A wrapper first on PATH counts every `git` the module spawns.
 */
function countingGit(t) {
    const directory = mkdtempSync(path.join(scratchParent(), 'nassaj-git-count-'));
    const log = path.join(directory, 'calls.log');
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(path.join(directory, 'git'), `#!/bin/sh\nprintf '%s\\n' "$1" >> '${log}'\nexec '${real}' "$@"\n`,
        { mode: 0o755 });
    const previous = process.env.PATH;
    process.env.PATH = `${directory}:${previous}`;
    t.after(() => { process.env.PATH = previous; rmSync(directory, { recursive: true, force: true }); });
    return (body) => {
        writeFileSync(log, '');
        const result = body();
        return { result, calls: readFileSync(log, 'utf8').split('\n').filter(Boolean) };
    };
}

const ODD = 'odd "name"\nwith\\line.txt';

/**
 * 500 changed paths: 200 modified (one executable, one with quotes, a newline
 * and a backslash in its name), 150 added under new directories, 149 removed,
 * and one retargeted symlink.
 */
function largeRepository(t) {
    const root = mkdtempSync(path.join(scratchParent(), 'nassaj-plan-batch-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const write = (name, content, mode = 0o644) => {
        mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        writeFileSync(path.join(root, name), content, { mode });
    };
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'test');
    for (let index = 0; index < 199; index += 1) write(`kept/m${index}.txt`, `modified-${index}-original\n`);
    write(ODD, 'odd-original\n');
    write('bin/run.sh', '#!/bin/sh\necho original\n', 0o755);
    for (let index = 0; index < 149; index += 1) write(`gone/r${index}.txt`, `removed-${index}\n`);
    write('stable.txt', 'never changes\n');
    symlinkSync('kept/m0.txt', path.join(root, 'link'));
    git('add', '-A'); git('commit', '-q', '-m', 'original');
    const originalHead = git('rev-parse', 'HEAD');
    for (let index = 0; index < 198; index += 1) write(`kept/m${index}.txt`, `modified-${index}-target\n`);
    write(ODD, 'odd-target\n');
    write('bin/run.sh', '#!/bin/sh\necho target\n', 0o755);
    for (let index = 0; index < 149; index += 1) rmSync(path.join(root, `gone/r${index}.txt`));
    for (let index = 0; index < 150; index += 1) write(`new/d${index % 7}/a${index}.txt`, `added-${index}\n`);
    rmSync(path.join(root, 'link')); symlinkSync('kept/m1.txt', path.join(root, 'link'));
    git('add', '-A'); git('commit', '-q', '-m', 'target');
    const targetCommit = git('rev-parse', 'HEAD');
    git('reset', '-q', '--hard', originalHead);
    const status = () => git('status', '--porcelain', '--untracked-files=all');
    return { root, originalHead, targetCommit, git, status };
}

test('S2: 500 changed paths are planned with at most 4 git processes', (t) => {
    const repo = largeRepository(t);
    const measure = countingGit(t);
    const { result, calls } = measure(() => planSourceManifest({ projectRoot: repo.root, ...repo }));
    assert.equal(result.paths, 500);
    t.diagnostic(`plan: ${calls.length} git processes (${calls.join(' ')})`);
    assert.ok(calls.length <= 4, `plan spawned ${calls.length} git processes: ${calls.join(' ')}`);
});

test('S2: 500 changed paths apply and roll back with a constant number of git processes', (t) => {
    const repo = largeRepository(t);
    const measure = countingGit(t);
    const forward = measure(() => applySourceManifest({ projectRoot: repo.root, ...repo }));
    assert.equal(forward.result.paths, 500);
    assert.equal(repo.git('rev-parse', 'HEAD'), repo.targetCommit);
    assert.equal(repo.status(), '', 'worktree and index equal the target exactly');
    assert.equal(readlinkSync(path.join(repo.root, 'link')), 'kept/m1.txt');
    assert.equal(statSync(path.join(repo.root, 'bin/run.sh')).mode & 0o777, 0o755);
    assert.equal(readFileSync(path.join(repo.root, ODD), 'utf8'), 'odd-target\n');
    assert.ok(forward.calls.length <= 9, `apply spawned ${forward.calls.length}: ${forward.calls.join(' ')}`);
    const back = measure(() => rollbackSourceManifest({ projectRoot: repo.root, ...repo }));
    assert.equal(repo.git('rev-parse', 'HEAD'), repo.originalHead);
    assert.equal(repo.status(), '', 'the rollback restores the original exactly');
    assert.equal(existsSync(path.join(repo.root, 'new')), false, 'added directories are removed again');
    assert.ok(back.calls.length <= 9, `rollback spawned ${back.calls.length}: ${back.calls.join(' ')}`);
    t.diagnostic(`apply: ${forward.calls.length} (${forward.calls.join(' ')}); rollback: ${back.calls.length}`);
    assert.deepEqual(back.calls, forward.calls, 'both directions take the same batched path');
});

for (const [label, tamper, refusal] of [
    ['a worktree', (repo) => writeFileSync(path.join(repo.root, 'kept/m150.txt'), 'foreign\n'), /Source activation CAS mismatch: kept\/m150\.txt$/],
    ['a symlink', (repo) => { rmSync(path.join(repo.root, 'link')); symlinkSync('elsewhere', path.join(repo.root, 'link')); },
        /Source activation CAS mismatch: link$/],
    ['an index', (repo) => {
        writeFileSync(path.join(repo.root, 'gone/r7.txt'), 'staged foreign\n');
        repo.git('add', 'gone/r7.txt');
        writeFileSync(path.join(repo.root, 'gone/r7.txt'), 'removed-7\n');
    }, /Source activation index CAS mismatch: gone\/r7\.txt$/],
]) {
    test(`S2: ${label} CAS mismatch among 500 paths refuses before any write`, (t) => {
        const repo = largeRepository(t);
        tamper(repo);
        const before = repo.status();
        let wrote = false;
        assert.throws(() => applySourceManifest({ projectRoot: repo.root, ...repo, beforeWrite: () => { wrote = true; } }), refusal);
        assert.equal(wrote, false);
        assert.equal(repo.status(), before, 'not one path, the index or the branch moved');
        assert.equal(repo.git('rev-parse', 'HEAD'), repo.originalHead);
        assert.equal(readFileSync(path.join(repo.root, 'kept/m0.txt'), 'utf8'), 'modified-0-original\n');
    });
}
