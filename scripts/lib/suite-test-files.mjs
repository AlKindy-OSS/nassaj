// suite-test-files.mjs — which files each release test suite runs (T-2197). The node
// runner (scripts/run-isolated-node-tests.mjs) discovers its files here, and the
// release gate uses the same discovery to check that a green record ran every test
// file of the frozen tree. test:client mirrors vite.config.js `test.include/exclude`
// and test:scripts mirrors scripts/run-script-tests.mjs with package.json's extras.
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { discoverScriptTests } from './script-test-discovery.mjs';

/** The glob patterns of the node:test runner, per scope. */
export const NODE_SUITE_PATTERNS = Object.freeze({
    // shared/*.test.ts are node:test files that no other script ran (T-2027). Only .ts:
    // shared/release-version-policy.test.js already runs under test:scripts.
    server: Object.freeze(['server/**/*.test.ts', 'server/**/*.test.js', 'shared/**/*.test.ts']),
    src: Object.freeze(['src/**/*.test.ts', 'src/**/*.test.tsx']),
});

const RUNNER_NODE_TEST_IMPORT = /from\s+['"]node:test['"]/;
// vite.config.js nodeTestFiles(): the exact expression vitest excludes by.
const VITE_NODE_TEST_IMPORT = /from ['"]node:test['"]/;

/**
 * The files a node runner scope runs out of `candidates` (sorted; src keeps only
 * node:test files, which share the .test.ts(x) name with vitest files).
 * @param {'server'|'src'} scope runner scope
 * @param {string[]} candidates paths relative to `cwd`
 * @param {string} [cwd] checkout the paths are relative to
 */
export function selectNodeSuiteFiles(scope, candidates, cwd = process.cwd()) {
    return [...candidates].sort().filter(file => (
        scope === 'server' || RUNNER_NODE_TEST_IMPORT.test(readFileSync(path.resolve(cwd, file), 'utf8'))
    ));
}

/** Every file a node runner scope runs by default in the checkout `cwd`. */
export function discoverNodeSuiteFiles(scope, cwd = process.cwd()) {
    return selectNodeSuiteFiles(scope, globSync(NODE_SUITE_PATTERNS[scope], { cwd }), cwd);
}

/** The vitest files of test:client: src/**\/*.test.{ts,tsx} minus the node:test ones. */
export function discoverClientSuiteFiles(cwd) {
    return globSync('src/**/*.test.{ts,tsx}', { cwd }).sort()
        .filter(file => !VITE_NODE_TEST_IMPORT.test(readFileSync(path.join(cwd, file), 'utf8')));
}

/**
 * The extra files package.json's test:scripts hands run-script-tests.mjs before `--`.
 * Throws when the script no longer has the expected shape (the caller fails closed).
 */
export function scriptSuiteExtras(cwd) {
    const script = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')).scripts?.['test:scripts'] ?? '';
    const match = /run-script-tests\.mjs "\$scratch" (.*?) -- /.exec(script);
    if (!match) throw new Error('package.json test:scripts no longer names its extra files in the known form');
    return match[1].split(' ').filter(Boolean);
}

/** The test:scripts default file list of the checkout `cwd`, as its runner discovers it. */
export function discoverScriptSuiteFiles(cwd) {
    const prefix = `${cwd}/`;
    const discovered = discoverScriptTests(path.join(cwd, 'scripts')).map(file => file.slice(prefix.length));
    return [...discovered, ...scriptSuiteExtras(cwd)];
}
