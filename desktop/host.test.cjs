'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const SERVER = require('./host.fixture.cjs');
const { buildEnvironment, choosePort, packagedRuntime, startHost } = require('./host.cjs');

const profile = path.resolve('desktop', 'fixture profile');
const port = 51272;
const fixture = {
  USERPROFILE: profile, Path: 'fixture-path', WORKSPACES_ROOT: path.join(profile, 'مشاريعي'),
  BOOTSTRAP_OWNER_PASSWORD: randomUUID(), HOST: '0.0.0.0',
  NODE_OPTIONS: '--inspect', JWT_SECRET: 'fixture', DATABASE_PATH: 'external.db',
  IS_PLATFORM: 'true', npm_config_user_agent: 'fixture', NASSAJ_DEPLOY_ROOT: 'production',
  CLAUDE_CODE_GIT_BASH_PATH: 'bash.exe', NODE_EXTRA_CA_CERTS: 'company.pem', ALL_PROXY: 'socks5://proxy',
  NASSAJ_DESKTOP_RESTORE_DATABASE: '1', ANTHROPIC_API_KEY: 'fixture',
};
const owner = { username: 'localtest', password: 'example-password-1' };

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
  return { userData, script, start };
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
    'BOOTSTRAP_OWNER_PASSWORD', 'NASSAJ_DESKTOP_RESTORE_DATABASE', 'ANTHROPIC_API_KEY']) {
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

test('a proxy of Windows is for the launcher alone, and one of the user stays as it is', () => {
  const proxy = 'http://proxy.example:8080';
  const local = 'localhost,127.0.0.1,::1';
  const proxies = (source) => {
    const env = buildEnvironment(profile, port, source);
    assert.equal(env.NASSAJ_WINDOWS_PROXY, undefined);
    return Object.fromEntries(Object.entries(env).filter(([name]) => /proxy/i.test(name)));
  };
  assert.deepEqual(proxies({ NASSAJ_WINDOWS_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: local }), {});
  assert.deepEqual(proxies({ NASSAJ_WINDOWS_PROXY: proxy, HTTPS_PROXY: proxy, no_proxy: `.example,${local}` }), { no_proxy: '.example' });
  for (const own of [
    { HTTPS_PROXY: proxy }, { HTTPS_PROXY: proxy, NO_PROXY: local }, { https_proxy: proxy, HTTP_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: `.example,${local}` },
  ]) assert.deepEqual(proxies(own), own);
});

test('the launcher reaches its own server directly, whatever proxy the user set', (t) => {
  const { userData, script } = workspace(t);
  const start = `require(${JSON.stringify(require.resolve('./host.cjs'))}).startHost({ userData: ${JSON.stringify(userData)}, startTimeoutMs: 8000,
    runtime: { command: process.execPath, args: [${JSON.stringify(script)}, 'ready'], cwd: process.cwd() } })
    .then(async (server) => { await server.stop(); console.log('proven'); })`;
  const dead = 'http://127.0.0.1:9';
  const { stdout, stderr } = spawnSync(process.execPath, ['--use-system-ca', '--use-env-proxy', '-e', start], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HTTP_PROXY: dead, HTTPS_PROXY: dead, ALL_PROXY: dead },
  });
  assert.equal(stdout, 'proven\n', stderr);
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

test('the server answers what it runs; no answer in time counts as work', async (t) => {
  const { start } = workspace(t);
  assert.deepEqual(await (await start('good')).activity(), { busy: false, terminals: 2 });
  assert.deepEqual(await (await start('busy')).activity(), { busy: true, terminals: 2 });
  assert.deepEqual(await (await start('silent', { answerTimeoutMs: 200 })).activity(), { busy: true, terminals: 0 });
});

test('an idle server stops for an update; a busy or silent one stays and is still healthy', async (t) => {
  const { userData, start } = workspace(t);
  const idle = await start('good');
  assert.equal(await idle.stopIfIdle(), 'stopped');
  assert.deepEqual(await idle.exited, { code: 0, signal: null });
  assert.match(fs.readFileSync(path.join(userData, 'logs', 'server.log'), 'utf8'), /drained/);
  for (const mode of ['busy', 'silent']) {
    const host = await start(mode, { answerTimeoutMs: 200 });
    assert.equal(await host.stopIfIdle(), 'busy', mode);
    assert.equal((await fetch(`${host.origin}/health`)).status, 200, mode);
    await host.stop();
  }
});

test('a server that must be killed, or ends with an error, did not stop for the update', async (t) => {
  const { start } = workspace(t);
  assert.equal(await (await start('stuck', { stopTimeoutMs: 200 })).stopIfIdle(), 'forced');
  assert.equal(await (await start('unclean')).stopIfIdle(), 'forced');
});

test('a request that the launcher gave up on carries the time after which the server must ignore it', async (t) => {
  const { userData, start } = workspace(t);
  const host = await start('late', { answerTimeoutMs: 300 });
  assert.equal(await host.stopIfIdle(), 'busy');
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  assert.match(fs.readFileSync(path.join(userData, 'logs', 'server.log'), 'utf8'), /^ignored$/m);
});

test('a slow preparation is announced, suspends the start limit, and gets a fresh one afterwards', async (t) => {
  const { start } = workspace(t);
  let announced = 0;
  const host = await start('slow', { startTimeoutMs: 600, onPreparing: () => { announced += 1; } });
  assert.match(host.origin, /^http/);
  assert.equal(announced, 1);
  await assert.rejects(start('impostor', { startTimeoutMs: 300 }), /desktop_identity_unproven/);
});

test('closing during a preparation kills nothing; the server ends by itself once it is done', async (t) => {
  const { userData, start } = workspace(t);
  const closing = new AbortController();
  const began = Date.now();
  await assert.rejects(start('slow-close', { signal: closing.signal, stopTimeoutMs: 200, onPreparing: () => closing.abort() }), /desktop_start_cancelled/);
  assert.ok(Date.now() - began >= 800, 'the launcher did not wait for the preparation');
  assert.match(fs.readFileSync(path.join(userData, 'logs', 'server.log'), 'utf8'), /drained/);
});

test('a server that dies while preparing is a failed start', async (t) => {
  const { start } = workspace(t);
  await assert.rejects(start('dies-preparing'), /^Error: desktop_start_failed$/);
});
