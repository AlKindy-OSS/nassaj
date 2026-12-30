/**
 * T-2179 / ADR-251 acceptance: every agent harness Nassaj runs gets the pinned
 * design skill — the vendored folder through NASSAJ_DESIGN_SKILL on its spawn env
 * and a pointer line through its own per-spawn instruction channel — and the
 * vendored folder is offline-only: no download path, licence and notice shipped,
 * and a launcher that runs only the engine pinned in node_modules.
 *
 * Framework: node:test + node:assert/strict, real temp filesystem + real processes.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import { withCoordinationDirective } from '../../shared/coordinationDirectives.js';
import { stripRuntimeInstructionsPrefix } from '../../shared/documentSharingInstructions.js';
import { DESIGN_SKILL_TAG } from '../../shared/designSkillGuidance.js';
import { listNonRegularFiles, scanDesignSkillTree } from '../../scripts/lib/design-skill-tree.mjs';
import { buildDshLaunchEnv, DSH_ENV_ALLOW_LIST, assertExactDshEnv } from '../modules/providers/list/dsh/dsh-launch.js';

import { DESIGN_SKILL_ENV_VAR, designSkillDir, withDesignSkill } from './design-skill.js';
import { getRuntimeInstructions, withRuntimeInstructions } from './runtime-instructions.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const vendored = path.join(repo, 'server', 'assets', 'design-tools', 'impeccable');
const launcher = path.join(vendored, 'scripts', 'impeccable');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-design-skill-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const read = (rel) => fs.readFileSync(path.join(repo, rel), 'utf8');

/* (a) every provider ------------------------------------------------------ */

/**
 * Each provider folder under server/modules/providers/list → the source files
 * that spawn its tool-capable child. A provider with no spawn of its own names
 * where its runs go instead. A new folder missing here fails the first test.
 */
const PROVIDER_SPAWNS = {
  claude: ['server/claude-sdk.js'],
  kimi: ['server/claude-sdk.js'], // an engine of the Claude body (kimi-engine.provider.ts)
  deepseek: ['server/claude-sdk.js'], // engine of the Claude body; its hosted chat is tool-less HTTP
  glm: ['server/opencode-cli.js'], // agent runs go through the OpenCode carrier; chat is tool-less HTTP
  codex: ['server/openai-codex.js'],
  antigravity: ['server/agy-cli.js', 'server/modules/providers/list/antigravity/agy-acp-runner.js'],
  opencode: ['server/opencode-cli.js'],
  dsh: ['server/modules/providers/list/dsh/dsh-launch.js'],
};

/** The per-spawn instruction channel of each launcher: the one runtime-instructions facade. */
const INSTRUCTION_CHANNELS = [
  'server/claude-sdk.js', 'server/openai-codex.js', 'server/agy-cli.js',
  'server/opencode-cli.js', 'server/modules/providers/list/dsh/dsh-acp-runtime.js',
];

test('every provider folder is mapped to the spawn sites that carry the design skill', () => {
  const listDir = path.join(repo, 'server', 'modules', 'providers', 'list');
  const providers = fs.readdirSync(listDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  assert.deepEqual(providers, Object.keys(PROVIDER_SPAWNS).sort(), 'a provider folder has no mapped spawn site');
  for (const [provider, files] of Object.entries(PROVIDER_SPAWNS)) {
    for (const file of files) {
      assert.match(read(file), /\bwithDesignSkill\(|\bapplyDesignSkill\(/, `${provider}: ${file} must set ${DESIGN_SKILL_ENV_VAR}`);
    }
  }
});

test('every launcher reaches the pointer through the runtime-instructions facade', () => {
  for (const file of INSTRUCTION_CHANNELS) {
    assert.match(read(file), /RuntimeInstructions[^\n]*from '[^']*runtime-instructions\.js'/, file);
  }
});

test('the env helper points NASSAJ_DESIGN_SKILL at the vendored folder and never mutates its input', () => {
  assert.equal(designSkillDir(), vendored);
  const input = Object.freeze({ PATH: '/usr/bin' });
  const env = withDesignSkill(input);
  assert.equal(env[DESIGN_SKILL_ENV_VAR], vendored);
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(input[DESIGN_SKILL_ENV_VAR], undefined);
});

test('the env helper drops an inherited value when the folder is missing', () => {
  const env = withDesignSkill({ [DESIGN_SKILL_ENV_VAR]: '/elsewhere' }, { dir: path.join(scratch, 'absent') });
  assert.equal(env[DESIGN_SKILL_ENV_VAR], undefined);
});

test('the dsh child env (built from scratch) carries the design skill and stays exact', () => {
  const env = buildDshLaunchEnv({ home: path.join(scratch, 'home'), apiKey: 'k', serverEnv: {} });
  assert.equal(env[DESIGN_SKILL_ENV_VAR], vendored);
  assert.ok(DSH_ENV_ALLOW_LIST.includes(DESIGN_SKILL_ENV_VAR));
  assert.equal(assertExactDshEnv(env), env);
});

test('the pointer reaches both channels and names SKILL.md and the detector', () => {
  for (const text of [getRuntimeInstructions('direct'), withRuntimeInstructions('hi', 'direct')]) {
    assert.ok(text.includes(`<${DESIGN_SKILL_TAG}>`), 'pointer block missing');
    assert.ok(text.includes(`$${DESIGN_SKILL_ENV_VAR}/SKILL.md`));
    assert.ok(text.includes(path.join(vendored, 'SKILL.md')));
    assert.ok(text.includes(`$${DESIGN_SKILL_ENV_VAR}/scripts/impeccable`));
  }
});

test('the stored user turn is recovered exactly: the pointer block is stripped with the prefix', () => {
  const body = 'صمّم لي صفحة';
  for (const level of ['direct', 'delegate']) {
    assert.equal(stripRuntimeInstructionsPrefix(withRuntimeInstructions(body, level)), withCoordinationDirective(body, level));
  }
});

/* (b) vendored tree --------------------------------------------------------- */

test('the vendored tree has SKILL.md, LICENSE and NOTICE.md and no download path', () => {
  for (const name of ['SKILL.md', 'LICENSE', 'NOTICE.md']) assert.ok(fs.existsSync(path.join(vendored, name)), name);
  assert.match(fs.readFileSync(path.join(vendored, 'LICENSE'), 'utf8'), /Apache License\s+Version 2\.0/);
  const notice = fs.readFileSync(path.join(vendored, 'NOTICE.md'), 'utf8');
  assert.match(notice, /https:\/\/github\.com\/pbakaus\/impeccable/);
  const pin = JSON.parse(read('server/assets/design-tools/pin.json'));
  assert.ok(notice.includes(`Tag: \`${pin.skillTag}\``), 'NOTICE.md names the pinned tag');
  assert.match(notice, /Modified by Nassaj/);
  assert.deepEqual(scanDesignSkillTree(vendored), []);
});

test('the tree scan refuses npx, @latest, curl and wget', () => {
  const bad = path.join(scratch, 'bad-tree');
  fs.mkdirSync(path.join(bad, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(bad, 'a.md'), 'run npx impeccable@latest\n');
  fs.writeFileSync(path.join(bad, 'scripts', 'b'), 'curl -o x y || wget y\n');
  const hits = scanDesignSkillTree(bad).map((hit) => `${hit.file}:${hit.token}`).sort();
  assert.deepEqual(hits, ['a.md:@latest', 'a.md:npx', 'scripts/b:curl', 'scripts/b:wget']);
});

/* (c) launcher -------------------------------------------------------------- */

/** A tree shaped like an install: the launcher plus a fake engine package per arch. */
function fakeInstall(name, arches) {
  const root = path.join(scratch, name);
  const scripts = path.join(root, 'server', 'assets', 'design-tools', 'impeccable', 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  fs.copyFileSync(launcher, path.join(scripts, 'impeccable'));
  for (const arch of arches) {
    const pkg = path.join(root, 'node_modules', '@impeccable', `cli-linux-${arch}`);
    fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: `@impeccable/cli-linux-${arch}`, version: '0.1.41' }));
    fs.writeFileSync(path.join(pkg, 'bin', 'impeccable'),
      `#!/bin/sh\necho "engine=${arch} args=$*"\nenv | sort\n`, { mode: 0o755 });
  }
  return path.join(scripts, 'impeccable');
}

function runLauncher(file, { arch } = {}) {
  const preload = arch ? ['--import', `data:text/javascript,Object.defineProperty(process,"arch",{value:"${arch}"})`] : [];
  return spawnSync(process.execPath, [...preload, file, 'detect', 'page.html'], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: scratch, SECRET_TOKEN: 'leak-me', ANTHROPIC_API_KEY: 'sk' },
  });
}

test('the launcher runs the x64 engine with an offline, minimal env', () => {
  const result = runLauncher(fakeInstall('x64', ['x64', 'arm64']), { arch: 'x64' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^engine=x64 args=detect page\.html$/m);
  assert.match(result.stdout, /^IMPECCABLE_OFFLINE=1$/m);
  assert.match(result.stdout, /^DO_NOT_TRACK=1$/m);
  assert.match(result.stdout, /^IMPECCABLE_BIN=.*cli-linux-x64\/bin\/impeccable$/m);
  assert.doesNotMatch(result.stdout, /SECRET_TOKEN|ANTHROPIC_API_KEY/);
});

test('the launcher picks the arm64 engine on arm64', () => {
  const result = runLauncher(fakeInstall('arm', ['x64', 'arm64']), { arch: 'arm64' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^engine=arm64 /m);
});

test('the launcher degrades to "detector unavailable" when no engine is installed', () => {
  for (const [name, arches, arch] of [['none', [], 'x64'], ['wrong-arch', ['arm64'], 'x64'], ['ia32', ['x64'], 'ia32']]) {
    const result = runLauncher(fakeInstall(name, arches), { arch });
    assert.notEqual(result.status, 0, name);
    assert.match(result.stderr, /detector unavailable/, name);
    assert.equal(result.stdout, '', name);
  }
});

const launch = (file, args, env = {}) => spawnSync(process.execPath, [file, ...args],
  { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });

test('the launcher refuses verbs that would install, update or rewrite harness config', () => {
  const file = fakeInstall('verbs', ['x64']);
  for (const args of [['install'], ['update'], ['hooks', 'on'], ['link'], ['pin', 'pin', 'x'], ['skills', 'install'],
    ['--json', 'install'], ['-q', 'skills', '--force', 'update'], ['doctor', '--fix'], ['doctor', 'x', '--fix=all'],
    ['hooks', 'ignore-file', 'x'], ['hooks', 'ignore-rule', 'x'], ['hooks', 'off'], ['hooks'],
    ['--target', 'x', 'install'], ['--target', 'install'], ['context', '--target', 'update'],
    ['--json', 'hooks', 'on'], ['--target', 'x', 'doctor', '--fix'],
    ['login'], ['--json', 'login'], ['loop', 'install'], ['loop', 'connect', '--mcp-only']]) {
    const result = launch(file, args);
    assert.notEqual(result.status, 0, args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
  }
});

test('M2: the verb is the first non-flag argument; project-only verbs still run', () => {
  const file = fakeInstall('verbs-ok', ['x64']);
  for (const args of [['--json', 'detect', 'install.html'], ['doctor'], ['hooks', 'ignore-value', 'overused-font', 'Inter'],
    ['context', '--target', 'src/app.html'], ['--target', 'x', 'detect'], ['detect', './login']]) {
    const result = launch(file, args);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stdout, /^engine=x64 /m, args.join(' '));
  }
});

test('M2: the engine gets an empty per-run HOME under TMPDIR, removed afterwards, never the caller HOME', () => {
  const tmp = fs.mkdtempSync(path.join(scratch, 'tmpdir-'));
  const result = launch(fakeInstall('home', ['x64']), ['detect', 'a.html'], { HOME: scratch, TMPDIR: tmp });
  assert.equal(result.status, 0, result.stderr);
  const home = /^HOME=(.*)$/m.exec(result.stdout)?.[1];
  assert.ok(home && home !== scratch && home.startsWith(`${tmp}${path.sep}`), `HOME=${home}`);
  assert.equal(fs.existsSync(home), false, 'per-run HOME must be removed');
});

test('M1: only the two vendored page scripts are classified, by exact file', () => {
  const doc = JSON.parse(read('server/modules/execution-permissions/permission-launch-classifications.json'));
  const prefixes = doc.rules.filter((rule) => rule.prefix.startsWith('server/assets/design-tools/'))
    .map((rule) => rule.prefix).sort();
  assert.deepEqual(prefixes, [
    'server/assets/design-tools/impeccable/scripts/live-browser.js#',
    'server/assets/design-tools/impeccable/scripts/modern-screenshot.umd.js#',
  ]);
});

test('M4: the tree check refuses a symlink or other non-regular file', () => {
  const tree = path.join(scratch, 'tree-symlink');
  fs.mkdirSync(path.join(tree, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(tree, 'SKILL.md'), 'ok\n');
  fs.symlinkSync('/etc/hostname', path.join(tree, 'scripts', 'link'));
  assert.deepEqual(listNonRegularFiles(tree), ['scripts/link']);
  assert.deepEqual(listNonRegularFiles(vendored), []);
});

/* T-2179 stage B item 2: «راجع أدوات التصميم» leads to the fixed review, facts only. */
test('the pointer names the review instructions, which run the fixed script and offer the three picks', () => {
  assert.ok(getRuntimeInstructions('direct').includes(`$${DESIGN_SKILL_ENV_VAR}/../REVIEW.md`));
  const review = fs.readFileSync(path.join(vendored, '..', 'REVIEW.md'), 'utf8');
  assert.match(review, /«راجع أدوات التصميم»/);
  assert.match(review, /scripts\/design-skill-review\.mjs/);
  for (const pick of ['اعتمد', 'أجّل شهراً', 'فصّل']) assert.ok(review.includes(pick), pick);
  assert.match(review, /never change files yourself/);
});
