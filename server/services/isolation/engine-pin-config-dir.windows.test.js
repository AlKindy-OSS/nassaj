/** T-2255: a chat with a model server for an ordinary Windows user, who may make a junction but no symbolic link. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

// eslint-disable-next-line boundaries/no-unknown -- a test helper of the platform folder.
import { onSimulatedWindows } from '../../platform/__tests__/simulated-windows.js';

import { linkEntry, prepareEnginePinConfigDir } from './engine-pin-config-dir.js';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-pin-windows-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** A user's `.claude` with a transcript, and the call that prepares a run with a model server. */
function member(name) {
    const home = path.join(root, name);
    const source = path.join(home, '.claude');
    const transcript = path.join(source, 'projects', 'work', 'one.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.mkdirSync(path.join(source, 'agents'));
    fs.writeFileSync(transcript, 'first\n');
    fs.writeFileSync(path.join(source, 'CLAUDE.md'), 'old');
    fs.writeFileSync(path.join(source, 'history.jsonl'), 'typed\n');
    fs.writeFileSync(path.join(source, '.credentials.json'), '{}');
    const prepare = () => prepareEnginePinConfigDir({ CLAUDE_CONFIG_DIR: source }, { operatorHome: path.join(home, 'nobody') });
    return { home, source, transcript, prepare };
}

const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const isReadOnly = (file) => (fs.statSync(file).mode & 0o222) === 0;

test('a chat with a model server writes the one transcript, through a folder link', () => onSimulatedWindows(async () => {
    const { source, transcript, prepare } = member('chat');
    const derived = await prepare();
    fs.appendFileSync(path.join(derived, 'projects', 'work', 'one.jsonl'), 'second\n');
    assert.equal(read(transcript), 'first\nsecond\n');
    assert.equal(fs.realpathSync(path.join(derived, 'agents')), path.join(source, 'agents'));
    assert.equal(fs.existsSync(path.join(derived, '.credentials.json')), false);
    const link = fs.lstatSync(path.join(derived, 'projects')).birthtimeMs;
    await prepare();
    assert.equal(fs.lstatSync(path.join(derived, 'projects')).birthtimeMs, link, 'a right link is not made again');
}));

test('a folder link that leads elsewhere is moved to the right folder; both folders keep their files', () => onSimulatedWindows(async () => {
    const { home, source, prepare } = member('moved');
    const other = path.join(home, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'kept'), '1');
    const derived = await prepare();
    fs.unlinkSync(path.join(derived, 'agents'));
    fs.symlinkSync(other, path.join(derived, 'agents'), 'junction');
    await prepare();
    assert.equal(fs.realpathSync(path.join(derived, 'agents')), path.join(source, 'agents'));
    assert.deepEqual(fs.readdirSync(other), ['kept']);
}));

test('instructions are a read-only copy that follows the original', () => onSimulatedWindows(async () => {
    const { source, prepare } = member('copies');
    const original = path.join(source, 'CLAUDE.md');
    const copy = path.join(await prepare(), 'CLAUDE.md');
    assert.deepEqual([read(copy), fs.lstatSync(copy).isFile(), isReadOnly(copy)], ['old', true, true]);
    fs.writeFileSync(`${original}.new`, 'new');
    fs.renameSync(`${original}.new`, original);
    await prepare();
    assert.deepEqual([read(copy), isReadOnly(copy), isReadOnly(original)], ['new', true, false]);
    fs.rmSync(original);
    await prepare();
    assert.equal(fs.existsSync(copy), false, 'what the user removed is not read any longer');
}));

test('a file the run made itself is never replaced or removed', () => onSimulatedWindows(async () => {
    const { source, prepare } = member('own-file');
    fs.rmSync(path.join(source, 'CLAUDE.md'));
    const own = path.join(await prepare(), 'CLAUDE.md');
    fs.writeFileSync(own, 'written in the run');
    await prepare();
    fs.writeFileSync(path.join(source, 'CLAUDE.md'), 'later');
    await prepare();
    assert.equal(read(own), 'written in the run');
}));

test('the prompt history of such a run is its own: nothing of the two is copied, replaced or lost', () => onSimulatedWindows(async () => {
    const { source, prepare } = member('history');
    const own = path.join(await prepare(), 'history.jsonl');
    assert.equal(fs.existsSync(own), false);
    fs.writeFileSync(own, 'typed in the run\n');
    await prepare();
    assert.deepEqual([read(own), read(source, 'history.jsonl')], ['typed in the run\n', 'typed\n']);
}));

test('a real projects folder in the way still refuses the run', () => onSimulatedWindows(async () => {
    const { home, prepare } = member('refused');
    fs.mkdirSync(path.join(home, '.claude-engine-pin', 'projects'), { recursive: true });
    await assert.rejects(prepare(), { code: 'ENGINE_PIN_RESUME_CONTINUITY' });
}));

test('removing a folder removes its links and never what they lead to', () => onSimulatedWindows(async () => {
    for (const [name, remove] of [
        ['sync', (folder) => fs.rmSync(folder, { recursive: true, force: true })],
        ['async', (folder) => fs.promises.rm(folder, { recursive: true, force: true })],
    ]) {
        const { source, transcript, prepare } = member(`removed-${name}`);
        const derived = await prepare();
        await remove(derived);
        assert.equal(fs.existsSync(derived), false, name);
        assert.deepEqual([read(transcript), read(source, 'CLAUDE.md')], ['first\n', 'old'], name);
        assert.deepEqual(fs.readdirSync(path.join(source, 'agents')), [], name);
    }
}));

test('Linux keeps symbolic links for folders and files', async () => {
    const { source, prepare } = member('linux');
    const derived = await prepare();
    for (const name of ['projects', 'CLAUDE.md', 'history.jsonl']) {
        assert.equal(fs.readlinkSync(path.join(derived, name)), path.join(source, name));
    }
    linkEntry(path.join(source, 'agents'), path.join(derived, 'CLAUDE.md'), 'CLAUDE.md');
    assert.equal(fs.readlinkSync(path.join(derived, 'CLAUDE.md')), path.join(source, 'agents'));
});
