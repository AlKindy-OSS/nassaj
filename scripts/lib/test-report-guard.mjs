// test-report-guard.mjs — preloaded by both node test runners (run-isolated-node-tests.mjs
// and run-script-tests.mjs) into every test file's process, and into the `node --test`
// parent that prints its report (B-2146). It is passed with --require because Node loads
// an --import only in the test process, not in the `node --test` parent.
//
// With --test-force-exit Node ends both of them as soon as the tests are done, without
// waiting for the output still queued for a stdout pipe; the reader then sees fewer tests
// and the file still exits 0 (nodejs/node#64833, open for v24 and v26). A blocking stdout
// leaves nothing queued. The exit check turns what is left into a failure: a process that
// exits 0 with unwritten output, or a test file that exits 0 before node:test has finished
// (process.exit(0) at import, in a hook or in a test), or that registers no test, or that
// ends during a top-level await between its tests (--test-force-exit does not wait for it).
// The parent fails when its test file did, whatever it reported.
//
// Not detected: in the server runner (--test-force-exit), tests that an async function nobody
// awaits registers after the others are done; and a file whose own exit listener, added after
// this one, sets process.exitCode back to 0.
import diagnosticsChannel from 'node:diagnostics_channel';
import { readFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Set by the runner; dropped by the test process so that nothing it starts is guarded. */
const REPORT_GUARD_ENV = 'NASSAJ_TEST_REPORT_GUARD';
const NODE_TEST_IMPORT = /['"`]node:test['"`]/;

/** True when this Node publishes node:test's start and end events (24.16 and 26.1 on). */
export function testRunIsTraced(version = process.versions.node) {
    const [major, minor] = version.split('.').map(Number);
    return major > 26 || (major === 26 && minor >= 1) || (major === 24 && minor >= 16);
}

/** Say once per run, on a Node without those events, that the early-exit check is off. */
export function printGuardLimits(print = console.log) {
    if (testRunIsTraced()) return;
    print(`## Node ${process.versions.node} publishes no node:test events (24.16+ does): `
        + 'a test file that exits 0 before its tests have finished is not detected');
}

/**
 * The node arguments and environment that guard the run of `file` (relative to `cwd`). The
 * runner decides from the source whether node:test must run: a file that names it cannot opt
 * out by exiting early, and a file that does not is a plain script judged by its exit code,
 * unless something it imports starts a test, which must then finish (B-2178).
 * @returns {{args: string[], env: Record<string, string>}}
 */
export function reportGuard(file, cwd = process.cwd()) {
    const usesNodeTest = NODE_TEST_IMPORT.test(readFileSync(path.resolve(cwd, file), 'utf8'));
    return {
        args: ['--require', fileURLToPath(import.meta.url)],
        env: { [REPORT_GUARD_ENV]: usesNodeTest && testRunIsTraced() ? 'tests-required' : 'tests-optional' },
    };
}

/** Fail this process if it exits 0 while `incomplete()` names a reason. */
function failWhenIncomplete(incomplete) {
    process.on('exit', (code) => {
        const reason = code === 0 ? incomplete() : null;
        if (reason === null) return;
        process.exitCode = 1;
        writeSync(2, `## test process ${process.argv[1]} ${reason}\n`);
    });
}

function unwrittenOutput() {
    const bytes = process.stdout.writableLength;
    return bytes > 0 ? `exited with ${bytes} bytes of test results unreported` : null;
}

/**
 * Follow the test file that the `node --test` parent runs: once the file has reported a failing
 * todo test, Node no longer counts a non-zero exit or a signal of its process (B-2175).
 * @returns {() => string|null} how the file's process failed, or null
 */
function followTestFile() {
    let failure = null;
    diagnosticsChannel.subscribe('child_process', ({ process: child }) => child.once('exit', (code, signal) => {
        if (code !== 0) failure ??= `reported no failure, but the file ended with ${signal ?? `exit code ${code}`}`;
    }));
    return () => failure;
}

/**
 * Follow the evaluation of the file's own module graph, top-level awaits included. Node
 * imports the entry point, and only it, without a parent URL.
 * @returns {() => boolean} whether that evaluation has begun and not ended
 */
function followEntryPoint() {
    let evaluating = false;
    const follow = (event, value) => diagnosticsChannel.subscribe(`tracing:module.import:${event}`,
        ({ parentURL }) => { if (parentURL === undefined) evaluating = value; });
    follow('start', true);
    follow('asyncEnd', false);
    return () => evaluating;
}

/**
 * Follow node:test's own events; a Node without them starts nothing here.
 * @param {boolean} required whether a process that starts no test is incomplete
 * @returns {() => string|null} why the test run is incomplete, or null
 */
function followTestRun(required) {
    const run = { started: false, finished: false, open: new Set() };
    const entryPointIsEvaluating = followEntryPoint();
    // A subscriber on `start` makes node:test call a test's `function` without its usual `this`.
    diagnosticsChannel.subscribe('tracing:node.test:start', (test) => { run.started = true; run.open.add(test); });
    // The root test ends after every other one registered so far; a file may register more after
    // a top-level await, which --test-force-exit does not wait for (B-2174).
    diagnosticsChannel.subscribe('tracing:node.test:end', (test) => {
        run.open.delete(test);
        run.finished ||= test.name === '<root>';
    });
    return () => {
        if (!run.started) {
            return required ? 'exited before any test ran: it called process.exit() at import or in a hook, '
                + 'or it has no tests' : null;
        }
        if (!run.finished || run.open.size > 0) return 'exited before all of its tests had finished';
        return entryPointIsEvaluating() ? 'exited during a top-level await, before any tests after it could run: '
            + 'move the await above the first test' : null;
    };
}

const mode = process.env[REPORT_GUARD_ENV];
if (mode) {
    const isReportingParent = process.execArgv.includes('--test');
    if (!isReportingParent) delete process.env[REPORT_GUARD_ENV];
    process.stdout._handle?.setBlocking?.(true);
    failWhenIncomplete(unwrittenOutput);
    failWhenIncomplete(isReportingParent ? followTestFile() : followTestRun(mode === 'tests-required'));
}
