import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import test, { mock } from 'node:test';

import { bindSessionWorkspace, createSessionWorkspace, resolveSessionWorkspace } from './session-workspace-overlay.js';

// B-1835: core.hooksPath is relative (husky's `.husky/_`) and that directory is
// generated + gitignored, so a fresh linked worktree has no hooks at all.

const STUB_COMMIT_MSG = [
  '#!/bin/sh',
  '# Stub of the husky dispatcher: reject any message line over 100 characters.',
  'if awk \'length($0) > 100 { found = 1 } END { exit found ? 0 : 1 }\' "$1"; then',
  '  echo "commit-msg: line exceeds 100 characters" >&2',
  '  exit 1',
  'fi',
  '',
].join('\n');

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

function huskyFixture() {
  const repo = fs.mkdtempSync(path.join('/var/tmp', 'nassaj-overlay-hooks-'));
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Overlay Test');
  git(repo, 'config', 'user.email', 'overlay@example.test');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.husky/_\n');
  fs.mkdirSync(path.join(repo, '.husky', '_'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.husky', 'commit-msg'), 'npx commitlint --edit $1\n');
  fs.writeFileSync(path.join(repo, '.husky', '_', '.gitignore'), '*');
  fs.writeFileSync(path.join(repo, '.husky', '_', 'commit-msg'), STUB_COMMIT_MSG, { mode: 0o755 });
  git(repo, 'config', 'core.hooksPath', '.husky/_');
  git(repo, 'add', '.gitignore', '.husky/commit-msg');
  git(repo, 'commit', '-m', 'chore: baseline');
  return repo;
}

function cleanup(repo) {
  try {
    git(repo, 'worktree', 'prune');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

function commitWithMessage(cwd, message) {
  fs.writeFileSync(path.join(cwd, `change-${Date.now()}-${Math.random()}.txt`), 'x\n');
  execFileSync('git', ['-C', cwd, 'add', '-A'], { encoding: 'utf8' });
  return spawnSync('git', ['-C', cwd, 'commit', '-F', '-'], { input: message, encoding: 'utf8' });
}

const LONG_BODY = `fix: short subject\n\n${'a'.repeat(198)}\n`;

test('B-1835: a commit inside a new overlay runs the repository commit-msg hook', () => {
  const repo = huskyFixture();
  try {
    const overlay = createSessionWorkspace({ projectPath: repo, launchKey: 'launch-hooks' });
    const rejected = commitWithMessage(overlay.cwd, LONG_BODY);
    assert.notEqual(rejected.status, 0, `long body line must be rejected; stdout=${rejected.stdout}`);
    assert.match(rejected.stderr, /exceeds 100 characters/);

    const accepted = commitWithMessage(overlay.cwd, 'fix: short subject\n\nshort body\n');
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(git(overlay.cwd, 'status', '--porcelain'), '', 'hook copy must not show as untracked');
    assert.equal(git(repo, 'config', '--get', 'core.hooksPath'), '.husky/_', 'shared config is untouched');
  } finally {
    cleanup(repo);
  }
});

test('B-1835: resuming an overlay whose hooks directory is missing restores it', () => {
  const repo = huskyFixture();
  try {
    const overlay = createSessionWorkspace({ projectPath: repo, launchKey: 'launch-resume' });
    fs.rmSync(path.join(overlay.cwd, '.husky', '_'), { recursive: true, force: true });
    // Bind so the session alias exists, then resume through the resolver.
    bindSessionWorkspace({ projectPath: repo, launchKey: 'launch-resume', sessionId: 'session-resume' });
    resolveSessionWorkspace({ projectPath: repo, sessionId: 'session-resume' });
    const rejected = commitWithMessage(overlay.cwd, LONG_BODY);
    assert.notEqual(rejected.status, 0, 'resumed overlay must run the hook again');
  } finally {
    cleanup(repo);
  }
});

test('B-1835: a repository without a hooks directory still creates overlays', () => {
  const repo = huskyFixture();
  try {
    fs.rmSync(path.join(repo, '.husky', '_'), { recursive: true, force: true });
    const overlay = createSessionWorkspace({ projectPath: repo, launchKey: 'launch-none' });
    assert.equal(fs.existsSync(path.join(overlay.cwd, '.husky', '_')), false);
  } finally {
    cleanup(repo);
  }
});

// B-1839: ensureOverlayHooks runs on every resume, so it must be cheap once the
// overlay is set up, and the copy must stay bounded to the hook scripts.

test('B-1839: resuming an overlay whose hooks are intact skips the git config probe', () => {
  const repo = huskyFixture();
  try {
    const overlay = createSessionWorkspace({ projectPath: repo, launchKey: 'launch-cheap' });
    bindSessionWorkspace({ projectPath: repo, launchKey: 'launch-cheap', sessionId: 'session-cheap' });
    // A reconfigured hooksPath is only noticed through the git probe, so an
    // un-copied `.hooks-alt` proves the probe did not run on this resume.
    fs.mkdirSync(path.join(repo, '.hooks-alt'));
    fs.writeFileSync(path.join(repo, '.hooks-alt', 'commit-msg'), STUB_COMMIT_MSG, { mode: 0o755 });
    git(repo, 'config', 'core.hooksPath', '.hooks-alt');
    resolveSessionWorkspace({ projectPath: repo, sessionId: 'session-cheap' });
    assert.equal(fs.existsSync(path.join(overlay.cwd, '.hooks-alt')), false);
    assert.equal(fs.existsSync(path.join(overlay.cwd, '.husky', '_', 'commit-msg')), true);
  } finally {
    cleanup(repo);
  }
});

/** Runs `body` with console.warn captured; returns the captured calls. */
function captureWarnings(body) {
  const warn = mock.method(console, 'warn', () => {});
  try {
    body();
    return warn.mock.calls.map((call) => call.arguments);
  } finally {
    warn.mock.restore();
  }
}

test('B-1839: only top-level regular hook files are copied', () => {
  const repo = huskyFixture();
  try {
    const hooks = path.join(repo, '.husky', '_');
    fs.mkdirSync(path.join(hooks, 'nested'));
    fs.writeFileSync(path.join(hooks, 'nested', 'payload'), 'x');
    fs.symlinkSync('/etc/hostname', path.join(hooks, 'link'));
    const overlay = createSessionWorkspace({ projectPath: repo, launchKey: 'launch-bounded' });
    const copied = fs.readdirSync(path.join(overlay.cwd, '.husky', '_')).sort();
    assert.deepEqual(copied, ['.gitignore', 'commit-msg']);
    assert.equal(fs.statSync(path.join(overlay.cwd, '.husky', '_', 'commit-msg')).mode & 0o777, 0o755);
  } finally {
    cleanup(repo);
  }
});

test('B-1839: an oversized hook file skips the whole copy with one warning', () => {
  const repo = huskyFixture();
  try {
    fs.writeFileSync(path.join(repo, '.husky', '_', 'huge'), Buffer.alloc(512 * 1024));
    let overlay;
    const warnings = captureWarnings(() => {
      overlay = createSessionWorkspace({ projectPath: repo, launchKey: 'launch-huge' });
    });
    assert.equal(fs.existsSync(path.join(overlay.cwd, '.husky', '_')), false);
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(JSON.stringify(warnings), new RegExp(repo.replace(/[/.]/g, '\\$&')));
    assert.match(JSON.stringify(warnings), /file_too_large/);
  } finally {
    cleanup(repo);
  }
});

test('B-1839: a hooks directory with too many entries is not copied, with one warning', () => {
  const repo = huskyFixture();
  try {
    for (let index = 0; index < 100; index += 1) {
      fs.writeFileSync(path.join(repo, '.husky', '_', `extra-${index}`), '#!/bin/sh\n');
    }
    let overlay;
    const warnings = captureWarnings(() => {
      overlay = createSessionWorkspace({ projectPath: repo, launchKey: 'launch-many' });
    });
    assert.equal(fs.existsSync(path.join(overlay.cwd, '.husky', '_')), false);
    assert.equal(warnings.length, 1);
    assert.match(JSON.stringify(warnings), /too_many_entries/);
  } finally {
    cleanup(repo);
  }
});

test('B-1839: an overlay created without a hooksPath picks one up on a later resume', () => {
  const repo = huskyFixture();
  try {
    git(repo, 'config', '--unset', 'core.hooksPath');
    const overlay = createSessionWorkspace({ projectPath: repo, launchKey: 'launch-late' });
    bindSessionWorkspace({ projectPath: repo, launchKey: 'launch-late', sessionId: 'session-late' });
    git(repo, 'config', 'core.hooksPath', '.husky/_');
    resolveSessionWorkspace({ projectPath: repo, sessionId: 'session-late' });
    assert.equal(fs.existsSync(path.join(overlay.cwd, '.husky', '_', 'commit-msg')), true);
  } finally {
    cleanup(repo);
  }
});

// B-1843: hardening of the hooks copy (TOCTOU, crash leftovers, repeated refusals).

test('B-1843: a hook file swapped for a symlink after listing is never followed', () => {
  const repo = huskyFixture();
  const secret = path.join(repo, 'secret.txt');
  fs.writeFileSync(secret, 'TOP-SECRET-B1843\n');
  const source = path.join(repo, '.husky', '_');
  const readdir = fs.readdirSync;
  // Swap once, right after the typed listing (the Dirent still says "file") and
  // before the copy: the race window. The fingerprint's plain readdir is untouched.
  let swapped = false;
  const swap = mock.method(fs, 'readdirSync', (...args) => {
    const listed = readdir(...args);
    if (args[0] === source && args[1]?.withFileTypes && !swapped) {
      swapped = true;
      fs.rmSync(path.join(source, 'commit-msg'));
      fs.symlinkSync(secret, path.join(source, 'commit-msg'));
    }
    return listed;
  });
  try {
    const overlay = createSessionWorkspace({ projectPath: repo, launchKey: 'launch-swap' });
    assert.equal(swapped, true, 'the swap ran inside the copy window');
    const hooks = path.join(overlay.cwd, '.husky', '_');
    const copied = path.join(hooks, 'commit-msg');
    const leaked = fs.existsSync(copied) && fs.readFileSync(copied, 'utf8').includes('TOP-SECRET');
    assert.equal(leaked, false, 'the swapped-in symlink target must not be copied');
    assert.equal(fs.existsSync(hooks), false, 'the whole copy is abandoned');
    const leftovers = readdir(path.dirname(hooks)).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], 'the staging dir is removed');
  } finally {
    swap.mock.restore();
    cleanup(repo);
  }
});

test('B-1843: a failing stale-staging cleanup warns once and never blocks the copy', () => {
  const repo = huskyFixture();
  try {
    const overlay = createSessionWorkspace({ projectPath: repo, launchKey: 'launch-cleanup' });
    bindSessionWorkspace({ projectPath: repo, launchKey: 'launch-cleanup', sessionId: 'session-cleanup' });
    const hooks = path.join(overlay.cwd, '.husky', '_');
    fs.rmSync(hooks, { recursive: true, force: true });
    const readdir = fs.readdirSync;
    const broken = mock.method(fs, 'readdirSync', (...args) => {
      if (args[0] === path.dirname(hooks)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return readdir(...args);
    });
    let warnings;
    try {
      warnings = captureWarnings(() => resolveSessionWorkspace({ projectPath: repo, sessionId: 'session-cleanup' }));
    } finally {
      broken.mock.restore();
    }
    assert.equal(fs.existsSync(path.join(hooks, 'commit-msg')), true, 'hooks still copied');
    assert.equal(warnings.length, 1);
    assert.match(JSON.stringify(warnings), /staging cleanup/);
  } finally {
    cleanup(repo);
  }
});

/** An instance-folder staging name for `target`, as copyHookFiles writes it. */
function stagingName(target, pid) {
  return `${target}.${pid}.${crypto.randomUUID()}.tmp`;
}

test('B-1843: stale hook staging dirs from a crash are removed, nothing else is', () => {
  const repo = huskyFixture();
  try {
    const overlay = createSessionWorkspace({ projectPath: repo, launchKey: 'launch-stale' });
    bindSessionWorkspace({ projectPath: repo, launchKey: 'launch-stale', sessionId: 'session-stale' });
    const target = path.join(overlay.cwd, '.husky', '_');
    fs.rmSync(target, { recursive: true, force: true });
    const deadPid = stagingName(target, 2147483646);
    const oldLive = stagingName(target, process.pid);
    const freshLive = stagingName(target, process.pid);
    const decoys = [`${target}.notes.tmp`, `${stagingName(target, 2147483646)}.keep`, `${target}-other`];
    for (const dir of [deadPid, oldLive, freshLive, ...decoys]) fs.mkdirSync(dir);
    const deadFile = stagingName(target, 2147483646);
    fs.writeFileSync(deadFile, 'not a directory');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    fs.utimesSync(oldLive, twoHoursAgo, twoHoursAgo);

    resolveSessionWorkspace({ projectPath: repo, sessionId: 'session-stale' });

    assert.equal(fs.existsSync(path.join(target, 'commit-msg')), true, 'hooks restored');
    assert.equal(fs.existsSync(deadPid), false, 'dead owner staging removed');
    assert.equal(fs.existsSync(oldLive), false, 'staging older than an hour removed');
    assert.equal(fs.existsSync(freshLive), true, 'a live, recent staging dir is kept');
    assert.equal(fs.existsSync(deadFile), true, 'a non-directory match is left alone');
    for (const decoy of decoys) assert.equal(fs.existsSync(decoy), true, `${path.basename(decoy)} kept`);
  } finally {
    cleanup(repo);
  }
});

test('B-1843: a refused copy is not re-probed or re-warned until its source changes', () => {
  const repo = huskyFixture();
  try {
    const huge = path.join(repo, '.husky', '_', 'huge');
    fs.writeFileSync(huge, Buffer.alloc(512 * 1024));
    let overlay;
    const first = captureWarnings(() => {
      overlay = createSessionWorkspace({ projectPath: repo, launchKey: 'launch-refused' });
    });
    assert.equal(first.length, 1);
    bindSessionWorkspace({ projectPath: repo, launchKey: 'launch-refused', sessionId: 'session-refused' });
    const resumes = captureWarnings(() => {
      resolveSessionWorkspace({ projectPath: repo, sessionId: 'session-refused' });
      resolveSessionWorkspace({ projectPath: repo, sessionId: 'session-refused' });
    });
    assert.equal(resumes.length, 0, 'an unchanged refused source does not warn again');

    // A reconfigured hooksPath is only seen by the git probe: still skipped.
    fs.mkdirSync(path.join(repo, '.hooks-alt'));
    fs.writeFileSync(path.join(repo, '.hooks-alt', 'commit-msg'), STUB_COMMIT_MSG, { mode: 0o755 });
    git(repo, 'config', 'core.hooksPath', '.hooks-alt');
    resolveSessionWorkspace({ projectPath: repo, sessionId: 'session-refused' });
    assert.equal(fs.existsSync(path.join(overlay.cwd, '.hooks-alt')), false, 'git probe skipped');

    git(repo, 'config', 'core.hooksPath', '.husky/_');
    fs.rmSync(huge);
    const fixed = captureWarnings(() => resolveSessionWorkspace({ projectPath: repo, sessionId: 'session-refused' }));
    assert.equal(fixed.length, 0);
    assert.equal(fs.existsSync(path.join(overlay.cwd, '.husky', '_', 'commit-msg')), true, 'changed source copied');
  } finally {
    cleanup(repo);
  }
});

test('B-1843: a refused source that changes but stays refused is re-evaluated and warns once more', () => {
  const repo = huskyFixture();
  try {
    for (let index = 0; index < 100; index += 1) {
      fs.writeFileSync(path.join(repo, '.husky', '_', `extra-${index}`), '#!/bin/sh\n');
    }
    captureWarnings(() => createSessionWorkspace({ projectPath: repo, launchKey: 'launch-many-again' }));
    bindSessionWorkspace({ projectPath: repo, launchKey: 'launch-many-again', sessionId: 'session-many' });
    fs.writeFileSync(path.join(repo, '.husky', '_', 'extra-100'), '#!/bin/sh\n');
    const warnings = captureWarnings(() => resolveSessionWorkspace({ projectPath: repo, sessionId: 'session-many' }));
    assert.equal(warnings.length, 1);
    assert.match(JSON.stringify(warnings), /too_many_entries/);
  } finally {
    cleanup(repo);
  }
});

test('B-1843: a refused file rewritten in place with its mtime restored is re-evaluated', () => {
  const repo = huskyFixture();
  try {
    const huge = path.join(repo, '.husky', '_', 'huge');
    fs.writeFileSync(huge, Buffer.alloc(512 * 1024));
    const pinned = 1_700_000_000; // whole seconds, so the restored mtime is bit-identical
    fs.utimesSync(huge, pinned, pinned);
    captureWarnings(() => createSessionWorkspace({ projectPath: repo, launchKey: 'launch-ctime' }));
    bindSessionWorkspace({ projectPath: repo, launchKey: 'launch-ctime', sessionId: 'session-ctime' });
    fs.writeFileSync(huge, Buffer.alloc(512 * 1024, 1));
    fs.utimesSync(huge, pinned, pinned);
    const warnings = captureWarnings(() => resolveSessionWorkspace({ projectPath: repo, sessionId: 'session-ctime' }));
    assert.equal(warnings.length, 1, 'only ctime moved, and that still counts as a change');
  } finally {
    cleanup(repo);
  }
});
