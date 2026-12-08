#!/usr/bin/env node
// release-npm10-install-gate.mjs — B-1905 release gate.
//
// Fleet nodes run the in-app update on Node 22, whose bundled npm is 10. The
// candidate build there runs `npm ci --include=dev` (lifecycle scripts on) and then
// `npm ls --all --json` (scripts/lib/candidate-build-steps.mjs). npm 11 on the
// release host tolerates tree states that npm 10 rejects with ELSPROBLEMS, so the
// releases since 2.3.3.5 shipped an update that failed on every Node 22 node.
// This gate replays that exact install under npm 10 on a clean archive of the ref.
//
// Usage: node scripts/release-npm10-install-gate.mjs --work <dir> [--ref <sha>]
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dependencyEnvironment } from './lib/candidate-build-steps.mjs';

export const NPM10_SPEC = 'npm@10';
const TMPFS_PREFIXES = ['/tmp', '/dev/shm'];
const OUTPUT_LIMIT = 64 * 1024 * 1024;

/**
 * Parse CLI flags. The work dir holds a full install, so it may not live in tmpfs.
 * @param {string[]} argv
 * @returns {{ref:string, workDir:string}}
 */
export function parseArgs(argv) {
    const options = { ref: 'HEAD', workDir: '' };
    for (let index = 0; index < argv.length; index += 2) {
        const [flag, value] = [argv[index], argv[index + 1]];
        if (flag === '--ref' && value) options.ref = value;
        else if (flag === '--work' && value) options.workDir = path.resolve(value);
        else throw new Error(`unknown or incomplete flag: ${flag}`);
    }
    if (!options.workDir) throw new Error('--work <dir> is required');
    if (TMPFS_PREFIXES.some(prefix => options.workDir === prefix || options.workDir.startsWith(`${prefix}/`))) {
        throw new Error(`--work must not be in tmpfs (${options.workDir}); use /var/tmp or the release work root`);
    }
    return options;
}

/** Default runner: synchronous spawn with captured output. */
function spawnRun(cmd, args, opts = {}) {
    return spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: OUTPUT_LIMIT, ...opts });
}

function must(result, label) {
    if (result?.status === 0) return result;
    const tail = String(result?.stderr || result?.error?.message || '').trim().split('\n').slice(-5).join('\n');
    throw new Error(`${label} (exit ${result?.status ?? 'none'})${tail ? `:\n${tail}` : ''}`);
}

/** Extract npm ls problem lines from its JSON output; fall back to stderr. */
function lsProblems(result) {
    try {
        const problems = JSON.parse(result.stdout || '{}').problems;
        if (Array.isArray(problems) && problems.length) return problems;
    } catch { /* npm printed no JSON; stderr carries the reason */ }
    return [String(result.stderr || 'npm ls failed without a reported problem').trim()];
}

/**
 * Archive `ref`, install npm 10 beside it, then run the candidate build's
 * `npm ci --include=dev` and `npm ls --all --json` with that npm. Throws on any
 * failure; always removes the scratch work dir.
 * @param {{sourceRoot:string, ref:string, workDir:string, run?:Function, log?:Function, env?:object}} options
 * @returns {{npmVersion:string}}
 */
export function runNpm10InstallGate({ sourceRoot, ref, workDir, run = spawnRun, log = console.log, env = process.env }) {
    const tree = path.join(workDir, 'tree');
    const npmDir = path.join(workDir, 'npm10');
    const cli = path.join(npmDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const installEnv = dependencyEnvironment(env);
    try {
        must(run('rm', ['-rf', workDir]), 'clear the npm 10 gate work dir');
        must(run('mkdir', ['-p', tree, npmDir]), 'create the npm 10 gate work dir');
        const tarball = path.join(workDir, 'tree.tar');
        must(run('git', ['-C', sourceRoot, 'archive', '--format=tar', '-o', tarball, ref]), `archive ${ref}`);
        must(run('tar', ['-xf', tarball, '-C', tree]), 'unpack the archived tree');
        must(run('npm', ['install', '--prefix', npmDir, NPM10_SPEC, '--no-audit', '--no-fund', '--ignore-scripts'],
            { env: installEnv }), `install ${NPM10_SPEC}`);
        const npmVersion = String(must(run(process.execPath, [cli, '-v'], { env: installEnv }), 'npm 10 -v').stdout).trim();
        if (!npmVersion.startsWith('10.')) throw new Error(`expected npm 10, got ${npmVersion}`);
        log(`npm ${npmVersion} on node ${process.version}: npm ci --include=dev in a clean archive of ${ref}`);
        must(run(process.execPath, [cli, 'ci', '--include=dev', '--no-audit', '--no-fund'], { cwd: tree, env: installEnv }),
            'npm 10 ci failed');
        const ls = run(process.execPath, [cli, 'ls', '--all', '--json'], { cwd: tree, env: installEnv });
        if (ls?.status !== 0) {
            throw new Error(`npm 10 dependency tree is invalid (npm ls --all exit ${ls?.status}); the in-app update `
                + `would fail at candidate build:\n  ${lsProblems(ls).join('\n  ')}`);
        }
        log(`npm ${npmVersion}: npm ci and npm ls --all passed`);
        return { npmVersion };
    } finally {
        run('rm', ['-rf', workDir]);
    }
}

function main(argv) {
    const { ref, workDir } = parseArgs(argv);
    const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    runNpm10InstallGate({ sourceRoot, ref, workDir });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        main(process.argv.slice(2));
    } catch (error) {
        console.error(`npm 10 install gate FAILED: ${error.message}`);
        process.exitCode = 1;
    }
}
