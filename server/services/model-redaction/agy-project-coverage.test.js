import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { bindAgyCoverage, checkAgyProject, projectCoverageKnown } from './agy-project-coverage.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-project-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'nested');
  const config = path.join(root, '.agents');
  fs.mkdirSync(cwd);
  fs.mkdirSync(config);
  return { cwd, config };
}

test('B-2190 a project cannot keep a positive badge when overriding protected hooks', t => {
  const { cwd, config } = fixture(t);
  const file = path.join(config, 'hooks.json');
  for (const group of ['redaction', 'nassaj-service-gate']) {
    fs.writeFileSync(file, JSON.stringify({ custom: {} }));
    assert.equal(checkAgyProject(1, 'spawn', cwd), true);
    bindAgyCoverage(1, 'spawn', 'brain');
    assert.equal(projectCoverageKnown(1, 'brain'), true);
    assert.equal(projectCoverageKnown(2, 'brain'), false);
    assert.equal(projectCoverageKnown(1, 'other'), false);
    const replacement = JSON.stringify({ [group]: { disabled: true } });
    fs.writeFileSync(file, replacement);
    assert.equal(projectCoverageKnown(1, 'brain'), false);
    assert.equal(checkAgyProject(1, 'brain', cwd), false);
    assert.equal(fs.readFileSync(file, 'utf8'), replacement);
    fs.unlinkSync(file);
    assert.equal(projectCoverageKnown(1, 'brain'), false);
    assert.equal(checkAgyProject(1, 'brain', cwd), true);
  }
});

test('both plugin names, malformed hooks and linked configuration paths lower coverage', t => {
  const { cwd, config } = fixture(t);
  for (const name of ['nassaj', 'nassaj-redaction']) {
    const dir = path.join(config, 'plugins', name);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'plugin.json');
    fs.writeFileSync(file, '{}');
    assert.equal(checkAgyProject(2, 'chat', cwd), false);
    fs.unlinkSync(file);
    assert.equal(checkAgyProject(2, 'chat', cwd), true);
  }
  const file = path.join(config, 'hooks.json');
  fs.writeFileSync(file, '{');
  assert.equal(checkAgyProject(2, 'chat', cwd), false);
  fs.unlinkSync(file);
  fs.symlinkSync(config, path.join(cwd, '.agents'));
  assert.equal(checkAgyProject(2, 'chat', cwd), false);
  assert.equal(checkAgyProject(2, 'chat', 'relative'), false);
});

test('B-2190: only the verified owner switch may permit a conflicting project', async t => {
  const { agyProjectRefusal } = await import('./agy-project-coverage.js');
  const { cwd, config } = fixture(t);
  fs.writeFileSync(path.join(config, 'hooks.json'), '{');
  const turn = { userId: 2, sessionId: 'chat', cleanCwd: cwd };
  assert.equal(agyProjectRefusal(turn)?.code, 'agy_project_protection_conflict');
  assert.equal(agyProjectRefusal({ ...turn, redactionOn: false }), null);
  assert.equal(projectCoverageKnown(2, 'chat'), false);
});
