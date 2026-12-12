// T-2182: the per-file report both node test runners print, read back by the
// release gate's per-file retry. These run the REAL runners on throwaway files,
// so the printed shape and the parser cannot drift apart.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  confirmsFilePassed, failingFilesFromReport, residueFilesFromReport, worktreeChangesFromReport,
} from './lib/test-file-report.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isolatedRunner = path.join(repositoryRoot, 'scripts', 'run-isolated-node-tests.mjs');
const scriptRunner = path.join(repositoryRoot, 'scripts', 'run-script-tests.mjs');
const tempParent = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'file-report-'));

test.after(() => rmSync(tempParent, { recursive: true, force: true }));

const GREEN = "import test from 'node:test';\ntest('green', () => {});\n";
const RED = "import test from 'node:test';\nimport assert from 'node:assert';\ntest('red', () => assert.fail('x'));\n";

/** Write `body` as a test file under a fresh directory and return its absolute path. */
function fixture(name, body) {
  const directory = mkdtempSync(path.join(tempParent, 'fixture-'));
  const file = path.join(directory, name);
  writeFileSync(file, body);
  return file;
}

/** Run the server-scope isolated runner on `files` from the repository root. */
function runIsolated(files) {
  const result = spawnSync(process.execPath, [isolatedRunner, 'server', ...files], {
    cwd: repositoryRoot, encoding: 'utf8', env: { ...process.env, NASSAJ_TEST_TEMP_ROOT: tempParent },
  });
  return { ...result, output: `${result.stdout}\n${result.stderr}` };
}

/** A throwaway git repository standing in for the frozen worktree. */
function gitRepository() {
  const directory = mkdtempSync(path.join(tempParent, 'repo-'));
  spawnSync('git', ['init', '-q', directory]);
  return directory;
}

/**
 * Run the test:scripts runner directly in `cwd` with an owned, empty scratch root. A direct
 * run has no NASSAJ_TEST_HOME_ROOT: this file itself runs under run-without-core (npm run
 * test:scripts, the release gate), whose value would otherwise leak into the runner under test.
 */
function runScripts(cwd, args, scratch = mkdtempSync(path.join(cwd, '.test-scripts-scratch.'))) {
  const env = { ...process.env, TMPDIR: scratch, NASSAJ_TEST_TMP: scratch };
  delete env.NASSAJ_TEST_HOME_ROOT;
  const result = spawnSync(process.execPath, [scriptRunner, scratch, ...args], { cwd, encoding: 'utf8', env });
  return { ...result, scratch, output: `${result.stdout}\n${result.stderr}` };
}

test('the isolated runner reports every file and a summary the gate reads the failing files from', () => {
  const green = fixture('green.test.mjs', GREEN);
  const red = fixture('red.test.mjs', RED);
  const run = runIsolated([green, red]);
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, /^## test run summary: files=2 failed=1 other=0$/m);
  assert.deepEqual(failingFilesFromReport(run.output), [red]);
  assert.equal(confirmsFilePassed(run.output, green), true);
  assert.equal(confirmsFilePassed(run.output, red), false);
});

test('a file that writes into the shared run root fails as residue, and the next file is not blamed', () => {
  const polluter = fixture('polluter.test.mjs', `${GREEN}import fs from 'node:fs';\nimport path from 'node:path';\n`
    + "fs.writeFileSync(path.join(process.env.TMPDIR, '..', '..', 'left-behind'), 'x');\n");
  const after = fixture('after.test.mjs', GREEN);
  const run = runIsolated([polluter, after]);
  assert.equal(run.status, 1, run.output);
  assert.deepEqual(residueFilesFromReport(run.output), [polluter]);
  assert.deepEqual(failingFilesFromReport(run.output), [polluter], 'a residue file fails though it exited 0');
  assert.equal(confirmsFilePassed(run.output, after), true);
});

// The probe records its TMPDIR in a file, not on stdout: this runner runs files under
// `node --test`, and with the release gate's NODE_OPTIONS=--test-reporter=tap a child's
// stdout comes back as an escaped TAP comment (`# \#\# probe ...`), not as a raw line.
test('every file, and every runner invocation (a retry), gets a fresh case root', () => {
  const record = path.join(mkdtempSync(path.join(tempParent, 'record-')), 'tmpdirs');
  const probe = fixture('probe.test.mjs', `${GREEN}import fs from 'node:fs';\nimport path from 'node:path';\n`
    + "const marker = path.join(process.env.TMPDIR, 'marker');\n"
    + "if (fs.existsSync(marker)) throw new Error('reused a polluted root');\n"
    + `fs.writeFileSync(marker, 'x');\nfs.appendFileSync(${JSON.stringify(record)}, process.env.TMPDIR + '\\n');\n`);
  const first = runIsolated([probe, probe]);
  const retry = runIsolated([probe]);
  assert.equal(first.status, 0, first.output);
  assert.equal(retry.status, 0, retry.output);
  const seen = readFileSync(record, 'utf8').split('\n').filter(Boolean);
  assert.equal(new Set(seen).size, 3, `three distinct roots: ${seen.join(', ')}`);
  assert.ok(seen.every(directory => !existsSync(directory)), 'every case root is removed');
});

test('the test:scripts runner fails residue in its scratch root and reports worktree changes per file', () => {
  const repo = gitRepository();
  const green = fixture('green.test.mjs', GREEN);
  const red = fixture('red.test.mjs', RED);
  const polluter = fixture('polluter.test.mjs', `${GREEN}import fs from 'node:fs';\nimport path from 'node:path';\n`
    + "fs.writeFileSync(path.join(process.env.TMPDIR, '..', '..', 'left-behind'), 'x');\n");
  const writer = fixture('writer.test.mjs', `${GREEN}import fs from 'node:fs';\n`
    + "fs.writeFileSync('leftover.txt', 'x');\n");
  const run = runScripts(repo, ['--', green, red, polluter, writer]);
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, /^## test run summary: files=4 failed=2 other=0$/m);
  assert.deepEqual(failingFilesFromReport(run.output), [red, polluter]);
  assert.deepEqual(worktreeChangesFromReport(run.output), [{ file: writer, entries: ['?? leftover.txt'] }]);
  assert.deepEqual(readdirSync(run.scratch), [], 'the scratch root is drained after every file');
});

test('the test:scripts runner gives each file its own HOME and TMPDIR inside the scratch root', () => {
  const repo = gitRepository();
  const probe = fixture('probe.test.mjs', `${GREEN}console.log('## probe ' + process.env.HOME + ' '
    + process.env.TMPDIR + ' ' + process.env.NASSAJ_TEST_TMP);\n`);
  const run = runScripts(repo, ['--', probe, probe]);
  assert.equal(run.status, 0, run.output);
  const seen = [...run.output.matchAll(/^## probe (\S+) (\S+) (\S+)$/gm)].map(match => match.slice(1));
  assert.equal(seen.length, 2);
  for (const [home, tmp, nassajTmp] of seen) {
    assert.equal(tmp, nassajTmp);
    assert.equal(path.dirname(home), path.dirname(tmp), 'HOME and TMPDIR are siblings in one case root');
    assert.notEqual(home, tmp);
    assert.equal(path.dirname(path.dirname(home)), run.scratch);
  }
  assert.notEqual(seen[0][0], seen[1][0], 'a fresh HOME per file');
});

// qa I1: with one shared HOME, file A's leftover state made file B fail on the first run
// and pass on its isolated retry, so an order-dependent failure passed as flaky.
test('state one test:scripts file leaves in HOME never reaches the next file', () => {
  const repo = gitRepository();
  const marker = "const marker = path.join(process.env.HOME, '.order-dependent-state');\n";
  const writer = fixture('writer.test.mjs', `${GREEN}import fs from 'node:fs';\nimport path from 'node:path';\n`
    + `${marker}fs.writeFileSync(marker, 'x');\n`);
  const reader = fixture('reader.test.mjs', `${GREEN}import fs from 'node:fs';\nimport path from 'node:path';\n`
    + `${marker}if (fs.existsSync(marker)) throw new Error('saw the previous file HOME state');\n`);
  const run = runScripts(repo, ['--', writer, reader]);
  assert.equal(run.status, 0, run.output);
  assert.equal(confirmsFilePassed(run.output, reader), true);
});

// A per-file HOME inside the checkout would land under /home/* whenever the checkout does
// (the release frozen tree does), and tests that skip unless HOME is a real /home/* home
// (scripts/update-lab/bridge-rehearsal.test.mjs) would start running. Under run-without-core
// each per-file HOME sits beside its throwaway HOME instead, outside the checkout.
test('under run-without-core each per-file HOME stays outside the checkout', () => {
  const repo = gitRepository();
  const scratch = mkdtempSync(path.join(repo, '.test-scripts-scratch.'));
  const probe = fixture('probe.test.mjs', `${GREEN}console.log('## probe ' + process.env.HOME);\n`);
  const result = spawnSync('bash', [path.join(repositoryRoot, 'scripts', 'run-without-core.sh'), process.execPath,
    scriptRunner, scratch, '--', probe, probe], { cwd: repo, encoding: 'utf8', env: { ...process.env, TMPDIR: tempParent } });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const homes = [...result.stdout.matchAll(/^## probe (\S+)$/gm)].map(match => match[1]);
  assert.equal(homes.length, 2);
  assert.notEqual(homes[0], homes[1]);
  for (const home of homes) {
    assert.ok(!home.startsWith(`${repo}${path.sep}`), `${home} is outside the checkout`);
    assert.ok(home.startsWith(`${tempParent}${path.sep}`), `${home} is under the parent TMPDIR`);
    assert.equal(existsSync(home), false, 'each per-file HOME is removed');
  }
});

test('the test:scripts runner refuses a scratch root that is not empty', () => {
  const repo = gitRepository();
  const scratch = mkdtempSync(path.join(repo, '.test-scripts-scratch.'));
  writeFileSync(path.join(scratch, 'stale'), 'x');
  const run = runScripts(repo, ['--', fixture('green.test.mjs', GREEN)], scratch);
  assert.equal(run.status, 2, run.output);
});

test('the test:scripts runner discovers the same files, in the same order, as find | LC_ALL=C sort', () => {
  const repo = gitRepository();
  const names = ['scripts/server-build-atomic.test.mjs', 'scripts/B.test.mjs', 'scripts/a.test.mjs',
    'scripts/lib/z.test.mjs', 'scripts/.hidden/y.test.mjs', 'scripts/not-a-test.mjs'];
  for (const name of names) {
    mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    writeFileSync(path.join(repo, name), GREEN);
  }
  writeFileSync(path.join(repo, 'extra.test.mjs'), GREEN);
  const run = runScripts(repo, ['extra.test.mjs']);
  assert.equal(run.status, 0, run.output);
  const ran = [...run.output.matchAll(/^## test:scripts:\d+\/\d+:(.+)$/gm)].map(match => match[1]);
  const found = spawnSync('bash', ['-c', 'find scripts -type f -name "*.test.mjs" -print0 | LC_ALL=C sort -z'],
    { cwd: repo, encoding: 'utf8' }).stdout.split('\0').filter(Boolean);
  assert.deepEqual(ran, [...found, 'extra.test.mjs']);
});

test('failingFilesFromReport returns null whenever the report is incomplete (fail safe)', () => {
  const lines = (summary) => ['## test:server:1/2:server/a.test.ts', '## test file server/a.test.ts exited 1',
    '## test:server:2/2:server/b.test.ts', '## test file server/b.test.ts exited 0', summary].join('\n');
  assert.deepEqual(failingFilesFromReport(lines('## test run summary: files=2 failed=1 other=0')),
    ['server/a.test.ts']);
  for (const summary of ['', '## test run summary: files=3 failed=1 other=0',
    '## test run summary: files=2 failed=2 other=0', '## test run summary: files=2 failed=1 other=1']) {
    assert.equal(failingFilesFromReport(lines(summary)), null, summary || 'no summary');
  }
  const missingExit = ['## test:server:1/1:server/a.test.ts', '## test run summary: files=1 failed=1 other=0'];
  assert.equal(failingFilesFromReport(missingExit.join('\n')), null);
  const unsafe = ['## test:server:1/1:-r', '## test file -r exited 1', '## test run summary: files=1 failed=1 other=0'];
  assert.equal(failingFilesFromReport(unsafe.join('\n')), null);
  const green = ['## test:server:1/1:server/a.test.ts', '## test file server/a.test.ts exited 0',
    '## test run summary: files=1 failed=0 other=0'];
  assert.equal(failingFilesFromReport(green.join('\n')), null, 'nothing to retry is not a per-file plan');
});

// qa I5: a report a test file could spoof or a runner could garble is never trusted.
test('failingFilesFromReport rejects spoofed or garbled reports (fail safe)', () => {
  const header = (i, n, f) => `## test:server:${i}/${n}:${f}`;
  const good = [header(1, 2, 'server/a.test.ts'), '## test file server/a.test.ts exited 0',
    header(2, 2, 'server/b.test.ts'), '## test file server/b.test.ts exited 1',
    '## test run summary: files=2 failed=1 other=0'];
  assert.deepEqual(failingFilesFromReport(good.join('\n')), ['server/b.test.ts']);
  const variants = {
    'a duplicate exit line': [...good.slice(0, 2), '## test file server/a.test.ts exited 0', ...good.slice(2)],
    'a swallowed exit line after a fake passing one': [...good.slice(0, 3),
      '## test file server/b.test.ts exited 0', 'partial output## test file server/b.test.ts exited 1', good[4]],
    'a fake exit line for a file that never ran': [...good.slice(0, 4),
      '## test file server/z.test.ts exited 0', good[4]],
    'a duplicate summary': [...good, '## test run summary: files=2 failed=1 other=0'],
    'CRLF line endings': good.map(line => `${line}\r`),
  };
  for (const [label, lines] of Object.entries(variants)) {
    assert.equal(failingFilesFromReport(lines.join('\n')), null, label);
  }
  assert.equal(confirmsFilePassed(`${good[2]}\r\n## test file server/b.test.ts exited 0\r\n`, 'server/b.test.ts'), false,
    'a CRLF exit line does not confirm a pass');
});
