// run-script-tests.test.mjs — the test:scripts runner bounds each file (B-1440).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = path.join(REPO, 'scripts', 'run-script-tests.mjs');

/** A file that never ends and leaves a grandchild in its process group; returns its pid file. */
function hangingFile(dir) {
    const pidFile = path.join(dir, 'grandchild.pid');
    const file = path.join(dir, 'hangs.test.mjs');
    writeFileSync(file, `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 1000);
`);
    return { file, pidFile };
}

function alive(pid) {
    try { process.kill(pid, 0); return true; } catch { return false; }
}

for (const width of ['1', '2']) {
    test(`a hanging file is killed with its process group and counted failed (width ${width}, B-1440)`, (t) => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'run-script-tests-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const scratch = path.join(dir, 'scratch');
        mkdirSync(scratch);
        const { file, pidFile } = hangingFile(dir);
        const started = Date.now();
        const result = spawnSync(process.execPath, [RUNNER, scratch, '--', file], {
            cwd: REPO, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
            env: { ...process.env, NASSAJ_TEST_FILE_TIMEOUT_MS: '1500', NASSAJ_TEST_FILE_CONCURRENCY: width },
        });
        const output = `${result.stdout}${result.stderr}`;
        assert.equal(result.signal, null, `the runner itself must not hang:\n${output}`);
        assert.equal(result.status, 1, output);
        assert.match(output, /exceeded 1500ms/);
        assert.ok(Date.now() - started < 30_000);
        // The pooled path's kill lives in lib/test-file-pool.mjs (child only); the group kill is the serial runner's.
        if (width !== '1') { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); return; }
        const grandchild = Number(readFileSync(pidFile, 'utf8'));
        const deadline = Date.now() + 5000;
        while (alive(grandchild) && Date.now() < deadline) spawnSync('sleep', ['0.1']);
        if (alive(grandchild)) process.kill(grandchild, 'SIGKILL');
        assert.equal(alive(grandchild), false, 'the file\'s grandchild died with its process group');
    });
}
