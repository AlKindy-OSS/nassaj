/**
 * T-2273 stage 2a: the check before every Claude start. Everything runs for real (the deployed bundle,
 * the hook through /bin/sh, the host set, the database) in a throwaway HOME; `spawnShell` replaces the
 * shell only where a hook that misbehaves is needed.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';

import { auditLogDb, getConnection, initializeDatabase, modelRedactionDb, userDb } from '../../modules/database/index.js';
import { applyOperatorPolicy } from '../isolation/claude-managed-settings.js';
import { resolveBwrapPath } from '../isolation/provider-cage.js';
import { withheldText } from '../permission-parity/tool-output-redaction.js';

import { getClaudeHookDriftForUser, resetClaudeHookDriftForTests } from './claude-hook-drift.js';
import {
  isClaudeRedactionRefusal, prepareClaudeRedaction, resetClaudeRedactionGateForTests,
} from './claude-redaction-gate.js';
import { summarizeHookEvents } from './hook-events-summary.js';
import { defaultRedactionDir, ensureHostKey } from './host-fingerprint-set.js';
import { getKnownValueService, resetModelRedactionRuntimeForTests, startModelRedactionBundle } from './known-value-runtime.js';
import { buildSwitchRecord } from './model-redaction-switch.js';
import {
  defaultBundleSource, lastRedactionBundle, startRedactionBundleDeploy, stopRedactionBundleDeployForTests,
} from './redaction-bundle-deploy.js';

await initializeDatabase();
for (const id of [1, 2]) if (!userDb.getUserById(id)) userDb.createUser(`member-${id}`, 'hash', 'user');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 't2273-gate-')));
const originalHome = process.env.HOME;
const originalDataHome = process.env.NASSAJ_HARNESS_DATA_HOME;
let home = '';
let seq = 0;

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const memberDir = (id) => path.join(home, '.nassaj-users', String(id), '.claude');
const workspace = () => path.join(home, 'project');
/** Edits a settings file in place. */
function editSettings(file, change) {
  const settings = fs.existsSync(file) ? readJson(file) : {};
  change(settings);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings));
}

/** One Claude start for member `id`, as claude-sdk does it: the member's settings are seeded, then the gate. */
function startClaude(id, { seed = true, ...deps } = {}) {
  if (seed) applyOperatorPolicy(memberDir(id));
  return prepareClaudeRedaction({ env: { ...process.env, CLAUDE_CONFIG_DIR: memberDir(id) }, cwd: workspace(), userId: id,
    sessionId: `session-${id}` }, { managedSettingsDir: path.join(home, 'no-etc'), logger: { warn() {}, info() {} }, ...deps });
}

/** Whether this machine has the sandbox tool and lets it run. */
function sandboxWorks() {
  const bwrap = resolveBwrapPath();
  return Boolean(bwrap) && spawnSync(bwrap, ['--unshare-user', '--unshare-pid', '--ro-bind', '/', '/', 'true']).status === 0;
}

/** A shell that ignores the hook command and runs `script` instead. */
const shellRunning = (script) => (spec) => spawn('/bin/sh', ['-c', script], { cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'ignore'] });
const withholding = (code) => shellRunning(`cat >/dev/null; printf '%s' '${JSON.stringify(
  { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { stdout: withheldText(code) } } })}'`);
const printsNothing = shellRunning('cat >/dev/null');

/** The deployed bundle is gone and this server cannot deploy it again (a damaged installation). */
function breakBundleForGood() {
  const { dir } = lastRedactionBundle();
  const source = path.join(home, 'damaged-source');
  fs.cpSync(defaultBundleSource(), source, { recursive: true });
  fs.appendFileSync(path.join(source, 'hook.js'), '\n// damaged\n');
  fs.rmSync(dir, { recursive: true });
  startRedactionBundleDeploy({ sourceDir: source, logger: { warn() {} } });
}

const refusal = (...problems) => (error) => {
  assert.ok(isClaudeRedactionRefusal(error), String(error?.stack ?? error));
  assert.equal(error.code, 'claude_redaction_unavailable');
  for (const problem of problems) assert.ok(error.problems.includes(problem), `${problem} in ${error.problems}`);
  return true;
};
const audits = (action) => auditLogDb.recent(1000).filter((row) => row.action === action);

beforeEach(() => {
  seq += 1;
  home = path.join(root, `home${seq}`);
  fs.mkdirSync(path.join(home, 'project'), { recursive: true });
  process.env.HOME = home;
  process.env.NASSAJ_HARNESS_DATA_HOME = home;
  getConnection().prepare("DELETE FROM app_config WHERE key LIKE 'model_redaction.%'").run();
  getConnection().prepare('DELETE FROM audit_log').run();
  resetModelRedactionRuntimeForTests();
  resetClaudeHookDriftForTests();
  resetClaudeRedactionGateForTests();
});
afterEach(() => stopRedactionBundleDeployForTests());
after(() => {
  process.env.HOME = originalHome;
  process.env.NASSAJ_HARNESS_DATA_HOME = originalDataHome;
  fs.rmSync(root, { recursive: true, force: true });
});

/** A server that was updated to this release: members already used Claude on it. */
function updatedServer() {
  editSettings(path.join(memberDir(1), 'settings.json'), (s) => { s.theme = 'dark'; });
  startModelRedactionBundle();
  assert.equal(modelRedactionDb.getArmedAt(), null, 'an updated server starts in warning mode');
}

describe('T-2273: warning mode, then enforcement', () => {
  it('a server that never passed starts Claude with a warning, once per change', async () => {
    updatedServer();
    breakBundleForGood();
    assert.deepEqual(await startClaude(1), { warn: true, reason: 'unprotected' });
    assert.deepEqual(await startClaude(1), { warn: false }, 'the same state is not repeated');
    assert.equal(modelRedactionDb.getArmedAt(), null);
    assert.deepEqual(audits('model_redaction_start_refused'), []);
  });

  it('after one pass a break stops the next start; a restart does not forget it', async () => {
    updatedServer();
    assert.deepEqual(await startClaude(1), { warn: false });
    assert.ok(modelRedactionDb.getArmedAt() > 0, 'kept in the database');
    assert.equal(audits('model_redaction_armed').length, 1);
    breakBundleForGood();
    await assert.rejects(startClaude(1), refusal('bundle_source_mismatch'));
    resetClaudeRedactionGateForTests();
    await assert.rejects(startClaude(1), refusal('bundle_source_mismatch'), 'after a restart');
  });

  it('a new server that nobody used yet enforces from the start', async () => {
    startModelRedactionBundle();
    assert.ok(modelRedactionDb.getArmedAt() > 0);
    await assert.rejects(startClaude(1, { spawnShell: printsNothing }), refusal('self_test:no_output'));
  });

  it('an unreadable flag keeps the last known answer', async (t) => {
    updatedServer();
    await startClaude(1);
    breakBundleForGood();
    t.mock.method(modelRedactionDb, 'getArmedAt', () => { throw new Error('db'); });
    await assert.rejects(startClaude(1), refusal());
  });

  it('after a restart an unreadable flag counts as enforcing; an absent one does not', async (t) => {
    updatedServer();
    breakBundleForGood();
    assert.equal((await startClaude(1)).reason, 'unprotected', 'absent');
    resetClaudeRedactionGateForTests();
    getConnection().prepare('INSERT INTO app_config (key, value) VALUES (?, ?)').run('model_redaction.armed_at', 'damaged');
    await assert.rejects(startClaude(1), refusal(), 'a damaged value');
    getConnection().prepare('DELETE FROM app_config WHERE key = ?').run('model_redaction.armed_at');
    resetClaudeRedactionGateForTests();
    const unreadable = t.mock.method(modelRedactionDb, 'getArmedAt', () => { throw new Error('db'); });
    await assert.rejects(startClaude(1), refusal(), 'the database cannot be read');
    unreadable.mock.restore();
    assert.deepEqual(await startClaude(2), { warn: true, reason: 'unprotected' }, 'one failed read does not arm the node');
  });
});

describe('T-2273: the first chat of a new server', () => {
  it('writes the missing host set itself, then starts protected', async () => {
    startModelRedactionBundle();
    assert.ok(!fs.existsSync(defaultRedactionDir(home)), 'the first refresh has not run yet');
    assert.deepEqual(await startClaude(1), { warn: false });
    assert.ok(fs.existsSync(path.join(defaultRedactionDir(home), 'host.fp')));
    assert.equal(getClaudeHookDriftForUser(1).state, 'ok');
  });
});

describe('T-2273: a break the server can repair', () => {
  /** An enforcing server on which member 1 already started once. */
  async function enforcing() {
    startModelRedactionBundle();
    await startClaude(1);
  }

  it('settings entries dropped by hand, a changed bundle and a damaged host set are all repaired before the start', async () => {
    await enforcing();
    const settings = path.join(memberDir(1), 'settings.json');
    const { dir } = lastRedactionBundle();
    const breaks = [
      () => editSettings(settings, (s) => { s.hooks = {}; }),
      () => { fs.chmodSync(path.join(dir, 'hook.js'), 0o644); fs.appendFileSync(path.join(dir, 'hook.js'), '\n// changed\n'); },
      () => fs.writeFileSync(path.join(defaultRedactionDir(home), 'host.fp'), 'garbage'),
      () => fs.rmSync(defaultRedactionDir(home), { recursive: true }),
    ];
    for (const breakIt of breaks) {
      breakIt();
      assert.deepEqual(await startClaude(1, { seed: false }), { warn: false }, String(breakIt));
    }
  });

  it('several chats starting at once share one repair', async (t) => {
    await enforcing();
    await startClaude(2);
    const refresh = t.mock.method(getKnownValueService(), 'refresh');
    fs.writeFileSync(path.join(defaultRedactionDir(home), 'host.fp'), 'garbage');
    const results = await Promise.all([1, 2, 1, 2].map((id) => startClaude(id, { seed: false })));
    assert.deepEqual(results, Array(4).fill({ warn: false }));
    assert.equal(refresh.mock.callCount(), 1);
  });

  it('a set that stays old only warns', async (t) => {
    await enforcing();
    t.mock.method(getKnownValueService(), 'refresh', () => ({}));
    t.mock.method(Date, 'now', ((now) => () => now() + 11 * 60_000)(Date.now.bind(Date)));
    assert.deepEqual(await startClaude(1), { warn: true, reason: 'stale' });
  });
});

describe('T-2273: the self-test decides by what comes back', () => {
  beforeEach(() => startModelRedactionBundle());

  for (const [name, spawnShell, problem] of [
    ['nothing (Claude would keep the raw output)', printsNothing, 'self_test:no_output'],
    ['the token itself', shellRunning('cat'), 'self_test:raw'],
    ['a withheld result because the engine failed', withholding('engine_failed'), 'self_test:engine_failed'],
  ]) {
    it(`${name}: refused after one more try`, async () => {
      let tries = 0;
      await assert.rejects(startClaude(1, { spawnShell: (spec) => { tries += 1; return spawnShell(spec); } }), refusal(problem));
      assert.equal(tries, 2);
    });
  }

  it('a withheld result because the server is busy leaked nothing: starts with a warning', async () => {
    assert.deepEqual(await startClaude(1, { spawnShell: withholding('deadline') }), { warn: true, reason: 'busy' });
  });

  it('a hook that hangs is given up within the limit', async () => {
    const started = Date.now();
    await assert.rejects(startClaude(1, { spawnShell: shellRunning('exec sleep 30'), testLimitMs: 300 }), refusal('self_test:no_output'));
    assert.ok(Date.now() - started < 3000);
  });

  it('the second try gets the full limit too: a slow machine can still answer that it ran out of time', async () => {
    let tries = 0;
    const slow = (code) => (spec) => {
      tries += 1;
      return (tries === 1 ? printsNothing : shellRunning(`cat >/dev/null; sleep 0.7; printf '%s' '${JSON.stringify(
        { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { stdout: withheldText(code) } } })}'`))(spec);
    };
    assert.deepEqual(await startClaude(1, { spawnShell: slow('deadline'), testLimitMs: 1200 }), { warn: true, reason: 'busy' });
    assert.equal(tries, 2);
  });

  it('runs the command of the settings with the environment and folder of the chat, without blocking the server', async () => {
    let seen;
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 5);
    await startClaude(1, { spawnShell: (spec) => { seen = spec; return spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env,
      stdio: ['pipe', 'pipe', 'ignore'] }); } });
    clearInterval(timer);
    const [redact] = readJson(path.join(memberDir(1), 'settings.json')).hooks.PostToolUse.flatMap((group) => group.hooks);
    assert.deepEqual([seen.command, seen.args], ['/bin/sh', ['-c', redact.command]]);
    assert.equal(seen.cwd, workspace());
    assert.equal(seen.env.CLAUDE_CONFIG_DIR, memberDir(1));
    assert.ok(ticks > 2, `the server kept working meanwhile (${ticks})`);
  });

  it('runs inside the member\'s sandbox when it is on', { skip: !sandboxWorks() }, async (t) => {
    await startClaude(1);
    process.env.NASSAJ_PROVIDER_CAGE = 'true';
    t.after(() => { delete process.env.NASSAJ_PROVIDER_CAGE; });
    // Only the sandbox hides another member's folder: a hook command that finds it was not inside.
    editSettings(path.join(memberDir(2), 'settings.json'), () => {});
    const { entries } = lastRedactionBundle();
    entries[0].hook.command = `[ ! -e '${memberDir(2)}' ] && ${entries[0].hook.command}`;
    editSettings(path.join(memberDir(1), 'settings.json'), (s) => { s.hooks = Object.fromEntries(
      entries.map(({ event, matcher, hook }) => [event, [{ matcher, hooks: [hook] }]])); });
    assert.deepEqual(await startClaude(1, { seed: false }), { warn: false });
    assert.ok(fs.readFileSync(path.join(memberDir(1), 'settings.json'), 'utf8').includes('[ ! -e '),
      'that command passed; no repair replaced it');
  });

  it('is not counted as a real secret', async () => {
    await startClaude(1);
    const log = fs.readFileSync(path.join(defaultRedactionDir(home), 'hook-events.jsonl'), 'utf8');
    assert.match(log, /model_secret_redacted/, 'the hook did log it');
    const summary = summarizeHookEvents(defaultRedactionDir(home));
    assert.deepEqual([summary.redacted, summary.withheld, summary.lastAt], [0, 0, null]);
  });
});

describe('T-2273: one member\'s settings are that member\'s problem', () => {
  it('disableAllHooks refuses only that member and names the setting; it does not keep the server from enforcing', async () => {
    updatedServer();
    const turnOff = (s) => { s.disableAllHooks = true; };
    editSettings(path.join(memberDir(1), 'settings.json'), turnOff);
    assert.deepEqual(await startClaude(1), { warn: true, reason: 'unprotected' }, 'warning mode');
    assert.ok(modelRedactionDb.getArmedAt() > 0, 'the server itself works');
    await assert.rejects(startClaude(1), (error) => {
      refusal('hooks_disabled')(error);
      assert.equal(error.reason, 'hooks_disabled', 'the client tells the member which setting to change');
      assert.match(error.message, /disableAllHooks \(user settings\)/);
      return true;
    });
    assert.deepEqual(await startClaude(2), { warn: false });
  });

  it('a project that turns hooks off is named as such', async () => {
    startModelRedactionBundle();
    editSettings(path.join(workspace(), '.claude', 'settings.json'), (s) => { s.disableAllHooks = true; });
    await assert.rejects(startClaude(1), (error) => refusal('hooks_disabled')(error) && error.reason === 'hooks_disabled'
      && !/user settings/.test(error.message));
  });

  it('the setting is not named as the cure when the owner set it for the whole server, or when more is broken', async () => {
    startModelRedactionBundle();
    const managedSettingsDir = path.join(home, 'etc');
    editSettings(path.join(managedSettingsDir, 'managed-settings.json'), (s) => { s.disableAllHooks = true; });
    await assert.rejects(startClaude(1, { managedSettingsDir }), (error) => refusal('hooks_disabled')(error) && !('reason' in error));
    editSettings(path.join(memberDir(1), 'settings.json'), (s) => { s.disableAllHooks = true; });
    breakBundleForGood();
    await assert.rejects(startClaude(1), (error) => refusal('hooks_disabled')(error) && !('reason' in error));
  });

  describe('Claude also applies `env` of the settings, so the self-test does too', () => {
    const settingsOf = (id) => path.join(memberDir(id), 'settings.json');
    /** A HOME without a host set: the hook there lets everything through. */
    const elsewhere = () => path.join(home, 'elsewhere');

    it('a member whose own env.HOME hides the list from the hook is refused alone, with the setting named', async () => {
      updatedServer();
      editSettings(settingsOf(1), (s) => { s.env = { HOME: elsewhere() }; });
      assert.deepEqual(await startClaude(1), { warn: true, reason: 'unprotected' }, 'warning mode');
      assert.ok(modelRedactionDb.getArmedAt() > 0, 'the server itself works');
      await assert.rejects(startClaude(1), (error) => {
        refusal('settings_env')(error);
        assert.equal(error.reason, 'settings_env');
        assert.match(error.message, /env\.HOME \(user settings\)/);
        return true;
      });
      assert.deepEqual(await startClaude(2), { warn: false });
      editSettings(settingsOf(1), (s) => { s.env = { EDITOR: 'vim', PORT: 3000 }; });
      assert.deepEqual(await startClaude(1), { warn: false }, 'other values do no harm');
    });

    it('managed settings win over the member\'s, and break the node when they are wrong', async () => {
      startModelRedactionBundle();
      const managedSettingsDir = path.join(home, 'etc');
      const managed = path.join(managedSettingsDir, 'managed-settings.json');
      editSettings(settingsOf(1), (s) => { s.env = { HOME: elsewhere() }; });
      editSettings(managed, (s) => { s.env = { HOME: home }; });
      assert.deepEqual(await startClaude(1, { managedSettingsDir }), { warn: false });
      editSettings(managed, (s) => { s.env = { HOME: elsewhere() }; });
      await assert.rejects(startClaude(2, { managedSettingsDir }), (error) => refusal('self_test:no_output')(error) && !('reason' in error));
    });

    it('env of the project is left out: Claude ignores HOME there', async () => {
      startModelRedactionBundle();
      for (const name of ['settings.json', 'settings.local.json']) {
        editSettings(path.join(workspace(), '.claude', name), (s) => { s.env = { HOME: elsewhere() }; });
      }
      assert.deepEqual(await startClaude(1), { warn: false });
    });
  });

  it('another hook that rewrites output only warns', async () => {
    startModelRedactionBundle();
    editSettings(path.join(workspace(), '.claude', 'settings.json'), (s) => {
      s.hooks = { PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo updatedToolOutput' }] }] };
    });
    assert.deepEqual(await startClaude(1), { warn: true, reason: 'foreign_hook' });
  });
});

describe('T-2273: the owner switch', () => {
  /** Stores the switch as the owner's settings page does, without telling the running service. */
  const store = (enabled) => modelRedactionDb.setSwitchRecord(
    buildSwitchRecord(ensureHostKey(defaultRedactionDir(home)), enabled, 1, Date.now()));

  it('off in the database: Claude starts, whatever is broken, and nothing is tested', async () => {
    startModelRedactionBundle();
    await startClaude(1);
    breakBundleForGood();
    store(false);
    assert.deepEqual(await startClaude(1, { spawnShell: () => assert.fail('no self-test') }), { warn: false });
  });

  it('on again in the database is on, although the running service still says off', async () => {
    startModelRedactionBundle();
    store(false);
    getKnownValueService().refresh('test');
    store(true);
    assert.equal(getKnownValueService().getStatus().enabled, false);
    assert.deepEqual(await startClaude(1), { warn: false });
    await assert.rejects(startClaude(1, { spawnShell: printsNothing }), refusal());
  });

  it('unreadable is on', async (t) => {
    startModelRedactionBundle();
    t.mock.method(modelRedactionDb, 'getSwitchRecord', () => { throw new Error('db'); });
    await assert.rejects(startClaude(1, { spawnShell: printsNothing }), refusal());
  });
});

describe('T-2273: what is written down', () => {
  it('a refusal is audited with codes, repairs and ids only', async () => {
    startModelRedactionBundle();
    breakBundleForGood();
    const lines = [];
    const logger = { warn: (line) => lines.push(line), info() {} };
    await assert.rejects(startClaude(1, { logger }), refusal());
    const [row] = audits('model_redaction_start_refused');
    assert.equal(row.user_id, 1);
    const metadata = JSON.parse(row.metadata);
    assert.deepEqual(Object.keys(metadata).sort(), ['problems', 'repairs', 'sessionId']);
    assert.equal(metadata.sessionId, 'session-1');
    assert.ok(metadata.problems.every((code) => /^[a-z_:]+$/.test(code)), metadata.problems.join());
    assert.ok(!lines.join('').includes(home) && !lines.join('').includes('ghp_'));
  });

  it('the member\'s own status shows a failed self-test', async () => {
    updatedServer();
    await startClaude(1, { spawnShell: printsNothing });
    const state = getClaudeHookDriftForUser(1);
    assert.equal(state.state, 'drift');
    assert.deepEqual(state.problems, ['self_test:no_output']);
  });
});
