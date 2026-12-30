/**
 * T-2179 / ADR-251 stage B item 3: move the design-skill pin to one reviewed upstream
 * release, or record a deferral. Fixed steps, one local commit, never a push. A red
 * flag from the review refuses before anything is written. Who may run it is decided
 * outside this module (owner's choice pending between a server-side owner action and
 * a manual run); this module checks the facts, not the caller.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { runReview } from './design-skill-review.mjs';
import { DESIGN_SKILL_PIN_REL } from './design-skill-pin.mjs';
import { listNonRegularFiles, scanDesignSkillTree } from './design-skill-tree.mjs';

const TOOLS_REL = 'server/assets/design-tools';
const SKILL_REL = `${TOOLS_REL}/impeccable`;
const POLICY_REL = 'scripts/release-license-allowlist.json';
const KEPT_NASSAJ_FILES = ['scripts/impeccable', 'scripts/impeccable.cmd'];
const ARCHES = ['arm64', 'x64'];
const MARKER = '\n<!-- Modified by Nassaj: one package-runner/network passage reworded for the pinned'
  + ' offline copy (see NOTICE.md). -->\n';

/** The upstream passages Nassaj rewords in every vendored copy. */
export const MD_EDITS = Object.freeze([
  ['reference/routing.md', '(the bundled detector over local files: no network, no npx;',
    '(the bundled detector over local files: no network;'],
  ['reference/doctor.md', 'fixed by `npx impeccable update` or the plugin manager, not doctor)',
    'fixed only by a Nassaj update, not doctor)'],
  ['reference/hooks.md',
    'tell the user to run `npx impeccable install` and `hermes plugins enable impeccable-design-hook`.'
      + ' On Pi: `npx impeccable install`, then `/reload`.',
    "tell the user automatic hooks are not available in Nassaj's pinned copy and run the detector manually instead."],
  ['reference/new-work.md',
    "unless DESIGN.md names it, first run `.claude/skills/impeccable/scripts/impeccable world <id>` (stop on failure;"
      + ' never rerun `context`; while shaping, only read `--print`). If it writes nothing, ask, then replace DESIGN.md'
      + " and `.impeccable/design.json` with `--print`'s `design_md` and `sidecar`. Then step 2 and"
      + ' `concept-seed --scope surface`.',
    "unless DESIGN.md names it, catalog worlds are not available in Nassaj's pinned offline copy. Tell the user once,"
      + ' then shape the direction from their own words through the normal steps.'],
  ['reference/new-work-world.md',
    'run it and start the decision page outside the sandbox: the roll is one GET to https://impeccable.style/api/roll'
      + ' and deals no worlds without the network, and the page binds a port.',
    'start only the decision page outside the sandbox, because it binds a port; the roll needs no network in'
      + " Nassaj's pinned offline copy and reports itself as degraded."],
]);

/**
 * NOTICE.md for one pinned release; `upstreamNotice` is the tag's NOTICE.md verbatim.
 * @param {{tag: string, commit: string, zipSha256: string, engineVersion: string}} pin
 * @param {string} upstreamNotice
 */
export function renderNotice({ tag, commit, zipSha256, engineVersion }, upstreamNotice) {
  return `# NOTICE

This folder is a vendored copy of the Impeccable design skill, distributed with
Nassaj under the Apache License, Version 2.0 (see \`LICENSE\` in this folder).

- Source: https://github.com/pbakaus/impeccable
- Tag: \`${tag}\` (commit ${commit})
- Files: the \`.claude/skills/impeccable/\` folder of the tag's release asset
  \`universal.zip\` (sha256 ${zipSha256}),
  copied byte-exact except the files listed below. \`LICENSE\` is the tag's root \`LICENSE\`.
- Engine: the detector engine is not in this folder. It is the npm package
  \`@impeccable/cli-linux-x64\` or \`@impeccable/cli-linux-arm64\`, pinned to the exact
  version in \`scripts/VERSION\` (${engineVersion}), whose binaries match \`scripts/engine-checksums.txt\`.

## Modified by Nassaj

- \`scripts/impeccable\`: replaced. Upstream's launcher could download an engine. This one
  runs only the pinned engine from Nassaj's \`node_modules\`, offline, with a minimal env and
  an empty per-run \`HOME\`. It refuses the verbs that sign in, install, update or rewrite harness
  settings, every \`hooks\` verb except \`hooks ignore-value\` (which writes only the project's
  own \`.impeccable/config.json\`), and \`doctor --fix\`.
- \`scripts/impeccable.cmd\`: replaced by a stub. Nassaj does not run on Windows.
- \`reference/routing.md\`, \`reference/doctor.md\`, \`reference/hooks.md\`, \`reference/new-work.md\`,
  \`reference/new-work-world.md\`: one passage each that pointed at a package runner, a download
  or the network, reworded for the pinned offline copy.
- \`NOTICE.md\`: this file, added.

## Upstream NOTICE.md (verbatim, from the tag)

${upstreamNotice}`;
}

const day = now => new Date(now).toISOString().slice(0, 10);
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const TARGETS = [SKILL_REL, DESIGN_SKILL_PIN_REL, 'package.json', 'package-lock.json', POLICY_REL];
const FILE_TARGETS = TARGETS.filter(rel => rel !== SKILL_REL);

/**
 * qa M5: only a development checkout may be bumped — never a release asset root, the
 * running app root (from NASSAJ_DESIGN_SKILL), the root an inherited NASSAJ_RELEASE_ROOT
 * or NASSAJ_LIVE_ROOT names, or a folder that is not the top of its own git work tree.
 */
export function assertDevelopmentCheckout(root, env = process.env) {
  const refuse = why => { throw new Error(`refusing: not a development checkout (${why})`); };
  const real = fs.realpathSync(root);
  if (fs.existsSync(path.join(real, 'RELEASE_ASSET_MANIFEST.json'))) refuse('release asset root');
  // qa r2: every agent spawn carries NASSAJ_DESIGN_SKILL=<app root>/server/assets/design-tools/impeccable,
  // so the root of the running app (the live root on a fleet node) is known and refused.
  if (env.NASSAJ_DESIGN_SKILL) {
    const appRoot = path.resolve(env.NASSAJ_DESIGN_SKILL, '..', '..', '..', '..');
    if (real === (fs.existsSync(appRoot) ? fs.realpathSync(appRoot) : appRoot)) refuse('the running app root');
  }
  for (const key of ['NASSAJ_RELEASE_ROOT', 'NASSAJ_LIVE_ROOT']) {
    if (!env[key]) continue;
    const marked = fs.existsSync(env[key]) ? fs.realpathSync(env[key]) : path.resolve(env[key]);
    if (real === marked || real.startsWith(`${marked}${path.sep}`)) refuse(`inside ${key}`);
  }
  let top = '';
  try { top = git(real, 'rev-parse', '--show-toplevel').trim(); } catch { refuse('not a git work tree'); }
  if (fs.realpathSync(top) !== real) refuse('not the top of its git work tree');
}

/** Refuse anything staged anywhere, and any change (even untracked) under the target paths (qa M3). */
function assertClean(root) {
  if (git(root, 'diff', '--cached', '--name-only').trim()) {
    throw new Error('refusing: the git index already has staged changes');
  }
  if (git(root, 'status', '--porcelain', '--untracked-files=all', '--', ...TARGETS).trim()) {
    throw new Error('refusing: target paths are not clean');
  }
}

/** Build the new vendored folder at `staging`, keeping Nassaj's files and edits; scan it. */
function stageTree(root, staging, upstreamDir, { license, notice }) {
  const dir = path.join(root, SKILL_REL);
  fs.cpSync(upstreamDir, staging, { recursive: true, verbatimSymlinks: true });
  for (const rel of KEPT_NASSAJ_FILES) fs.copyFileSync(path.join(dir, rel), path.join(staging, rel));
  for (const [rel, from, to] of MD_EDITS) {
    const file = path.join(staging, rel);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (text.includes(from)) fs.writeFileSync(file, `${text.replace(from, () => to)}${MARKER}`);
    else if (!text.includes(to)) throw new Error(`refusing: upstream reworded the passage Nassaj edits in ${rel}`);
  }
  fs.writeFileSync(path.join(staging, 'LICENSE'), license);
  fs.writeFileSync(path.join(staging, 'NOTICE.md'), notice);
  const bad = [...scanDesignSkillTree(staging).map(h => `${h.file}:${h.token}`),
    ...listNonRegularFiles(staging).map(file => `${file}:non-regular`)];
  if (bad.length) throw new Error(`refusing: vendored tree holds ${bad.join(', ')}`);
}

/** qa H1: fresh override evidence from this review's facts, never copied from the last one. */
function freshOverrides(facts, tag, previousVersion, now) {
  const { engineVersion } = facts.target;
  return ARCHES.map(arch => {
    const name = `@impeccable/cli-linux-${arch}`;
    const lic = facts.engineLicense[arch];
    const sameText = lic.sha256 === lic.previousSha256 ? 'same bytes' : 'same text except line endings';
    return {
      package: `${name}@${engineVersion}`, license: 'Apache-2.0',
      evidence: `package.json declares "${lic.declared}"; tarball LICENSE sha256 ${lic.sha256}, ${sameText} as`
        + ` the reviewed ${name}@${previousVersion}; ${name}@${engineVersion} is the engine of ${tag}`
        + ' (T-2179 monthly review, no red flag)',
      reviewed: `${day(now)} design-skill-bump (T-2179, ADR-251); legal confirmation pending`,
    };
  });
}

/** The new bytes of package.json, the licence policy and pin.json. */
function newFiles(root, facts, tag, previousVersion, now) {
  const { engineVersion } = facts.target;
  const pkg = readJson(path.join(root, 'package.json'));
  for (const arch of ARCHES) pkg.optionalDependencies[`@impeccable/cli-linux-${arch}`] = engineVersion;
  const policy = readJson(path.join(root, POLICY_REL));
  const at = policy.overrides.findIndex(entry => entry.package.startsWith('@impeccable/'));
  policy.overrides = policy.overrides.filter(entry => !entry.package.startsWith('@impeccable/'));
  policy.overrides.splice(at, 0, ...freshOverrides(facts, tag, previousVersion, now));
  return {
    'package.json': json(pkg), [POLICY_REL]: json(policy),
    [DESIGN_SKILL_PIN_REL]: json({ skillTag: tag, engineVersion, pinnedAt: day(now), reviewedAt: day(now) }),
  };
}

/** Snapshot of the file targets (null = absent), to restore after a failure. */
const snapshot = root => Object.fromEntries(FILE_TARGETS.map(rel => {
  const file = path.join(root, rel);
  return [rel, fs.existsSync(file) ? fs.readFileSync(file) : null];
}));

/** Put back the old folder and files and unstage the targets. */
function restore(root, backup, saved) {
  const dir = path.join(root, SKILL_REL);
  if (fs.existsSync(backup)) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(backup, dir);
  }
  for (const [rel, bytes] of Object.entries(saved)) {
    if (bytes === null) fs.rmSync(path.join(root, rel), { force: true });
    else fs.writeFileSync(path.join(root, rel), bytes);
  }
  git(root, 'reset', '-q', '--', ...TARGETS);
}

/** Swap the staged folder and files in, update the lock, commit; restore everything on failure. */
async function swapAndCommit(root, staging, files, { tag, engineVersion, updateLock }) {
  const dir = path.join(root, SKILL_REL);
  const backup = `${dir}.nassaj-backup`;
  const saved = snapshot(root);
  try {
    fs.renameSync(dir, backup);
    fs.renameSync(staging, dir);
    for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(root, rel), text);
    await updateLock(root);
    const lock = fs.existsSync(path.join(root, 'package-lock.json')) ? ['package-lock.json'] : [];
    git(root, 'add', '--', SKILL_REL, ...Object.keys(files), ...lock);
    git(root, 'commit', '-q', '-m', `chore(design-skill): pin ${tag} and engine ${engineVersion} (T-2179)`,
      '-m', 'Monthly review: no red flag. Re-vendored by scripts/design-skill-bump.mjs.');
  } catch (error) {
    restore(root, backup, saved);
    throw error;
  } finally {
    fs.rmSync(backup, { recursive: true, force: true });
  }
}

/**
 * Bump to skill `version` after a clean review, then commit once.
 * @param {{root: string, source: object, version: string, now: number,
 *   updateLock: (root: string) => Promise<void>, env?: NodeJS.ProcessEnv}} input
 * @returns {Promise<object>} the review facts
 */
export async function bumpDesignSkill({ root, source, version, now, updateLock, env = process.env }) {
  const tag = `skill-v${version.replace(/^skill-v/, '')}`;
  assertDevelopmentCheckout(root, env);
  assertClean(root);
  const facts = await runReview({ root, source, now, targetTag: tag });
  if (facts.redFlag) throw new Error(`refusing: red flag: ${facts.redFlags.map(flag => flag.code).join(', ')}`);
  const previousVersion = readJson(path.join(root, DESIGN_SKILL_PIN_REL)).engineVersion;
  const tree = await source.skillTree(tag);
  const { engineVersion } = facts.target;
  const notice = renderNotice({ tag, commit: await source.tagCommit(tag), zipSha256: tree.zipSha256, engineVersion },
    await source.notice(tag));
  const staging = `${path.join(root, SKILL_REL)}.nassaj-staging`;
  fs.rmSync(staging, { recursive: true, force: true });
  try {
    stageTree(root, staging, tree.dir, { license: await source.license(tag), notice });
    await swapAndCommit(root, staging, newFiles(root, facts, tag, previousVersion, now),
      { tag, engineVersion, updateLock });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return facts;
}

/**
 * Record "defer a month": only reviewedAt moves; one commit of pin.json.
 * @param {{root: string, now: number, env?: NodeJS.ProcessEnv}} input
 */
export async function deferDesignSkillReview({ root, now, env = process.env }) {
  assertDevelopmentCheckout(root, env);
  assertClean(root);
  const file = path.join(root, DESIGN_SKILL_PIN_REL);
  fs.writeFileSync(file, json({ ...readJson(file), reviewedAt: day(now) }));
  git(root, 'add', '--', DESIGN_SKILL_PIN_REL);
  git(root, 'commit', '-q', '-m', `chore(design-skill): defer the monthly review to ${day(now)} (T-2179)`);
}
