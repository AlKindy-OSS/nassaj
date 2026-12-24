'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { buildEnvironment, choosePort, isLocalTarget, packagedRuntime, startHost } = require('./host.cjs');

const profile = path.resolve('desktop', 'fixture profile');
const port = 51272;
const fixture = {
  USERPROFILE: profile, Path: 'fixture-path', WORKSPACES_ROOT: path.join(profile, 'مشاريعي'),
  BOOTSTRAP_OWNER_PASSWORD: randomUUID(), HOST: '0.0.0.0',
  NODE_OPTIONS: '--inspect', JWT_SECRET: 'fixture', DATABASE_PATH: 'external.db',
  IS_PLATFORM: 'true', npm_config_user_agent: 'fixture', NASSAJ_DEPLOY_ROOT: 'production',
  CLAUDE_CODE_GIT_BASH_PATH: 'bash.exe', NODE_EXTRA_CA_CERTS: 'company.pem', ALL_PROXY: 'socks5://proxy',
  NASSAJ_DESKTOP_RESTORE_DATABASE: '1', ELECTRON_RUN_AS_NODE: '1', ANTHROPIC_API_KEY: 'fixture',
};
const owner = { username: 'localtest', password: 'example-password-1' };

/** A stand-in server that speaks the launcher channel; `mode` picks how it misbehaves. */
const SERVER = `
const http = require('node:http'); const { createHash } = require('node:crypto');
const mode = process.argv[2]; let digest = null;
if (mode === 'refuse') { process.send({ type: 'refused', code: 'desktop_owner_required' }, () => process.exit(1)); }
if (mode === 'die') { console.error('fixture failure'); process.exit(3); }
process.on('message', (message) => {
  if (message.type === 'identity') {
    digest = createHash('sha256').update(mode === 'impostor' ? 'other' : message.nonce).digest('hex');
    process.send({ type: 'identity', nonce: mode === 'liar' ? 'x'.repeat(43) : message.nonce });
  } else if (message.type === 'shutdown' && mode !== 'stuck') { console.log('drained'); process.exit(0); }
});
if (mode !== 'refuse' && mode !== 'die') http.createServer((request, response) => {
  if (mode === 'redirect') { response.writeHead(302, { Location: 'http://127.0.0.1:1/' }); return response.end(); }
  response.end(JSON.stringify({ desktopIdentitySha256: digest }));
}).listen(Number(process.env.SERVER_PORT), process.env.HOST);
`;

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj host '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, 'server.cjs');
  fs.writeFileSync(script, SERVER);
  const userData = path.join(root, 'user data');
  const start = async (mode, options = {}) => {
    const host = await startHost({
      userData, runtime: { command: process.execPath, args: [script, mode], cwd: root }, ...options,
    });
    t.after(() => host.stop());
    return host;
  };
  return { userData, start };
}

test('local feasibility runtime inherits only selected settings and uses a dedicated database', () => {
  const env = buildEnvironment(profile, port, fixture);
  assert.equal(env.HOST, '127.0.0.1');
  assert.equal(env.SERVER_PORT, String(port));
  assert.equal(env.DATABASE_PATH, path.join(profile, 'data', 'auth.db'));
  assert.equal(env.ALLOWED_ORIGINS, 'http://127.0.0.1:51272');
  assert.equal(env.WORKSPACES_ROOT, fixture.WORKSPACES_ROOT);
  assert.equal(env.Path, 'fixture-path');
  assert.equal(env.NASSAJ_DESKTOP, '1');
  assert.ok(Number(env.DRAIN_TIMEOUT_MS) > 0);
  for (const key of ['CLAUDE_CODE_GIT_BASH_PATH', 'NODE_EXTRA_CA_CERTS', 'ALL_PROXY']) assert.equal(env[key], fixture[key], key);
  for (const key of ['JWT_SECRET', 'NASSAJ_DEPLOY_ROOT', 'NODE_OPTIONS', 'IS_PLATFORM', 'npm_config_user_agent',
    'BOOTSTRAP_OWNER_PASSWORD', 'NASSAJ_DESKTOP_RESTORE_DATABASE', 'ELECTRON_RUN_AS_NODE', 'ANTHROPIC_API_KEY']) {
    assert.equal(env[key], undefined, key);
  }
});

test('an owner is optional, but a short name or password fails before local startup', () => {
  assert.equal(buildEnvironment(profile, port, fixture, { owner }).BOOTSTRAP_OWNER_PASSWORD, owner.password);
  assert.equal(buildEnvironment(profile, port, fixture, { owner: { ...owner, username: ' abc ' } }).BOOTSTRAP_OWNER_USERNAME, 'abc');
  for (const password of [undefined, '', '1234567', 'elevenchars']) {
    assert.throws(() => buildEnvironment(profile, port, fixture, { owner: { ...owner, password } }), /desktop_owner_password_short/);
  }
  for (const username of [undefined, '', ' ab ']) {
    assert.throws(() => buildEnvironment(profile, port, fixture, { owner: { ...owner, username } }), /desktop_owner_name_short/);
  }
});

test('a database restore is requested only by an explicit choice', () => {
  assert.equal(buildEnvironment(profile, port, fixture, { restore: true }).NASSAJ_DESKTOP_RESTORE_DATABASE, '1');
});

test('a renderer can only access the exact local application and its socket', () => {
  const origin = 'http://127.0.0.1:51272';
  assert.ok(isLocalTarget(origin, origin + '/'));
  assert.ok(isLocalTarget(origin, 'ws://127.0.0.1:51272/ws'));
  for (const value of ['http://127.0.0.1:51273', 'https://127.0.0.1:51272', 'http://localhost:51272', 'file:///a',
    'https://invalid', origin + '@evil.example', 'http://user@127.0.0.1:51272/', 'blob:' + origin + '/x', 'javascript:bad()', 'bad']) {
    assert.equal(isLocalTarget(origin, value), false, value);
  }
});

test('the port is kept between launches and replaced only when another program holds it', async (t) => {
  const { userData } = workspace(t);
  const first = await choosePort(userData);
  assert.equal(await choosePort(userData), first);
  const holder = net.createServer().listen(first, '127.0.0.1');
  await new Promise((resolve) => holder.once('listening', resolve));
  const second = await choosePort(userData);
  await new Promise((resolve) => holder.close(resolve));
  assert.notEqual(second, first);
  assert.equal(await choosePort(userData), second);
  fs.writeFileSync(path.join(userData, 'port'), '80; rm');
  assert.ok(await choosePort(userData) >= 1024);
});

test('an unsupported machine never launches the packaged runtime', () => {
  assert.throws(() => packagedRuntime(profile, 'linux', 'x64'), /windows/i);
  assert.throws(() => packagedRuntime(profile, 'win32', 'arm64'), /windows/i);
  const runtime = packagedRuntime(profile, 'win32', 'x64');
  assert.equal(runtime.command, path.join(profile, 'runtime', 'node.exe'));
});

test('the server is accepted after proving its identity and stops over the channel', async (t) => {
  const { userData, start } = workspace(t);
  const host = await start('good');
  assert.match(host.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  await host.stop();
  assert.deepEqual(await host.exited, { code: 0, signal: null });
  assert.match(fs.readFileSync(path.join(userData, 'logs', 'server.log'), 'utf8'), /drained/);
});

test('a stranger on the port, a wrong answer or a redirect never becomes the application', async (t) => {
  const { start } = workspace(t);
  for (const mode of ['impostor', 'liar', 'redirect']) {
    await assert.rejects(start(mode, { startTimeoutMs: 1500 }), /desktop_identity_unproven/, mode);
  }
});

test('a refusal keeps its name and an early death is a failed start', async (t) => {
  const { start } = workspace(t);
  await assert.rejects(start('refuse'), /^Error: desktop_owner_required$/);
  await assert.rejects(start('die'), /^Error: desktop_start_failed$/);
});

test('a server that ignores the stop is ended after the deadline', async (t) => {
  const { start } = workspace(t);
  const host = await start('stuck', { stopTimeoutMs: 200 });
  await host.stop();
  assert.equal((await host.exited).signal, 'SIGKILL');
});

test('closing the app during startup ends the server', async (t) => {
  const { start } = workspace(t);
  const closing = new AbortController();
  const pending = start('impostor', { signal: closing.signal });
  setTimeout(() => closing.abort(), 300);
  await assert.rejects(pending, /desktop_start_cancelled/);
});
