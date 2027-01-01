/**
 * T-2147 (ADR-236 Addendum U3, U6 tests 4–11 and the qa round 1/2 conditions): the server deploys,
 * verifies, restores and retains the Claude redaction bundle, and puts the rendered pair into the
 * managed and member tiers only when the directory was verified in that call.
 * The fixture owns both default homes even when the invoking shell supplies neither override.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';

import { applyOperatorPolicy, syncManagedSettingsFile } from '../isolation/claude-managed-settings.js';

import { fileSetDigest, sha256 } from './bundle-file-set.js';
import { checkClaudeHookDrift } from './claude-hook-drift.js';
import { CLAUDE_HOOK_ENTRIES, REDACTION_BUNDLE_FILES, REDACTION_BUNDLE_ID } from './claude-hook-bundle-pin.js';
import {
  buildHostSetDocument, ensureHostKey, writeHostSet, writeProvisionedMarker,
} from './host-fingerprint-set.js';
import { markerText } from './marker-text.js';
import { judgeModelWrite } from './model-write-guard.js';
import {
  ensureRedactionBundle, pruneRedactionBundles, redactionBundleRoot, refreshRedactionBundle, startRedactionBundleDeploy,
  stopRedactionBundleDeployForTests,
} from './redaction-bundle-deploy.js';
import { CORE_BUNDLE_DIR_WORD, REDACTION_TAG, renderEntry, withRedactionEntries } from './redaction-entries.js';

const repo = path.resolve(import.meta.dirname, '..', '..', '..');
const SRC = path.join(repo, 'server/assets/claude-hooks/model-secret-redact');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 't2147-deploy-')));
const fixtureHome = path.join(root, 'default-home');
const fixtureDataHome = path.join(root, 'default-data');
const fixtureBundleRoot = path.join(fixtureDataHome, '.local', 'share', 'nassaj', 'model-secret-redact');
const previousHomes = { HOME: process.env.HOME, NASSAJ_HARNESS_DATA_HOME: process.env.NASSAJ_HARNESS_DATA_HOME };
before(() => {
  fs.mkdirSync(fixtureHome);
  fs.mkdirSync(fixtureDataHome);
  process.env.HOME = fixtureHome;
  process.env.NASSAJ_HARNESS_DATA_HOME = fixtureDataHome;
});
after(() => {
  for (const [key, value] of Object.entries(previousHomes)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  spawnSync('chmod', ['-R', 'u+w', root]);
  fs.rmSync(root, { recursive: true, force: true });
});
afterEach(() => stopRedactionBundleDeployForTests());
const quiet = { warn() {} };
let seq = 0;
const fresh = (name) => fs.mkdtempSync(path.join(root, `${name}-`));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const OLD_PAIR = CLAUDE_HOOK_ENTRIES.map(({ event, matcher, command, timeout }) =>
  renderEntry({ event, matcher, hook: { type: 'command', command, timeout } }, CORE_BUNDLE_DIR_WORD));

/** An operator home whose settings.json holds a sibling hook and nassaj-core's old tagged pair. */
function operator() {
  seq += 1;
  const home = path.join(root, `op${seq}`);
  const claude = path.join(home, '.claude');
  fs.mkdirSync(claude, { recursive: true });
  const hooks = withRedactionEntries({ PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node other.js' }] }] }, OLD_PAIR);
  fs.writeFileSync(path.join(claude, 'settings.json'), `${JSON.stringify({ hooks, permissions: { deny: [] }, theme: 'x' }, null, 2)}\n`);
  return { home, claude, member: (id, tier = '.claude') => path.join(home, '.nassaj-users', String(id), tier) };
}

/** Tagged hook commands of a settings file. */
function tagged(file) {
  return Object.values(readJson(file).hooks ?? {}).flat().flatMap((g) => g.hooks).map((h) => h.command).filter((c) => c.includes(REDACTION_TAG));
}

/** A provisioned HOME for running a rendered wrapper (fingerprints of `values`). */
function provisionedHome(values = []) {
  const home = fresh('home');
  const dir = path.join(home, '.config', 'nassaj', 'redaction');
  writeHostSet(dir, buildHostSetDocument({ key: ensureHostKey(dir), values }));
  writeProvisionedMarker(dir);
  return home;
}

const sh = (command, input, home) => spawnSync('sh', ['-c', command], { input, encoding: 'utf8',
  env: { PATH: '/usr/bin:/bin', HOME: home }, timeout: 15000 });

describe('T-2147 deploy: location, seal, verify-only on a second call', () => {
  it('deploys exactly the pinned files under <root>/<REDACTION_BUNDLE_ID>, files 0444, no MANIFEST; plain rm removes it', () => {
    const dataRoot = path.join(fresh('data'), 'model-secret-redact');
    const result = ensureRedactionBundle({ root: dataRoot, sourceDir: SRC, logger: quiet });
    assert.equal(result.verified, true);
    assert.equal(result.dir, path.join(dataRoot, REDACTION_BUNDLE_ID));
    assert.equal(REDACTION_BUNDLE_ID, fileSetDigest(REDACTION_BUNDLE_FILES));
    assert.ok(!fs.existsSync(path.join(result.dir, 'MANIFEST.json')));
    assert.equal(fs.statSync(result.dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(result.dir, 'hook.js')).mode & 0o777, 0o444);
    assert.deepEqual(fs.readdirSync(dataRoot), [REDACTION_BUNDLE_ID], 'no temp dir left');
    const inode = fs.statSync(path.join(result.dir, 'hook.js')).ino;
    assert.equal(ensureRedactionBundle({ root: dataRoot, sourceDir: SRC, logger: quiet }).verified, true);
    assert.equal(fs.statSync(path.join(result.dir, 'hook.js')).ino, inode, 'a verified directory is never rewritten');
    // Sandboxes (test runner, upgrade-path gate, e2e) remove data homes with a plain recursive rm.
    fs.rmSync(path.dirname(dataRoot), { recursive: true, force: true });
    assert.ok(!fs.existsSync(dataRoot));
  });

  it('the default root is nassajDataDir() under NASSAJ_HARNESS_DATA_HOME (qa ع3), never the account home', () => {
    assert.equal(os.homedir(), fixtureHome);
    assert.equal(process.env.NASSAJ_HARNESS_DATA_HOME, fixtureDataHome);
    assert.equal(redactionBundleRoot(), fixtureBundleRoot);
  });
});

describe('T-2147 test 11 (qa ت3): a data root with \' and a space', () => {
  it('the rendered PostToolUse wrapper redacts and the PreToolUse wrapper denies a marker write', () => {
    const dataRoot = path.join(fresh('quote'), "o'k dir", 'model-secret-redact');
    const result = ensureRedactionBundle({ root: dataRoot, sourceDir: SRC, logger: quiet });
    assert.equal(result.verified, true);
    const [redact, guard] = result.entries;
    assert.ok(redact.hook.command.includes(`d='${path.dirname(dataRoot).replace("o'k", "o'\\''k")}/model-secret-redact/`));
    const home = provisionedHome();
    const token = `ghp_${crypto.randomBytes(18).toString('hex')}`;
    const payload = JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's', tool_name: 'Bash', tool_input: { command: 'cat .env' },
      tool_response: { stdout: `GITHUB_TOKEN=${token}\n`, stderr: '', interrupted: false, isImage: false, noOutputExpected: false } });
    const out = sh(redact.hook.command, payload, home);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.updatedToolOutput.stdout, `GITHUB_TOKEN=${markerText('github-token', 1)}\n`);
    const write = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', cwd: home, tool_name: 'Write',
      tool_input: { file_path: '.env', content: `T=${markerText('github-token', 1)}` } });
    const denied = sh(guard.hook.command, write, home);
    assert.equal(denied.status, 2);
    assert.match(denied.stderr, /model-redaction guard/);
  });

  it('a path with a control character is never rendered (unverified, bundle_source_mismatch)', () => {
    const result = ensureRedactionBundle({ root: path.join(fresh('ctl'), 'a\nb', 'model-secret-redact'), sourceDir: SRC, logger: quiet });
    assert.equal(result.verified, false);
    assert.equal(result.entries, null);
    assert.equal(result.problem, 'bundle_source_mismatch');
  });
});

describe('T-2147 test 4: a changed or removed deployed file is restored; agent writes there are denied', () => {
  it('restores, audits redaction_bundle_restored, and the next session reads ok', () => {
    const dataRoot = path.join(fresh('restore'), 'model-secret-redact');
    const audits = [];
    const deps = { root: dataRoot, sourceDir: SRC, logger: quiet, audit: (action, metadata) => audits.push({ action, metadata }) };
    const first = ensureRedactionBundle(deps);
    spawnSync('chmod', ['-R', 'u+w', first.dir]);
    fs.rmSync(path.join(first.dir, 'pre-hook.js'));
    fs.appendFileSync(path.join(first.dir, 'hook.js'), '\n// changed\n');
    const restored = ensureRedactionBundle(deps);
    assert.equal(restored.verified, true);
    assert.equal(restored.restored, true);
    assert.deepEqual(audits, [{ action: 'redaction_bundle_restored', metadata: { bundleId: REDACTION_BUNDLE_ID } }]);
    assert.equal(sha256(fs.readFileSync(path.join(restored.dir, 'hook.js'))), REDACTION_BUNDLE_FILES['hook.js']);
    assert.deepEqual(fs.readdirSync(dataRoot), [REDACTION_BUNDLE_ID], 'the set-aside copy is gone');
    const sources = [{ label: 'user settings', status: 'ok', settings: { hooks: withRedactionEntries({}, restored.entries) } }];
    assert.equal(checkClaudeHookDrift({ sources, home: root, redaction: restored, isExecutable: () => true }).state, 'ok');
  });

  it('a whole directory removed comes back on the next ensure (the 60 s sweep runs it)', () => {
    const dataRoot = path.join(fresh('gone'), 'model-secret-redact');
    const first = ensureRedactionBundle({ root: dataRoot, sourceDir: SRC, logger: quiet });
    spawnSync('chmod', ['-R', 'u+w', first.dir]);
    fs.rmSync(first.dir, { recursive: true });
    assert.equal(ensureRedactionBundle({ root: dataRoot, sourceDir: SRC, logger: quiet }).verified, true);
    assert.ok(fs.existsSync(path.join(first.dir, 'hook.js')));
  });

  it('the write guard denies agent writes under the deployed root (data home and the guard\'s own location)', () => {
    const dataRoot = redactionBundleRoot();
    assert.equal(dataRoot, fixtureBundleRoot, 'never deploy outside this fixture');
    const result = ensureRedactionBundle({ root: dataRoot, sourceDir: SRC, logger: quiet });
    const other = [fresh('other-home')];
    for (const command of [`rm -rf ${result.dir}`, `mv ${dataRoot} /var/tmp/x`, `echo x > ${result.dir}/hook.js`]) {
      assert.equal(judgeModelWrite({ tool_name: 'Bash', tool_input: { command } }, { homes: other })?.code, 'self_protect', command);
    }
    assert.equal(judgeModelWrite({ tool_name: 'Write', tool_input: { file_path: path.join(result.dir, 'x.js'), content: 'x' } },
      { homes: other })?.code, 'self_protect');
    // The deployed pre-hook runs under env -i (no NASSAJ_HARNESS_DATA_HOME): its own location names the root.
    const elsewhere = path.join(fresh('self'), 'deep', 'model-secret-redact');
    const copy = ensureRedactionBundle({ root: elsewhere, sourceDir: SRC, logger: quiet });
    const call = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', cwd: '/', tool_name: 'Bash',
      tool_input: { command: `rm -rf ${copy.dir}` } });
    const r = spawnSync('/usr/bin/env', ['-i', `HOME=${fresh('h')}`, 'PATH=/usr/bin:/bin', process.execPath, path.join(copy.dir, 'pre-hook.js')],
      { input: call, encoding: 'utf8', timeout: 15000 });
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /model-redaction guard/);
  });
});

describe('T-2147 test 5 (qa ع1): a source that does not match the pin', () => {
  it('installs nothing, renders no entry, keeps the operator\'s entries in both tiers; the server starts', () => {
    const bad = fresh('bad-src');
    fs.cpSync(SRC, bad, { recursive: true });
    fs.appendFileSync(path.join(bad, 'hook.js'), '\n// not this build\n');
    const op = operator();
    const dataHome = fresh('data');
    let result;
    assert.doesNotThrow(() => { result = startRedactionBundleDeploy({ operatorHome: op.home, dataHome, sourceDir: bad, logger: quiet }); });
    assert.equal(result.verified, false);
    assert.equal(result.problem, 'bundle_source_mismatch');
    assert.ok(!fs.existsSync(path.join(redactionBundleRoot(dataHome), REDACTION_BUNDLE_ID)));
    applyOperatorPolicy(op.member(1), op.home);
    const old = OLD_PAIR.map((e) => e.hook.command).sort();
    assert.deepEqual(tagged(path.join(op.claude, 'managed-settings.json')).sort(), old);
    assert.deepEqual(tagged(path.join(op.member(1), 'settings.json')).sort(), old);
    const sources = [{ label: 'user settings', status: 'ok', settings: readJson(path.join(op.member(1), 'settings.json')) }];
    assert.deepEqual(checkClaudeHookDrift({ sources, home: op.home, redaction: result, isExecutable: () => true }).problems,
      ['bundle_source_mismatch']);
  });
});

describe('T-2147 tiers: tests 6, 7, 9 and the idempotent sweep', () => {
  it('test 9: two members with different config dirs both read ok; a member file without entries gets them', () => {
    const op = operator();
    const result = startRedactionBundleDeploy({ operatorHome: op.home, dataHome: fresh('data'), logger: quiet });
    const members = [op.member(1), op.member(2, '.claude-engine-pin')];
    fs.mkdirSync(members[1], { recursive: true });
    fs.writeFileSync(path.join(members[1], 'settings.json'), '{"theme":"dark"}\n');
    for (const dir of members) {
      applyOperatorPolicy(dir, op.home);
      const settings = readJson(path.join(dir, 'settings.json'));
      assert.deepEqual(tagged(path.join(dir, 'settings.json')).sort(), result.entries.map((e) => e.hook.command).sort());
      const sources = [{ label: 'user settings', status: 'ok', settings }];
      assert.equal(checkClaudeHookDrift({ sources, home: op.home, redaction: result, isExecutable: () => true }).state, 'ok', dir);
    }
    assert.equal(readJson(path.join(members[1], 'settings.json')).theme, 'dark', 'personal keys survive');
  });

  it('test 6: fifty spawns while another process rewrites the operator file: never written by the server, each entry once', async () => {
    const op = operator();
    startRedactionBundleDeploy({ operatorHome: op.home, dataHome: fresh('data'), logger: quiet });
    const file = path.join(op.claude, 'settings.json');
    const base = readJson(file);
    const writer = spawn(process.execPath, ['-e', `const fs=require('fs');const b=${JSON.stringify(base)};let n=0;`
      + `const t=setInterval(()=>{n+=1;const tmp=${JSON.stringify(file)}+'.w';fs.writeFileSync(tmp,JSON.stringify({...b,writer:n}));`
      + `fs.renameSync(tmp,${JSON.stringify(file)});if(n>=400)clearInterval(t);},2);`], { stdio: 'ignore' });
    const seen = [];
    for (let i = 0; i < 50; i += 1) {
      applyOperatorPolicy(op.member(1), op.home);
      seen.push(fs.readFileSync(file, 'utf8'));
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
    await new Promise((resolve) => writer.on('exit', resolve));
    for (const text of seen) assert.ok(text === `${JSON.stringify(base, null, 2)}\n` || Number.isInteger(JSON.parse(text).writer));
    for (const tier of [path.join(op.claude, 'managed-settings.json'), path.join(op.member(1), 'settings.json')]) {
      const commands = tagged(tier);
      assert.equal(commands.length, 2, tier);
      assert.equal(new Set(commands).size, 2);
      assert.ok(commands.every((c) => c.includes(REDACTION_BUNDLE_ID)), 'only the server pair, each once');
    }
  });

  it('test 7: rolling back to 2.3.3.5 (the old release: redaction null) leaves the managed file byte-identical to before', () => {
    const op = operator();
    applyOperatorPolicy(op.member(1), op.home, { redaction: null });
    const managed = path.join(op.claude, 'managed-settings.json');
    const before = fs.readFileSync(managed);
    startRedactionBundleDeploy({ operatorHome: op.home, dataHome: fresh('data'), logger: quiet });
    assert.notDeepEqual(fs.readFileSync(managed), before, 'the update changed the managed tier');
    stopRedactionBundleDeployForTests();
    applyOperatorPolicy(op.member(1), op.home, { redaction: null });
    assert.deepEqual(fs.readFileSync(managed), before);
  });

  it('the 60 s re-verify is idempotent: no rewrite of the managed file or the bundle when nothing changed', () => {
    const op = operator();
    const first = startRedactionBundleDeploy({ operatorHome: op.home, dataHome: fresh('data'), logger: quiet });
    const managed = path.join(op.claude, 'managed-settings.json');
    const stamp = () => { const s = fs.statSync(managed); return `${s.ino}:${s.mtimeMs}:${fs.statSync(first.dir).ino}`; };
    const before = stamp();
    assert.equal(refreshRedactionBundle().verified, true);
    assert.equal(refreshRedactionBundle().verified, true);
    assert.equal(stamp(), before);
    syncManagedSettingsFile(op.claude);
    assert.equal(stamp(), before, 'the per-spawn sync is a no-op too');
  });

  it('the operator settings.json is never written: its bytes are unchanged after start, spawns and sweeps', () => {
    const op = operator();
    const file = path.join(op.claude, 'settings.json');
    const before = fs.readFileSync(file);
    startRedactionBundleDeploy({ operatorHome: op.home, dataHome: fresh('data'), logger: quiet });
    applyOperatorPolicy(op.member(1), op.home);
    refreshRedactionBundle();
    assert.deepEqual(fs.readFileSync(file), before);
  });
});

describe('T-2147 qa code review H1: a re-verify that fails takes the rendered pair back from both tiers', () => {
  /** Verified deploy, member seeded, then hook.js changed and the root made read-only: the re-verify fails. */
  function failAfterVerify(home, beforeFail = () => {}) {
    const dataHome = fresh('data');
    const first = startRedactionBundleDeploy({ operatorHome: home, dataHome, logger: quiet });
    assert.equal(first.verified, true);
    const member = path.join(home, '.nassaj-users', '1', '.claude');
    applyOperatorPolicy(member, home);
    const managed = path.join(home, '.claude', 'managed-settings.json');
    for (const file of [managed, path.join(member, 'settings.json')]) assert.ok(fs.readFileSync(file, 'utf8').includes(first.bundleId), file);
    beforeFail(path.join(member, 'settings.json'));
    fs.chmodSync(path.join(first.dir, 'hook.js'), 0o644);
    fs.appendFileSync(path.join(first.dir, 'hook.js'), '\n// tampered\n');
    const dataRoot = redactionBundleRoot(dataHome);
    fs.chmodSync(dataRoot, 0o500);
    try {
      const again = refreshRedactionBundle();
      assert.equal(again.verified, false);
      assert.equal(again.problem, 'bundle_source_mismatch');
      assert.equal(again.code, 'EACCES');
      applyOperatorPolicy(member, home);
    } finally {
      fs.chmodSync(dataRoot, 0o700);
    }
    return { id: first.bundleId, managed, member: path.join(member, 'settings.json') };
  }

  it('a node with no operator settings.json: neither the managed nor the member file names the id', () => {
    const home = fresh('no-core');
    const { id, managed, member } = failAfterVerify(home);
    assert.ok(!fs.readFileSync(managed, 'utf8').includes(id), 'managed tier');
    assert.ok(!fs.readFileSync(member, 'utf8').includes(id), 'member tier');
    assert.ok(!fs.existsSync(path.join(home, '.claude', 'settings.json')), 'the operator file is never created');
  });

  it('operator-owned tagged entries stay: only the entries naming a deployed bundle are withdrawn', () => {
    const home = fresh('no-hooks');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"permissions":{"deny":[]}}\n');
    const own = { type: 'command', command: `node mine.js ${REDACTION_TAG}` };
    const { id, member: file } = failAfterVerify(home, (memberFile) => {
      const seeded = readJson(memberFile);
      seeded.hooks.PostToolUse.unshift({ matcher: 'Bash', hooks: [own] });
      fs.writeFileSync(memberFile, JSON.stringify(seeded));
    });
    const after = readJson(file);
    assert.ok(!JSON.stringify(after).includes(id));
    assert.deepEqual(after.hooks.PostToolUse, [{ matcher: 'Bash', hooks: [own] }], 'a tagged entry that names no bundle stays');
    assert.deepEqual(after.hooks.PreToolUse, []);
    assert.deepEqual(after.permissions, { deny: [] });
  });
});

describe('T-2273: a process that never deploys the bundle (the background supervisor)', () => {
  /** The server deployed and seeded member 1; what follows runs as another process would. */
  function afterServer(op) {
    const deployed = startRedactionBundleDeploy({ operatorHome: op.home, dataHome: fresh('data'), logger: quiet });
    applyOperatorPolicy(op.member(1), op.home);
    stopRedactionBundleDeployForTests();
    return { pair: deployed.entries.map((e) => e.hook.command).sort(), managed: path.join(op.claude, 'managed-settings.json'),
      member: path.join(op.member(1), 'settings.json') };
  }

  it('keeps the deployed pair in both tiers, byte for byte, and seeds it into a new config dir', () => {
    const op = operator();
    const { pair, managed, member } = afterServer(op);
    const before = [managed, member].map((file) => fs.readFileSync(file, 'utf8'));
    applyOperatorPolicy(op.member(1), op.home);
    syncManagedSettingsFile(op.claude);
    assert.deepEqual([managed, member].map((file) => fs.readFileSync(file, 'utf8')), before);
    applyOperatorPolicy(op.member(2), op.home);
    assert.deepEqual(tagged(path.join(op.member(2), 'settings.json')).sort(), pair);
  });

  it('still applies a policy change, next to the pair it found', () => {
    const op = operator();
    const { pair, managed, member } = afterServer(op);
    const file = path.join(op.claude, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ ...readJson(file), effortLevel: 'high' }));
    applyOperatorPolicy(op.member(1), op.home);
    for (const tier of [managed, member]) {
      assert.equal(readJson(tier).effortLevel, 'high');
      assert.deepEqual(tagged(tier).sort(), pair);
    }
  });

  it('with no pair on disk it passes the operator policy through', () => {
    const op = operator();
    applyOperatorPolicy(op.member(1), op.home);
    assert.deepEqual(tagged(path.join(op.member(1), 'settings.json')).sort(), OLD_PAIR.map((e) => e.hook.command).sort());
  });

  it('an explicitly unverified bundle still withdraws the pair', () => {
    const op = operator();
    const { pair, managed, member } = afterServer(op);
    applyOperatorPolicy(op.member(1), op.home, { redaction: { verified: false, entries: null } });
    for (const tier of [managed, member]) assert.ok(!tagged(tier).some((command) => pair.includes(command)), tier);
  });
});

describe('T-2147 test 10 and qa ت2: concurrent deploys', () => {
  it('two processes deploy the same bundle at once: both verified, one directory', async () => {
    const dataRoot = path.join(fresh('race'), 'model-secret-redact');
    const script = `import('${path.join(import.meta.dirname, 'redaction-bundle-deploy.js')}').then((m) => `
      + `process.stdout.write(JSON.stringify(m.ensureRedactionBundle({ root: ${JSON.stringify(dataRoot)}, sourceDir: ${JSON.stringify(SRC)} }).verified)))`;
    const run = () => new Promise((resolve) => {
      const child = spawn(process.execPath, ['--import', 'tsx', '-e', script], { cwd: repo, env: process.env });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('exit', () => resolve(out));
    });
    const results = await Promise.all([run(), run(), run()]);
    assert.deepEqual(results, ['true', 'true', 'true']);
    assert.deepEqual(fs.readdirSync(dataRoot), [REDACTION_BUNDLE_ID]);
  });

  it('rename EEXIST/ENOTEMPTY (another process won) is success once the existing directory verifies', () => {
    const dataRoot = path.join(fresh('eexist'), 'model-secret-redact');
    const original = fs.renameSync;
    // Just before our rename, "another process" (a nested ensure) installs the same id.
    fs.renameSync = (from, to) => {
      if (to === path.join(dataRoot, REDACTION_BUNDLE_ID) && !fs.existsSync(to)) {
        fs.renameSync = original;
        assert.equal(ensureRedactionBundle({ root: dataRoot, sourceDir: SRC, logger: quiet }).verified, true);
      }
      return original(from, to);
    };
    try {
      const result = ensureRedactionBundle({ root: dataRoot, sourceDir: SRC, logger: quiet });
      assert.equal(result.verified, true);
    } finally {
      fs.renameSync = original;
    }
    assert.deepEqual(fs.readdirSync(dataRoot), [REDACTION_BUNDLE_ID], 'the losing temp dir is removed');
  });
});

describe('T-2147 test 8 and retention (qa ع3)', () => {
  /** A source and pin for a synthetic next release whose hook.js differs. */
  function nextRelease() {
    const src = fresh('next-src');
    fs.cpSync(SRC, src, { recursive: true });
    fs.appendFileSync(path.join(src, 'hook.js'), '\n// next release\n');
    const files = { ...REDACTION_BUNDLE_FILES, 'hook.js': sha256(fs.readFileSync(path.join(src, 'hook.js'))) };
    return { src, files, bundleId: fileSetDigest(files) };
  }
  const DAY = 24 * 60 * 60 * 1000;

  it('after a release with a changed bundle: the new id deploys, the old one stays while a settings file names it', () => {
    const op = operator();
    const dataHome = fresh('data');
    const dataRoot = redactionBundleRoot(dataHome);
    const a = startRedactionBundleDeploy({ operatorHome: op.home, dataHome, logger: quiet });
    applyOperatorPolicy(op.member(1), op.home);
    stopRedactionBundleDeployForTests();
    const next = nextRelease();
    const b = ensureRedactionBundle({ root: dataRoot, sourceDir: next.src, files: next.files, bundleId: next.bundleId, logger: quiet });
    assert.equal(b.verified, true);
    assert.ok(fs.existsSync(path.join(a.dir, 'hook.js')), 'a session started before the update keeps its hook');
    applyOperatorPolicy(op.member(2), op.home, { redaction: b });
    const later = Date.now() + 3 * DAY;
    assert.deepEqual(pruneRedactionBundles({ root: dataRoot, keepId: b.bundleId, operatorHome: op.home, now: later }), [],
      'member 1 still names the old id');
    const sources = [{ label: 'user settings', status: 'ok', settings: readJson(path.join(op.member(2), 'settings.json')) }];
    assert.equal(checkClaudeHookDrift({ sources, home: op.home, redaction: b, pinnedFiles: next.files, isExecutable: () => true }).state, 'ok',
      'no warning after the update (the next build pins its own files)');
  });

  it('keeps this server\'s id, referenced ids, the newest three and anything under 24 h; deletes nothing when a file is unreadable', () => {
    const op = operator();
    const dataRoot = path.join(fresh('retain'), 'model-secret-redact');
    const own = ensureRedactionBundle({ root: dataRoot, sourceDir: SRC, logger: quiet });
    const ids = Array.from({ length: 6 }, (_, i) => crypto.createHash('sha256').update(`old${i}`).digest('hex'));
    const now = Date.now();
    ids.forEach((id, i) => {
      fs.mkdirSync(path.join(dataRoot, id));
      const t = (now - (10 + i) * DAY) / 1000;
      fs.utimesSync(path.join(dataRoot, id), t, t);
    });
    const ownTime = (now - 30 * DAY) / 1000;
    fs.utimesSync(own.dir, ownTime, ownTime);
    // ids[5] (the oldest) is named by a member settings file.
    fs.mkdirSync(op.member(3), { recursive: true });
    fs.writeFileSync(path.join(op.member(3), 'settings.json'), JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Bash',
      hooks: [{ type: 'command', command: `d='${dataRoot}/${ids[5]}'; x ${REDACTION_TAG}` }] }] } }));
    fs.mkdirSync(op.member(4), { recursive: true });
    fs.writeFileSync(path.join(op.member(4), 'settings.json'), '{ not json');
    assert.deepEqual(pruneRedactionBundles({ root: dataRoot, keepId: own.bundleId, operatorHome: op.home, now }), [],
      'an unreadable settings file stops all deletion');
    fs.writeFileSync(path.join(op.member(4), 'settings.json'), '{}');
    const removed = pruneRedactionBundles({ root: dataRoot, keepId: own.bundleId, operatorHome: op.home, now });
    assert.deepEqual(removed.sort(), [ids[3], ids[4]].sort(), 'of the unreferenced rest, the newest three stay');
    assert.ok(fs.existsSync(own.dir) && fs.existsSync(path.join(dataRoot, ids[5])));
    const young = Array.from({ length: 4 }, (_, i) => crypto.createHash('sha256').update(`young${i}`).digest('hex'));
    for (const id of young) fs.mkdirSync(path.join(dataRoot, id));
    assert.deepEqual(pruneRedactionBundles({ root: dataRoot, keepId: own.bundleId, operatorHome: op.home, now }).sort(),
      [ids[0], ids[1], ids[2]].sort(), 'past the newest three, only what is older than 24 h goes');
    assert.ok(young.every((id) => fs.existsSync(path.join(dataRoot, id))), 'nothing younger than 24 h goes');
  });
});
