/**
 * ADR-283 (B-2134): two startable releases on the real activation fixture.
 *
 * Each server generation holds a byte copy of `server/bootstrap.js` as its entry
 * (as the release build does) beside a small application. Everything bootstrap
 * imports is this checkout's production code, re-exported. `supervise` restarts
 * the entry that is on disk whenever its process ends, which is all PM2 does.
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createActivationFixture, readJournal } from './source-activation-fixture.js';

const SERVER_URL = new URL('../../', import.meta.url);
const BOOTSTRAP_SOURCE = fs.readFileSync(new URL('bootstrap.js', SERVER_URL), 'utf8');
const KILL_SWITCH = fileURLToPath(new URL('./kill-at-durable-step.fixture.mjs', import.meta.url));
const REEXPORTED = ['bootstrap-startup-context.js', 'utils/env-file.js', 'services/update-maintenance-gate.js',
    'services/health-degraded.js', 'services/failed-update-page.js', 'services/activation-progress.js'];
const HANG_LIMIT = /const START_HANG_MS = [\d_]+;/;

/** Append one record naming which bootstrap generation is running which application. */
const RECORD = `import fs from 'node:fs';
const record = (event) => fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ event,
    application: APPLICATION, bootstrap: globalThis.fixtureBootstrap }) + '\\n');
const ownership = globalThis[Symbol.for('nassaj.sourceUpdate.bootstrapOwnership.v1')];
const keepAlive = () => setInterval(() => {}, 1_000);
record('loaded');
`;

/** What the target application does after it loads. The mark is what startServer writes before migrating. */
export const TARGET_BEHAVIOUR = Object.freeze({
    healthy: `ownership.markMigrationsStarted(); ownership.complete({}); keepAlive(); record('serving');`,
    // An open handle is what kept the real failed process alive with no port bound.
    throwsAtLoad: `keepAlive(); throw new Error('Cannot find module dependency-of-the-target');`,
    killedAtLoad: `process.kill(process.pid, 'SIGKILL');`,
    diesAfterMark: `ownership.markMigrationsStarted(); process.exit(1);`,
    hangsAtLoad: `keepAlive(); await new Promise(() => {});`,
    slowAfterMark: `ownership.markMigrationsStarted();
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        ownership.complete({}); keepAlive(); record('serving');`,
});

function serverGeneration(name, behaviour, startHangMs) {
    if (!HANG_LIMIT.test(BOOTSTRAP_SOURCE)) throw new Error('the bootstrap start limit is no longer a literal');
    const entry = BOOTSTRAP_SOURCE.replace('#!/usr/bin/env node\n', `globalThis.fixtureBootstrap = '${name}';\n`)
        .replace(HANG_LIMIT, `const START_HANG_MS = ${startHangMs};`);
    return {
        'package.json': '{"type":"module"}',
        'server/index.js': entry,
        'server/application.js': `const APPLICATION = '${name}';\n${RECORD}${behaviour}\n`,
        ...Object.fromEntries(REEXPORTED.map((file) => [`server/${file}`,
            `export * from ${JSON.stringify(new URL(file, SERVER_URL).href)};\n`])),
    };
}

/** An activation fixture whose previous release serves and whose target behaves as `target` says. */
export function createStartableReleases({ target = TARGET_BEHAVIOUR.healthy, startHangMs = 60_000 } = {}) {
    const fixture = createActivationFixture({ serverFiles: {
        previous: serverGeneration('previous', "keepAlive(); record('serving');", startHangMs),
        target: serverGeneration('target', target, startHangMs),
    } });
    return Object.assign(fixture, { log: path.join(fixture.base, 'application.log') });
}

export function applicationLog(fixture) {
    try {
        return fs.readFileSync(fixture.log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
}

/** A loopback port that was free a moment ago. */
export async function freePort() {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
}

/** Start the entry that is on disk now. `killAt` ends it by SIGKILL after that many durable steps. */
export function startRelease(fixture, { port, killAt = null } = {}) {
    const entry = path.join(fixture.root, 'dist-server', 'server', 'index.js');
    const env = { ...process.env, FIXTURE_LOG: fixture.log, DATABASE_PATH: fixture.databasePath, HOST: '127.0.0.1',
        SERVER_PORT: String(port), NASSAJ_ACTIVATION_PROGRESS_DIR: path.join(fixture.base, 'progress') };
    delete env.NODE_OPTIONS;
    if (killAt !== null) env.FIXTURE_KILL_AT = String(killAt);
    const child = spawn(process.execPath, [...(killAt === null ? [] : ['--import', KILL_SWITCH]), entry], {
        cwd: fixture.root, env, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    const running = () => child.exitCode === null && child.signalCode === null;
    return {
        exited, running, stderr: () => stderr,
        async kill() { if (running()) { child.kill('SIGKILL'); await exited; } },
    };
}

function healthStatus(port) {
    return new Promise((resolve) => {
        const request = http.get({ host: '127.0.0.1', port, path: '/health', agent: false }, (response) => {
            response.resume();
            resolve(response.statusCode);
        });
        request.on('error', () => resolve(null));
    });
}

/**
 * Restart the installed entry until one process stays up, as PM2 does.
 * @returns {Promise<{outcome: 'serving'|'maintenance', exits: object[], stderr: string[]}>}
 */
export async function supervise(fixture, { maxStarts = 6, timeoutMs = 60_000 } = {}) {
    const port = await freePort();
    const exits = [];
    const stderr = [];
    for (let start = 0; start < maxStarts; start += 1) {
        const seen = applicationLog(fixture).length;
        const release = startRelease(fixture, { port });
        const deadline = Date.now() + timeoutMs;
        try {
            while (release.running()) {
                if (Date.now() > deadline) throw new Error(`start ${start + 1} neither ended nor served: ${release.stderr()}`);
                if (applicationLog(fixture).slice(seen).some((entry) => entry.event === 'serving')) {
                    return { outcome: 'serving', exits, stderr: [...stderr, release.stderr()] };
                }
                if (await healthStatus(port) === 503) return { outcome: 'maintenance', exits, stderr: [...stderr, release.stderr()] };
                await new Promise((resolve) => setTimeout(resolve, 25));
            }
            exits.push(await release.exited);
            stderr.push(release.stderr());
        } finally { await release.kill(); }
    }
    throw new Error(`restart loop: ${maxStarts} starts, journal ${JSON.stringify(readJournal(fixture))}\n${stderr.join('\n')}`);
}

/** Every file of the database directory except the updater's own snapshots, byte for byte. */
export function databaseBytes(fixture) {
    const directory = path.dirname(fixture.databasePath);
    return Object.fromEntries(fs.readdirSync(directory).filter((name) => name !== 'nassaj-update-db-snapshots').sort()
        .map((name) => [name, fs.readFileSync(path.join(directory, name)).toString('base64')]));
}
