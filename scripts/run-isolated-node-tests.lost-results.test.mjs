// B-2146: `node --test --test-force-exit` could end a process while its results were
// still queued for its reader (nodejs/node#64833), or a file could call process.exit(0)
// before its tests ran; either way it came out green with fewer tests. Both node test
// runners must report every test, or fail the file and say why.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { failingFilesFromReport } from './lib/test-file-report.mjs';
import { testRunIsTraced } from './lib/test-report-guard.mjs';

const PATHS = [['serial', '1'], ['pooled', '2']];
const NOT_TRACED = testRunIsTraced() ? false : 'this Node does not publish test events';
const tempParent = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'lost-results-'));
test.after(() => rmSync(tempParent, { recursive: true, force: true }));

function fixture(name, source) {
  const file = path.join(tempParent, name);
  writeFileSync(file, source);
  return file;
}

// The reading parent is paused and the pipe filled until results start to queue, so
// without a flush the last tests are lost on every run, not once in ten.
const SLOW_READER = fixture('slow-reader.test.mjs', `
import { spawn } from 'node:child_process';
import test from 'node:test';
test('pauses the reader and fills the pipe', async () => {
  const resume = spawn('sh', ['-c', 'sleep 1; kill -CONT ' + process.ppid], { detached: true, stdio: 'ignore' });
  await new Promise(resolve => resume.once('spawn', resolve));
  resume.unref();
  process.kill(process.ppid, 'SIGSTOP');
  for (let i = 0; i < 1000 && process.stdout.writableLength === 0; i += 1) {
    process.stdout.write('x'.repeat(1000) + '\\n');
    await new Promise(setImmediate);
  }
});
for (let i = 0; i < 20; i += 1) test('after ' + i, () => {});
`);
const TESTS = "test('a', () => {}); test('b', () => { throw new Error('never reported'); });";
/** node:test under another name, for files whose own source never names it (B-2178). */
const HELPER_PATH = fixture('framework-helper.mjs', "export { default as test } from 'node:test';");
const HELPER = JSON.stringify(HELPER_PATH);
/** Files that call process.exit(0) before their tests have finished, or register none. */
const EARLY_EXITS = Object.entries({
  'in-a-test': "import test from 'node:test'; test('x', () => process.exit(0)); " + TESTS,
  'in-before': "import test, { before } from 'node:test'; before(() => process.exit(0)); " + TESTS,
  'in-before-each': "import test, { beforeEach } from 'node:test'; beforeEach(() => process.exit(0)); " + TESTS,
  'after-registration': `import test from 'node:test'; ${TESTS} process.exit(0);`,
  'at-import': `import test from 'node:test'; process.exit(0); ${TESTS}`,
  'after-a-late-registration': `import test from 'node:test'; test('first', () => {});
await new Promise(resolve => setTimeout(resolve, 100)); test('exits', async () => { await new Promise(setImmediate); process.exit(0); });
${TESTS}`,
  'no-tests': "import 'node:test';",
  'in-a-test-of-a-helper': `import { test } from ${HELPER}; test('x', () => process.exit(0)); ${TESTS}`,
}).map(([name, source]) => fixture(`exits-${name}.test.mjs`, source));
const LATE_TESTS = `import test from 'node:test'; test('first', () => {});
await new Promise(resolve => setTimeout(resolve, 100)); test('second', () => {}); test('third', () => {});`;
/** B-2174: --test-force-exit ends it during its top-level await, before the later tests exist. */
const LATE_REGISTRATION = fixture('late-registration.test.mjs', LATE_TESTS);
/** The same loss when the wait is in a module the file imports, between that module's tests and its own. */
const LATE_IMPORTER = fixture('late-importer.test.mjs',
  `import test from 'node:test'; import ${JSON.stringify(fixture('late-helper.mjs', LATE_TESTS))}; test('own', () => {});`);
const FAILING_TODO = "import test from 'node:test'; test('known', { todo: true }, () => { throw new Error('known'); });";
/** B-2175: files that fail after a failing todo test, which makes `node --test` ignore how they ended. */
const FAILS_AFTER_TODO = Object.entries({
  'exit-code': "test('a', () => { process.on('exit', () => { process.exitCode = 3; }); });",
  killed: "test('a', async () => { await new Promise(r => setTimeout(r, 100)); process.kill(process.pid, 'SIGKILL'); });",
  'late-registration': "await new Promise(resolve => setTimeout(resolve, 100)); test('never', () => process.exit(4));",
  'early-exit': "test('a', async () => { await new Promise(setImmediate); process.exit(0); });",
}).map(([name, source]) => fixture(`todo-${name}.test.mjs`, `${FAILING_TODO}\n${source}`));
/** Its top-level awaits are all over before its first test, so nothing can be lost. */
const EARLY_AWAIT = fixture('early-await.test.mjs',
  "import test from 'node:test'; await new Promise(resolve => setTimeout(resolve, 100)); test('a', () => {}); await 0;");
/** Files that end normally although some of their tests do not run, or are not node:test's. */
const COMPLETE = Object.entries({
  skips: `import test, { describe, it } from 'node:test';
test.skip('a', () => {}); test.todo('b'); test('c', { todo: true }, () => { throw new Error('known'); });
describe.skip('s', () => { it('z', () => {}); }); test('d', t => t.skip('later'));`,
  'all-skipped': "import test from 'node:test'; test.skip('a', () => {}); test('b', { skip: 'why' }, () => {});",
  only: "import test from 'node:test'; test.only('a', () => {}); test('b', () => {});",
  'empty-describe': "import { describe } from 'node:test'; describe('s', () => {});",
  nested: `import assert from 'node:assert/strict'; import { spawnSync } from 'node:child_process'; import test from 'node:test';
test('its own node --test is not guarded', () => {
  assert.equal(process.env.NASSAJ_TEST_REPORT_GUARD, undefined);
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const run = spawnSync(process.execPath, ['--test', ${JSON.stringify(EARLY_EXITS[0])}], { env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});`,
  'of-a-helper': `import { test } from ${HELPER}; test('a', () => {});`,
  'no-framework': "console.log('  ok   a check of its own');",
}).map(([name, source]) => fixture(`complete-${name}.test.mjs`, source));
// Enough output to fill the runner's pipe, with a last part that fits in Node's own queue.
const LOUD_TESTS = 150;
const LOUD = fixture('loud.test.mjs', `
import test from 'node:test';
for (let i = 0; i < ${LOUD_TESTS}; i += 1) test('t' + i, () => { console.log('y'.repeat(1000)); });
`);
const OPEN_HANDLE = fixture('open-handle.test.mjs', `
import test from 'node:test';
setInterval(() => {}, 1000);
test('leaves a timer running', () => {});
`);
/** mock.module starts Node 22's module hooks worker, which runs --require preloads again. */
const MOCKS_A_MODULE = fixture('mocks-a-module.test.mjs', `
import assert from 'node:assert/strict'; import test, { mock } from 'node:test';
mock.module(${JSON.stringify(HELPER_PATH)}, { namedExports: { test: 'mocked' } });
const mocked = await import(${JSON.stringify(HELPER_PATH)});
test('sees the mock', () => assert.equal(mocked.test, 'mocked'));
`);
const GREEN = fixture('green.test.mjs', "import test from 'node:test';\ntest('green', () => {});\n");

function runnerEnv(width, nodeOptions = '') {
  return { ...process.env, NASSAJ_TEST_TEMP_ROOT: tempParent, NASSAJ_TEST_FILE_CONCURRENCY: width,
    NASSAJ_TEST_FILE_TIMEOUT_MS: '30000', NODE_OPTIONS: `--test-reporter=tap ${nodeOptions}` };
}

/** Each runner's arguments; the script runner wants an empty scratch directory. */
const RUNNERS = {
  'test:server': () => ['scripts/run-isolated-node-tests.mjs', 'server'],
  'test:scripts': () => {
    const scratch = mkdtempSync(path.join(tempParent, 'scratch-'));
    return ['scripts/run-script-tests.mjs', scratch, '--'];
  },
};

function runFiles(width, files, { nodeOptions, runner = 'test:server' } = {}) {
  const result = spawnSync(process.execPath, [...RUNNERS[runner](), ...files], {
    encoding: 'utf8', maxBuffer: 64 << 20, env: runnerEnv(width, nodeOptions),
  });
  const counts = [...result.stdout.matchAll(/^# tests (\d+)$/gm)].map(match => Number(match[1]));
  return { status: result.status, out: result.stdout, all: result.stdout + result.stderr, counts };
}

/** Run one file while nobody reads the runner's output for two seconds, then read it all. */
async function runWithStalledReader(file) {
  const child = spawn(process.execPath, [...RUNNERS['test:server'](), file], {
    stdio: ['ignore', 'pipe', 'inherit'], env: runnerEnv('1'),
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  await new Promise(resolve => setTimeout(resolve, 2000));
  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(chunk));
  const status = await closed;
  return { status, out: Buffer.concat(chunks).toString('utf8') };
}

test('serial: every test is reported when the reader of the runner itself is stalled', async () => {
  const run = await runWithStalledReader(LOUD);
  assert.equal(run.out.match(/^ok \d+ - t\d+$/gm)?.length, LOUD_TESTS);
  assert.ok(run.out.includes(`\n# tests ${LOUD_TESTS}\n`));
  assert.equal(run.status, 0);
});

for (const [name, width] of PATHS) {
  test(`${name}: every test of a file is reported when its reader is slow`, () => {
    const run = runFiles(width, [GREEN, SLOW_READER]);
    assert.deepEqual({ status: run.status, counts: run.counts }, { status: 0, counts: [1, 21] });
  });

  test(`${name}: results that cannot be flushed fail the file, with the reason`, () => {
    // --require, like the guard itself, and earlier than it: NODE_OPTIONS come first.
    const noBlocking = fixture('no-blocking.cjs', 'if (process.stdout._handle) process.stdout._handle.setBlocking = () => 0;\n');
    const run = runFiles(width, [GREEN, SLOW_READER], { nodeOptions: `--require=${noBlocking}` });
    assert.equal(run.status, 1);
    assert.deepEqual(failingFilesFromReport(run.out), [SLOW_READER]);
    assert.match(run.all, /slow-reader\.test\.mjs exited with \d+ bytes of test results unreported/);
  });

  test(`${name}: a file that leaves a handle open still ends by itself`, () => {
    const run = runFiles(width, [GREEN, OPEN_HANDLE]);
    assert.deepEqual({ status: run.status, counts: run.counts }, { status: 0, counts: [1, 1] });
  });

  test(`${name}: tests lost behind a top-level await fail the file, with the reason`, { skip: NOT_TRACED }, () => {
    const run = runFiles(width, [LATE_REGISTRATION, LATE_IMPORTER, EARLY_AWAIT, GREEN]);
    assert.equal(run.status, 1);
    assert.deepEqual(failingFilesFromReport(run.out)?.toSorted(), [LATE_IMPORTER, LATE_REGISTRATION]);
    for (const file of [LATE_REGISTRATION, LATE_IMPORTER]) {
      assert.ok(run.all.includes(`test process ${file} exited during a top-level await`), run.all);
    }
  });

  test(`test:scripts ${name}: tests registered after a top-level await all run`, () => {
    const run = runFiles(width, [LATE_REGISTRATION, EARLY_AWAIT], { runner: 'test:scripts' });
    assert.deepEqual({ status: run.status, counts: run.counts }, { status: 0, counts: [3, 1] });
  });

  for (const runner of Object.keys(RUNNERS)) {
    test(`${runner} ${name}: a failing todo test does not hide that its file failed`, { skip: NOT_TRACED }, () => {
      const run = runFiles(width, [...FAILS_AFTER_TODO, GREEN], { runner });
      assert.equal(run.status, 1);
      assert.deepEqual(failingFilesFromReport(run.out)?.toSorted(), FAILS_AFTER_TODO.toSorted(), run.all);
    });

    test(`${runner} ${name}: a file that exits before its tests have finished fails, with the reason`, {
      skip: NOT_TRACED,
    }, () => {
      const run = runFiles(width, [...EARLY_EXITS, GREEN], { runner });
      assert.equal(run.status, 1);
      assert.deepEqual(failingFilesFromReport(run.out)?.toSorted(), EARLY_EXITS.toSorted());
      for (const file of EARLY_EXITS) assert.ok(run.all.includes(`test process ${file} exited `), file);
    });

    test(`${runner} ${name}: skipped, todo, empty and nested tests, or none of node:test's, stay green`, () => {
      const run = runFiles(width, COMPLETE, { runner });
      assert.equal(run.status, 0, run.all);
      assert.doesNotMatch(run.all, /^#* *## test process/m);
    });
  }
}

test('a Node without test events is told apart by its version', () => {
  for (const version of ['24.16.0', '24.18.1', '26.1.0']) assert.equal(testRunIsTraced(version), true, version);
  for (const version of ['22.23.1', '24.15.0', '26.0.0']) assert.equal(testRunIsTraced(version), false, version);
});

for (const [name, width] of PATHS) {
  test(`${name}: a file that mocks a module runs its tests`, () => {
    const { status, all, counts } = runFiles(width, [MOCKS_A_MODULE, GREEN]);
    assert.equal(status, 0, all);
    assert.deepEqual(counts, [1, 1], all);
  });
}
