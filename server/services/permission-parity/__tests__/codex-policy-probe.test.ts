/** ADR-275 S6a (T-2261): the check runs once per Codex build, a pass is kept, one that could not run is tried again. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 's6-probe-'));
const HOME = process.env.HOME;
process.env.HOME = home;
after(() => { process.env.HOME = HOME; fs.rmSync(home, { recursive: true, force: true }); });

const { clearCodexPolicyProbeCache, probeCodexPolicyHook } = await import('../codex-policy-probe.js');

type Outcome = 'pass' | 'fail' | 'unavailable';
const trust = [{ key: 'k', hash: `sha256:${'a'.repeat(64)}` }];

/** A check that answers `outcomes` in order. */
function scripted(...outcomes: Outcome[]) {
  const state = { runs: 0 };
  const probe = async () => {
    const outcome = outcomes[Math.min(state.runs, outcomes.length - 1)];
    state.runs += 1;
    return { outcome, trust: outcome === 'pass' ? trust : [] };
  };
  const check = (treeDigest = 'one') => probeCodexPolicyHook({ identity: { executablePath: '/codex', treeDigest }, command: 'hook', timeoutSec: 70, probe });
  return { state, check };
}
const saved = path.join(home, '.cache', 'nassaj', 'codex-policy-probe.json');
beforeEach(() => { clearCodexPolicyProbeCache(); fs.rmSync(saved, { force: true }); });

test('concurrent launches share one check, a restart reads the saved pass, another build is checked again', async () => {
  const { state, check } = scripted('pass');
  await Promise.all([check(), check()]);
  clearCodexPolicyProbeCache();
  assert.deepEqual(await check(), { outcome: 'pass', trust });
  assert.equal(state.runs, 1);
  await check('two');
  assert.equal(state.runs, 2);
});

test('a check that could not run is tried twice, and again on the next message', async () => {
  assert.equal((await scripted('unavailable', 'pass').check()).outcome, 'pass');
  const broken = scripted('unavailable');
  assert.equal((await broken.check('three')).outcome, 'unavailable');
  await broken.check('three');
  assert.equal(broken.state.runs, 4);
});

test('a Codex that fails is never saved as passing; a damaged saved result is checked again', async () => {
  assert.equal((await scripted('fail').check()).outcome, 'fail');
  assert.equal(fs.existsSync(saved), false);
  const good = scripted('pass');
  await good.check('four');
  const [key] = Object.keys(JSON.parse(fs.readFileSync(saved, 'utf8')));
  for (const text of ['{', '[]', JSON.stringify({ [key]: [{ key: 'k', hash: 'x' }] })]) {
    fs.writeFileSync(saved, text);
    clearCodexPolicyProbeCache();
    assert.equal((await good.check('four')).outcome, 'pass');
  }
  assert.equal(good.state.runs, 4);
});

test('«حدّثت Codex وبقي الحارس يعمل»: a result measured while Codex was being replaced is not kept', async () => {
  const replaced = Object.freeze({ executablePath: '/nonexistent/codex', releaseRoot: '/nonexistent', treeDigest: 'five',
    entryIdentity: 'x', manifestIdentity: 'x', releaseStatDigest: 'x' });
  const result = await probeCodexPolicyHook({ identity: replaced, command: 'hook', timeoutSec: 70, probe: async () => ({ outcome: 'pass', trust }) });
  assert.equal(result.outcome, 'unavailable');
  assert.equal(fs.existsSync(saved), false);
});
