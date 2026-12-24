/** T-2094: project-member removal kills the member's pooled agy processes at once. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, test } from 'node:test';

import { _setAgyAcpCapacityForTests, agyAcpPool } from '../agy-acp-runner.js';
import { wireAgyAcpLifecycle } from '../agy-acp-lifecycle.js';
import { createSessionWorkspace } from '../../../../session-workspaces/index.js';

// The pool's capacity follows the host's free memory: under 3 GiB the third process here evicted
// the first one, and the test counted that eviction as a kill of its own (B-2168).
_setAgyAcpCapacityForTests(() => 12);
after(() => _setAgyAcpCapacityForTests(null));
// Also after a failure: a process left in the shared pool would be counted by the next test.
afterEach(() => agyAcpPool.shutdown());

function pooled(key: string, userId: number, cwd: string) {
  const h = { pid: 1, killed: 0, kill() { h.killed += 1; }, onExit() {} };
  const got = agyAcpPool.acquire({ key, userId, fingerprint: 'f', cwd, spawn: () => h });
  agyAcpPool.release((got as any).entry);
  return h;
}

test('member removal kills that member\'s processes in the project only, unless they may still write', () => {
  let listener: (e: any) => void = () => {};
  const unwire = wireAgyAcpLifecycle({ onProjectAccessLost: (l: any) => { listener = l; return () => {}; } });
  const inProject = pooled('5:A', 5, '/proj/x');
  const elsewhere = pooled('5:B', 5, '/proj/y');
  listener({ cause: 'member_removed', projectId: 'p', projectPath: '/proj/x', userId: 5, removedBy: 1,
    stillHasAccess: true, stillHasWrite: true });
  assert.equal(inProject.killed, 0, 'a platform role that may still write keeps the process');
  listener({ cause: 'member_removed', projectId: 'p', projectPath: '/proj/x', userId: 5, removedBy: 1,
    stillHasAccess: true, stillHasWrite: false });
  assert.equal(inProject.killed, 1);
  assert.equal(elsewhere.killed, 0);
  unwire();
});

/** A repository, a linked worktree of it, a symlink to it and a sibling repository with its name as prefix. */
function projectFolders(t: { after: (fn: () => void) => void }) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-removal-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const at = (name: string) => path.join(base, name);
  const git = (cwd: string, ...args: string[]) => execFileSync('git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, stdio: 'pipe' });
  for (const name of ['repo', 'repo-two']) {
    fs.mkdirSync(at(name));
    git(at(name), 'init', '-q');
    git(at(name), 'commit', '-q', '--allow-empty', '-m', 'start');
  }
  git(at('repo'), 'worktree', 'add', '-q', '--detach', at('linked'));
  fs.symlinkSync(at('repo'), at('alias'));
  return { repo: at('repo'), linked: at('linked'), alias: at('alias'), sibling: at('repo-two') };
}

/** The session overlay a run of `userId` in `projectPath` really works in. */
const overlay = (projectPath: string, userId: number) => createSessionWorkspace({
  projectPath, launchKey: `${userId}:${projectPath}:${Math.random()}`, principalId: userId }).cwd;

/** Removes user 5 from `projectPath`; answers which of the labelled processes were killed. */
function removeMember(projectPath: string, running: Record<string, [userId: number, cwd: string]>) {
  let listener: (e: any) => void = () => {};
  wireAgyAcpLifecycle({ onProjectAccessLost: (l: any) => { listener = l; return () => {}; } });
  const handles = Object.entries(running)
    .map(([label, [userId, cwd]]) => ({ label, handle: pooled(`${userId}:${label}`, userId, cwd) }));
  listener({ cause: 'member_removed', projectId: 'p', projectPath, userId: 5, removedBy: 1, stillHasAccess: false });
  return handles.filter(({ handle }) => handle.killed > 0).map(({ label }) => label);
}

test('B-2185: removal reaches a process whose overlay lies outside the project path', (t) => {
  const { repo, linked, alias } = projectFolders(t);
  for (const project of [repo, linked, alias]) {
    assert.deepEqual(removeMember(project, {
      overlay: [5, overlay(project, 5)], shared: [5, fs.realpathSync(project)], otherMember: [6, overlay(project, 6)],
    }), ['overlay', 'shared'], project);
    agyAcpPool.shutdown();
  }
});

test('B-2185: removal leaves the member\'s processes in other projects, even in the same repository', (t) => {
  const { repo, linked, sibling } = projectFolders(t);
  assert.deepEqual(removeMember(repo, { linkedOverlay: [5, overlay(linked, 5)], linked: [5, linked],
    sibling: [5, overlay(sibling, 5)] }), []);
  agyAcpPool.shutdown();
  assert.deepEqual(removeMember(linked, { repoOverlay: [5, overlay(repo, 5)], repo: [5, repo] }), []);
});

test('B-2185: a process whose overlay names no project any more is ended, not left alive', (t) => {
  const { repo, linked, sibling } = projectFolders(t);
  const noManifest = overlay(sibling, 5);
  fs.rmSync(path.join(path.dirname(noManifest), 'manifest.json'));
  const gone = overlay(linked, 5);
  fs.rmSync(path.dirname(gone), { recursive: true });
  assert.deepEqual(removeMember(repo, { noManifest: [5, noManifest], gone: [5, gone],
    otherMember: [6, noManifest] }), ['noManifest', 'gone']);
});

test('B-2185: removal also judges a process by the folder it was started in, on path boundaries', (t) => {
  const { repo, alias, sibling } = projectFolders(t);
  fs.symlinkSync(sibling, path.join(repo, 'link-out'));
  assert.deepEqual(removeMember(alias, { deletedFolder: [5, path.join(alias, 'deleted')],
    linkOut: [5, path.join(alias, 'link-out')], siblingPrefix: [5, `${alias}-two`],
    otherMember: [6, path.join(alias, 'deleted')] }), ['deletedFolder', 'linkOut']);
});

test('B-2185: removal reaches an overlay whose store is a symlink', (t) => {
  const { repo } = projectFolders(t);
  const cwd = overlay(repo, 5);
  const store = path.join(repo, '.git', 'nassaj-session-overlays');
  const moved = path.join(path.dirname(repo), 'moved-store');
  fs.renameSync(store, moved);
  fs.symlinkSync(moved, store);
  assert.deepEqual(removeMember(repo, { overlay: [5, cwd] }), ['overlay']);
});

test('ADR-233: the switch to members kills only processes that fail the launch gate; to all kills none', () => {
  let listener: (e: any) => any = () => undefined;
  const unwire = wireAgyAcpLifecycle({
    onProjectAccessLost: (l: any) => { listener = l; return () => {}; },
    canUseWorkspacePath: (userId: number, cwd: string) => userId === 1 || cwd.startsWith('/proj/x'),
  });
  const lost = pooled('6:A', 6, '/proj/y/src');
  const kept = pooled('6:B', 6, '/proj/x');
  const ownerProcess = pooled('1:A', 1, '/proj/y');
  assert.deepEqual(listener({ cause: 'visibility_mode', from: 'members', to: 'all', changedBy: 1 }), { agyKilled: 0 });
  assert.deepEqual(listener({ cause: 'visibility_mode', from: 'all', to: 'members', changedBy: 1 }), { agyKilled: 1 });
  assert.deepEqual([lost.killed, kept.killed, ownerProcess.killed], [1, 0, 0]);
  unwire();
});

test('ADR-233: without a launch gate the switch fails closed and kills every pooled process', () => {
  let listener: (e: any) => any = () => undefined;
  const unwire = wireAgyAcpLifecycle({ onProjectAccessLost: (l: any) => { listener = l; return () => {}; } });
  const a = pooled('7:A', 7, '/proj/x');
  assert.deepEqual(listener({ cause: 'visibility_mode', from: 'all', to: 'members', changedBy: 1 }), { agyKilled: 1 });
  assert.equal(a.killed, 1);
  unwire();
});

test('grant changes reach pooled processes through warm-credential-processes, not a second event bus', () => {
  const src = fs.readFileSync(new URL('../agy-acp-lifecycle.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /credential-grant-events|onCredentialGrantChanged/);
  const gone = new URL('../../../../../services/isolation/credential-grant-events.js', import.meta.url);
  assert.equal(fs.existsSync(gone), false);
});
