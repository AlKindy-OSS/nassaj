/**
 * T-2255 S7b1 (ADR-276 D8): what the launcher asks of the packaged server before an update, on the
 * real server over its IPC channel. A7, A7b, A7c and A9 of the decision record.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import Database from 'better-sqlite3';

import {
    buildPackagedLayout, createProfile, freePort, launcherEnvironment, sandboxUnavailable, signIn, startPackagedServer, waitForHealth,
} from './packaged-desktop.fixture.mjs';

const skip = sandboxUnavailable() || false;
const LIVE_SESSION = '3f0c2a52-6a5b-4a86-9a37-0d3f6f0f1a11';
/** Between "nothing runs" and the drain, and again before the end: room for whatever still arrives. */
const SLOW_STOP_MS = 2500;
const DUE = '2026-01-01T00:00:00.000Z';
/** Runs before the server: the drain begins late, the exit too, and the 15-second look for due messages comes often. */
const SLOW_STOP = `const send = process.send.bind(process);
process.send = (message, callback) => send(message, message?.result === 'stopping' ? () => setTimeout(callback, ${SLOW_STOP_MS}) : callback);
const exit = process.exit.bind(process);
process.exit = (code) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); exit(code); };
const every = globalThis.setInterval;
globalThis.setInterval = (action, ms, ...rest) => every(action, ms === 15000 ? 300 : ms, ...rest);
`;
let layout;

before(() => { if (!skip) layout = buildPackagedLayout(); });
after(() => layout?.remove());

/** The packaged server with a signed-in owner, one project, one saved chat and a `claude` that notes each start. */
async function boot(t, name, overrides = {}) {
    const profile = createProfile(layout.scratch, name);
    const started = path.join(profile.home, 'claude-started');
    fs.writeFileSync(path.join(profile.home, '.local/bin/claude'),
        `#!/bin/sh\ncase "$*" in *--version*) echo "2.1.200 (Claude Code)"; exit 0;; esac\necho "$*" >> '${started}'\nsleep 4\n`, { mode: 0o755 });
    linkClaudeAccount(profile);
    const server = startPackagedServer(layout, launcherEnvironment(profile, await freePort(), {
        PATH: `${path.join(profile.home, '.local/bin')}:/usr/local/bin:/usr/bin:/bin`, ...overrides,
    }));
    t.after(() => server.kill());
    await waitForHealth(server);
    const { call, token } = await signIn(server, profile);
    const created = await call('/api/projects/create-project', { method: 'POST', body: { path: profile.project } });
    const { projectId } = (await created.json()).project;
    withDatabase(profile, (database) => database.prepare('INSERT INTO sessions (session_id, provider, project_path) VALUES (?, ?, ?)')
        .run(LIVE_SESSION, 'claude', profile.project));
    const starts = () => (fs.existsSync(started) ? fs.readFileSync(started, 'utf8').trim().split('\n') : []);
    return { profile, server, call, token, projectId, starts };
}

/** A sign-in that only looks complete: the `claude` of this profile is a script and never uses it. */
function linkClaudeAccount({ home }) {
    const folder = path.join(home, '.nassaj-users', '1', '.claude');
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(folder, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
        accessToken: 'not-a-token', refreshToken: 'not-a-token', expiresAt: Date.now() + 86_400_000,
        scopes: ['user:inference'], subscriptionType: 'max',
    } }), { mode: 0o600 });
}

function withDatabase(profile, work) {
    const database = new Database(profile.database, { timeout: 5000 });
    try { return work(database); } finally { database.close(); }
}

async function ask(server, type, until = Date.now() + 5000) {
    const answer = server.message();
    server.child.send({ type, id: 'question-1', until });
    const message = await answer;
    assert.equal(message.type, type);
    assert.equal(message.id, 'question-1');
    return message;
}

/** A chat connection that collects what it is told. */
async function openChat({ server, token }) {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws?token=${encodeURIComponent(token)}`);
    const frames = [];
    socket.onmessage = ({ data }) => frames.push(JSON.parse(data));
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    return { frames, send: (message) => socket.send(JSON.stringify(message)) };
}

async function until(condition, what, limitMs = 20_000) {
    for (const deadline = Date.now() + limitMs; ;) {
        const value = condition();
        if (value) return value;
        assert.ok(Date.now() < deadline, typeof what === 'function' ? what() : what);
        await new Promise((resolve) => { setTimeout(resolve, 25); });
    }
}

const newChat = (profile, clientMsgId) => ({
    type: 'claude-command', command: 'hello', options: { projectPath: profile.project, cwd: profile.project, clientMsgId },
});

test('A7: a turn is work from the moment it is sent; the server stays, and the update can come later', { skip }, async (t) => {
    const app = await boot(t, 'busy');
    assert.deepEqual(await ask(app.server, 'activity'), { type: 'activity', id: 'question-1', busy: false, terminals: 0 });
    assert.equal((await ask(app.server, 'stop-if-idle', Date.now() - 1)).result, 'busy', 'the launcher gave up on this one');
    const chat = await openChat(app);
    chat.send(newChat(app.profile, 'c-1'));
    await until(() => app.starts().length, () => `claude was not started: ${JSON.stringify(chat.frames)}\n${app.server.output().slice(-2000)}`);
    assert.equal((await ask(app.server, 'activity')).busy, true);
    assert.equal((await ask(app.server, 'stop-if-idle')).result, 'busy');
    assert.equal((await waitForHealth(app.server)).status, 'ok');
    let idle = false;
    for (const deadline = Date.now() + 25_000; !idle && Date.now() < deadline;) {
        await new Promise((resolve) => { setTimeout(resolve, 500); });
        idle = !(await ask(app.server, 'activity')).busy;
    }
    assert.ok(idle, 'the finished turn still counts');
    assert.equal((await ask(app.server, 'stop-if-idle')).result, 'stopping');
    assert.deepEqual(await app.server.exited, { code: 0, signal: null });
});

test('A7b: nothing starts once the server said that it stops, and nothing is lost without a word', { skip }, async (t) => {
    const preload = path.join(layout.scratch, 'slow-stop.mjs');
    fs.writeFileSync(preload, SLOW_STOP);
    const app = await boot(t, 'late-work', { NODE_OPTIONS: `--import=${preload}` });
    const chat = await openChat(app);
    const { id: userId } = withDatabase(app.profile, (database) => database.prepare('SELECT id FROM users').get());
    const stoppedAt = Date.now();
    assert.equal((await ask(app.server, 'stop-if-idle')).result, 'stopping');

    chat.send(newChat(app.profile, 'c-late'));
    chat.send({ type: 'btw-query', btwId: 'b-late', sessionId: LIVE_SESSION, question: 'how far?' });
    withDatabase(app.profile, (database) => database.prepare(`INSERT INTO scheduled_messages
        (id, user_id, session_id, content, scheduled_for, available_at) VALUES ('s-late', ?, ?, 'later', ?, ?)`)
        .run(userId, LIVE_SESSION, DUE, DUE));
    const note = path.join(app.profile.project, 'note.txt');
    const write = await app.call(`/api/projects/${app.projectId}/file`, { method: 'PUT', body: { filePath: note, content: 'late' } });
    assert.deepEqual([write.status, (await write.json()).code], [503, 'source_update_maintenance']);
    const told = (test_) => until(() => chat.frames.find(test_), () => JSON.stringify(chat.frames));
    const refusal = await told((frame) => frame.code === 'update_maintenance_active' && frame.type !== 'btw-error');
    assert.deepEqual([refusal.notStarted, refusal.clientMsgId], [true, 'c-late']);
    await told((frame) => frame.type === 'btw-error' && frame.btwId === 'b-late');

    assert.deepEqual(await app.server.exited, { code: 0, signal: null });
    assert.ok(Date.now() - stoppedAt >= SLOW_STOP_MS, 'the stop was not slowed down, so this proves nothing');
    assert.deepEqual(app.starts(), []);
    assert.equal(fs.existsSync(note), false);
    const kept = withDatabase(app.profile, (database) => database.prepare('SELECT * FROM scheduled_messages').get());
    assert.deepEqual([kept.id, kept.status, kept.content], ['s-late', 'pending', 'later']);
    assert.notEqual(kept.available_at, DUE, 'the server never looked at the message, so this proves nothing');
});

test('A7c: open terminals are not work; their number is given, and stopping ends them', { skip }, async (t) => {
    const app = await boot(t, 'terminals');
    const created = await app.call('/api/terminals', { method: 'POST', body: { projectId: app.projectId } });
    assert.equal(created.status, 201, await created.clone().text());
    const claude = new WebSocket(`ws://127.0.0.1:${app.server.port}/shell?token=${encodeURIComponent(app.token)}`);
    claude.onopen = () => claude.send(JSON.stringify({
        type: 'init', projectPath: app.profile.project, sessionId: null, hasSession: false, provider: 'claude', cols: 80, rows: 24,
    }));
    let answer = { terminals: 0 };
    for (const deadline = Date.now() + 15_000; answer.terminals < 2 && Date.now() < deadline;) {
        await new Promise((resolve) => { setTimeout(resolve, 100); });
        answer = await ask(app.server, 'activity');
    }
    assert.deepEqual(answer, { type: 'activity', id: 'question-1', busy: false, terminals: 2 }, app.server.output().slice(-2000));
    assert.equal((await ask(app.server, 'stop-if-idle')).result, 'stopping');
    assert.equal((await app.server.exited).code, 0);
});

test('A9: after the stop the database is one whole file, and the same data opens again', { skip }, async (t) => {
    const app = await boot(t, 'whole');
    assert.equal((await ask(app.server, 'stop-if-idle')).result, 'stopping');
    assert.equal((await app.server.exited).code, 0);
    const wal = `${app.profile.database}-wal`;
    assert.ok(!fs.existsSync(wal) || fs.statSync(wal).size === 0, 'the write-ahead log was not folded in');
    withDatabase(app.profile, (database) => {
        assert.equal(database.pragma('integrity_check', { simple: true }), 'ok');
        assert.equal(database.prepare('SELECT count(*) AS n FROM projects').get().n, 1);
    });
});
