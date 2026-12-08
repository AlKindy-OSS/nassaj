#!/usr/bin/env node
/**
 * claude-redaction-hook-bundle (T-1801 M4, ADR-236 §3c; T-2147): keeps the Claude redaction hook
 * bundle in step with the canonical detector and pins it for the server. Since M6 the bundle carries
 * two tagged settings entries (PostToolUse redaction, PreToolUse write guard) with `@BUNDLE_DIR@`
 * for the bundle directory. Since T-2147 the SERVER deploys the bundle on every node and renders the
 * entries (redaction-bundle-deploy.js); no install command is run on a node.
 *
 *   --check                 exit 1 when a library copy, MANIFEST.json or the server's pinned
 *                           digest (claude-hook-lib-digest.js) differs from what --write makes
 *   --write                 copy the library sources byte for byte, rewrite MANIFEST.json, the
 *                           server's pinned digest and the bundle pin (claude-hook-bundle-pin.js)
 *   --install --core <dir>  MAINTAINER TOOL for the nassaj-core source repo only (its tracked copy
 *                           that Codex and agy run, ADR-236 U4): show what refreshing <dir> would
 *                           change (dry run); --apply writes, and refuses a dirty nassaj-core tree.
 *                           Never a node step.
 *   --uninstall --core <dir> show what removing the tagged entry and the bundle dir would change;
 *                           --apply writes
 *   --help                  usage and the emergency procedure
 * <dir> must be $HOME/nassaj-core (the wrapper there runs from it).
 *
 * Library files keep their nassaj-dev layout under lib/ so their relative imports resolve
 * unchanged (no rewrite, so "byte-identical" is the whole parity rule).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LIB_FILES, computeLibDigest } from '../server/assets/claude-hooks/model-secret-redact/lib-digest.js';
import {
  MANIFEST_FILE, buildManifest, bundleFiles, verifyManifest,
} from '../server/assets/claude-hooks/model-secret-redact/verify-manifest.js';
import { fileSetDigest } from '../server/services/model-redaction/bundle-file-set.js';
import {
  CORE_BUNDLE_DIR_WORD, REDACTION_TAG, renderEntry, withoutTaggedHooks,
} from '../server/services/model-redaction/redaction-entries.js';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BUNDLE_REL = 'server/assets/claude-hooks/model-secret-redact';
export const DIGEST_MODULE_REL = 'server/services/model-redaction/claude-hook-lib-digest.js';
/** The server module that pins the bundle's file digests and settings entries for the spawn drift check (M6). */
export const PIN_MODULE_REL = 'server/services/model-redaction/claude-hook-bundle-pin.js';
export const CORE_BUNDLE_REL = 'hooks/model-secret-redact';
export const CORE_SETTINGS_REL = 'settings.json';
/** The settings entries the bundle installs (M4 PostToolUse redaction, M6 PreToolUse write guard), all tagged. */
export const ENTRY_FILES = Object.freeze(['settings-entry.json', 'write-guard-entry.json']);
/** The Codex and agy PostToolUse entries nassaj-core ships (M7); pinned for the Codex trust check. */
export const NATIVE_ENTRIES_FILE = 'native-entries.json';
/** The script the Codex/agy wrapper runs; its import closure is what those harnesses execute (U4). */
export const NATIVE_HOOK_ENTRY = 'native-hook.js';
/** The live-recorded shape fixture of the newest verified Claude version. */
export const SHAPE_FIXTURE_REL = 'server/assets/claude-hooks/__tests__/fixtures/claude-hook-shapes.json';
/**
 * Every live-recorded shape fixture (T-2158): the newest as SHAPE_FIXTURE_REL, older verified
 * versions as `claude-hook-shapes-<version>.json`, each re-recorded with the current live cases.
 */
export const SHAPE_FIXTURE_NAME = /^claude-hook-shapes(?:-\d+\.\d+\.\d+)?\.json$/;
const TAG = REDACTION_TAG;

const HELP = `claude-redaction-hook-bundle (T-1801 M4, ADR-236)
  --check | --write | --install --core $HOME/nassaj-core [--apply] | --uninstall --core $HOME/nassaj-core [--apply]

Emergency (ADR-236 §2): a provisioned node whose host.fp is corrupt withholds every Bash, Read and MCP
result for every Claude session, the owner's included, until the server rewrites the set. If the
server is down and cannot rewrite it, as the owner in a terminal (not through an agent):
  rm ~/.config/nassaj/redaction/host.fp ~/.config/nassaj/redaction/provisioned
The node then reads as unprovisioned: the hook is inert with the redaction_unprovisioned warning.
Start the server: it re-provisions on start and redaction resumes. Keep host.key (a new key only
invalidates old MACs). To remove the hook itself: --uninstall --core $HOME/nassaj-core --apply.
`;

/** [bundle-relative copy, repo-relative source] for each library file. */
export const LIB_SOURCES = Object.freeze(LIB_FILES.map((rel) => [rel, `server/${rel.slice('lib/'.length)}`]));

const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file) : null);
const manifestText = (dir) => `${JSON.stringify(buildManifest(dir), null, 2)}\n`;

/** The live-recorded shape fixtures, parsed, in file-name order. */
export function shapeFixtures(repoRoot = REPO_ROOT) {
  const dir = path.dirname(path.join(repoRoot, SHAPE_FIXTURE_REL));
  return fs.readdirSync(dir).filter((name) => SHAPE_FIXTURE_NAME.test(name)).sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
}

/** The Claude versions a shape fixture was recorded on with every live case passing (live contract), sorted. */
export function verifiedClaudeVersions(repoRoot = REPO_ROOT) {
  const passed = shapeFixtures(repoRoot).filter((f) => f.wire.length > 0 && f.wire.every((row) => row.ok === true));
  return [...new Set(passed.map((f) => f.claudeVersion))].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

/** The server module that pins the library digest and the verified Claude versions in host.fp. */
export function digestModuleText(digest, versions) {
  return `/**\n * Generated by scripts/claude-redaction-hook-bundle.mjs --write (T-1801 M4, ADR-236 §3c). Do not edit.\n`
    + ` * The sha256 library digest of the Claude redaction hook bundle; the known-value service pins it\n`
    + ` * in host.fp, and a hook whose own digest differs logs \`redaction_lib_drift\`.\n`
    + ` * The Claude Code versions the hook's shape adapters were verified on live (the recorded shape\n`
    + ` * fixture); a hook under another version logs \`redaction_claude_unverified\`.\n */\n`
    + `export const CLAUDE_HOOK_LIB_DIGEST = '${digest}';\n`
    + `export const CLAUDE_REDACTION_VERIFIED_VERSIONS = Object.freeze(${JSON.stringify(versions)});\n`;
}

const pinnedModuleText = (repoRoot, bundle) => digestModuleText(computeLibDigest(bundle), verifiedClaudeVersions(repoRoot));

/** Relative module specifiers a JS file imports: static `import`/`export … from` and `import('…')`. */
const SPECIFIER_RE = /\b(?:import|export)\s[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s*['"]([^'"]+)['"]/gm;

/**
 * The bundle files `entry` loads: its static and literal dynamic import closure (relative imports
 * only; built-ins are not files of the bundle), sorted.
 * @param {string} bundle
 * @param {string} entry bundle-relative
 */
export function importClosure(bundle, entry) {
  const seen = new Set();
  const visit = (rel) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const text = fs.readFileSync(path.join(bundle, rel), 'utf8');
    for (const match of text.matchAll(SPECIFIER_RE)) {
      const spec = match[1] ?? match[2] ?? match[3];
      if (spec.startsWith('.')) visit(path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)));
    }
  };
  visit(entry);
  return [...seen].sort();
}

/** What the Codex/agy hook executes (U4): the closure of native-hook.js plus package.json (`type: module`). */
export function nativeHookFiles(bundle) {
  return [...importClosure(bundle, NATIVE_HOOK_ENTRY), 'package.json'].sort();
}

/** The tagged entry templates, named for the drift check (`@BUNDLE_DIR@` unrendered). */
function entryTemplates(bundle) {
  return ENTRY_FILES.map((name) => {
    const { event, matcher, hook } = JSON.parse(fs.readFileSync(path.join(bundle, name), 'utf8'));
    return { name: name === 'settings-entry.json' ? 'redact' : 'guard', event, matcher, command: hook.command, timeout: hook.timeout };
  });
}

/** The Codex and agy entries of native-entries.json, without the comment. */
function nativeEntries(bundle) {
  const native = JSON.parse(fs.readFileSync(path.join(bundle, NATIVE_ENTRIES_FILE), 'utf8'));
  const entries = Object.fromEntries(['codex', 'agy'].map((harness) => {
    const { event, matcher, command, timeout } = native[harness];
    return [harness, { event, matcher, command, timeout }];
  }));
  return { entries, versions: native.verifiedVersions };
}

/** The pin module: the bundle's file digests and id, the entry templates and the Codex/agy native pin. */
export function pinModuleText(bundle) {
  const files = buildManifest(bundle).files;
  const nativeFiles = Object.fromEntries(nativeHookFiles(bundle).map((rel) => [rel, files[rel]]));
  const native = nativeEntries(bundle);
  const json = (value) => JSON.stringify(value, null, 2);
  return `/**\n * Generated by scripts/claude-redaction-hook-bundle.mjs --write (T-1801 M6, ADR-236 §6; T-2147). Do not edit.\n`
    + ` * REDACTION_BUNDLE_FILES: every bundle file's sha256 (MANIFEST.json aside); the server deploys exactly\n`
    + ` * these under <nassajDataDir()>/model-secret-redact/REDACTION_BUNDLE_ID (their fileSetDigest).\n`
    + ` * CLAUDE_HOOK_ENTRIES: the two tagged entries, \`@BUNDLE_DIR@\` unrendered.\n`
    + ` * NATIVE_HOOK_FILES: what the Codex/agy hook runs (the import closure of native-hook.js plus package.json);\n`
    + ` * NATIVE_HOOK_BUNDLE_SHA256 is their digest, which must be in KNOWN_NATIVE_BUNDLE_SHA256 (RELEASING inv. 6).\n`
    + ` * NATIVE_REDACT_ENTRIES (M7): the Codex and agy PostToolUse entries nassaj-core ships (native-entries.json,\n`
    + ` * \`@NASSAJ_CORE@\` unrendered); the Codex trust check accepts the Codex one byte for byte.\n`
    + ` * NATIVE_REDACT_VERIFIED_VERSIONS: the CLI versions the channels were measured on.\n */\n`
    + `export const REDACTION_BUNDLE_FILES = Object.freeze(${json(files)});\n`
    + `export const REDACTION_BUNDLE_ID = '${fileSetDigest(files)}';\n`
    + `export const CLAUDE_HOOK_ENTRIES = Object.freeze(${json(entryTemplates(bundle))});\n`
    + `export const NATIVE_HOOK_FILES = Object.freeze(${json(nativeFiles)});\n`
    + `export const NATIVE_HOOK_BUNDLE_SHA256 = '${fileSetDigest(nativeFiles)}';\n`
    + `export const NATIVE_REDACT_ENTRIES = Object.freeze(${json(native.entries)});\n`
    + `export const NATIVE_REDACT_VERIFIED_VERSIONS = Object.freeze(${JSON.stringify(native.versions)});\n`;
}

/** Drift lines (empty when the bundle is in step with its sources). */
export function checkBundle(repoRoot = REPO_ROOT) {
  const bundle = path.join(repoRoot, BUNDLE_REL);
  const problems = [];
  for (const [copy, source] of LIB_SOURCES) {
    const want = read(path.join(repoRoot, source));
    const have = read(path.join(bundle, copy));
    if (!want || !have || !want.equals(have)) problems.push(`library copy differs from ${source}: ${copy}`);
  }
  if (String(read(path.join(bundle, MANIFEST_FILE))) !== manifestText(bundle)) problems.push(`${MANIFEST_FILE} is stale`);
  const pinned = String(read(path.join(repoRoot, DIGEST_MODULE_REL)));
  if (pinned !== pinnedModuleText(repoRoot, bundle)) problems.push(`${DIGEST_MODULE_REL} is stale`);
  if (String(read(path.join(repoRoot, PIN_MODULE_REL))) !== pinModuleText(bundle)) problems.push(`${PIN_MODULE_REL} is stale`);
  return problems;
}

/** Regenerates the library copies, MANIFEST.json and the pinned digest; returns what changed. */
export function writeBundle(repoRoot = REPO_ROOT) {
  const bundle = path.join(repoRoot, BUNDLE_REL);
  const changed = [];
  const put = (file, data) => {
    const old = read(file);
    if (old && old.equals(Buffer.from(data))) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    changed.push(path.relative(repoRoot, file));
  };
  for (const [copy, source] of LIB_SOURCES) put(path.join(bundle, copy), fs.readFileSync(path.join(repoRoot, source)));
  put(path.join(bundle, MANIFEST_FILE), manifestText(bundle));
  put(path.join(repoRoot, DIGEST_MODULE_REL), pinnedModuleText(repoRoot, bundle));
  put(path.join(repoRoot, PIN_MODULE_REL), pinModuleText(bundle));
  return changed;
}

/** The settings without any hook carrying the tag; groups left empty are dropped, siblings untouched. */
export function withoutTagged(settings) {
  const next = structuredClone(settings);
  if (next.hooks !== undefined) next.hooks = withoutTaggedHooks(next.hooks);
  return next;
}

/** The settings.json the installer would write: each tagged entry once, each in its own group. */
export function mergeSettings(settings, entries) {
  const next = withoutTagged(settings);
  next.hooks ??= {};
  for (const entry of [entries].flat()) (next.hooks[entry.event] ??= []).push({ matcher: entry.matcher, hooks: [entry.hook] });
  return next;
}

/** The tagged entry templates of the bundle at `bundleDir` (`@BUNDLE_DIR@` unrendered), in ENTRY_FILES order. */
export function bundleEntries(bundleDir) {
  return ENTRY_FILES.map((name) => JSON.parse(fs.readFileSync(path.join(bundleDir, name), 'utf8')));
}

/** The entries as nassaj-core's own settings.json holds them (the wrapper runs `$HOME/nassaj-core`). */
export function coreEntries(bundleDir) {
  return bundleEntries(bundleDir).map((template) => renderEntry(template, CORE_BUNDLE_DIR_WORD));
}

const jsonText = (value) => `${JSON.stringify(value, null, 2)}\n`;

function plannedFile(src, dst, rel) {
  const want = fs.readFileSync(path.join(src, rel));
  const have = read(path.join(dst, rel));
  return { rel, action: !have ? 'create' : have.equals(want) ? 'same' : 'update' };
}

/** True when `coreDir` is the nassaj-core the wrapper runs: `<home>/nassaj-core`, links resolved. */
export function coreMatchesHome(coreDir, home = os.homedir()) {
  try {
    return fs.realpathSync(coreDir) === fs.realpathSync(path.join(home, 'nassaj-core'));
  } catch {
    return false;
  }
}

/**
 * What installing into `coreDir` would change. Pure: reads only.
 * @returns {{bundleDir: string, files: Array<{rel: string, action: string}>, extra: string[],
 *   settings: {file: string, action: 'add'|'update'|'same', text: string}}}
 */
export function planInstall(coreDir, repoRoot = REPO_ROOT) {
  const src = path.join(repoRoot, BUNDLE_REL);
  const dst = path.join(coreDir, CORE_BUNDLE_REL);
  const names = [...bundleFiles(src), MANIFEST_FILE];
  const files = names.map((rel) => plannedFile(src, dst, rel));
  const extra = fs.existsSync(dst) ? [...bundleFiles(dst), MANIFEST_FILE].filter((rel) => !names.includes(rel)) : [];
  const settingsFile = path.join(coreDir, CORE_SETTINGS_REL);
  const before = fs.readFileSync(settingsFile, 'utf8');
  const text = jsonText(mergeSettings(JSON.parse(before), coreEntries(src)));
  const action = text === before ? 'same' : before.includes(TAG) ? 'update' : 'add';
  return { repoRoot, bundleDir: dst, files, extra, settings: { file: settingsFile, action, text } };
}

/** Writes `text` to `file` through a temp file in the same directory and a rename. */
function writeFileAtomic(file, text) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', mode: fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o644 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Copies the bundle into a sibling temp dir, verifies it, then swaps it in by rename. */
function installDir(src, dst) {
  const stamp = `${process.pid}.${Date.now()}`;
  const tmp = path.join(path.dirname(dst), `.${path.basename(dst)}.new.${stamp}`);
  const old = path.join(path.dirname(dst), `.${path.basename(dst)}.old.${stamp}`);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.cpSync(src, tmp, { recursive: true, errorOnExist: true });
    const problems = verifyManifest(tmp);
    if (problems.length > 0) throw new Error(`copied bundle does not match its manifest: ${problems.join('; ')}`);
    if (fs.existsSync(dst)) fs.renameSync(dst, old);
    fs.renameSync(tmp, dst);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(old, { recursive: true, force: true });
  }
}

/**
 * Writes a plan made by planInstall (owner-approved deployments only). Refuses a bundle that drifted
 * from its sources; checks the installed copy against its manifest afterwards.
 */
export function applyInstall(plan, repoRoot = plan.repoRoot ?? REPO_ROOT) {
  const drift = checkBundle(repoRoot);
  if (drift.length > 0) throw new Error(`bundle drift, run --write first: ${drift.join('; ')}`);
  installDir(path.join(repoRoot, BUNDLE_REL), plan.bundleDir);
  const problems = verifyManifest(plan.bundleDir);
  if (problems.length > 0) throw new Error(`installed bundle does not match its manifest: ${problems.join('; ')}`);
  if (plan.settings.action !== 'same') writeFileAtomic(plan.settings.file, plan.settings.text);
}

/** What uninstalling from `coreDir` would change. Pure: reads only. */
export function planUninstall(coreDir) {
  const bundleDir = path.join(coreDir, CORE_BUNDLE_REL);
  const settingsFile = path.join(coreDir, CORE_SETTINGS_REL);
  const before = fs.readFileSync(settingsFile, 'utf8');
  const text = jsonText(withoutTagged(JSON.parse(before)));
  return { bundleDir, removeDir: fs.existsSync(bundleDir), settings: { file: settingsFile, action: text === before ? 'same' : 'remove', text } };
}

/** Writes a plan made by planUninstall: settings first (the entry goes), then the dir. */
export function applyUninstall(plan) {
  if (plan.settings.action !== 'same') writeFileAtomic(plan.settings.file, plan.settings.text);
  if (plan.removeDir) fs.rmSync(plan.bundleDir, { recursive: true, force: true });
}

function describePlan(plan) {
  if ('removeDir' in plan) {
    return `bundle dir ${plan.bundleDir}: ${plan.removeDir ? 'remove' : 'absent'}\n`
      + `settings → ${plan.settings.file}: ${plan.settings.action} entry tagged ${TAG}`;
  }
  const lines = [`bundle → ${plan.bundleDir}`];
  for (const { rel, action } of plan.files) lines.push(`  ${action.padEnd(6)} ${rel}`);
  for (const rel of plan.extra) lines.push(`  remove ${rel}`);
  lines.push(`settings → ${plan.settings.file}: ${plan.settings.action} PostToolUse and PreToolUse entries tagged ${TAG}`);
  return lines.join('\n');
}

/** `--core <dir>` checked against the wrapper's `$HOME/nassaj-core`. */
function coreArg(argv) {
  const at = argv.indexOf('--core');
  const core = at >= 0 ? argv[at + 1] : null;
  if (!core) throw new Error('--install/--uninstall need --core <nassaj-core dir>');
  if (!coreMatchesHome(core)) throw new Error(`--core ${core} is not $HOME/nassaj-core, which the hook wrapper runs`);
  return path.resolve(core);
}

/**
 * Throws when `core` is a git tree with uncommitted changes: the maintainer refresh writes tracked
 * files of the nassaj-core repo, which must then be committed there on their own (T-2147).
 */
export function refuseDirtyCore(core) {
  const status = spawnSync('git', ['-C', core, 'status', '--porcelain'], { encoding: 'utf8' });
  if (status.status === 0 && status.stdout.trim() !== '') {
    throw new Error(`${core} has uncommitted changes; commit or set them aside first (git -C ${core} status)`);
  }
}

function runPlan(argv, plan, apply) {
  process.stdout.write(`${describePlan(plan)}\n`);
  if (!argv.includes('--apply')) {
    process.stdout.write('dry run: nothing written (add --apply with owner permission)\n');
    return 0;
  }
  apply(plan);
  process.stdout.write('done\n');
  return 0;
}

function main(argv) {
  if (argv.includes('--help')) {
    process.stdout.write(HELP);
    return 0;
  }
  if (argv.includes('--write')) {
    const changed = writeBundle();
    process.stdout.write(changed.length ? `${changed.join('\n')}\n` : 'bundle already in step\n');
    return 0;
  }
  if (argv.includes('--install')) {
    const core = coreArg(argv);
    return runPlan(argv, planInstall(core), (plan) => {
      refuseDirtyCore(core);
      applyInstall(plan);
    });
  }
  if (argv.includes('--uninstall')) return runPlan(argv, planUninstall(coreArg(argv)), applyUninstall);
  const problems = checkBundle();
  for (const line of problems) process.stdout.write(`${line}\n`);
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
