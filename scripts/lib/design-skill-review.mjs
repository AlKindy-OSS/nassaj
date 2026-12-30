/**
 * T-2179 / ADR-251 stage B: the monthly design-skill review. Fixed and deterministic
 * (no model): it compares the current pin with the newest stable upstream `skill-v*`
 * release and returns facts only. Any new hook event, command, host or self-update
 * path, a licence change, an engine install script or an engine checksum mismatch is
 * a red flag, and a red flag is never recommended. The agent summarises the facts;
 * it does not decide them.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { listNonRegularFiles, scanDesignSkillTree } from './design-skill-tree.mjs';
import { designSkillPinAgeDays, readDesignSkillPin } from './design-skill-pin.mjs';

export const REVIEW_SCHEMA = 'nassaj-design-skill-review/v1';
export const SAMPLE_REL = 'server/assets/design-tools/sample/rtl-sample.html';
const PINNED_CHECKSUMS_REL = 'server/assets/design-tools/impeccable/scripts/engine-checksums.txt';
const ARCHES = ['x64', 'arm64'];
const EXCERPT_CHARS = 600;
const HOOK_EVENT = /\b(?:PreToolUse|PostToolUse|PostToolUseFailure|UserPromptSubmit|Stop|SubagentStop|SessionStart|SessionEnd|Notification|PreCompact|beforeSubmitPrompt|beforeShellExecution|beforeReadFile|afterFileEdit|afterAgentResponse)\b/g;
const URL_HOST = /\bhttps?:\/\/([a-z0-9.-]+\.[a-z]{2,})/gi;
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare'];
/** Upstream launchers Nassaj always replaces, so their tokens never ship (coordinator decision). */
const REPLACED_LAUNCHERS = new Set(['scripts/impeccable', 'scripts/impeccable.cmd']);

/** Compare dotted numeric versions. */
export function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

const skillVersion = tag => tag.replace(/^skill-v/, '');
const isSkill = release => /^skill-v\d+\.\d+\.\d+$/.test(release.tag_name) && !release.draft;

/** Every regular file under `dir` → sha256, keyed by sorted relative path. */
function hashTree(dir) {
  const out = {};
  const walk = rel => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) out[child] = createHash('sha256').update(fs.readFileSync(path.join(dir, child))).digest('hex');
    }
  };
  walk('');
  return out;
}

/** Added, changed and removed paths between two hashed trees. */
export function diffTrees(oldHashes, newHashes) {
  const sorted = list => list.sort();
  return {
    added: sorted(Object.keys(newHashes).filter(file => !(file in oldHashes))),
    changed: sorted(Object.keys(newHashes).filter(file => file in oldHashes && oldHashes[file] !== newHashes[file])),
    removed: sorted(Object.keys(oldHashes).filter(file => !(file in newHashes))),
  };
}

/** All text of a tree (latin1, so binaries never throw), plus extra hook texts. */
function treeText(dir, extra = []) {
  return [...Object.keys(hashTree(dir)).map(rel => fs.readFileSync(path.join(dir, rel), 'latin1')), ...extra].join('\n');
}

const uniqueMatches = (text, pattern, group = 0) => [...new Set([...text.matchAll(pattern)].map(match => match[group]))];
const added = (oldList, newList) => newList.filter(item => !oldList.includes(item)).sort();

/** Hosts named in URLs (lower-cased). */
export const hostsIn = text => uniqueMatches(text, URL_HOST, 1).map(host => host.toLowerCase());
/** Known agent-harness hook event names. */
export const hookEventsIn = text => uniqueMatches(text, HOOK_EVENT);

/** Command names from a tree's scripts/command-metadata.json. */
function commandsIn(dir) {
  const file = path.join(dir, 'scripts', 'command-metadata.json');
  return fs.existsSync(file) ? Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).sort() : [];
}

/** `{asset: sha256}` for one engine version from engine-checksums.txt. */
export function parseChecksums(text, version) {
  const out = {};
  for (const line of text.split('\n')) {
    const [v, asset, sum] = line.trim().split(/\s+/);
    if (v === version && /^[0-9a-f]{64}$/.test(sum ?? '')) out[asset] = sum;
  }
  return out;
}

/** Run one engine on the sample page offline with a minimal env; summarise its findings. */
export function runDetector(binary, sample) {
  const run = spawnSync(binary, ['detect', '--json', sample], {
    encoding: 'utf8', timeout: 60_000, cwd: path.dirname(sample),
    env: { PATH: '/usr/bin:/bin', HOME: path.dirname(binary), IMPECCABLE_OFFLINE: '1', DO_NOT_TRACK: '1' },
  });
  try {
    const findings = JSON.parse(run.stdout);
    const byAntipattern = {};
    for (const { antipattern } of findings) byAntipattern[antipattern] = (byAntipattern[antipattern] ?? 0) + 1;
    return { total: findings.length, byAntipattern: Object.fromEntries(Object.entries(byAntipattern).sort()) };
  } catch {
    return { error: `detector produced no JSON (exit ${run.status})` };
  }
}

/**
 * Newest stable skill release above the pin (or exactly `targetTag`), newer
 * prereleases, and the changelog between.
 */
function pickTarget(releases, current, targetTag = null) {
  const skills = releases.filter(isSkill).filter(r => compareVersions(skillVersion(r.tag_name), current) > 0)
    .sort((a, b) => compareVersions(skillVersion(b.tag_name), skillVersion(a.tag_name)));
  const stable = skills.filter(release => !release.prerelease);
  const target = targetTag ? stable.find(release => release.tag_name === targetTag) : (stable[0] ?? null);
  if (targetTag && !target) throw new Error(`${targetTag} is not a stable skill release above the pin`);
  return {
    target,
    newerPrereleases: skills.filter(release => release.prerelease
      && (!target || compareVersions(skillVersion(release.tag_name), skillVersion(target.tag_name)) > 0))
      .map(release => release.tag_name),
    changelog: stable.filter(release => compareVersions(skillVersion(release.tag_name),
      skillVersion(target?.tag_name ?? 'skill-v0.0.0')) <= 0).map(release => ({
      tag: release.tag_name, publishedAt: release.published_at,
      excerpt: String(release.body ?? '').replace(/\r/g, '').slice(0, EXCERPT_CHARS),
    })),
  };
}

/** Licence, install-script and checksum facts of the target engines. */
async function engineFacts(source, version, checksums, previousVersion) {
  const engines = {};
  const engineInstallScripts = {};
  const engineChecksums = {};
  const engineLicense = {};
  for (const arch of ARCHES) {
    engines[arch] = await source.engine(arch, version);
    const scripts = engines[arch].manifest.scripts ?? {};
    engineInstallScripts[arch] = INSTALL_SCRIPTS.filter(name => name in scripts);
    const expected = checksums[`impeccable-linux-${arch}`] ?? null;
    const actual = sha256(fs.readFileSync(engines[arch].binary));
    engineChecksums[arch] = { expected, actual, match: expected === actual };
    engineLicense[arch] = licenseFacts(engines[arch], await source.engine(arch, previousVersion));
  }
  return { engines, engineInstallScripts, engineChecksums, engineLicense };
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Licence text compared with CRLF read as LF; every other byte still counts (B-2294). */
const normalizeLineEndings = text => String(text ?? '').replaceAll('\r\n', '\n');

/** qa H1: the declared licence and the tarball LICENSE of an engine against the pinned one's. */
function licenseFacts(engine, previous) {
  const fact = { declared: engine.manifest.license ?? null, sha256: sha256(engine.licenseText ?? ''),
    previousDeclared: previous.manifest.license ?? null, previousSha256: sha256(previous.licenseText ?? '') };
  return { ...fact, changed: fact.declared !== fact.previousDeclared || !engine.licenseText
    || normalizeLineEndings(engine.licenseText) !== normalizeLineEndings(previous.licenseText) };
}

/** Which red flags the facts raise. */
export function redFlagsOf(facts) {
  const flags = [];
  const flag = (code, detail) => flags.push({ code, detail });
  if (facts.newHookEvents.length) flag('new_hook_event', facts.newHookEvents.join(', '));
  if (facts.newCommands.length) flag('new_command', facts.newCommands.join(', '));
  if (facts.newHosts.length) flag('new_host', facts.newHosts.join(', '));
  if (facts.newForbiddenTokens.length) {
    flag('self_update', facts.newForbiddenTokens.map(hit => `${hit.file}:${hit.token}`).join(', '));
  }
  if (facts.licenseChanged) flag('license_change', 'upstream LICENSE differs from the pinned tag');
  if (facts.nonRegularFiles.length) flag('non_regular_file', facts.nonRegularFiles.join(', '));
  const newScripts = facts.tree.added.filter(file => file.startsWith('scripts/'));
  if (newScripts.length) flag('new_script_file', newScripts.join(', '));
  for (const arch of ARCHES) {
    if (facts.engineLicense[arch].changed) flag('engine_license_change', arch);
    if (facts.engineInstallScripts[arch].length) flag('engine_install_script', `${arch}: ${facts.engineInstallScripts[arch]}`);
    if (!facts.engineChecksums[arch].match) flag('engine_checksum_mismatch', arch);
  }
  return flags;
}

/** The tree, surface and licence comparison between two upstream skill trees. */
async function compareSkill(source, oldTag, newTag) {
  const [oldTree, newTree] = [await source.skillTree(oldTag), await source.skillTree(newTag)];
  const [oldText, newText] = [treeText(oldTree.dir, oldTree.hookTexts), treeText(newTree.dir, newTree.hookTexts)];
  const hit = item => `${item.file}:${item.token}`;
  const oldHits = scanDesignSkillTree(oldTree.dir).map(hit);
  return {
    newTree,
    tree: diffTrees(hashTree(oldTree.dir), hashTree(newTree.dir)),
    newHosts: added(hostsIn(oldText), hostsIn(newText)),
    newCommands: added(commandsIn(oldTree.dir), commandsIn(newTree.dir)),
    removedCommands: added(commandsIn(newTree.dir), commandsIn(oldTree.dir)),
    newHookEvents: added(hookEventsIn(oldText), hookEventsIn(newText)),
    nonRegularFiles: listNonRegularFiles(newTree.dir),
    newForbiddenTokens: scanDesignSkillTree(newTree.dir)
      .filter(item => !REPLACED_LAUNCHERS.has(item.file) && !oldHits.includes(hit(item))),
    licenseChanged: normalizeLineEndings(await source.license(oldTag))
      !== normalizeLineEndings(await source.license(newTag)),
  };
}

/**
 * Gather the review facts.
 * @param {{root: string, source: object, now: number, hostArch?: string, targetTag?: string}} input
 *   `source` provides releases(), skillTree(tag), license(tag) and engine(arch, version).
 * @returns {Promise<object>} facts with `redFlag` and `recommendation` (never | eligible | up_to_date)
 */
export async function runReview({ root, source, now, hostArch = process.arch, targetTag = null }) {
  const pin = readDesignSkillPin(root);
  const current = { ...pin, ageDays: designSkillPinAgeDays(pin, now) };
  const picked = pickTarget(await source.releases(), skillVersion(pin.skillTag), targetTag);
  const base = { schema: REVIEW_SCHEMA, current, newerPrereleases: picked.newerPrereleases };
  if (!picked.target) {
    return { ...base, target: null, changelog: [], redFlags: [], redFlag: false, recommendation: 'up_to_date' };
  }
  const skill = await compareSkill(source, pin.skillTag, picked.target.tag_name);
  const engineVersion = fs.readFileSync(path.join(skill.newTree.dir, 'scripts', 'VERSION'), 'utf8').trim();
  if (!/^\d+\.\d+\.\d+$/.test(engineVersion)) throw new Error('upstream engine VERSION is malformed');
  const checksums = parseChecksums(
    fs.readFileSync(path.join(skill.newTree.dir, 'scripts', 'engine-checksums.txt'), 'utf8'), engineVersion);
  const engine = await engineFacts(source, engineVersion, checksums, pin.engineVersion);
  const { newTree: _tree, ...skillFacts } = skill;
  const facts = {
    ...base,
    target: { skillTag: picked.target.tag_name, engineVersion, publishedAt: picked.target.published_at },
    changelog: picked.changelog,
    ...skillFacts,
    engineInstallScripts: engine.engineInstallScripts,
    engineChecksums: engine.engineChecksums,
    engineLicense: engine.engineLicense,
    detector: await detectorFacts(source, root, pin.engineVersion, engine, hostArch),
  };
  facts.redFlags = redFlagsOf(facts);
  facts.redFlag = facts.redFlags.length > 0;
  facts.recommendation = facts.redFlag ? 'never' : 'eligible';
  return facts;
}

/** Old vs new detector findings on the fixed RTL sample; a new engine runs only if its checksum matched. */
async function detectorFacts(source, root, oldVersion, engine, hostArch) {
  if (!ARCHES.includes(hostArch)) return { error: `no engine for ${hostArch}` };
  if (!engine.engineChecksums[hostArch].match) return { error: 'new engine checksum mismatch; not run' };
  const sample = path.join(root, SAMPLE_REL);
  const oldBinary = (await source.engine(hostArch, oldVersion)).binary;
  const pinned = parseChecksums(fs.readFileSync(path.join(root, PINNED_CHECKSUMS_REL), 'utf8'), oldVersion);
  const oldSha = createHash('sha256').update(fs.readFileSync(oldBinary)).digest('hex');
  if (pinned[`impeccable-linux-${hostArch}`] !== oldSha) return { error: 'pinned engine checksum mismatch; not run' };
  const before = runDetector(oldBinary, sample);
  const after = runDetector(engine.engines[hostArch].binary, sample);
  const names = summary => Object.keys(summary.byAntipattern ?? {});
  return { sample: SAMPLE_REL, old: before, new: after,
    added: added(names(before), names(after)), removed: added(names(after), names(before)) };
}
