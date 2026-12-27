/**
 * Claude's process on Windows (T-2255, ADR-276 D7). The callbacks that hide secrets from the model answer over
 * Claude's input. The Agent SDK ends a run by closing that input and kills Claude only seconds later; a tool
 * that finishes in between would reach the model unchecked. Every end the SDK knows goes through
 * `stdin.end()`: a stop, an error, a timeout, a closed query. So the server starts Claude itself, and there
 * the whole tree is ended while the input is still open. Only a run with nothing left closes the plain way.
 */
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { holdClaudeHome } from '../services/isolation/claude-homes-in-use.js';
import { redactForDisplay } from '../services/secret-patterns.js';

import { killWindowsChild } from './kill-tree.js';

const STDERR_TAIL = 2048;
/** Read before the cut to the tail, so that a secret at the cut is still whole when it is masked. */
const STDERR_KEPT = 64 * 1024;
/** A tool that outlives Claude may hold its stderr open. */
const STDERR_WAIT_MS = 200;
const HOLDS_A_SECRET = /key|token|secret|password|credential/i;

/**
 * Logs why Claude ended by itself: the last words of its stderr, masked like text for a viewer and without the
 * credentials of its own environment. The SDK cannot add them to its error, because it did not start Claude.
 * @param {import('node:child_process').ChildProcess} child
 * @param {NodeJS.ProcessEnv} env
 * @param {() => boolean} wasEnded
 */
function logFailure(child, env, wasEnded) {
    let kept = '';
    child.stderr.setEncoding('utf8').on('data', (text) => { kept = (kept + text).slice(-STDERR_KEPT); });
    child.stderr.on('error', () => {}); // Only the reason is lost then.
    child.once('exit', (code) => {
        if (!code || wasEnded()) return void child.stderr.destroy();
        const report = () => {
            clearTimeout(timer);
            const literals = Object.entries(env).filter(([name]) => HOLDS_A_SECRET.test(name)).map(([, value]) => value);
            const whole = kept.length < STDERR_KEPT ? kept : kept.replace(/^\S+/, '');
            console.warn('[claude] ended by itself', { code, stderr: redactForDisplay(whole, { literals }).trim().slice(-STDERR_TAIL) });
            child.stderr.destroy();
        };
        const timer = setTimeout(report, STDERR_WAIT_MS);
        child.stderr.once('end', report);
    });
}

/**
 * The SDK's view of `child`. When this server ended it, that is a normal exit and not a crash to report.
 * @param {import('node:child_process').ChildProcess} child
 * @param {() => boolean} wasEnded
 */
function sdkProcess(child, wasEnded) {
    const events = new EventEmitter();
    child.on('error', (error) => events.emit('error', error));
    child.once('exit', (code, signal) => events.emit('exit', ...(wasEnded() ? [0, null] : [code, signal])));
    const isOver = () => child.exitCode !== null || child.signalCode !== null;
    return {
        stdin: child.stdin,
        stdout: child.stdout,
        get killed() { return child.killed; },
        get exitCode() { return wasEnded() && isOver() ? 0 : child.exitCode; },
        get signalCode() { return wasEnded() ? null : child.signalCode; },
        kill: (signal) => child.kill(signal),
        on: events.on.bind(events),
        once: events.once.bind(events),
        off: events.off.bind(events),
    };
}

/**
 * One Claude run on Windows.
 * @returns {{spawn: Function, nothingLeft: () => void, prompt: (text: string) => AsyncIterable<object>}}
 *   `spawn` belongs in the run's `spawnClaudeCodeProcess`; call `nothingLeft` when the run answered and nothing
 *   of it still works, so that its input may close; `prompt` is one question whose input stays open until
 *   Claude is gone, because the SDK closes the input of a plain text after its first result
 */
export function windowsClaudeRun() {
    let mayClose = false;
    let ended = false;
    let reportExit;
    const exited = new Promise((resolve) => { reportExit = resolve; });

    function spawnClaude({ command, args, cwd, env, signal }) {
        const child = spawn(command, args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        child.once('exit', reportExit);
        child.once('error', reportExit);
        // A stop reports an error, too, while Claude still runs; only a Claude that never started has no process.
        const letGo = holdClaudeHome(env?.CLAUDE_CONFIG_DIR);
        if (child.pid === undefined) letGo();
        else child.once('exit', letGo);
        logFailure(child, env, () => ended);
        const closeInput = child.stdin.end.bind(child.stdin);
        child.stdin.end = () => {
            if (mayClose) return closeInput();
            ended = true;
            void killWindowsChild(child);
            return child.stdin;
        };
        return sdkProcess(child, () => ended);
    }

    async function* prompt(text) {
        yield { type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text }] } };
        await exited;
    }

    return { spawn: spawnClaude, nothingLeft: () => { mayClose = true; }, prompt };
}
