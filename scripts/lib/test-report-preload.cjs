// test-report-preload.cjs — the --require entry of test-report-guard.mjs. Node 22 runs --require
// preloads again in the module hooks worker that node:test's mock.module() starts, where require()
// of an ES module throws ERR_METHOD_NOT_IMPLEMENTED (resolveSync) and ends the test file before its
// first test. This CommonJS file loads there, and loads the guard only in a main thread, the only
// place where it does anything.
const { isMainThread } = require('node:worker_threads');

if (isMainThread) require('./test-report-guard.mjs');
