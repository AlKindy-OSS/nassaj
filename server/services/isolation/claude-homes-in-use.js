/**
 * Which Claude config dirs the running server uses on Windows (B-2243). There the environment of another process
 * cannot be read as in /proc, but the desktop edition has exactly one server for its data, and only that server
 * starts something with a member's `CLAUDE_CONFIG_DIR`: a Claude run, or a terminal in which Claude can be typed.
 * So both are noted here for as long as they run. An open terminal counts even when no Claude runs in it.
 *
 * Not noted: probes that only list models or commands, a program that someone detached from its terminal, and the
 * turn supervisor's Claude adapter (server/modules/turn-supervisor/adapters/claude-sdk-adapter.ts), which is off by
 * default and loads no skills.
 * Other platforms ask the process table (live-claude-sessions.ts), and nothing is noted there.
 */
import path from 'node:path';

/** Holders by the folder that contains the config dir. */
const inUse = new Map();

/**
 * A run may use a folder derived from the member's one (engine pin, local server, extra key). All of them are its
 * siblings (engine-pin-config-dir.js) and see the same skills, so the folder around them is what counts. Each member
 * has its own; were one ever shared, a switch would only wait longer. Windows ignores letter case.
 */
const keyOf = (configDir) => path.dirname(path.resolve(configDir)).toLowerCase();

/**
 * Notes that something with this config dir runs now.
 * @param {string | null | undefined} configDir
 * @returns {() => void} call it when that ended; a second call does nothing
 */
export function holdClaudeHome(configDir) {
    if (process.platform !== 'win32' || !configDir) return () => {};
    const key = keyOf(configDir);
    inUse.set(key, (inUse.get(key) ?? 0) + 1);
    let isHeld = true;
    return () => {
        if (!isHeld) return;
        isHeld = false;
        const left = inUse.get(key) - 1;
        if (left > 0) inUse.set(key, left);
        else inUse.delete(key);
    };
}

/** @param {string} configDir */
export const isClaudeHomeInUse = (configDir) => inUse.has(keyOf(configDir));
