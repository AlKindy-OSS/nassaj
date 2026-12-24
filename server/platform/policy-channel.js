/**
 * How a harness asks this server on Windows (T-2255, ADR-276 D7): a named pipe. Linux does not use this file;
 * there a plugin has fd 3 and a hook client has a socket file.
 *
 * The name and a nonce that is new for each run go to the harness in its environment. A client first sends
 * `{"type":"hello","nonce":…}` on one line. The server never sends the nonce, and it closes a wrong, long or late
 * hello without a byte, so a stranger who connects learns nothing. After the hello the connection carries what
 * fd 3 or the socket file carries on Linux.
 *
 * This is transport only: it neither decides about a call nor hides secrets.
 * Accepted limit: a process of the same Windows user can read the environment of the harness.
 */
import crypto from 'node:crypto';
import net from 'node:net';

export const POLICY_PIPE_ENV = 'NASSAJ_POLICY_PIPE';
export const POLICY_NONCE_ENV = 'NASSAJ_POLICY_NONCE';

const HELLO_LIMITS = { bytes: 1024, ms: 10_000 };
/** A plugin that never connects: longer than any handshake, whose own time limit ends the harness. */
const LISTEN_MS = 10 * 60_000;

/** Tests replace the name, because only Windows has named pipes. */
export const policyPipeRuntime = {
    newName: () => `\\\\.\\pipe\\nassaj-policy-${crypto.randomBytes(24).toString('hex')}`,
};

function isRightHello(line, nonce) {
    let frame = null;
    try { frame = JSON.parse(line.toString('utf8')); } catch { return false; }
    if (frame?.type !== 'hello' || typeof frame.nonce !== 'string') return false;
    const [given, expected] = [Buffer.from(frame.nonce), Buffer.from(nonce)];
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/** Reads the first line. A right hello leaves the socket paused, holding what came after that line. */
function readHello(socket, nonce, limits, onRight) {
    const timer = setTimeout(() => socket.destroy(), limits.ms);
    let received = Buffer.alloc(0);
    const onData = (chunk) => {
        received = Buffer.concat([received, chunk]);
        const end = received.indexOf('\n');
        if ((end < 0 ? received.length : end) > limits.bytes) return void socket.destroy();
        if (end < 0) return;
        if (!isRightHello(received.subarray(0, end), nonce)) return void socket.destroy();
        clearTimeout(timer);
        socket.off('data', onData);
        socket.pause();
        if (received.length > end + 1) socket.unshift(received.subarray(end + 1));
        onRight();
    };
    socket.on('data', onData);
    socket.once('close', () => clearTimeout(timer));
}

/** Listens until `close`; `onAccepted` gets each connection after its hello. */
function listen(onAccepted, limits) {
    const name = policyPipeRuntime.newName();
    const nonce = crypto.randomBytes(32).toString('hex');
    const waiting = new Set();
    let isOpen = true;
    const server = net.createServer((socket) => {
        socket.on('error', () => {});
        if (!isOpen) return void socket.destroy();
        waiting.add(socket);
        socket.once('close', () => waiting.delete(socket));
        readHello(socket, nonce, limits, () => {
            waiting.delete(socket);
            onAccepted(socket);
        });
    });
    const close = () => {
        if (!isOpen) return;
        isOpen = false;
        server.close();
        for (const socket of waiting) socket.destroy();
    };
    // Nobody can connect then, so the harness gets no answer and its run is refused.
    server.on('error', (error) => console.error('[policy] the pipe is not open', { code: error.code }));
    server.listen(name);
    server.unref();
    return { env: { [POLICY_PIPE_ENV]: name, [POLICY_NONCE_ENV]: nonce }, close };
}

/**
 * For a plugin inside the harness (OpenCode, dsh): one connection. The server stops listening at the first
 * accepted hello. `connected` settles with that socket, paused; it stays pending when nobody is accepted.
 */
export function openPluginPipe(limits = HELLO_LIMITS) {
    let accept;
    const connected = new Promise((resolve) => { accept = resolve; });
    const channel = listen((socket) => {
        channel.close();
        clearTimeout(timer);
        socket.setEncoding('utf8');
        accept(socket);
    }, limits);
    const timer = setTimeout(channel.close, LISTEN_MS);
    timer.unref();
    return { ...channel, connected };
}

/** The pipe of a harness that is about to start on Windows; null elsewhere, where fd 3 is the channel. */
export const openPluginPipeOnWindows = () => (process.platform === 'win32' ? openPluginPipe() : null);

/** No caller yet, W5 (Codex) is the first. For a program the harness starts for each call: `onCall` gets every accepted connection, paused. */
export function openHookPipe(onCall, limits = HELLO_LIMITS) {
    return listen(onCall, limits);
}

/** The spawn options with the pipe in place of fd 3; without a pipe, the same object. */
export function pipeSpawnOptions(options, channel) {
    if (!channel) return options;
    // Detached would open a console window on Windows, and there is no process group to lead.
    return { ...options, env: { ...options.env, ...channel.env }, stdio: options.stdio.slice(0, 3), detached: false, windowsHide: true };
}
