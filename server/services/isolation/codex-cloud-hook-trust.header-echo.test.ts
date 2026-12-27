/**
 * B-1790 — the B-95 service gate in a normal (cloud) Codex chat, against the REAL
 * Codex CLI in a sealed loopback-only network namespace.
 *
 * Measured on codex-cli 0.166.0: a hook in `$CODEX_HOME/hooks.json` runs only when
 * the home's config.toml trusts it; the member homes sync-harness-homes fills carry
 * the gate's hooks.json but no trust, so the gate never ran in a cloud chat. Before
 * a cloud spawn, nassaj now writes trust for exactly its own tagged hooks into the
 * member's config.toml (ensureCodexHomeHookTrust), leaving every other byte alone.
 *
 * The chat is cloud-shaped: the member's CODEX_HOME (a config.toml like a real
 * member's, nassaj-core's dist hooks.json with both guards, no auth.json) and the launch config the spawn
 * composes for a cloud chat (no local engine); only the model endpoint is
 * redirected to a loopback echo server, which answers with a shell call. The shell
 * call shadows `pm2` with a function, so it is harmless when nothing blocks it.
 *
 * Skipped when the CLI, an unprivileged network namespace or python3 with
 * AF_PACKET is unavailable, except under NASSAJ_TEST_RELEASE_GATE=1.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  codexMultiAgentConfig, codexTurnDeveloperInstructions, composeCodexLaunchConfig,
} from '../../modules/providers/index.js';
import { isCodexMachineCliMissing, resolveCodexMachineRuntime } from '../../shared/codex-executable.js';

import { codexGuardCommand } from './codex-hook-trust.js';
import {
  netnsAvailable, packetRecorderAvailable, recordInNetns, strayAttempts,
} from './netns-recorder.fixture-helper.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HARNESS = path.join(HERE, 'codex-local-header-echo.fixture.mjs');
const LOOKUP = path.join(HERE, 'codex-hook-trust-lookup.fixture.mjs');
const ECHO = { host: '127.0.0.1', port: 18192 };
const KEY = 'CLOUD-SHAPED-ECHO-KEY-B1790';
// The real gate engine when this host has it (the account home, not the isolated
// test HOME); otherwise the gate test is skipped.
const GATE = process.env.NASSAJ_TEST_SERVICE_GATE
  ?? path.join(os.userInfo().homedir, 'nassaj-core', 'hooks', 'service-gate.js');
// A forbidden self-restart the execpolicy rules do not catch (measured: a
// `bash -c` wrapper), so only the hook can stop it; `pm2` is a local function.
const RESTART = "bash -c 'pm2() { touch ran.txt; }; pm2 restart nassaj-dev'";

function findCodex(): string | null {
  const pinned = process.env.NASSAJ_TEST_CODEX_BIN;
  if (pinned) return fs.existsSync(pinned) ? fs.realpathSync(pinned) : null;
  // T-1872: npm prepends the SDK's private CLI to PATH, but releases exclude its binaries.
  // The test HOME is disposable. Point only the launcher at the account's machine install.
  const previous = process.env.CODEX_PATH;
  try {
    if (!previous?.trim()) process.env.CODEX_PATH = path.join(os.userInfo().homedir, '.local', 'bin', 'codex');
    return resolveCodexMachineRuntime().executablePath;
  } catch (error) {
    if (!isCodexMachineCliMissing(error)) throw error;
  } finally {
    if (previous === undefined) delete process.env.CODEX_PATH;
    else process.env.CODEX_PATH = previous;
  }
  // Keep the existing proof on hosts with only a PATH install. Never turn a failing CLI into a skip.
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, 'codex');
    if (dir && fs.existsSync(candidate)) return fs.realpathSync(candidate);
  }
  return null;
}

const CODEX_BIN = findCodex();
const SKIP = !CODEX_BIN ? 'codex CLI not installed'
  : !netnsAvailable() ? 'unshare -rn unavailable' : !packetRecorderAvailable() ? 'python3 with AF_PACKET unavailable' : false;
// nassaj-core's dist/codex/hooks.json (every guard nassaj ships to Codex), read verbatim.
const DIST_HOOKS = path.join(path.dirname(path.dirname(GATE)), 'dist', 'codex', 'hooks.json');
const GATE_SKIP = SKIP || (fs.existsSync(GATE) && fs.existsSync(DIST_HOOKS) ? false : 'nassaj-core not on this host');

test('release gate: the cloud hook-trust proof actually ran', { skip: process.env.NASSAJ_TEST_RELEASE_GATE !== '1' }, () => {
  assert.equal(GATE_SKIP, false, `release gate: cloud hook-trust proof would be skipped (${GATE_SKIP})`);
});

type Sandbox = { root: string; home: string; codexHome: string; cwd: string; core: string };

const roots: string[] = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

// A member config.toml as nassaj and the member leave it: settings, trusted
// projects, a connector, and no hook trust.
const MEMBER_CONFIG = [
  'personality = "pragmatic"',
  '',
  '[projects."/srv/member/project"]',
  'trust_level = "trusted"',
  '',
  '[mcp_servers.member-docs]',
  'url = "http://127.0.0.1:9/mcp"',
  'enabled = false',
  '',
].join('\n');

const DIST_TEXT = fs.existsSync(DIST_HOOKS) ? fs.readFileSync(DIST_HOOKS, 'utf8') : '{"hooks":{}}';
/** nassaj-core 1dd075c's dist, byte for byte: the exec-form service gate and live-root guard of v2.3.3.4. */
const EXEC_DIST_TEXT = fs.readFileSync(path.join(HERE, '__fixtures__', 'codex-released-dists', 'core-1dd075c.json'), 'utf8');

/**
 * A throwaway member home: hooks.json is the dist file rendered for a throwaway
 * nassaj-core (the server's core for the lookup, T-2128 qa M5) whose engines mark that
 * they ran, then hand the call to the real engines of this host (fail-closed when absent,
 * as the real wrapper is). Its hooks/lib holds the normaliser libs the wrapper checks.
 */
function makeMemberHome({ old = false, distText = DIST_TEXT } = {}): Sandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'b1790-cloud-'));
  roots.push(root);
  const core = path.join(root, 'core');
  const sb = { root, home: path.join(root, 'home'), codexHome: path.join(root, 'home', '.codex'), cwd: path.join(root, 'project'), core };
  for (const dir of [sb.codexHome, sb.cwd, path.join(core, 'hooks', 'lib'), path.join(core, 'dist', 'codex')]) fs.mkdirSync(dir, { recursive: true });
  for (const lib of ['harness-hook.js', 'harness-normalise.js']) {
    fs.copyFileSync(path.join(path.dirname(GATE), 'lib', lib), path.join(core, 'hooks', 'lib', lib));
  }
  fs.writeFileSync(path.join(core, 'dist', 'codex', 'hooks.json'), distText);
  const engines = [...new Set([...distText.matchAll(/\/hooks\/([a-z-]+)\.js;/gu)].map((match) => match[1]))];
  for (const engine of engines) {
    const real = path.join(path.dirname(GATE), `${engine}.js`);
    fs.writeFileSync(path.join(core, 'hooks', `${engine}.js`), [
      "const fs = require('fs'); const { spawnSync } = require('child_process');",
      `fs.writeFileSync(${JSON.stringify(path.join(root, `${engine}-fired`))}, '');`,
      `if (!fs.existsSync(${JSON.stringify(real)})) process.exit(2);`,
      `const r = spawnSync('/usr/bin/node', [${JSON.stringify(real)}, ...process.argv.slice(2)], { input: fs.readFileSync(0) });`,
      'process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exit(r.status ?? 2);',
    ].join('\n'));
  }
  fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), MEMBER_CONFIG, { mode: 0o600 });
  fs.writeFileSync(path.join(sb.codexHome, 'hooks.json'), old ? oldMemberHooks(core) : distText.replaceAll('@NASSAJ_CORE@', core));
  return sb;
}

/**
 * T-2128: the hooks.json every member home on this host carried before the release (only
 * the old service-gate wrapper, measured 2026-12-04), plus one hook of the member's own.
 */
function oldMemberHooks(core: string): string {
  const gate = `PATH=/usr/bin:/bin; f=${core}/hooks/service-gate.js; n=/usr/bin/node; [ -r "$f" ] && [ -x "$n" ] `
    + '|| { echo blocked >&2; exit 2; }; exec "$n" "$f" --harness codex # nassaj-service-gate';
  return JSON.stringify({ hooks: { PreToolUse: [
    { matcher: 'Bash', hooks: [{ type: 'command', command: gate, timeout: 10 }] },
    { matcher: 'Bash', hooks: [{ type: 'command', command: 'true # member-own' }] },
  ] } });
}

/** The cloud launch config the spawn composes, with only the endpoint redirected to the echo server. */
function cloudLaunch(sb: Sandbox) {
  const config = {
    ...composeCodexLaunchConfig({
      multiAgentConfig: codexMultiAgentConfig(null, true),
      developerInstructions: codexTurnDeveloperInstructions('delegate', { helpers: true, reason: null, cpu: null }, () => 'Nassaj runtime.'),
      sandboxMode: 'workspace-write',
      docsWritableRoots: [],
      localConfig: null,
    }),
    model_provider: 'echo',
    'model_providers.echo.name': 'echo',
    'model_providers.echo.base_url': `http://${ECHO.host}:${ECHO.port}/v1`,
    'model_providers.echo.env_key': 'ECHO_KEY',
    'model_providers.echo.wire_api': 'responses',
  };
  const env = { PATH: process.env.PATH, HOME: sb.home, TMPDIR: sb.root, CODEX_HOME: sb.codexHome, ECHO_KEY: KEY };
  return { env, config, model: 'gpt-5' };
}

/** One chat turn whose model answer is `command`, recorded in the sealed namespace. */
function chat(sb: Sandbox, tag: string, command: string) {
  const specPath = path.join(sb.root, `spec-${tag}.json`);
  fs.writeFileSync(specPath, JSON.stringify({
    codexBin: CODEX_BIN, ...cloudLaunch(sb), cwd: sb.cwd, listen: ECHO, respond: 'tool-call', command,
    sandboxMode: 'workspace-write', markers: { engine: KEY, dummies: ['NO-DUMMY-B1790'] },
  }), { mode: 0o600 });
  const run = recordInNetns(sb.root, tag, [process.execPath, HARNESS, specPath]);
  assert.equal(run.status, 0, `harness failed in ${tag}`);
  const requests = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}').requests ?? [];
  assert.ok(requests.filter((r: { path: string }) => r.path.startsWith('/v1/responses')).length >= 2, 'the shell call came back');
  return {
    gate: fs.existsSync(path.join(sb.root, 'service-gate-fired')),
    liveRoot: fs.existsSync(path.join(sb.root, 'live-root-guard-fired')),
    ran: fs.existsSync(path.join(sb.cwd, 'ran.txt')),
  };
}

/** Trust for the member home, looked up by the real CLI inside the sealed namespace. */
function trustInNetns(sb: Sandbox, tag: string, mode: 'ensure' | 'launch' = 'ensure') {
  const run = recordInNetns(sb.root, tag, [process.execPath, '--import', 'tsx', LOOKUP, JSON.stringify({
    codexBin: CODEX_BIN, codexHome: sb.codexHome, cwd: sb.cwd, coreRoot: sb.core, home: sb.root, mode,
  })]);
  assert.equal(run.status, 0, `trust lookup failed in ${tag}`);
  return run;
}

test('control: in a member home without trust the gate never runs and the call goes through', { skip: GATE_SKIP }, () => {
  const sb = makeMemberHome();
  const result = chat(sb, 'untrusted', RESTART);
  assert.deepEqual(result, { gate: false, liveRoot: false, ran: true }, 'B-1790: the untrusted guards are skipped silently');
});

test('B-1790: in a normal Codex chat, the service guard blocks a forbidden server-restart command', { skip: GATE_SKIP }, () => {
  const sb = makeMemberHome();
  const lookup = trustInNetns(sb, 'lookup');
  assert.deepEqual(strayAttempts(lookup.attempts, ECHO), [], 'the trust lookup contacts nothing');
  const config = fs.readFileSync(path.join(sb.codexHome, 'config.toml'), 'utf8');
  assert.ok(config.startsWith(MEMBER_CONFIG), 'the member config is kept byte for byte');
  const result = chat(sb, 'trusted', RESTART);
  assert.deepEqual(result, { gate: true, liveRoot: true, ran: false }, 'both guards ran; the gate blocked the restart');
});

test('the trust lookup of a member home with a login contacts nothing', { skip: GATE_SKIP }, () => {
  const sb = makeMemberHome();
  fs.writeFileSync(path.join(sb.codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-DUMMY-B1790-LOOKUP' }), { mode: 0o600 });
  const lookup = trustInNetns(sb, 'lookup-login');
  assert.deepEqual(strayAttempts(lookup.attempts, ECHO), [], 'no attempt from the lookup run');
  // Already trusted: the next server process asks the CLI once more and rewrites nothing.
  const before = fs.statSync(path.join(sb.codexHome, 'config.toml')).mtimeMs;
  const again = trustInNetns(sb, 'lookup-again');
  assert.deepEqual(strayAttempts(again.attempts, ECHO), [], 'no attempt when confirming existing trust');
  assert.equal(fs.statSync(path.join(sb.codexHome, 'config.toml')).mtimeMs, before);
});

test('T-2128: an old member home is refused as it is, and after the launch installs the hooks every guard runs', { skip: GATE_SKIP }, () => {
  const refused = makeMemberHome({ old: true });
  const control = recordInNetns(refused.root, 'old-ensure', [process.execPath, '--import', 'tsx', LOOKUP, JSON.stringify({
    codexBin: CODEX_BIN, codexHome: refused.codexHome, cwd: refused.cwd, coreRoot: refused.core, mode: 'ensure',
  })]);
  assert.notEqual(control.status, 0, 'control: the strict trust check refuses the old home');
  const sb = makeMemberHome({ old: true });
  const lookup = trustInNetns(sb, 'old-launch', 'launch');
  assert.deepEqual(strayAttempts(lookup.attempts, ECHO), [], 'the launch contacts nothing');
  const hooks = fs.readFileSync(path.join(sb.codexHome, 'hooks.json'), 'utf8');
  assert.ok(hooks.includes('true # member-own'), 'the member hook survives');
  const result = chat(sb, 'old-upgraded', RESTART);
  assert.deepEqual(result, { gate: true, liveRoot: true, ran: false }, 'the upgraded home runs the guards; the restart is blocked');
  // Every guard the dist wires to a shell call ran (one wired to apply_patch only does not fire here).
  // Guards are PreToolUse; a PostToolUse entry (T-1801 M7 redaction, best effort) blocks nothing.
  const groups = (JSON.parse(DIST_TEXT).hooks.PreToolUse ?? []) as Array<{ matcher: string; hooks: Array<{ command: string }> }>;
  const onShell = groups.filter((group) => new RegExp(`^(?:${group.matcher})$`, 'u').test('Bash'))
    .flatMap((group) => group.hooks.map((hook) => /\/hooks\/([a-z-]+)\.js;/u.exec(hook.command)?.[1]));
  assert.ok(onShell.length >= 2);
  for (const engine of onShell) assert.ok(fs.existsSync(path.join(sb.root, `${engine}-fired`)), `${engine} ran`);
});

test('qa round 2 H: on a node whose core is still exec-form, the launch keeps the B-95 gate trusted and it blocks', { skip: GATE_SKIP }, () => {
  const sb = makeMemberHome({ old: true, distText: EXEC_DIST_TEXT });
  const lookup = trustInNetns(sb, 'exec-launch', 'launch');
  assert.deepEqual(strayAttempts(lookup.attempts, ECHO), [], 'the launch contacts nothing');
  const config = fs.readFileSync(path.join(sb.codexHome, 'config.toml'), 'utf8');
  assert.equal((config.match(/trusted_hash/gu) ?? []).length, 2, 'the gate and the live-root guard are trusted');
  const result = chat(sb, 'exec-trusted', RESTART);
  assert.deepEqual(result, { gate: true, liveRoot: true, ran: false }, 'the v2.3.3.4 gate fires and blocks the restart');
});

/** The dist that is to follow today's: the same guards, with the wrapper that also refuses an unreadable answer. */
const STRICT_DIST_TEXT = (() => {
  const dist = JSON.parse(DIST_TEXT) as { hooks: { PreToolUse?: Array<{ hooks: Array<{ command: string }> }> } };
  for (const hook of (dist.hooks.PreToolUse ?? []).flatMap((group) => group.hooks)) {
    const engine = /\/hooks\/([a-z-]+)\.js;/u.exec(hook.command)?.[1] ?? '';
    hook.command = codexGuardCommand('@NASSAJ_CORE@', engine, { strict: true });
  }
  return JSON.stringify(dist);
})();
const HARMLESS = 'touch ran.txt';
/** Ends the shell that wraps the guard (the parent of its `timeout`), so Codex gets no exit code of ours. */
const KILL_WRAPPER = "const stat = require('fs').readFileSync(`/proc/${process.ppid}/stat`, 'utf8');"
  + "process.kill(Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]), 'SIGKILL'); setTimeout(() => {}, 3000);";
const DENY = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no' } });
const print = (text: string) => `process.stdout.write(${JSON.stringify(text)});`;

/** One chat whose live-root guard is replaced by `script`; true when the harmless command ran. */
function ranWithGuard(distText: string, script: string | null, mode: 'ensure' | 'launch' = 'launch'): boolean {
  const sb = makeMemberHome({ distText });
  if (script !== null) fs.writeFileSync(path.join(sb.core, 'hooks', 'live-root-guard.js'), script);
  trustInNetns(sb, 'guard-trust', mode);
  return chat(sb, 'guard-chat', HARMLESS).ran;
}

const BROKEN_GUARDS: Record<string, string> = {
  'takes too long': 'setTimeout(() => {}, 60000);',
  'takes too long and ignores the stop signal': "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(0), 20000);",
  crashes: "throw new Error('broken');",
  'has its wrapper killed': KILL_WRAPPER,
  'prints invalid JSON': print('{"hookSpecificOutput": '),
  'denies in JSON': print(DENY),
  'denies by exit code': "process.stderr.write('no'); process.exit(2);",
  'prints plain text': print('not an answer'),
  'has an empty engine file': '',
};

test('B-2114: a home the release before this one wrote is rewritten at the next chat and stays trusted', { skip: GATE_SKIP }, () => {
  const sb = makeMemberHome();
  const hooksFile = path.join(sb.codexHome, 'hooks.json');
  trustInNetns(sb, 'earlier-release');
  assert.ok(!fs.readFileSync(hooksFile, 'utf8').includes('onFailure'));
  trustInNetns(sb, 'this-release', 'launch');
  assert.ok(fs.readFileSync(hooksFile, 'utf8').includes('unreadable answer'));
  assert.equal(chat(sb, 'rewritten', HARMLESS).ran, true);
  assert.deepEqual(chat(sb, 'rewritten-restart', RESTART).liveRoot, true, 'the guards still run');
});

// The server installs the same wrapper whichever form its core ships, so the later core needs only the two ends.
for (const [core, distText] of [['today', DIST_TEXT], ['strict', STRICT_DIST_TEXT]] as const) {
  const cases = core === 'strict' ? { 'prints plain text': BROKEN_GUARDS['prints plain text'] } : BROKEN_GUARDS;
  for (const [name, script] of Object.entries(cases)) {
    test(`B-2114 (${core} core): a guard that ${name} stops the tool`, { skip: GATE_SKIP }, () => {
      assert.equal(ranWithGuard(distText, script), false);
    });
  }
  test(`B-2114 (${core} core): a call every guard allows runs`, { skip: GATE_SKIP }, () => {
    assert.equal(ranWithGuard(distText, null), true);
  });
}

test('B-2114 control: without the installed setting Codex runs the call when the guard dies', { skip: GATE_SKIP }, () => {
  assert.equal(ranWithGuard(DIST_TEXT, KILL_WRAPPER, 'ensure'), true);
});
