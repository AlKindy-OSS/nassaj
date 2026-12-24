#!/usr/bin/env node
/**
 * The Node half of the public one-line installer (T-2267). It ships inside the payload, outside
 * the application, and `install.sh` runs it with the pinned Node:
 *
 *   finish-install.mjs configure <app root> <port> <database file>
 *   finish-install.mjs owner <app root> <database file> <username>
 *   finish-install.mjs remember <home> <snapshot file>
 *   finish-install.mjs restore <home> <snapshot file>
 *
 * `owner` prints the generated password on stdout and nothing else; install.sh reads it into an
 * unexported shell variable, so the password never reaches a file, an argument list or an
 * environment. Every other message of the application goes to stderr.
 *
 * The first boot sets cleanupPeriodDays in ~/.claude/settings.json (ADR-259 D1). `remember` keeps the
 * state before it and prints the earlier value; `restore` puts that state back after a failed install.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

/** The PM2 process name and the node name of `config/ecosystem.<node>.config.cjs`. */
export const PROCESS_NAME = 'nassaj';

const importFrom = (appRoot, file) => import(pathToFileURL(path.join(appRoot, file)).href);

/**
 * install-node ends with the doctor's update pre-flight, which only prints a report and cannot see a
 * service that has not started yet. install.sh proves the result on the running service instead.
 */
function spawnWithoutPreflightReport(command, args, options) {
    if (args.includes('--update-preflight')) return { status: 0, stdout: '', stderr: '' };
    return spawnSync(command, args, options);
}

/** Write the network defaults and run the reviewed node installer (remote, branch proof, ecosystem, archive). */
export async function configure(appRoot, port, databasePath) {
    if (!/^\d{2,5}$/.test(port)) throw new Error(`invalid port: ${port}`);
    // Local-only from the first start; the README documents HOST in this file.
    fs.writeFileSync(path.join(appRoot, '.env'), `HOST=127.0.0.1\nSERVER_PORT=${port}\n`, { flag: 'wx', mode: 0o600 });
    const { installNode } = await importFrom(appRoot, 'scripts/install-node.mjs');
    await installNode({
        appRoot, node: PROCESS_NAME, processName: PROCESS_NAME, port, databasePath, assumeYes: true,
        spawn: spawnWithoutPreflightReport,
    });
}

/** Create the database and its first owner; returns the password, which exists nowhere else. */
export async function createOwner(appRoot, databasePath, username) {
    process.chdir(appRoot);
    process.env.DATABASE_PATH = databasePath;
    process.env.NODE_ENV = 'production';
    console.log = console.info = console.warn = console.error;
    const { initializeDatabase, closeConnection } = await importFrom(appRoot, 'dist-server/server/modules/database/index.js');
    const { ensureOwnerBootstrapped } = await importFrom(appRoot, 'dist-server/server/services/bootstrap-owner.service.js');
    await initializeDatabase();
    const password = randomBytes(15).toString('base64url');
    // Set inside this process only: /proc/<pid>/environ keeps the environment the process started with.
    process.env.BOOTSTRAP_OWNER_USERNAME = username;
    process.env.BOOTSTRAP_OWNER_PASSWORD = password;
    try {
        if (!(await ensureOwnerBootstrapped()).created) throw new Error('an owner already exists in the new database');
    } finally {
        delete process.env.BOOTSTRAP_OWNER_PASSWORD;
        closeConnection();
    }
    return password;
}

const RETENTION_KEY = 'cleanupPeriodDays';
/** What the first boot writes; the same number as ENGINE_RETENTION_PIN_DAYS in the server. */
const RETENTION_PIN = 3650;
/** Folders the first boot makes for the agents; a failed install removes them again when they are empty. */
const AGENT_FOLDERS = ['.claude/projects', '.claude', '.codex/sessions', '.codex', '.gemini/sessions', '.gemini',
    '.local/share/opencode'];
const claudeFile = (home, name) => path.join(home, '.claude', name);

/** A file as it is now: its link target, content and mode; null for whatever does not exist. */
function readState(file) {
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    const target = fs.statSync(file, { throwIfNoEntry: false });
    return { link: entry?.isSymbolicLink() ? fs.readlinkSync(file) : null,
        text: target ? fs.readFileSync(file, 'utf8') : null, mode: target ? target.mode & 0o777 : null };
}

function parseSettings(text) {
    try {
        const value = JSON.parse(text);
        return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
        return null;
    }
}

/** Replace a file in one step, so that a program reading it never sees half of it. */
function replaceFile(file, create) {
    const temporary = `${file}.nassaj-${process.pid}`;
    try {
        create(temporary);
        fs.renameSync(temporary, file);
    } finally {
        fs.rmSync(temporary, { force: true });
    }
}

function writeState(file, state) {
    if (state.link !== null) replaceFile(file, name => fs.symlinkSync(state.link, name));
    else if (state.text === null) fs.rmSync(file, { force: true });
    else replaceFile(file, name => { fs.writeFileSync(name, state.text, { flag: 'wx', mode: 0o600 }); fs.chmodSync(name, state.mode); });
}

/** Keep the state before the first boot in `snapshot`; returns the earlier retention value for the user. */
export function rememberClaudeSettings(home, snapshot) {
    const before = { settings: readState(claudeFile(home, 'settings.json')), managed: readState(claudeFile(home, 'managed-settings.json')),
        folders: AGENT_FOLDERS.filter(name => !fs.existsSync(path.join(home, name))) };
    fs.writeFileSync(snapshot, JSON.stringify(before), { flag: 'wx', mode: 0o600 });
    return JSON.stringify(parseSettings(before.settings.text)?.[RETENTION_KEY]) ?? 'not set';
}

/** Undo the retention value of the first boot, and nothing that anyone else changed since. */
function restoreSettings(file, before) {
    const now = readState(file);
    const settings = parseSettings(now.text);
    const earlier = parseSettings(before.text) ?? {};
    if (settings?.[RETENTION_KEY] !== RETENTION_PIN || earlier[RETENTION_KEY] === RETENTION_PIN) return;
    const { [RETENTION_KEY]: _, ...rest } = settings;
    if (Object.hasOwn(earlier, RETENTION_KEY)) rest[RETENTION_KEY] = earlier[RETENTION_KEY];
    writeState(file, isDeepStrictEqual(rest, earlier) ? before : { ...now, text: `${JSON.stringify(rest, null, 2)}\n` });
}

/** Put back what `rememberClaudeSettings` kept. The application must be stopped. */
export function restoreClaudeSettings(home, snapshot) {
    const before = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
    restoreSettings(claudeFile(home, 'settings.json'), before.settings);
    // Nassaj writes this file in full from settings.json, so nobody else's changes can be in it.
    const managed = claudeFile(home, 'managed-settings.json');
    if (!isDeepStrictEqual(readState(managed), before.managed)) writeState(managed, before.managed);
    for (const name of before.folders) {
        try { fs.rmdirSync(path.join(home, name)); } catch { /* not there, or something is in it */ }
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
    const [action, ...args] = process.argv.slice(2);
    try {
        if (action === 'configure' && args.length === 3) await configure(...args);
        else if (action === 'owner' && args.length === 3) fs.writeSync(1, `${await createOwner(...args)}\n`);
        else if (action === 'remember' && args.length === 2) fs.writeSync(1, `${rememberClaudeSettings(...args)}\n`);
        else if (action === 'restore' && args.length === 2) restoreClaudeSettings(...args);
        else throw new Error('usage: finish-install.mjs configure|owner|remember|restore ...');
        process.exit(0);
    } catch (error) {
        process.stderr.write(`${error.code ? `${error.code}: ` : ''}${error.message}\n${error.action ? `${error.action}\n` : ''}`);
        process.exit(1);
    }
}
