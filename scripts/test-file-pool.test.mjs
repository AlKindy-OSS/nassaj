// test-file-pool.test.mjs — T-2197 phase 2 acceptance tests: the node test runners
// may run the files of one suite several at a time (NASSAJ_TEST_FILE_CONCURRENCY)
// without weakening isolation or the per-file report the release gate parses.
// The real runner (scripts/run-script-tests.mjs) runs small fixture files in a
// temporary directory; nothing touches the checkout.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { failingFilesFromReport, readFileReport } from './lib/test-file-report.mjs';
import { fileConcurrency, runFilePool, serialFileSet } from './lib/test-file-pool.mjs';

const RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'run-script-tests.mjs');

const CHATTY = name => `
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
for (let line = 0; line < 40; line += 1) {
    console.log('${name} line ' + line);
    if (line % 10 === 0) await sleep(5);
}
process.exit(process.env.FAIL_FIXTURE === '${name}' ? 1 : 0);
`;
const WRITE_UP = (levels) => `
import { writeFileSync } from 'node:fs';
import path from 'node:path';
writeFileSync(path.join(process.env.TMPDIR, ${JSON.stringify(Array(levels).fill('..'))}.join('/'), 'stray-${levels}'), 'x');
`;
const HOLD_PORT = `
import net from 'node:net';
const server = net.createServer();
server.once('error', () => process.exit(1));
server.listen(Number(process.env.NASSAJ_TEST_FIXTURE_PORT), '127.0.0.1', () => {
    setTimeout(() => server.close(() => process.exit(0)), 700);
});
`;

/** A fixture directory with `files` ({name: source}) and an empty scratch root. */
function fixture(t, files) {
    const dir = mkdtempSync(path.join(process.env.TMPDIR || '/var/tmp', 'file-pool-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const [name, source] of Object.entries(files)) writeFileSync(path.join(dir, name), source);
    return dir;
}

/** Run the test:scripts runner on `names` in `dir`; returns status and combined output. */
function runScripts(dir, names, env = {}) {
    const scratch = path.join(dir, `.scratch-${Math.random().toString(16).slice(2)}`);
    mkdirSync(scratch);
    const result = spawnSync(process.execPath, [RUNNER, scratch, '--', ...names], { cwd: dir, encoding: 'utf8',
        maxBuffer: 16 << 20, env: { ...process.env, ...env } });
    rmSync(scratch, { recursive: true, force: true });
    return { status: result.status, out: result.stdout, err: result.stderr };
}

async function freePort() {
    const server = net.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    await new Promise(resolve => server.close(resolve));
    return port;
}

const CHATTY_FILES = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(n => [`${n}.test.mjs`, CHATTY(n)]));

test('sharded and serial runs report the same files, in order, and the same verdicts', (t) => {
    const dir = fixture(t, CHATTY_FILES);
    const names = Object.keys(CHATTY_FILES);
    const serial = runScripts(dir, names, { NASSAJ_TEST_FILE_CONCURRENCY: '1', FAIL_FIXTURE: 'c' });
    const sharded = runScripts(dir, names, { NASSAJ_TEST_FILE_CONCURRENCY: '4', FAIL_FIXTURE: 'c' });
    for (const run of [serial, sharded]) {
        assert.equal(run.status, 1);
        const report = readFileReport(run.out);
        assert.deepEqual(report.headers.map(header => header.file), names);
        assert.deepEqual(report.summaries, [{ files: names.length, failed: 1, other: 0 }]);
    }
    assert.deepEqual(failingFilesFromReport(sharded.out), ['c.test.mjs']);
    assert.deepEqual(failingFilesFromReport(sharded.out), failingFilesFromReport(serial.out));
});

test('each sharded file prints as one block: its header, only its own lines, then its exit line', (t) => {
    const dir = fixture(t, CHATTY_FILES);
    const run = runScripts(dir, Object.keys(CHATTY_FILES), { NASSAJ_TEST_FILE_CONCURRENCY: '4' });
    assert.equal(run.status, 0, run.out + run.err);
    let current = null;
    for (const line of run.out.split('\n')) {
        const header = /^## test:scripts:\d+\/\d+:(.+)$/.exec(line);
        if (header) { assert.equal(current, null, `a block opened inside ${current}`); current = header[1]; continue; }
        const exit = /^## test file (.+) exited \S+$/.exec(line);
        if (exit) { assert.equal(exit[1], current); current = null; continue; }
        const own = /^(\w) line \d+$/.exec(line);
        if (own) assert.equal(`${own[1]}.test.mjs`, current, `a line of ${own[1]} inside ${current}`);
    }
});

test('a file that writes beside its own case root (../..) fails, sharded and serial', (t) => {
    const dir = fixture(t, { ...CHATTY_FILES, 'sibling.test.mjs': WRITE_UP(2) });
    for (const width of ['1', '4']) {
        const run = runScripts(dir, ['a.test.mjs', 'sibling.test.mjs', 'b.test.mjs'],
            { NASSAJ_TEST_FILE_CONCURRENCY: width });
        assert.equal(run.status, 1, `width ${width}`);
        assert.match(run.out, /^## test file sibling\.test\.mjs left residue in the shared scratch: /m);
        assert.deepEqual(failingFilesFromReport(run.out), ['sibling.test.mjs'], `width ${width}`);
    }
});

test('a sharded file that writes into the run root (../../..) fails the run outside any file', (t) => {
    const dir = fixture(t, { ...CHATTY_FILES, 'escape.test.mjs': WRITE_UP(3) });
    const run = runScripts(dir, ['a.test.mjs', 'escape.test.mjs'], { NASSAJ_TEST_FILE_CONCURRENCY: '4' });
    assert.equal(run.status, 1);
    assert.equal(readFileReport(run.out).summaries[0].other, 1, 'the parent-root drain reports it');
    assert.equal(failingFilesFromReport(run.out), null, 'the gate then retries the whole suite');
});

test('two files holding one fixed port collide when sharded and pass when listed serial', async (t) => {
    const dir = fixture(t, { 'port-a.test.mjs': HOLD_PORT, 'port-b.test.mjs': HOLD_PORT });
    const env = { NASSAJ_TEST_FILE_CONCURRENCY: '2', NASSAJ_TEST_FIXTURE_PORT: String(await freePort()) };
    const names = ['port-a.test.mjs', 'port-b.test.mjs'];
    const sharded = runScripts(dir, names, env);
    assert.equal(sharded.status, 1, 'run at once, one of them cannot bind');
    const serial = runScripts(dir, names, { ...env, NASSAJ_TEST_SERIAL_FILES: names.join(',') });
    assert.equal(serial.status, 0, serial.out + serial.err);
    assert.deepEqual(readFileReport(serial.out).summaries, [{ files: 2, failed: 0, other: 0 }]);
});

test('the file width defaults to 1 and only accepts 1..8; the serial list adds to the built-in one', () => {
    assert.equal(fileConcurrency({}), 1);
    assert.equal(fileConcurrency({ NASSAJ_TEST_FILE_CONCURRENCY: '4' }), 4);
    for (const bad of ['0', '9', 'x', '2.5']) assert.equal(fileConcurrency({ NASSAJ_TEST_FILE_CONCURRENCY: bad }), 1);
    const serial = serialFileSet({ NASSAJ_TEST_SERIAL_FILES: 'x.test.mjs, y.test.mjs' });
    assert.ok(serial.has('x.test.mjs') && serial.has('y.test.mjs'));
    assert.ok(serial.has('server/modules/peer-relay/__tests__/peer-relay.test-seams-boot.test.ts'), 'fixed port 39998');
    assert.ok(serial.has('scripts/release-runtime-forward-facade-composition.test.mjs'), 'fixed port 3312');
});

test('the test:server/test:src runner reports the same files sharded and serial', (t) => {
    const dir = fixture(t, CHATTY_FILES);
    const names = Object.keys(CHATTY_FILES).map(name => path.join(dir, name));
    const runner = path.join(path.dirname(RUNNER), 'run-isolated-node-tests.mjs');
    const run = width => spawnSync(process.execPath, [runner, 'server', ...names], { encoding: 'utf8',
        cwd: path.dirname(path.dirname(RUNNER)),
        env: { ...process.env, NASSAJ_TEST_FILE_CONCURRENCY: width, NASSAJ_TEST_TEMP_ROOT: dir, FAIL_FIXTURE: 'e' } });
    const [serial, sharded] = [run('1'), run('4')];
    for (const result of [serial, sharded]) {
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.deepEqual(readFileReport(result.stdout).summaries, [{ files: names.length, failed: 1, other: 0 }]);
    }
    assert.deepEqual(readFileReport(sharded.stdout).headers, readFileReport(serial.stdout).headers);
    assert.deepEqual(failingFilesFromReport(sharded.stdout), [path.join(dir, 'e.test.mjs')]);
});

// ── found by the first sharded worker run (f7f191eaa, width 4) ──────────────

test('a file that names a checkout directory (.artifacts, database) runs alone without being listed', async (t) => {
    const usesArtifacts = `// writes under the checkout's .artifacts/\n${HOLD_PORT}`;
    const dir = fixture(t, { 'art-a.test.mjs': usesArtifacts, 'art-b.test.mjs': usesArtifacts });
    const run = runScripts(dir, ['art-a.test.mjs', 'art-b.test.mjs'],
        { NASSAJ_TEST_FILE_CONCURRENCY: '2', NASSAJ_TEST_FIXTURE_PORT: String(await freePort()) });
    assert.equal(run.status, 0, run.out + run.err);
});

test('a sharded file does not inherit the file width, so a runner it starts runs serially', (t) => {
    const dir = fixture(t, { 'env.test.mjs': "console.log('width=' + process.env.NASSAJ_TEST_FILE_CONCURRENCY);\n" });
    const run = runScripts(dir, ['env.test.mjs', 'env.test.mjs'], { NASSAJ_TEST_FILE_CONCURRENCY: '2' });
    assert.equal(run.status, 0, run.out + run.err);
    assert.match(run.out, /^width=undefined$/m);
    assert.doesNotMatch(run.out, /^width=2$/m);
});

// B-2146: the runner ended with process.exit(), which dropped the part of the report
// still queued for a pipe: a pooled run came out green without its summary line.
test('a pooled report larger than the pipe arrives whole, and the exit code is kept', (t) => {
    const lines = 2000;
    const loud = `for (let i = 0; i < ${lines}; i += 1) console.log('loud ' + i + 'x'.repeat(1000));\n`;
    const dir = fixture(t, { 'a.test.mjs': 'process.exit(Number(process.env.FIXTURE_STATUS));\n', 'loud.test.mjs': loud });
    for (const status of [0, 1]) {
        const run = runScripts(dir, ['a.test.mjs', 'loud.test.mjs'],
            { NASSAJ_TEST_FILE_CONCURRENCY: '2', FIXTURE_STATUS: String(status) });
        assert.equal(run.status, status);
        assert.equal(run.out.match(/^loud \d+x+$/gm)?.length, lines, `exit ${status}`);
        assert.deepEqual(readFileReport(run.out).summaries, [{ files: 2, failed: status, other: 0 }]);
    }
});

// B-2176: a worker that waited for memory took the next file without checking that one was
// left, so it ran `undefined` and the runner crashed near the end of a run.
for (const [name, isHigh] of [['released after a while', polls => polls <= 6], ['never released', () => true]]) {
    test(`high memory, ${name}: every file runs exactly once with more workers than files`, async (t) => {
        const files = ['a', 'b', 'c'];
        const ran = [];
        const printed = [];
        let polls = 0;
        const result = await runFilePool({ files, width: 5, isSerial: () => false, runRoot: fixture(t, {}), pollMs: 5,
            memoryHigh: () => isHigh(polls += 1),
            runFile: async (file) => {
                ran.push(file);
                await new Promise(resolve => setTimeout(resolve, 20));
                return { failed: file === 'b', out: file, err: '' };
            },
            print: block => printed.push(block.out) });
        assert.deepEqual(ran.toSorted(), files);
        assert.deepEqual(printed, files);
        assert.deepEqual(result, { failed: 1, stray: [] });
        assert.ok(polls > 0, 'a worker waited for memory');
    });
}
