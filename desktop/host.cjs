'use strict';

/**
 * The local server process (ADR-276 D1): its environment, port, identity proof and stop.
 */
const { execFile, spawn } = require('node:child_process');
const { createHash, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const HOST = '127.0.0.1';
const MIN_NAME_LENGTH = 3;
const MIN_PASSWORD_LENGTH = 12;
const START_TIMEOUT_MS = 120_000;
const DRAIN_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 20_000;
const ANSWER_TIMEOUT_MS = 5000;
/** The server ignores a stop request after this part of the wait, so its answer still arrives in time. */
const ANSWER_SHARE = 0.9;
const POLL_MS = 200;
const HEALTH_TIMEOUT_MS = 5000;
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const REFUSAL_CODE = /^desktop_[a-z_]+$/;

/** What the server and the tools it starts need from Windows; everything else is dropped. */
const INHERITED = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'HOMEDRIVE', 'HOMEPATH', 'USERPROFILE', 'USERNAME', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PSMODULEPATH', 'LANG', 'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'NODE_EXTRA_CA_CERTS', 'CLAUDE_CODE_GIT_BASH_PATH', 'WORKSPACES_ROOT']);

/** What Nassaj.exe adds to NO_PROXY together with the proxy of Windows (window/PROTOCOL.md). */
const LOCAL_ADDRESSES = 'localhost,127.0.0.1,::1';

/**
 * The allowlisted variables of `source`. A proxy that Nassaj.exe took from the settings of Windows is for
 * the launcher alone, so it and its exceptions are left out; what the user set stays exactly as it is.
 */
function inheritedEnvironment(source) {
  const proxy = source.NASSAJ_WINDOWS_PROXY;
  const inherited = Object.entries(source).filter(([name]) => INHERITED.has(name.toUpperCase()));
  if (!proxy) return Object.fromEntries(inherited);
  return Object.fromEntries(inherited.flatMap(([name, value]) => {
    if (name.toUpperCase() === 'HTTPS_PROXY' && value === proxy) return [];
    if (name.toUpperCase() !== 'NO_PROXY' || !value.endsWith(LOCAL_ADDRESSES)) return [[name, value]];
    const own = value.slice(0, -LOCAL_ADDRESSES.length).replace(/,$/, '');
    return own ? [[name, own]] : [];
  }));
}

function ownerEnvironment({ username, password }) {
  const name = typeof username === 'string' ? username.trim() : '';
  if (name.length < MIN_NAME_LENGTH) throw new Error('desktop_owner_name_short');
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) throw new Error('desktop_owner_password_short');
  return { BOOTSTRAP_OWNER_USERNAME: name, BOOTSTRAP_OWNER_PASSWORD: password };
}

/** The server environment: an allowlist of `source` plus the fixed local settings. */
function buildEnvironment(userData, port, source, { owner, restore } = {}) {
  return {
    ...inheritedEnvironment(source),
    NODE_ENV: 'production',
    NASSAJ_DESKTOP: '1',
    HOST,
    SERVER_PORT: String(port),
    ALLOWED_ORIGINS: `http://${HOST}:${port}`,
    DATABASE_PATH: path.join(userData, 'data', 'auth.db'),
    DRAIN_TIMEOUT_MS: String(DRAIN_TIMEOUT_MS),
    ...(owner && ownerEnvironment(owner)),
    ...(restore && { NASSAJ_DESKTOP_RESTORE_DATABASE: '1' }),
  };
}

/** Bind `port` for a moment (0 picks a free one); null when another program holds it. */
function probePort(port) {
  return new Promise((resolve) => {
    const server = net.createServer().once('error', () => resolve(null));
    server.listen({ host: HOST, port, exclusive: true }, () => {
      const chosen = server.address().port;
      server.close(() => resolve(chosen));
    });
  });
}

/** Reuse the saved port, so the browser origin and its sign-in survive a restart. */
async function choosePort(userData) {
  const file = path.join(userData, 'port');
  const saved = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
  if (Number.isInteger(saved) && saved >= 1024 && saved <= 65535 && await probePort(saved)) return saved;
  const port = await probePort(0);
  if (!port) throw new Error('desktop_port_unavailable');
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(`${file}.new`, String(port));
  fs.renameSync(`${file}.new`, file);
  return port;
}

/** The bundled Node and server; no other machine has a runtime this package was checked for. */
function packagedRuntime(resourcesPath, platform = process.platform, arch = process.arch) {
  if (platform !== 'win32' || arch !== 'x64') throw new Error('The packaged runtime requires Windows x64');
  const root = path.join(resourcesPath, 'runtime');
  return { command: path.join(root, 'node.exe'), args: [path.join(root, 'dist-server', 'server', 'bootstrap.js')], cwd: root };
}

/** Where the server output is kept, also shown on the error page. */
function logPath(userData) {
  return path.join(userData, 'logs', 'server.log');
}

function openLog(userData) {
  const file = logPath(userData);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG_BYTES) fs.renameSync(file, `${file}.old`);
  return fs.openSync(file, 'a', 0o600);
}

function spawnServer({ command, args, cwd }, env, userData) {
  const log = openLog(userData);
  try {
    const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['ignore', log, log, 'ipc'] });
    const exited = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
      child.once('error', () => resolve({ code: null, signal: null }));
    });
    const server = { child, exited, preparing: false };
    child.on('message', (message) => {
      if (message?.type === 'preparing') server.preparing = true;
      if (message?.type === 'identity') server.preparing = false;
    });
    return server;
  } finally {
    fs.closeSync(log);
  }
}

/** Windows ends no children with their parent, so the whole tree is named to taskkill. */
function killTree(child) {
  if (process.platform !== 'win32') return child.kill('SIGKILL');
  const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  return execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
}

/**
 * A time limit that stands still while the server prepares its database, which must never be cut;
 * once that is done, the full time begins again. `clear` ends it.
 */
function createTimeLimit(server, ms) {
  let expire;
  let timer;
  const expired = new Promise((resolve) => { expire = resolve; });
  const begin = () => {
    clearTimeout(timer);
    timer = setTimeout(expire, ms).unref();
  };
  const onMessage = (message) => {
    if (message?.type === 'preparing') clearTimeout(timer);
    if (message?.type === 'identity') begin();
  };
  server.child.on('message', onMessage);
  if (!server.preparing) begin();
  return {
    expired,
    clear() {
      clearTimeout(timer);
      server.child.off('message', onMessage);
    },
  };
}

/** Wait for a server that was told to stop, and kill it at the limit; true when it ended by itself without an error. */
async function awaitEnd(server, stopTimeoutMs) {
  const limit = createTimeLimit(server, stopTimeoutMs);
  let killed = false;
  void limit.expired.then(() => {
    killed = true;
    killTree(server.child);
  });
  const { code } = await server.exited;
  limit.clear();
  return !killed && code === 0;
}

function stopServer(server, stopTimeoutMs) {
  if (server.child.connected) server.child.send({ type: 'shutdown' }, () => {});
  return awaitEnd(server, stopTimeoutMs);
}

/** Send a question to the server; null when it ends or does not answer in time. */
async function ask({ child, exited }, type, timeoutMs) {
  const id = randomUUID();
  let answer;
  const answered = new Promise((resolve) => {
    answer = (message) => { if (message?.type === type && message.id === id) resolve(message); };
    child.on('message', answer);
  });
  if (child.connected) child.send({ type, id, until: Date.now() + timeoutMs * ANSWER_SHARE }, () => {});
  try {
    return await Promise.race([answered, exited.then(() => null), delay(timeoutMs, null, { ref: false })]);
  } finally {
    child.off('message', answer);
  }
}

/** What the running server does now; without an answer it counts as working. */
async function readActivity(server, timeoutMs) {
  const answer = await ask(server, 'activity', timeoutMs);
  return answer ? { busy: answer.busy !== false, terminals: Number(answer.terminals) || 0 } : { busy: true, terminals: 0 };
}

/** End the server only when it says that nothing runs: 'busy', 'stopped', or 'forced' when it did not end cleanly. */
async function stopIfIdle(server, { answerTimeoutMs, stopTimeoutMs }) {
  const answer = await ask(server, 'stop-if-idle', answerTimeoutMs);
  if (answer?.result !== 'stopping') return 'busy';
  return await awaitEnd(server, stopTimeoutMs) ? 'stopped' : 'forced';
}

/** Resolves when the server returns this launch's value; rejects with the name of its refusal. */
function channelProof(child, nonce) {
  return new Promise((resolve, reject) => {
    child.on('message', (message) => {
      if (message?.type === 'refused') {
        reject(new Error(REFUSAL_CODE.test(message.code) ? message.code : 'desktop_start_failed'));
      } else if (message?.type === 'identity') {
        if (message.nonce === nonce) resolve();
        else reject(new Error('desktop_identity_unproven'));
      }
    });
    child.send({ type: 'identity', nonce }, () => {});
  });
}

/**
 * The digest on /health of `origin`, or null while nothing answers; the caller's deadline ends the wait.
 * An agent of its own reaches this computer directly, whatever proxy the user set: `fetch` would use it.
 */
function healthDigest(origin) {
  return new Promise((resolve) => {
    const request = http.get(`${origin}/health`, { agent: new http.Agent(), signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) }, (response) => {
      let body = '';
      response.setEncoding('utf8').on('data', (chunk) => { body += chunk; });
      response.once('error', () => resolve(null));
      response.once('end', () => {
        try { resolve(response.statusCode === 200 ? JSON.parse(body).desktopIdentitySha256 : null); } catch { resolve(null); }
      });
    });
    request.once('error', () => resolve(null));
  });
}

/** The process on the port must know the same value as the process this launcher started. */
async function proveIdentity(child, origin, signal) {
  const nonce = randomBytes(32).toString('base64url');
  const expected = createHash('sha256').update(nonce).digest();
  await channelProof(child, nonce);
  while (!signal.aborted) {
    const digest = await healthDigest(origin);
    if (/^[0-9a-f]{64}$/.test(digest) && timingSafeEqual(Buffer.from(digest, 'hex'), expected)) return;
    await delay(POLL_MS);
  }
}

function rejectWhenAborted(signal, code) {
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error(code)), { once: true });
    if (signal.aborted) reject(new Error(code));
  });
}

/** Wait until the server is proven; rejects when it refuses, dies, takes too long or is cancelled. */
async function awaitProof(server, origin, { signal, startTimeoutMs }) {
  const waiting = new AbortController();
  const limit = createTimeLimit(server, startTimeoutMs);
  try {
    await Promise.race([
      proveIdentity(server.child, origin, waiting.signal),
      // The refusal message and the exit arrive together; the name must win.
      server.exited.then(() => delay(POLL_MS)).then(() => { throw new Error('desktop_start_failed'); }),
      limit.expired.then(() => { throw new Error('desktop_identity_unproven'); }),
      rejectWhenAborted(signal, 'desktop_start_cancelled'),
    ]);
  } finally {
    waiting.abort();
    limit.clear();
  }
}

/**
 * Start the server and return it only after its identity is proven; `onPreparing` tells that it
 * first copies and migrates its database. Rejects with `desktop_*`: the server's own refusal, or
 * why the launcher gave up on it.
 */
async function startHost({ userData, runtime, owner, restore, signal = new AbortController().signal, source = process.env,
  startTimeoutMs = START_TIMEOUT_MS, stopTimeoutMs = STOP_TIMEOUT_MS, answerTimeoutMs = ANSWER_TIMEOUT_MS, onPreparing = () => {} }) {
  const port = await choosePort(userData);
  const origin = `http://${HOST}:${port}`;
  const server = spawnServer(runtime, buildEnvironment(userData, port, source, { owner, restore }), userData);
  server.child.on('message', (message) => { if (message?.type === 'preparing') onPreparing(); });
  const stop = () => stopServer(server, stopTimeoutMs);
  try {
    await awaitProof(server, origin, { signal, startTimeoutMs });
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    origin, exited: server.exited, stop,
    activity: () => readActivity(server, answerTimeoutMs),
    stopIfIdle: () => stopIfIdle(server, { answerTimeoutMs, stopTimeoutMs }),
  };
}

module.exports = { buildEnvironment, choosePort, logPath, packagedRuntime, startHost };
