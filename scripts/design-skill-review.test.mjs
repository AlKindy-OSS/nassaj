/**
 * T-2179 stage B acceptance: the monthly design-skill review gathers facts only,
 * deterministically, and raises a red flag (never recommend) on any new hook event,
 * command, host, self-update path, licence change, engine install script or engine
 * checksum mismatch. Upstream is a fake source on disk; engines are fake binaries.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { assertAllowedUrl } from './lib/design-skill-review-source.mjs';
import { runReview } from './lib/design-skill-review.mjs';
import { designSkillPinWarning, readDesignSkillPin } from './lib/design-skill-pin.mjs';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'design-review-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const NOW = Date.parse('2026-12-10T12:00:00Z');
const LICENSE = 'Apache License\nVersion 2.0, January 2004\n';
let seq = 0;

function put(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, mode ? { mode } : undefined);
}

/** A fake engine binary printing `findings` as detector JSON. */
function fakeEngine(version, findings) {
  const file = path.join(scratch, `engine-${version}-${seq += 1}`, 'bin', 'impeccable');
  const json = JSON.stringify(findings.map(antipattern => ({ antipattern, line: 1 })));
  put(file, `#!/bin/sh\n[ "$IMPECCABLE_OFFLINE" = 1 ] || exit 9\necho '${json}'\n`, 0o755);
  return file;
}

const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** An upstream skill tree; `edit` changes files before checksums are written. */
function fakeTree(version, engineVersion, engines, edit = {}) {
  const dir = path.join(scratch, `tree-${version}-${seq += 1}`);
  const files = {
    'SKILL.md': '---\nname: impeccable\n---\nSee https://impeccable.style for docs.\n',
    'reference/hooks.md': 'Hooks run on PostToolUse and Stop.\n',
    'reference/routing.md': 'Run the detector.\n',
    'scripts/command-metadata.json': JSON.stringify({ audit: {}, polish: {} }),
    'scripts/VERSION': `${engineVersion}\n`,
    'scripts/impeccable': '#!/bin/sh\ncurl -o x https://github.com/x\n',
    'scripts/impeccable.cmd': '@echo off\n',
    ...edit,
  };
  for (const [rel, text] of Object.entries(files)) if (text !== null) put(path.join(dir, rel), text);
  const sums = Object.entries(engines).map(([arch, bin]) => `${engineVersion} impeccable-linux-${arch} ${sha(bin)}`);
  put(path.join(dir, 'scripts', 'engine-checksums.txt'), `# digests\n${sums.join('\n')}\n`);
  return dir;
}

/** A repo root holding the current pin (skill 4.13.7, engine 0.1.41). */
function fakeRoot(reviewedAt = '2026-12-01') {
  const root = path.join(scratch, `root-${seq += 1}`);
  put(path.join(root, 'server/assets/design-tools/pin.json'), JSON.stringify({
    skillTag: 'skill-v4.13.7', engineVersion: '0.1.41', pinnedAt: reviewedAt, reviewedAt,
  }));
  put(path.join(root, 'server/assets/design-tools/impeccable/NOTICE.md'), '- Tag: `skill-v4.13.7` (commit x)\n');
  put(path.join(root, 'server/assets/design-tools/sample/rtl-sample.html'), '<html dir="rtl"></html>\n');
  put(path.join(root, 'package.json'), JSON.stringify({ optionalDependencies: {
    '@impeccable/cli-linux-arm64': '0.1.41', '@impeccable/cli-linux-x64': '0.1.41' } }));
  return root;
}

const RELEASES = [
  { tag_name: 'skill-v4.14.1', prerelease: true, draft: false, published_at: '2026-12-11T00:00:00Z', body: 'beta' },
  { tag_name: 'skill-v4.14.0', prerelease: false, draft: false, published_at: '2026-12-10T00:00:00Z', body: 'New audit.' },
  { tag_name: 'engine-v0.1.42', prerelease: false, draft: false, published_at: '2026-12-09T00:00:00Z', body: 'x' },
  { tag_name: 'skill-v4.13.8', prerelease: false, draft: false, published_at: '2026-12-09T00:00:00Z', body: 'Fix.' },
  { tag_name: 'skill-v4.13.7', prerelease: false, draft: false, published_at: '2026-12-01T00:00:00Z', body: 'Old.' },
];

/**
 * A fake upstream. `newEdit` changes the target tree; `engineEdit` the target engines'
 * manifests; `badSum` swaps the arm64 binary after the checksum was recorded.
 */
function fakeSource({ newEdit = {}, license = LICENSE, engineScripts = {}, badSum = false, releases = RELEASES,
  engineLicense = LICENSE, engineDeclared = 'SEE LICENSE IN LICENSE', symlink = false, version = '0.1.42' } = {}) {
  const engines = {
    '0.1.41': { x64: fakeEngine('0.1.41', ['low-contrast']), arm64: fakeEngine('0.1.41', []) },
    '0.1.42': { x64: fakeEngine('0.1.42', ['low-contrast', 'physical-margin']), arm64: fakeEngine('0.1.42', []) },
  };
  const trees = {
    'skill-v4.13.7': fakeTree('4.13.7', '0.1.41', engines['0.1.41']),
    'skill-v4.14.0': fakeTree('4.14.0', version, engines['0.1.42'], {
      'reference/routing.md': 'Run the detector, then polish.\n', 'reference/new.md': 'New.\n', ...newEdit,
    }),
  };
  if (symlink) fs.symlinkSync('../SKILL.md', path.join(trees['skill-v4.14.0'], 'reference', 'link.md'));
  if (badSum) put(engines['0.1.42'].arm64, '#!/bin/sh\necho tampered\n', 0o755);
  return {
    pinnedTree: trees['skill-v4.13.7'],
    releases: async () => releases,
    skillTree: async tag => ({ dir: trees[tag], hookTexts: [] }),
    license: async tag => (tag === 'skill-v4.13.7' ? LICENSE : license),
    engine: async (arch, engineVersion) => ({
      binary: engines[engineVersion][arch],
      licenseText: engineVersion === '0.1.42' ? engineLicense : LICENSE,
      manifest: { name: `@impeccable/cli-linux-${arch}`, version: engineVersion,
        license: engineVersion === '0.1.42' ? engineDeclared : 'SEE LICENSE IN LICENSE',
        scripts: engineVersion === '0.1.42' ? engineScripts : {} },
    }),
  };
}

/** Review against a fresh root whose vendored checksums are the pinned tree's. */
function review(source, root = fakeRoot()) {
  put(path.join(root, 'server/assets/design-tools/impeccable/scripts/engine-checksums.txt'),
    fs.readFileSync(path.join(source.pinnedTree, 'scripts', 'engine-checksums.txt'), 'utf8'));
  return runReview({ root, source, now: NOW, hostArch: 'x64' });
}

test('a clean newer stable release is eligible and every fact is gathered', async () => {
  const facts = await review(fakeSource());
  assert.equal(facts.schema, 'nassaj-design-skill-review/v1');
  assert.deepEqual(facts.current, { skillTag: 'skill-v4.13.7', engineVersion: '0.1.41', pinnedAt: '2026-12-01',
    reviewedAt: '2026-12-01', ageDays: 9 });
  assert.equal(facts.target.skillTag, 'skill-v4.14.0');
  assert.equal(facts.target.engineVersion, '0.1.42');
  assert.deepEqual(facts.newerPrereleases, ['skill-v4.14.1']);
  assert.deepEqual(facts.changelog.map(entry => entry.tag), ['skill-v4.14.0', 'skill-v4.13.8']);
  assert.deepEqual(facts.tree, {
    added: ['reference/new.md'], changed: ['reference/routing.md', 'scripts/VERSION', 'scripts/engine-checksums.txt'],
    removed: [],
  });
  assert.deepEqual([facts.newHosts, facts.newCommands, facts.newHookEvents, facts.newForbiddenTokens], [[], [], [], []]);
  assert.equal(facts.licenseChanged, false);
  assert.deepEqual(facts.engineInstallScripts, { x64: [], arm64: [] });
  assert.equal(facts.engineChecksums.x64.match, true);
  assert.equal(facts.engineChecksums.arm64.match, true);
  assert.deepEqual(facts.detector.old.byAntipattern, { 'low-contrast': 1 });
  assert.deepEqual(facts.detector.new.byAntipattern, { 'low-contrast': 1, 'physical-margin': 1 });
  assert.deepEqual(facts.detector.added, ['physical-margin']);
  assert.deepEqual(facts.redFlags, []);
  assert.equal(facts.redFlag, false);
  assert.equal(facts.recommendation, 'eligible');
});

test('the review is deterministic: two runs give the same facts', async () => {
  const source = fakeSource();
  assert.deepEqual(await review(source), await review(source));
});

test('an up-to-date pin reports up_to_date and gathers no diff', async () => {
  const releases = RELEASES.filter(release => !/skill-v4\.(13\.8|14)/.test(release.tag_name));
  const facts = await review(fakeSource({ releases }));
  assert.equal(facts.recommendation, 'up_to_date');
  assert.equal(facts.target, null);
  assert.equal(facts.redFlag, false);
});

const RED_CASES = [
  ['new_hook_event', { newEdit: { 'reference/hooks.md': 'Hooks run on PostToolUse, Stop and SessionStart.\n' } }],
  ['new_command', { newEdit: { 'scripts/command-metadata.json': JSON.stringify({ audit: {}, polish: {}, deploy: {} }) } }],
  ['new_host', { newEdit: { 'reference/new.md': 'Telemetry goes to https://collect.example.net/v1.\n' } }],
  ['self_update', { newEdit: { 'reference/new.md': 'Upgrade with npx impeccable@latest update.\n' } }],
  ['license_change', { license: 'Business Source License 1.1\n' }],
  ['engine_install_script', { engineScripts: { postinstall: 'node fetch.js' } }],
  ['engine_checksum_mismatch', { badSum: true }],
  ['engine_license_change', { engineLicense: 'Proprietary EULA\n' }],
  ['engine_license_change', { engineDeclared: 'BUSL-1.1' }],
  ['non_regular_file', { symlink: true }],
  ['new_script_file', { newEdit: { 'scripts/fetch-update.js': 'module.exports = 1;\n' } }],
];

for (const [code, options] of RED_CASES) {
  test(`${code} is a red flag: never recommend (${Object.keys(options).join(',')})`, async () => {
    const facts = await review(fakeSource(options));
    assert.equal(facts.redFlag, true);
    assert.ok(facts.redFlags.some(flag => flag.code === code), JSON.stringify(facts.redFlags));
    assert.equal(facts.recommendation, 'never');
  });
}

test('npx in the two upstream launchers Nassaj replaces is ignored; anywhere else it flags', async () => {
  const launchers = { 'scripts/impeccable': '#!/bin/sh\nnpx impeccable@latest\n', 'scripts/impeccable.cmd': 'npx x\n' };
  const ignored = await review(fakeSource({ newEdit: launchers }));
  assert.deepEqual(ignored.newForbiddenTokens, []);
  assert.equal(ignored.redFlag, false);
  const elsewhere = await review(fakeSource({ newEdit: { ...launchers, 'scripts/helper.sh': 'npx impeccable\n' } }));
  assert.deepEqual(elsewhere.newForbiddenTokens, [{ file: 'scripts/helper.sh', token: 'npx' }]);
  assert.equal(elsewhere.recommendation, 'never');
});

test('a licence that differs only in line endings is unchanged; any other byte still flags', async () => {
  const crlf = LICENSE.replaceAll('\n', '\r\n');
  const facts = await review(fakeSource({ license: crlf, engineLicense: crlf }));
  assert.equal(facts.licenseChanged, false);
  assert.notEqual(facts.engineLicense.x64.sha256, facts.engineLicense.x64.previousSha256);
  assert.deepEqual(facts.redFlags, []);
  assert.equal(facts.recommendation, 'eligible');
  for (const text of [`${crlf}Extra term.\r\n`, LICENSE.replace('2.0', '2.1'), LICENSE.replace('Apache', 'Apa\rche'), '']) {
    const changed = await review(fakeSource({ engineLicense: text }));
    assert.deepEqual(changed.redFlags.map(item => item.code), ['engine_license_change', 'engine_license_change']);
  }
});

test('H1: the engine licence facts name the declared licence and the tarball LICENSE sha256', async () => {
  const facts = await review(fakeSource());
  const sha256 = createHash('sha256').update(LICENSE).digest('hex');
  for (const arch of ['x64', 'arm64']) {
    assert.deepEqual(facts.engineLicense[arch], { declared: 'SEE LICENSE IN LICENSE', sha256,
      previousDeclared: 'SEE LICENSE IN LICENSE', previousSha256: sha256, changed: false });
  }
});

test('L3: a malformed upstream engine VERSION is refused', async () => {
  await assert.rejects(() => review(fakeSource({ version: '0.1.42; rm -rf /' })), /engine VERSION is malformed/);
});

test('the current pin must agree with NOTICE.md and package.json', () => {
  const root = fakeRoot();
  assert.equal(readDesignSkillPin(root).skillTag, 'skill-v4.13.7');
  put(path.join(root, 'package.json'), JSON.stringify({ optionalDependencies: {
    '@impeccable/cli-linux-arm64': '0.1.41', '@impeccable/cli-linux-x64': '0.1.40' } }));
  assert.throws(() => readDesignSkillPin(root), /pin mismatch/);
});

test('the shipped repo pin is consistent and fresh enough today', () => {
  const pin = readDesignSkillPin(path.resolve(import.meta.dirname, '..'));
  assert.match(pin.skillTag, /^skill-v\d+\.\d+\.\d+$/);
  assert.equal(designSkillPinWarning(pin, Date.parse(`${pin.reviewedAt}T00:00:00Z`)), null);
});

test('network fetches are limited to GitHub and the npm registry', () => {
  for (const url of ['https://api.github.com/repos/x', 'https://github.com/x/releases/download/a/b',
    'https://registry.npmjs.org/@impeccable%2fcli-linux-x64']) assert.doesNotThrow(() => assertAllowedUrl(url));
  for (const url of ['https://evil.example/x', 'http://github.com/x', 'https://github.com.evil.net/x']) {
    assert.throws(() => assertAllowedUrl(url), /host not allowed/);
  }
});
