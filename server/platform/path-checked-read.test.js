/** T-2255 S3 (ADR-276 D3): project files and Claude conversations stay readable without /proc. */
// FIRST import: HOME becomes a sandbox before anything reads it.
import { SANDBOX_HOME } from '../shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { getConnection, initializeDatabase } from '../modules/database/index.js';
import { forkClaudeTranscript } from '../modules/providers/list/claude/claude-transcript-fork.js';
import { ensureClaudeResumeReachable } from '../modules/providers/list/claude/claude-resume-bridge.js';
import { HistoryReadLease } from '../modules/providers/services/history-budget.service.js';
import { isTranscriptHandle, openRecordedTranscript, openSessionArtifactDir } from '../modules/providers/shared/session-transcript-reader.js';
import { openReadableProjectFile } from '../utils/path-guard.js';

import { onSimulatedWindows } from './__tests__/simulated-windows.js';
import { openPathChecked } from './path-checked-open.js';

process.env.CLAUDE_CONFIG_DIR = path.join(SANDBOX_HOME, '.claude');
await initializeDatabase();
const project = path.join(SANDBOX_HOME, 'my project');
const secret = path.join(SANDBOX_HOME, 'outside.txt');
fs.mkdirSync(path.join(project, 'src'), { recursive: true });
fs.writeFileSync(path.join(project, 'src', 'note.md'), '# مرحبا\n');
fs.writeFileSync(secret, 'outside');
fs.symlinkSync(SANDBOX_HOME, path.join(project, 'linked'));

const SESSION = '00000000-0000-4000-a000-00000000aa01';
const cwd = '/workspace/demo';
const folder = path.join(SANDBOX_HOME, '.claude', 'projects', '-workspace-demo');
const transcript = path.join(folder, `${SESSION}.jsonl`);
const base = { sessionId: SESSION, cwd, version: '2.1.219', isSidechain: false, timestamp: '2026-07-01T00:00:00.000Z' };
fs.mkdirSync(path.join(folder, SESSION, 'subagents'), { recursive: true });
fs.writeFileSync(path.join(folder, SESSION, 'subagents', 'agent-1.jsonl'), '{}\n');
fs.writeFileSync(transcript, [
    { ...base, type: 'user', uuid: 'u1', parentUuid: null, message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
    { ...base, type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { id: 'm1', type: 'message', role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'hi' }] } },
].map((entry) => `${JSON.stringify(entry)}\n`).join(''));
getConnection().prepare('INSERT INTO sessions (session_id, provider, jsonl_path) VALUES (?, ?, ?)').run(SESSION, 'claude', transcript);
const row = { session_id: SESSION, provider: 'claude', jsonl_path: transcript };

test('a project file opens; a link out of the project does not', async () => {
    await onSimulatedWindows(async () => {
        const opened = await openReadableProjectFile(project, 'src/note.md');
        assert.equal(opened.valid, true);
        assert.equal(opened.content.toString('utf8'), '# مرحبا\n');
        await opened.handle.close();
        assert.equal((await openReadableProjectFile(project, 'linked/outside.txt')).code, 'SYMLINK_ESCAPE');
    });
});

test('Claude history reads through its budget, with its agents', async () => {
    await onSimulatedWindows(async () => {
        const opened = await openRecordedTranscript(row, 'history');
        assert.ok(isTranscriptHandle(opened), opened.reason);
        const agents = await openSessionArtifactDir(opened, 'subagents');
        assert.ok(!('reason' in agents), agents.reason);
        assert.deepEqual(await agents.list(), ['agent-1.jsonl']);
        const agent = await agents.openFile('agent-1.jsonl');
        assert.ok('handle' in agent, agent.reason);
        await agents.close();
        const lease = new HistoryReadLease(new AbortController().signal);
        await lease.adopt(opened);
        const lines = [];
        for await (const line of lease.lines(transcript)) lines.push(line);
        assert.equal(lines.length, 2);
        assert.deepEqual((await lease.directory(path.join(folder, SESSION, 'subagents'))), ['agent-1.jsonl']);
        await lease.close();
    });
});

test('a conversation forks and resumes', async () => {
    await onSimulatedWindows(async () => {
        const fork = await forkClaudeTranscript({ sourceFilePath: transcript, sourceSessionId: SESSION });
        assert.equal(path.dirname(fork.filePath), folder);
        assert.match(fs.readFileSync(fork.filePath, 'utf8'), /hello/);
        fs.rmSync(fork.filePath);
        const input = { sessionId: SESSION, recordedJsonlPath: transcript, runCwd: cwd, configDir: process.env.CLAUDE_CONFIG_DIR, userId: 1 };
        assert.equal((await ensureClaudeResumeReachable({ ...input, sharedResume: false })).state, 'not_bridged');
        const shared = await ensureClaudeResumeReachable({ ...input, sharedResume: true },
            { sharedWritingEnabled: () => true, isSharedWriter: async () => true, audit: () => {} });
        assert.equal(shared.mode, 'same_tree');
    });
});

test('the path check rejects links in any component, escapes, and a swap during the open', async () => {
    const reasonOf = (reason) => (error) => error.reason === reason;
    const target = path.join(project, 'src', 'note.md');
    await assert.rejects(openPathChecked(path.join(project, 'linked', 'outside.txt')), reasonOf('symlink'));
    await assert.rejects(openPathChecked(secret, { root: project }), reasonOf('outside_root'));
    await assert.rejects(openPathChecked(path.join(project, 'src')), reasonOf('wrong_kind'));
    await assert.rejects(openPathChecked(path.join(project, 'absent')), reasonOf('missing'));
    await assert.rejects(openPathChecked('relative.txt'), reasonOf('not_absolute'));

    const swap = path.join(project, 'swap.txt');
    fs.writeFileSync(swap, 'original');
    let steps = 0;
    await assert.rejects(openPathChecked(swap, {
        checkpoint: () => {
            steps += 1;
            if (steps !== 1) return;
            fs.rmSync(swap);
            fs.linkSync(secret, swap);
        },
    }), reasonOf('changed_during_open'));
    const opened = await openPathChecked(target, { root: project });
    assert.equal(opened.stat.isFile(), true);
    await opened.handle.close();
});
