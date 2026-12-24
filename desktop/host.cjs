'use strict';

/**
 * The local server process (ADR-276 D1): its environment, port, identity proof and stop.
 * Nothing here needs Electron, so all of it runs under plain Node in tests.
 */
const { execFile, spawn } = require('node:child_process');
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const HOST = '127.0.0.1';
const MIN_NAME_LENGTH = 3;
const MIN_PASSWORD_LENGTH = 12;
const START_TIMEOUT_MS = 120_000;
const DRAIN_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 20_000;
const POLL_MS = 200;
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const REFUSAL_CODE = /^desktop_[a-z_]+$/;

/** What the server and the tools it starts need from Windows; everything else is dropped. */
const INHERITED = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'HOMEDRIVE', 'HOMEPATH', 'USERPROFILE', 'USERNAME', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PSMODULEPATH', 'LANG', 'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'NODE_EXTRA_CA_CERTS', 'CLAUDE_CODE_GIT_BASH_PATH', 'WORKSPACES_ROOT']);

function ownerEnvironment({ username, password }) {
  const name = typeof username === 'string' ? username.trim() : '';
  if (name.length < MIN_NAME_LENGTH) throw new Error('desktop_owner_name_short');
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) throw new Error('desktop_owner_password_short');
  return { BOOTSTRAP_OWNER_USERNAME: name, BOOTSTRAP_OWNER_PASSWORD: password };
}

/** The server environment: an allowlist of `source` plus the fixed local settings. */
function buildEnvironment(userData, port, source, { owner, restore } = {}) {
  const inherited = Object.entries(source).filter(([name]) => INHERITED.has(name.toUpperCase()));
  return {
    ...Object.fromEntries(inherited),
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

/** True only for a page or socket of exactly this local origin. */
function isLocalTarget(origin, value) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return ['http:', 'ws:'].includes(url.protocol) && !url.username && !url.password && url.host === new URL(origin).host;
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
    return { child, exited };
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

async function stopServer({ child, exited }, stopTimeoutMs) {
  if (child.connected) child.send({ type: 'shutdown' }, () => {});
  const ended = await Promise.race([exited, delay(stopTimeoutMs, null, { ref: false })]);
  if (!ended) killTree(child);
  await exited;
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

async function healthDigest(origin) {
  try {
    const response = await fetch(`${origin}/health`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    return response.ok ? (await response.json()).desktopIdentitySha256 : null;
  } catch {
    return null; // Not listening yet; the caller's deadline ends the wait.
  }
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

/**
 * Start the server and return it only after its identity is proven.
 * Rejects with `desktop_*`: the server's own refusal, or why the launcher gave up on it.
 */
async function startHost({ userData, runtime, owner, restore, signal = new AbortController().signal, source = process.env,
  startTimeoutMs = START_TIMEOUT_MS, stopTimeoutMs = STOP_TIMEOUT_MS }) {
  const port = await choosePort(userData);
  const origin = `http://${HOST}:${port}`;
  const server = spawnServer(runtime, buildEnvironment(userData, port, source, { owner, restore }), userData);
  const stop = () => stopServer(server, stopTimeoutMs);
  const waiting = new AbortController();
  const deadline = AbortSignal.timeout(startTimeoutMs);
  try {
    await Promise.race([
      proveIdentity(server.child, origin, waiting.signal),
      // The refusal message and the exit arrive together; the name must win.
      server.exited.then(() => delay(POLL_MS)).then(() => { throw new Error('desktop_start_failed'); }),
      rejectWhenAborted(deadline, 'desktop_identity_unproven'),
      rejectWhenAborted(signal, 'desktop_start_cancelled'),
    ]);
    return { origin, exited: server.exited, stop };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    waiting.abort();
  }
}

module.exports = { buildEnvironment, choosePort, isLocalTarget, logPath, packagedRuntime, startHost };
