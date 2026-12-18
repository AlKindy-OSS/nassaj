import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { providerSkillsService } from '../services/skills.service.js';
import { referenceMaterialsService } from '../../reference-materials/index.js';

const plugin = '.gemini/config/plugins/nassaj';
const member = (home: string, id: number) => path.join(home, '.nassaj-users', String(id));
const list = (userId?: number | string | null, workspacePath?: string) =>
  providerSkillsService.listProviderSkills('antigravity', { userId, workspacePath });

async function fixture(t: TestContext) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-skills-'));
  t.mock.method(os, 'homedir', () => home);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

async function install(home: string, name: string) {
  const root = path.join(home, plugin);
  const directory = path.join(root, 'skills', name);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(root, 'plugin.json'), JSON.stringify({ name: 'nassaj', components: ['skills'] }));
  await fs.writeFile(path.join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: Installed\n---\nPrivate body`);
  return directory;
}

test('members see only their own installed agy skills, read-only and without slash commands', async (t) => {
  const home = await fixture(t);
  await install(home, 'operator');
  await install(member(home, 8), 'other');
  const directory = await install(member(home, 7), 'own');
  const rows = await list('7', member(home, 8));
  assert.deepEqual(rows, [{
    provider: 'antigravity', name: 'own', description: 'Installed', command: '',
    readOnly: true, scope: 'plugin', pluginName: 'nassaj', sourcePath: path.join(directory, 'SKILL.md'),
  }]);
  for (const userId of [undefined, null, 0, '../8', '07', 9]) assert.deepEqual(await list(userId), []);
  assert.deepEqual((await fs.readdir(path.join(home, '.nassaj-users'))).sort(), ['7', '8']);
  assert.deepEqual(await fs.readdir(member(home, 7)), ['.gemini']);
});

test('only a native plugin declaring skills qualifies and scan controls are shared', async (t) => {
  const home = await fixture(t);
  const own = member(home, 7);
  await install(own, 'one');
  const budget = { maxBytes: 1024, bytesRead: 0 };
  const options = { userId: 7, readBudget: budget };
  assert.equal((await providerSkillsService.listProviderSkills('antigravity', options)).length, 1);
  assert.ok(budget.bytesRead > 0);
  budget.maxBytes = budget.bytesRead;
  assert.deepEqual(await providerSkillsService.listProviderSkills('antigravity', options), []);
  assert.deepEqual(await providerSkillsService.listProviderSkills('antigravity', { userId: 7, signal: AbortSignal.abort() }), []);
  for (const manifest of ['{}', '{', '{"name":"other","components":["skills"]}', '{"name":"nassaj","components":["agents"]}']) {
    await fs.writeFile(path.join(own, plugin, 'plugin.json'), manifest);
    assert.deepEqual(await list(7), []);
  }
});

test('links at every depth and multiply linked files cannot expose another member', async (t) => {
  const home = await fixture(t);
  const other = member(home, 8);
  const outside = await install(other, 'other');
  for (const [i, segment] of ['', '.gemini', '.gemini/config', '.gemini/config/plugins', plugin, plugin + '/skills'].entries()) {
    const own = member(home, i + 10);
    const link = path.join(own, segment);
    await fs.mkdir(path.dirname(link), { recursive: true });
    if (segment.endsWith('/skills')) await fs.copyFile(path.join(other, plugin, 'plugin.json'), path.join(own, plugin, 'plugin.json'));
    await fs.symlink(path.join(other, segment), link);
    assert.deepEqual(await list(i + 10), []);
  }
  const own = await install(member(home, 7), 'own');
  const root = path.dirname(own);
  await fs.symlink(outside, path.join(root, 'linked-dir'));
  for (const kind of ['link', 'symlink'] as const) {
    await fs.mkdir(path.join(root, kind));
    await fs[kind](path.join(outside, 'SKILL.md'), path.join(root, kind, 'SKILL.md'));
  }
  assert.deepEqual((await list(7)).map(row => row.name), ['own']);
});

test('references identify the private skill by name without exposing a stale path', async (t) => {
  const home = await fixture(t);
  const own = await install(member(home, 7), 'own');
  const other = await install(member(home, 8), 'other');
  const original = providerSkillsService.listProviderSkills.bind(providerSkillsService);
  let swap = false;
  t.mock.method(providerSkillsService, 'listProviderSkills', async (provider, options) => {
    if (provider !== 'antigravity') return [];
    const skills = await original(provider, options);
    if (swap) {
      await fs.rename(own, own + '-moved');
      await fs.symlink(other, own);
    }
    return skills;
  });
  const options = { userId: 7, canManage: true };
  const [row] = await referenceMaterialsService.list({ ...options, material: 'skills' });
  assert.equal(row?.title, 'own');
  assert.equal(row.affectedScope, 'current_user');
  assert.equal(row.canEdit, false);
  assert.ok(!JSON.stringify(row).includes(home));
  swap = true;
  const read = await referenceMaterialsService.read('skills', row.id, options);
  assert.ok(!JSON.stringify(row).includes('Private body'));
  assert.match(read.content ?? '', /name: own/);
  assert.ok(!read.content?.includes('name: other'));
});

test('malformed, unnamed and traversal entries do not become agy skills', async (t) => {
  const own = member(await fixture(t), 7);
  const valid = await install(own, 'valid');
  await fs.writeFile(path.join(valid, 'SKILL.md'), '---\nname: native-name\n---\nBody');
  for (const [name, body] of [['missing', 'Body'], ['malformed', '---\nname: [\n---'], ['unsafe', '---\nname: ../unsafe\n---']]) {
    const dir = await install(own, name);
    await fs.writeFile(path.join(dir, 'SKILL.md'), body);
  }
  assert.deepEqual((await list(7)).map(row => row.name), ['native-name']);
});

test('deadline and byte limits stop reading, even with a larger shared budget', async (t) => {
  await install(member(await fixture(t), 7), 'valid');
  const readBudget = { maxBytes: 10000, bytesRead: 0 };
  const reasons: string[] = [];
  const limits = { deadline: 0, maxDepth: 1, maxEntries: 100, maxBytes: 20, onIncomplete: (s: string) => reasons.push(s) };
  const options = { userId: 7, readBudget, scanLimits: limits };
  assert.deepEqual(await providerSkillsService.listProviderSkills('antigravity', options), []);
  assert.equal(readBudget.bytesRead, 0);
  limits.deadline = Date.now() + 60000;
  assert.deepEqual(await providerSkillsService.listProviderSkills('antigravity', options), []);
  assert.deepEqual(reasons, ['deadline', 'bytes']);
});
