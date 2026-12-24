/**
 * The launcher's IPC channel (ADR-276 D1): identity proof and stop. Only the parent process holds
 * the other end, so no HTTP endpoint exists for either.
 *
 * Launcher to server: `{type:'identity', nonce}`, `{type:'shutdown'}`.
 * Server to launcher: `{type:'identity', nonce}`; /health carries the SHA-256 of the same value.
 * `{type:'refused', code}` before a boot that cannot continue exits.
 */
import { createHash } from 'node:crypto';

import { isDesktopBuild, setDesktopIdentity } from './desktop-profile.js';

const REFUSAL_CODE = /^desktop_[a-z_]+$/;
const NONCE = /^[A-Za-z0-9_-]{32,128}$/;

let stopRequested = false;
/** Before the application can drain nothing is running yet, so a stop just ends the process. */
let stopServer = () => process.exit(0);

/** Hand the stop over to the application's drain once it exists. */
export function onDesktopStop(handler) {
    stopServer = handler;
}

/** One stop only: a lost channel after a shutdown message must not count as a second, forcing signal. */
function requestStop(reason) {
    if (stopRequested) return;
    stopRequested = true;
    stopServer(reason);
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
        if (message?.type === 'identity') answerIdentity(message.nonce);
        else if (message?.type === 'shutdown') requestStop('launcher shutdown');
    });
    // A boot that fails must end by itself, not wait for its launcher.
    process.channel?.unref();
    process.once('disconnect', () => requestStop('launcher disconnected'));
    if (!process.connected) requestStop('launcher disconnected');
}
