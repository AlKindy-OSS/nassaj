/**
 * T-2179 stage B item 3 acceptance: the bump re-vendors a reviewed upstream release
 * and makes ONE local commit, or refuses on a red flag without touching the repo.
 * A deferral only moves the review date. No identity check here (pending the
 * owner's choice between a server-side owner action and a manual bump).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { bumpDesignSkill, deferDesignSkillReview, MD_EDITS, renderNotice } from './lib/design-skill-bump.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'design-bump-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const NOW = Date.parse('2026-12-20T12:00:00Z');
const PIN = JSON.parse(fs.readFileSync(path.join(repo, 'server/assets/design-tools/pin.json'), 'utf8'));
const LICENSE = fs.readFileSync(path.join(repo, 'server/assets/design-tools/impeccable/LICENSE'), 'utf8');
let seq = 0;

function put(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, mode ? { mode } : undefined);
}
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** A throwaway git repo holding a copy of today's design-tools, package.json and licence policy. */
function fakeRepo() {
  const root = path.join(scratch, `repo-${seq += 1}`);
  fs.cpSync(path.join(repo, 'server/assets/design-tools'), path.join(root, 'server/assets/design-tools'), { recursive: true });
  for (const rel of ['package.json', 'scripts/release-license-allowlist.json']) {
    put(path.join(root, rel), fs.readFileSync(path.join(repo, rel)));
  }
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'core.hooksPath', '/dev/null');
  git(root, 'add', '--', '.');
  git(root, 'commit', '-qm', 'base');
  return root;
}

/** A fake engine and an upstream tree for skill 4.14.0 / engine 0.1.42. */
function fakeUpstream({ hookEvent = false, engineLicense = LICENSE, reworded = null } = {}) {
  const engines = {};
  for (const arch of ['x64', 'arm64']) {
    engines[arch] = path.join(scratch, `e-${arch}-${seq += 1}`, 'bin', 'impeccable');
    put(engines[arch], `#!/bin/sh\necho '[{"antipattern":"low-contrast"}]'\n`, 0o755);
  }
  const vendored = path.join(repo, 'server/assets/design-tools/impeccable');
  const oldTree = path.join(scratch, `old-${seq += 1}`);
  fs.cpSync(vendored, oldTree, { recursive: true });
  const newTree = path.join(scratch, `new-${seq += 1}`);
  fs.cpSync(oldTree, newTree, { recursive: true });
  for (const rel of ['LICENSE', 'NOTICE.md']) fs.rmSync(path.join(newTree, rel));
  put(path.join(newTree, 'scripts/impeccable'), '#!/bin/sh\necho upstream launcher\n');
  put(path.join(newTree, 'reference/new.md'), hookEvent ? 'Runs on SessionStart.\n' : 'A new playbook.\n');
  put(path.join(newTree, 'scripts/VERSION'), '0.1.42\n');
  for (const [rel, from] of MD_EDITS) {
    put(path.join(oldTree, rel), `${from}\n`);
    put(path.join(newTree, rel), rel === reworded ? 'Other words.\n' : `${from}\n`);
  }
  put(path.join(newTree, 'scripts/engine-checksums.txt'),
    `0.1.42 impeccable-linux-x64 ${sha(engines.x64)}\n0.1.42 impeccable-linux-arm64 ${sha(engines.arm64)}\n`);
  const pinnedEngine = path.join(scratch, `pinned-${seq += 1}`, 'bin', 'impeccable');
  put(pinnedEngine, '#!/bin/sh\necho "[]"\n', 0o755);
  return {
    releases: async () => [
      { tag_name: 'skill-v4.14.0', prerelease: false, draft: false, published_at: '2026-12-15T00:00:00Z', body: 'x' },
      { tag_name: PIN.skillTag, prerelease: false, draft: false, published_at: '2026-12-10T00:00:00Z', body: 'y' },
    ],
    skillTree: async tag => ({ dir: tag === 'skill-v4.14.0' ? newTree : oldTree, hookTexts: [], zipSha256: 'a'.repeat(64) }),
    license: async () => LICENSE,
    notice: async () => '# Third-Party Notices\n\nUpstream text.\n',
    tagCommit: async () => 'b'.repeat(40),
    engine: async (arch, version) => ({
      binary: version === '0.1.42' ? engines[arch] : pinnedEngine,
      licenseText: version === '0.1.42' ? engineLicense : LICENSE,
      manifest: { name: `@impeccable/cli-linux-${arch}`, version, license: 'SEE LICENSE IN LICENSE', scripts: {} },
    }),
  };
}

const noLock = async () => {};
const bump = (root, extra = {}) => bumpDesignSkill({ root, source: fakeUpstream(), version: '4.14.0', now: NOW,
  updateLock: noLock, env: {}, ...extra });

test('the NOTICE renderer reproduces the committed NOTICE.md byte for byte', () => {
  const file = fs.readFileSync(path.join(repo, 'server/assets/design-tools/impeccable/NOTICE.md'), 'utf8');
  const upstream = file.split('## Upstream NOTICE.md (verbatim, from the tag)\n\n')[1];
  assert.equal(renderNotice({
    tag: PIN.skillTag, commit: file.match(/\(commit ([0-9a-f]{40})\)/)[1],
    zipSha256: file.match(/\(sha256 ([0-9a-f]{64})\)/)[1], engineVersion: PIN.engineVersion,
  }, upstream), file);
});

test('a red-flagged release is refused and the repo is untouched', async () => {
  const root = fakeRepo();
  const head = git(root, 'rev-parse', 'HEAD');
  await assert.rejects(() => bump(root, { source: fakeUpstream({ hookEvent: true }) }), /red flag: new_hook_event/);
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(git(root, 'status', '--porcelain'), '');
});

test('a clean release is re-vendored with Nassaj changes kept, pins moved, and one commit made', async () => {
  const root = fakeRepo();
  const head = git(root, 'rev-parse', 'HEAD');
  const nassajLauncher = fs.readFileSync(path.join(root, 'server/assets/design-tools/impeccable/scripts/impeccable'));
  await bump(root);
  const dir = path.join(root, 'server/assets/design-tools/impeccable');
  assert.ok(fs.existsSync(path.join(dir, 'reference/new.md')));
  assert.deepEqual(fs.readFileSync(path.join(dir, 'scripts/impeccable')), nassajLauncher);
  assert.match(fs.readFileSync(path.join(dir, 'NOTICE.md'), 'utf8'), /Tag: `skill-v4\.14\.0`[\s\S]*Upstream text\./);
  assert.equal(fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8'), LICENSE);
  const pin = JSON.parse(fs.readFileSync(path.join(root, 'server/assets/design-tools/pin.json'), 'utf8'));
  assert.deepEqual(pin, { skillTag: 'skill-v4.14.0', engineVersion: '0.1.42', pinnedAt: '2026-12-20',
    reviewedAt: '2026-12-20' });
  const optional = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).optionalDependencies;
  assert.equal(optional['@impeccable/cli-linux-x64'], '0.1.42');
  const overrides = JSON.parse(fs.readFileSync(path.join(root, 'scripts/release-license-allowlist.json'), 'utf8'))
    .overrides.map(entry => entry.package).filter(name => name.startsWith('@impeccable/'));
  assert.deepEqual(overrides, ['@impeccable/cli-linux-arm64@0.1.42', '@impeccable/cli-linux-x64@0.1.42']);
  assert.equal(git(root, 'rev-list', '--count', `${head}..HEAD`), '1');
  assert.match(git(root, 'log', '-1', '--format=%s'), /^chore\(design-skill\): pin skill-v4\.14\.0/);
  assert.equal(git(root, 'status', '--porcelain'), '');
});

test('a bump refuses to run over changes already staged by someone else', async () => {
  const root = fakeRepo();
  put(path.join(root, 'other.txt'), 'x');
  git(root, 'add', '--', 'other.txt');
  await assert.rejects(() => bump(root), /index already has staged changes/);
});

test('H1: the new overrides carry fresh evidence naming the tag, version and tarball LICENSE sha256', async () => {
  const root = fakeRepo();
  const policyFile = path.join(root, 'scripts/release-license-allowlist.json');
  const oldEvidence = JSON.parse(fs.readFileSync(policyFile, 'utf8')).overrides
    .find(entry => entry.package.startsWith('@impeccable/')).evidence;
  await bump(root);
  const licenseSha = createHash('sha256').update(LICENSE).digest('hex');
  for (const entry of JSON.parse(fs.readFileSync(policyFile, 'utf8')).overrides.filter(e => e.package.startsWith('@impeccable/'))) {
    assert.equal(entry.license, 'Apache-2.0');
    assert.notEqual(entry.evidence, oldEvidence);
    for (const fact of ['skill-v4.14.0', '0.1.42', licenseSha]) assert.ok(entry.evidence.includes(fact), `${entry.package}: ${fact}`);
  }
});

test('B-2294: an engine LICENSE with other line endings is adopted and the evidence says so', async () => {
  const root = fakeRepo();
  const engineLicense = LICENSE.replaceAll('\n', '\r\n');
  await bump(root, { source: fakeUpstream({ engineLicense }) });
  const { overrides } = JSON.parse(fs.readFileSync(path.join(root, 'scripts/release-license-allowlist.json'), 'utf8'));
  const { evidence } = overrides.find(entry => entry.package.startsWith('@impeccable/'));
  assert.match(evidence, /same text except line endings as the reviewed/);
  assert.ok(evidence.includes(createHash('sha256').update(engineLicense).digest('hex')));
});

test('B-2294: every upstream passage is reworded, and a passage upstream changed refuses the bump', async () => {
  const root = fakeRepo();
  await bump(root);
  for (const [rel, from, to] of MD_EDITS) {
    const text = fs.readFileSync(path.join(root, 'server/assets/design-tools/impeccable', rel), 'utf8');
    assert.ok(text.includes(to) && !text.includes(from), rel);
  }
  const untouched = fakeRepo();
  await assert.rejects(() => bump(untouched, { source: fakeUpstream({ reworded: 'reference/new-work-world.md' }) }),
    /upstream reworded the passage Nassaj edits in reference\/new-work-world\.md/);
  assert.equal(git(untouched, 'status', '--porcelain'), '');
});

for (const [label, dirty] of [
  ['an unstaged edit to pin.json', root => put(path.join(root, 'server/assets/design-tools/pin.json'), '{}\n')],
  ['an untracked file in the vendored folder', root => put(path.join(root, 'server/assets/design-tools/impeccable/x.md'), 'x')],
  ['an unstaged edit to package.json', root => put(path.join(root, 'package.json'), '{}\n')],
]) {
  test(`M3: ${label} refuses the bump before any write`, async () => {
    const root = fakeRepo();
    dirty(root);
    const before = git(root, 'status', '--porcelain');
    await assert.rejects(() => bump(root), /target paths are not clean/);
    assert.equal(git(root, 'status', '--porcelain'), before);
  });
}

test('M3: a failure after the swap restores every target path exactly', async () => {
  const root = fakeRepo();
  const head = git(root, 'rev-parse', 'HEAD');
  await assert.rejects(() => bump(root, { updateLock: async () => { throw new Error('lock boom'); } }), /lock boom/);
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(git(root, 'status', '--porcelain', '--untracked-files=all'), '');
});

for (const [label, setup] of [
  ['a release asset root', root => ({ marker: put(path.join(root, 'RELEASE_ASSET_MANIFEST.json'), '{}') })],
  ['the inherited NASSAJ_RELEASE_ROOT', root => ({ env: { NASSAJ_RELEASE_ROOT: root } })],
  ['the declared NASSAJ_LIVE_ROOT', root => ({ env: { NASSAJ_LIVE_ROOT: path.join(root, '.') } })],
]) {
  test(`M5: the bump refuses to run in ${label}`, async () => {
    const root = fakeRepo();
    const { env = {} } = setup(root) ?? {};
    await assert.rejects(() => bump(root, { env }), /not a development checkout/);
  });
}

test('M5: the app root NASSAJ_DESIGN_SKILL resolves to (the live root a spawn runs from) is refused', async () => {
  const root = fakeRepo();
  const env = { NASSAJ_DESIGN_SKILL: path.join(root, 'server/assets/design-tools/impeccable') };
  await assert.rejects(() => bump(root, { env }), /not a development checkout \(the running app root\)/);
});

test('M5: a dev checkout elsewhere still bumps while NASSAJ_DESIGN_SKILL names the live root', async () => {
  const live = fakeRepo();
  const root = fakeRepo();
  await bump(root, { env: { NASSAJ_DESIGN_SKILL: path.join(live, 'server/assets/design-tools/impeccable') } });
  assert.match(git(root, 'log', '-1', '--format=%s'), /^chore\(design-skill\): pin skill-v4\.14\.0/);
});

test('M5: a directory that is not its own git work tree is refused', async () => {
  const root = fakeRepo();
  const nested = path.join(root, 'server');
  await assert.rejects(() => bump(nested), /not a development checkout/);
});

test('a deferral only moves reviewedAt and commits that one file', async () => {
  const root = fakeRepo();
  await deferDesignSkillReview({ root, now: NOW });
  const pin = JSON.parse(fs.readFileSync(path.join(root, 'server/assets/design-tools/pin.json'), 'utf8'));
  assert.equal(pin.reviewedAt, '2026-12-20');
  assert.equal(pin.skillTag, PIN.skillTag);
  assert.equal(git(root, 'show', '--name-only', '--format=', 'HEAD'), 'server/assets/design-tools/pin.json');
});
