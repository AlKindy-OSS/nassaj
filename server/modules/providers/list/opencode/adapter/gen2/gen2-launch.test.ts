/**
 * ADR-268 S2: the gen-2 launch contracts without the binary — the one argv builder and the
 * guard every gen-2 spawn passes, the env contract, the hello policy, MCP names, the event
 * call id and the serve survivors' reconcile. The real-binary suite proves the same turn live.
 */
import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { readRuntimeProcessIdentity } from '@/modules/execution-permissions/index.js';

import {
  assertGen2RunArgs, gen2RunArgs, gen2RunArgvFor, gen2ServeArgv, gen2ServerUrl, gen2StandaloneArgv, isAllowedGen2Argv,
} from './argv.js';
import { OPENCODE2_EFFECTIVE_ENV, applyOpenCode2ParityEnv } from './env.js';
import { OPENCODE_GEN2_EVENTS } from './events.js';
import { OPENCODE2_PARITY_PROTOCOL, OPENCODE2_PLUGIN_HOOKS, gen2HelloPolicy } from './hello.js';
import { configuredOpenCode2McpServers } from './mcp.js';
import { listenerOwnedBy, reconcileOpenCodeServeSurvivors } from './serve.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, '__fixtures__', 'opencode-2.6.4');
const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'oc2-launch-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const RUN = gen2RunArgs({ sessionId: 'ses_1', model: 'p/m', permissionArgs: [], filePaths: ['/w/a.png'] } as never);

test('argv: only serve binds, run reaches only the loopback serve, everything else is standalone', () => {
  assert.deepEqual(gen2ServeArgv(), ['serve', '--hostname', '127.0.0.1', '--port', '0']);
  const url = gen2ServerUrl(41234);
  assert.deepEqual(gen2RunArgvFor(url, RUN).slice(0, 4), ['run', '--server', url, '--format']);
  for (const allowed of [gen2ServeArgv(), gen2RunArgvFor(url, RUN), ['--version'], gen2StandaloneArgv(['models'])]) {
    assert.equal(isAllowedGen2Argv(allowed), true, allowed.join(' '));
  }
  for (const refused of [
    ['run', '--format', 'json'], ['models'], ['serve', '--hostname', '0.0.0.0', '--port', '0'], ['serve', '--port', '4096'],
    ['run', '--server', 'http://example.com:80', '--format', 'json'], ['run', '--server', 'http://127.0.0.1:1', '--auto'],
    ['models', '--standalone', '--port', '1'], ['serve', '--standalone'],
  ]) assert.equal(isAllowedGen2Argv(refused), false, refused.join(' '));
  assert.throws(() => gen2RunArgvFor('http://localhost:1', RUN), /loopback/u);
  for (const port of [0, -1, 70000, 1.5]) assert.throws(() => gen2ServerUrl(port), /invalid port/u);
});

test('argv: a run argv never carries a flag that bypasses the plugin or leaves the cwd', () => {
  assert.doesNotThrow(() => assertGen2RunArgs(RUN));
  for (const flag of ['--pure', '--attach', '--port', '--dangerously-skip-permissions', '--auto', '--server', '--standalone',
    '--worktree', '-w', '--fork', '--server=http://127.0.0.1:2', '--port=1']) {
    assert.throws(() => assertGen2RunArgs([...RUN, flag]), /bypasses/u, flag);
  }
  assert.throws(() => assertGen2RunArgs(['serve']), /bypasses/u);
});

test('argv: every gen-2 spawn site passes its argv through assertGen2Argv first', () => {
  const sites: string[] = [];
  for (const file of fs.readdirSync(HERE).filter((name) => /\.ts$/u.test(name) && !/\.test\./u.test(name))) {
    const text = fs.readFileSync(path.join(HERE, file), 'utf8');
    for (const match of text.matchAll(/\bspawn\(\s*[\w.]+,\s*([\w.]+)/gu)) {
      sites.push(file);
      const guard = text.lastIndexOf(`assertGen2Argv(${match[1]})`, match.index);
      assert.ok(guard >= 0 && match[1] === 'argv', `${file}: spawn with ${match[1]} not guarded`);
    }
  }
  assert.deepEqual(sites.sort(), ['serve.ts', 'turn.ts']);
});

const L1 = JSON.stringify({ agents: { build: { permissions: [{ action: 'execute', resource: '*', effect: 'deny' }] } } });

test('env: only measured-effective OPENCODE_* variables reach the child; the config carries their work', () => {
  const inline = { plugin: ['old'], plugins: ['/member/plugin'], agents: { build: { permissions: [{ action: '*', resource: '*', effect: 'allow' }] } } };
  const env = applyOpenCode2ParityEnv({
    HOME: '/h', XDG_CACHE_HOME: path.join(scratch, 'cache'), OPENCODE_PERMISSION: '{}', OPENCODE_PURE: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_LSP_DOWNLOAD: '1', OPENCODE_EXPERIMENTAL_X: '1', OPENCODE_DB: '/db', OPENCODE_SERVER_PASSWORD: 'leak',
    NASSAJ_OPENCODE_PARITY_NONCE: 'n', OPENCODE_CONFIG_CONTENT: JSON.stringify(inline),
  }, { l1Text: L1, pluginFile: '/state/plugin-abc/index.js' });
  const opencodeVars = Object.keys(env).filter((key) => key.startsWith('OPENCODE_')).sort();
  assert.deepEqual(opencodeVars, ['OPENCODE_CONFIG_CONTENT', 'OPENCODE_DB', 'OPENCODE_DISABLE_AUTOUPDATE', 'OPENCODE_DISABLE_PROJECT_CONFIG']);
  assert.ok(opencodeVars.every((key) => OPENCODE2_EFFECTIVE_ENV.includes(key)));
  assert.equal(env.NASSAJ_OPENCODE_PARITY_NONCE, undefined);
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT as string);
  assert.deepEqual(config.plugins, ['/state/plugin-abc', '/member/plugin']);
  assert.equal(config.plugin, undefined);
  assert.equal(config.lsp, false);
  assert.equal(config.formatter, false);
  assert.deepEqual(config.agents.build.permissions.map((rule: { effect: string }) => rule.effect), ['allow', 'deny']);
  assert.equal(env.TMPDIR, path.join(scratch, 'cache', 'opencode', 'tmp'));
  assert.equal(fs.statSync(env.TMPDIR as string).mode & 0o777, 0o700);
});

const NONCE = 'n-1';
const helloFrame = (over: Record<string, unknown> = {}) => ({
  nonce: NONCE, pluginDigest: 'd', protocol: OPENCODE2_PARITY_PROTOCOL, hooks: [...OPENCODE2_PLUGIN_HOOKS],
  directory: scratch, projectID: 'proj_1', ...over,
});

test('hello: only the registered hooks, the turn\'s own directory and a project id open the turn', () => {
  const policy = gen2HelloPolicy({ nonce: NONCE, pluginDigest: 'd', cwd: scratch });
  const link = path.join(scratch, 'cwd-link');
  fs.symlinkSync(scratch, link);
  assert.deepEqual(policy.check(helloFrame()), { ok: true });
  assert.deepEqual(policy.check(helloFrame({ directory: link })), { ok: true });
  const reasons = [
    helloFrame({ nonce: 'other' }), helloFrame({ pluginDigest: 'x' }), helloFrame({ protocol: 'nassaj-opencode-parity/1' }),
    helloFrame({ hooks: [...OPENCODE2_PLUGIN_HOOKS].reverse() }), helloFrame({ hooks: OPENCODE2_PLUGIN_HOOKS.slice(1) }),
    helloFrame({ directory: os.homedir() }), helloFrame({ directory: null }), helloFrame({ projectID: '' }),
  ].map((frame) => policy.check(frame));
  for (const verdict of reasons) assert.equal(verdict.ok, false);
  assert.deepEqual(reasons.map((verdict) => (verdict.ok ? '' : verdict.detail.reason.split(' ')[1])),
    ['nonce', 'pluginDigest', 'protocol', 'hook', 'hook', 'directory', 'directory', 'carries']);
});

test('mcp: enabled server names from the gen-2 shape, the gen-1 shape and the inline config', () => {
  const home = path.join(scratch, 'config');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'opencode.json'), JSON.stringify({ mcp: { servers: {
    echo: { type: 'local', command: ['x'] }, off: { type: 'local', command: ['y'], disabled: true } } } }));
  fs.writeFileSync(path.join(home, 'opencode.jsonc'), '{ // not plain JSON\n}');
  const inline = JSON.stringify({ mcp: { legacy: { type: 'local', enabled: true }, gone: { enabled: false } } });
  assert.deepEqual(configuredOpenCode2McpServers(home, inline), ['echo', 'legacy']);
  assert.deepEqual(configuredOpenCode2McpServers(path.join(scratch, 'none'), 'not json'), []);
});

test('events: a captured gen-2 tool part reaches the gen-1 normalizer with its call id', () => {
  const events = fs.readFileSync(path.join(FIXTURES, 'run-events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const toolUse = events.find((event) => event.type === 'tool_use');
  assert.equal(OPENCODE_GEN2_EVENTS.sessionIdOf(toolUse), toolUse.sessionID);
  assert.equal(OPENCODE_GEN2_EVENTS.sessionIdOf({ sessionID: '' }), null);
  const normalized = JSON.stringify(OPENCODE_GEN2_EVENTS.normalize(toolUse, toolUse.sessionID));
  assert.ok(normalized.includes(toolUse.part.id), 'the tool call id survives normalization');
});

test('serve: the listener check names only the process that holds the socket', async () => {
  const server = net.createServer();
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as net.AddressInfo;
  try {
    assert.equal(listenerOwnedBy(process.pid, port), true);
    assert.equal(listenerOwnedBy(process.ppid, port), false);
  } finally {
    await new Promise((resolve) => { server.close(resolve); });
  }
  assert.equal(listenerOwnedBy(process.pid, port), false);
});

test('serve: boot kills a survivor of a dead server, never a reused pid or a draining server\'s serve', async () => {
  const dir = path.join(scratch, 'serve-pids');
  fs.mkdirSync(dir);
  const sleepers = [0, 1, 2].map(() => spawn('sleep', ['60'], { detached: true, stdio: 'ignore' }));
  const [survivor, reusedPid, draining] = sleepers;
  const gone = new Promise((resolve) => { survivor.once('exit', resolve); });
  const identity = (child: typeof survivor) => readRuntimeProcessIdentity(child.pid as number);
  const deadOwner = { ...readRuntimeProcessIdentity(process.pid), startTicks: '1' };
  const record = (child: typeof survivor, body: object) => fs.writeFileSync(path.join(dir, `${child.pid}.json`), JSON.stringify(body));
  try {
    record(survivor, { serve: identity(survivor), owner: deadOwner });
    record(reusedPid, { serve: { ...identity(reusedPid), startTicks: '1' }, owner: deadOwner });
    record(draining, { serve: identity(draining), owner: readRuntimeProcessIdentity(process.pid) });
    fs.writeFileSync(path.join(dir, 'broken.json'), '{');
    assert.equal(await reconcileOpenCodeServeSurvivors(dir), 1);
    await gone;
    assert.equal(reusedPid.exitCode, null, 'a pid whose start time differs is left alone');
    assert.equal(draining.exitCode, null, 'a serve whose server still runs is left to that server');
    assert.deepEqual(fs.readdirSync(dir), [`${draining.pid}.json`]);
  } finally {
    for (const child of sleepers) child.kill('SIGKILL');
  }
});

test('Windows keeps the record and skips taskkill when owner or child lookup fails', async (t) => {
  const dir = fs.mkdtempSync(path.join(scratch, 'win-'));
  const file = path.join(dir, '12346.json');
  const record = JSON.stringify({ owner: { pid: 12345, startTime: '11' }, serve: { pid: 12346, startTime: '22' } });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const kills: string[] = [];
  let owner: Error | string = new Error('timeout');
  let serve: Error | string = '22';
  const exec = t.mock.method(childProcess, 'execFile', (binary: string, args: string[], _opts: object, cb: (error: Error | null, output?: string) => void) => {
    if (binary.endsWith('taskkill.exe')) { kills.push(args[1]); cb(null); return; }
    const response = args.at(-1)?.includes('12345') ? owner : serve;
    if (response instanceof Error) cb(response);
    else cb(null, response);
  });
  syncBuiltinESMExports();
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    fs.writeFileSync(file, record);
    assert.equal(await reconcileOpenCodeServeSurvivors(dir), 0);
    assert.deepEqual(kills, []);
    assert.equal(fs.readFileSync(file, 'utf8'), record);
    owner = 'absent';
    for (serve of [new Error('access denied'), '']) {
      assert.equal(await reconcileOpenCodeServeSurvivors(dir), 0);
      assert.equal(fs.readFileSync(file, 'utf8'), record);
    }
    serve = '22';
    assert.equal(await reconcileOpenCodeServeSurvivors(dir), 1);
    assert.deepEqual(kills, ['12346']);
    assert.equal(fs.existsSync(file), false);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    exec.mock.restore();
    syncBuiltinESMExports();
  }
});
