/**
 * The launcher's IPC channel (ADR-276 D1, D8): identity proof, stop and running work. Only the
 * parent process holds the other end, so no HTTP endpoint exists for any of them.
 *
 * Launcher to server: `{type:'identity', nonce}`, `{type:'shutdown'}`, `{type:'activity', id}`,
 * `{type:'stop-if-idle', id, until}` where `until` is the time after which the launcher gave up.
 * Server to launcher: `{type:'identity', nonce}`; /health carries the SHA-256 of the same value.
 * `{type:'preparing'}` before a slow first start, whose end the identity answer marks.
 * `{type:'activity', id, busy, terminals}`, `{type:'stop-if-idle', id, result: 'busy' | 'stopping'}`.
 * `{type:'refused', code}` before a boot that cannot continue exits.
 */
import { createHash } from 'node:crypto';

import { isDesktopBuild, setDesktopIdentity } from './desktop-profile.js';
import { closeDesktopGateIfIdle, readDesktopActivity } from './desktop-update-gate.js';

const REFUSAL_CODE = /^desktop_[a-z_]+$/;
const NONCE = /^[A-Za-z0-9_-]{32,128}$/;

let stopRequested = false;
/** Before the application can drain nothing is running yet, so a stop just ends the process. */
let stopServer = () => process.exit(0);
/** How the application counts its work; until it can, nobody may assume that nothing runs. */
let workSources = null;
/** Identity answers and stops that wait for a database in preparation; null when none is. */
let waiting = null;
let onPrepared = null;

/** Hand the stop over to the application's drain once it exists. */
export function onDesktopStop(handler) {
    stopServer = handler;
}

/** Let the launcher ask for the running work; `sources` as in readDesktopActivity. */
export function serveDesktopActivity(sources) {
    workSources = sources;
}

/**
 * Tell the launcher that this start copies and migrates the database, which blocks the process and
 * may take long. Resolves once the message is out. Until `finishDesktopPreparation` no stop is
 * obeyed and no identity answered, so the work is done once, whatever the user closes meanwhile.
 */
export function announceDesktopPreparation({ finished }) {
    waiting = [];
    onPrepared = finished;
    if (!process.connected) return Promise.resolve();
    return new Promise((resolve) => { process.send({ type: 'preparing' }, () => resolve()); });
}

/** The database is ready: answer what waited for it. Does nothing in a start that prepared nothing. */
export function finishDesktopPreparation() {
    if (!waiting) return;
    const actions = waiting;
    waiting = null;
    onPrepared();
    for (const action of actions) action();
}

function whenPrepared(action) {
    if (waiting) waiting.push(action);
    else action();
}

/** One stop only: a lost channel after a shutdown message must not count as a second, forcing signal. */
function requestStop(reason) {
    if (stopRequested) return;
    stopRequested = true;
    whenPrepared(() => stopServer(reason));
}

/** A count that is not possible yet, or that fails, is running work. */
function readActivity() {
    try {
        if (workSources) return readDesktopActivity(workSources);
    } catch (error) {
        console.error('[DESKTOP] the running work could not be counted:', error?.message ?? error);
    }
    return { busy: true, terminals: 0 };
}

/** Count, close the gate and begin the drain, or answer busy and change nothing. */
function stopIfIdle({ id, until }) {
    const expired = !(Date.now() <= until);
    const stopping = !expired && !readActivity().busy && closeDesktopGateIfIdle(workSources);
    process.send({ type: 'stop-if-idle', id, result: stopping ? 'stopping' : 'busy' },
        () => { if (stopping) requestStop('launcher update'); });
}

/** Answer the first valid identity value of this launch; later ones cannot replace it. */
function createIdentityResponder() {
    let answered = false;
    return (nonce) => {
        if (answered || typeof nonce !== 'string' || !NONCE.test(nonce)) return;
        answered = true;
        setDesktopIdentity(createHash('sha256').update(nonce).digest('hex'));
        process.send({ type: 'identity', nonce });
    };
}

/** Name a failed boot to the launcher, which decides what the user sees; resolves once it is sent. */
export function reportDesktopRefusal(error) {
    if (!isDesktopBuild() || !process.connected) return Promise.resolve();
    const code = REFUSAL_CODE.test(error?.message) ? error.message : 'desktop_start_failed';
    return new Promise((resolve) => { process.send({ type: 'refused', code }, () => resolve()); });
}

/** Listen to the launcher; a server started by hand has no channel and keeps running without it. */
export function connectLauncherChannel() {
    if (typeof process.send !== 'function') return;
    const answerIdentity = createIdentityResponder();
    process.on('message', (message) => {
        if (message?.type === 'identity') whenPrepared(() => answerIdentity(message.nonce));
        else if (message?.type === 'shutdown') requestStop('launcher shutdown');
        else if (message?.type === 'activity') process.send({ type: 'activity', id: message.id, ...readActivity() }, () => {});
        else if (message?.type === 'stop-if-idle') stopIfIdle(message);
    });
    // A boot that fails must end by itself, not wait for its launcher.
    process.channel?.unref();
    process.once('disconnect', () => requestStop('launcher disconnected'));
    if (!process.connected) requestStop('launcher disconnected');
}
