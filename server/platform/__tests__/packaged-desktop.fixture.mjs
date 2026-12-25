/**
 * T-2255 S0: build the packaged desktop layout outside git and run it sandboxed.
 *
 * SAFETY (ADR-276 I1): a full boot writes to HOME and to the Claude settings that govern every
 * session of this host. The server therefore runs in bubblewrap: the whole filesystem is
 * read-only, the real home is hidden, and only the disposable root is writable.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { installReleaseBootstrapEntry, installServerUpdateRuntime } from '../../../scripts/server-build-atomic.mjs';
import { resolveBwrapPath } from '../../services/isolation/provider-cage.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const SCRATCH_PARENT = '/var/tmp';
const BOOT_DEADLINE_MS = 60_000;
const MESSAGE_DEADLINE_MS = 30_000;
/** The installed packages; a worktree nested in the main checkout uses the parent copy. */
const NODE_MODULES = (() => {
    for (let directory = ROOT; ; directory = path.dirname(directory)) {
        const candidate = path.join(directory, 'node_modules');
        if (fs.existsSync(path.join(candidate, 'better-sqlite3'))) return fs.realpathSync(candidate);
        if (directory === path.dirname(directory)) throw new Error('node_modules_unavailable');
    }
})();

/** Why the sandboxed boot cannot run on this host, or null when it can. */
export function sandboxUnavailable() {
    const bwrap = resolveBwrapPath();
    if (!bwrap) return 'bubblewrap is not available';
    const probe = spawnSync(bwrap, ['--ro-bind', '/', '/', '--unshare-pid', '/bin/true']);
    return probe.status === 0 ? null : 'bubblewrap cannot create a namespace here';
}

function run(command, args, cwd) {
    const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`${path.basename(command)} failed:\n${result.stdout}${result.stderr}`);
}

/** Use this host's installed packages, native modules included, for a packaged application. */
function linkHostPackages(app) {
    fs.symlinkSync(NODE_MODULES, path.join(app, 'node_modules'));
}

/** The folders of the packages with programs of their own, which a staged Windows runtime has for Windows. */
const NATIVE_FOLDERS = ['better-sqlite3/build', 'node-pty/prebuilds', 'bcrypt/prebuilds', 'argon2/prebuilds'];
/** What the launcher downloads after the user agreed (EXTERNAL_PACKAGES.json). */
const CLAUDE_COMPONENT = '@anthropic-ai/claude-agent-sdk';

/** Copy a staged Windows runtime to `app` and let it run here: its own packages, this host's programs, the Claude component. */
export function copyStagedRuntime(runtime, app) {
    fs.cpSync(runtime, app, { recursive: true });
    for (const folder of [...NATIVE_FOLDERS, CLAUDE_COMPONENT]) {
        const target = path.join(app, 'node_modules', folder);
        fs.rmSync(target, { recursive: true, force: true });
        fs.cpSync(path.join(NODE_MODULES, folder), target, { recursive: true });
    }
}

/** Compile the server into `<scratch>/app` the way a release does, without git beside it. */
export function buildPackagedLayout({ profileId = 'desktop' } = {}) {
    const scratch = fs.mkdtempSync(path.join(SCRATCH_PARENT, 'nassaj-desktop-'));
    const app = path.join(scratch, 'app');
    const server = path.join(app, 'dist-server');
    fs.mkdirSync(path.join(app, 'dist'), { recursive: true });
    const config = path.join(ROOT, 'server', 'tsconfig.json');
    const bin = path.join(NODE_MODULES, '.bin');
    run(path.join(bin, 'tsc'), ['-p', config, '--outDir', server], ROOT);
    run(path.join(bin, 'tsc-alias'), ['-p', config, '--outDir', path.relative(path.dirname(config), server)],
        path.dirname(config));
    installReleaseBootstrapEntry(server);
    installServerUpdateRuntime(ROOT, server);
    // Stand in for the desktop stager (S4): emit the build-time profile constant.
    fs.writeFileSync(path.join(server, 'server/bootstrap-release-profile.js'),
        `export const ROOT_ADMISSION_REQUIRED = false;\nexport const PROFILE_ID = '${profileId}';\n`);
    // The npm package contents: the server still reads assets and helpers from the source folders.
    for (const entry of ['package.json', 'server', 'shared', 'scripts', 'public/api-docs.html', 'public/modelConstants.js']) {
        fs.cpSync(path.join(ROOT, entry), path.join(app, entry), { recursive: true });
    }
    fs.writeFileSync(path.join(app, 'dist', 'index.html'), '<!doctype html><title>Nassaj</title>');
    linkHostPackages(app);
    return { scratch, app, remove: () => fs.rmSync(scratch, { recursive: true, force: true }) };
}

export async function freePort() {
    const probe = net.createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address();
    probe.close();
    await once(probe, 'close');
    return port;
}

/** A disposable user profile: HOME, data directory and one project folder. */
export function createProfile(scratch, name = 'profile') {
    const home = path.join(scratch, name);
    const project = path.join(home, 'projects', 'demo');
    // As the launcher does: the database in a data folder of its own, apart from the projects.
    const database = path.join(home, 'app data', 'data', 'auth.db');
    fs.mkdirSync(path.dirname(database), { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    // The managed terminal refuses to open without an installed Claude CLI; no test runs it.
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(home, '.local', 'bin', 'claude'), '#!/bin/sh\necho stub\n', { mode: 0o755 });
    return { home, project, database, username: 'localtest', password: 'example-password-1' };
}

/** The environment the launcher passes (ADR-276 D1): an allowlist, nothing inherited. */
export function launcherEnvironment(profile, port, overrides = {}) {
    const env = {
        PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', HOME: profile.home, USERPROFILE: profile.home,
        TMPDIR: profile.home, NODE_ENV: 'production', HOST: '127.0.0.1', SERVER_PORT: String(port),
        ALLOWED_ORIGINS: `http://127.0.0.1:${port}`, DATABASE_PATH: profile.database,
        WORKSPACES_ROOT: path.dirname(profile.project), BOOTSTRAP_OWNER_USERNAME: profile.username,
        BOOTSTRAP_OWNER_PASSWORD: profile.password, NASSAJ_DESKTOP: '1', ...overrides,
    };
    return Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined));
}

/** Node in the sandbox with `script` as its arguments; `readable` folders of the checkout stay visible. */
export function sandboxedCommand({ scratch, app }, script, readable = [], { writableApp = false } = {}) {
    // An empty folder of the disk hides the others, because Claude's hooks refuse a project below a tmpfs.
    const empty = path.join(scratch, '.empty');
    fs.mkdirSync(empty, { recursive: true });
    const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run',
        // The packages last: a worktree below a hidden folder keeps its copy there.
        '--tmpfs', os.userInfo().homedir, '--bind', empty, SCRATCH_PARENT,
        ...[NODE_MODULES, ...readable].flatMap((folder) => ['--ro-bind', folder, folder]),
        '--bind', scratch, scratch,
        // The install directory is never a data directory (ADR-276 D1).
        ...(writableApp ? [] : ['--ro-bind', app, app]), '--unshare-pid', '--die-with-parent',
        '--chdir', app, process.execPath, ...script];
    return { command: resolveBwrapPath(), args, cwd: app };
}

/** The packaged server in the sandbox, as a command that a launcher may start; `nodeOptions` go before the script. */
export function sandboxedServer(layout, { writableApp = false, nodeOptions = [] } = {}) {
    return sandboxedCommand(layout, [...nodeOptions, path.join(layout.app, 'dist-server/server/bootstrap.js')], [], { writableApp });
}

/** Start the packaged server in the sandbox with an IPC channel, like the launcher does. */
export function startPackagedServer(layout, env, options) {
    const { command, args } = sandboxedServer(layout, options);
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    // `exit`, not `close`: a closed IPC channel can hold `close` back. The pause drains the last output.
    const exited = new Promise((resolve) => {
        child.once('exit', (code, signal) => setTimeout(resolve, 200, { code, signal }));
    });
    return {
        child, exited, output: () => output, port: Number(env.SERVER_PORT),
        /** The next IPC message of the server; one that ends without a message fails. */
        message: () => Promise.race([
            once(child, 'message', { signal: AbortSignal.timeout(MESSAGE_DEADLINE_MS) }).then(([value]) => value),
            exited.then(({ code }) => { throw new Error(`server ended (${code}) without a message:\n${output.slice(-1500)}`); }),
        ]),
        /** End only this process, by its own handle; the sandbox dies with it. */
        async kill() { child.kill('SIGKILL'); await exited; },
    };
}

/** Poll /health until it answers 200; a server that exits first fails with its own output. */
export async function waitForHealth(server) {
    let ended = null;
    void server.exited.then((result) => { ended = result; });
    for (const deadline = Date.now() + BOOT_DEADLINE_MS; Date.now() < deadline;) {
        if (ended) throw new Error(`server exited before /health (${ended.code}):\n${server.output().slice(-3000)}`);
        try {
            const response = await fetch(`http://127.0.0.1:${server.port}/health`);
            if (response.status === 200) return await response.json();
        } catch { /* not listening yet */ }
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`server did not reach /health:\n${server.output().slice(-3000)}`);
}

/** One request with an exact Host header, which `fetch` does not allow. */
export function requestWithHost(port, host, pathname = '/health') {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: pathname, headers: { Host: host } }, (response) => {
            let body = '';
            response.on('data', (chunk) => { body += chunk; });
            response.on('end', () => resolve({ status: response.statusCode, body }));
        }).on('error', reject);
    });
}

/** Sign in as the bootstrapped owner; returns `call(path, init)` for authenticated requests. */
export async function signIn(server, profile) {
    const origin = `http://127.0.0.1:${server.port}`;
    const json = { 'Content-Type': 'application/json' };
    const login = await fetch(`${origin}/api/auth/login`, {
        method: 'POST', headers: json, body: JSON.stringify({ username: profile.username, password: profile.password }),
    });
    if (login.status !== 200) throw new Error(`sign-in failed: ${login.status} ${await login.text()}`);
    const { token } = await login.json();
    const call = (pathname, { method = 'GET', body } = {}) => fetch(origin + pathname, {
        method, headers: { Authorization: `Bearer ${token}`, ...(body instanceof FormData ? {} : json) },
        body: body instanceof FormData || body === undefined ? body : JSON.stringify(body),
    });
    return { call, token };
}

/** Runs before the server: a message makes the running process answer as Windows does, without POSIX ids. */
const BECOME_WINDOWS = `process.on('message', (message) => {
    if (message?.type !== 'become-windows') return;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    for (const name of ['getuid', 'geteuid', 'getgid', 'getegid', 'getgroups']) delete process[name];
    process.send({ type: 'became-windows' });
});
process.channel?.unref();`;

/** The environment addition that lets `becomeWindows` reach the server later. */
export function windowsSwitch({ scratch }) {
    const preload = path.join(scratch, 'become-windows.mjs');
    fs.writeFileSync(preload, BECOME_WINDOWS);
    return { NODE_OPTIONS: `--import=${preload}` };
}

/** Switch a listening server, started with `windowsSwitch`, to the simulated platform. */
export async function becomeWindows(server) {
    const answer = server.message();
    server.child.send({ type: 'become-windows' });
    if ((await answer)?.type !== 'became-windows') throw new Error('the server did not switch platform');
}
