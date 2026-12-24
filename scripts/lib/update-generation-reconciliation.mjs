// Keep the atomic generation exchange in a leaf understood by the 2.4.0.6 updater (B-2220).
import { spawnSync } from 'node:child_process';
import path from 'node:path';

/** Pure generation decisions, shared by sealed OID control and source activation. */
export const UPDATE_GENERATION_NAMES = Object.freeze(['nodeModules', 'server', 'client']);

/** Classify both sides independently of an exchange receipt, including a lost receipt. */
export function classifyGenerationExchange({ previous, target, live, candidate }) {
    const valid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    if (![previous, target, live, candidate].every(valid)) return 'manual';
    if (previous === target) return live === previous && candidate === target ? 'identical' : 'manual';
    if (live === previous && candidate === target) return 'pending';
    if (live === target && candidate === previous) return 'exchanged';
    return 'manual';
}

/** Produce a closed, ordered plan; callers still own locks, durable intents and effects. */
export function reconcileUpdateGenerations({ generationNames, generations, direction, databaseState }) {
    if (JSON.stringify(generationNames) !== JSON.stringify(UPDATE_GENERATION_NAMES)
        || !generations || Object.keys(generations).sort().join(',') !== 'client,nodeModules,server'
        || !['forward', 'rollback'].includes(direction)
        || !['PRE_CANDIDATE', 'UNKNOWN', 'TARGET_VERIFIED'].includes(databaseState)) {
        return Object.freeze({ state: 'manual', reason: 'generation_contract_invalid', steps: [] });
    }
    if (direction === 'rollback' && databaseState !== 'PRE_CANDIDATE') {
        return Object.freeze({ state: 'manual', reason: 'database_downgrade_forbidden', steps: [] });
    }
    const names = direction === 'forward' ? UPDATE_GENERATION_NAMES : [...UPDATE_GENERATION_NAMES].reverse();
    const steps = names.map(name => {
        const position = classifyGenerationExchange(generations[name] || {});
        const exchange = direction === 'forward' ? position === 'pending' : position === 'exchanged';
        return Object.freeze({ name, position, operation: exchange ? 'exchange' : 'attest' });
    });
    if (steps.some(step => step.position === 'manual')) {
        return Object.freeze({ state: 'manual', reason: 'generation_identity_unknown', steps: [] });
    }
    // UNKNOWN permits verification of an already installed target, never new exchanges.
    if (databaseState !== 'PRE_CANDIDATE' && steps.some(step => step.operation === 'exchange')) {
        return Object.freeze({ state: 'manual', reason: 'database_unknown_partial_generation', steps: [] });
    }
    return Object.freeze({ state: 'verified', direction, steps: Object.freeze(steps) });
}

/**
 * The one atomic exchange of two existing paths, and its capability probe (ADR-156 م-2, T-2267).
 *
 * `mv --exchange --no-copy` needs GNU coreutils 9.5, and Ubuntu 24.04 ships 9.4. There the same
 * kernel call, renameat2(RENAME_EXCHANGE), is made through Perl: perl-base is an essential package
 * on Debian and Ubuntu, and Node has no binding for it. Both transports either swap the two paths
 * in one step or change nothing. There is deliberately no copy or multi-rename fallback.
 *
 * This stays a leaf module whose only dependencies are Node built-ins: the server process, the
 * atomic build scripts, the update runtime bundle and the OID control capsule all carry it, and a
 * release node with pruned devDependencies must still be able to load it.
 */
const PERL = '/usr/bin/perl';
/** renameat2 has a different number on each architecture; a wrong one would be another syscall. */
const RENAMEAT2 = Object.freeze({ x64: 316, arm64: 276 });
// AT_FDCWD is -100 and RENAME_EXCHANGE is 2. The paths arrive as arguments, never as program text.
const PERL_EXCHANGE = 'my ($number, $left, $right) = @ARGV; '
    + 'exit 0 if syscall($number + 0, -100, $left, -100, $right, 2) == 0; '
    + 'print STDERR "renameat2 exchange failed: errno ", $! + 0, " ($!)\\n"; exit 1;';

/** What a host needs, for every message that refuses one. */
export const ATOMIC_EXCHANGE_REQUIREMENT = 'Atomic exchange needs GNU mv with --exchange and --no-copy (coreutils 9.5 or newer),'
    + ' or /usr/bin/perl on Linux x64 or arm64.';

function refusal(code, message) { return Object.assign(new Error(message), { code }); }

function assertExchangePaths(left, right) {
    for (const value of [left, right]) {
        if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
            throw refusal('atomic_exchange_path_invalid', 'Atomic exchange paths must be absolute.');
        }
    }
    if (path.resolve(left) === path.resolve(right)) {
        throw refusal('atomic_exchange_path_invalid', 'Atomic exchange paths must differ.');
    }
}

function mvSupportsExchange(mv) {
    const help = spawnSync(mv, ['--help'], { encoding: 'utf8', timeout: 5000 });
    return help.status === 0 && help.stdout.includes('--exchange') && help.stdout.includes('--no-copy');
}

function perlExchange(left, right, { perl = PERL, platform = process.platform, arch = process.arch, syscalls = RENAMEAT2 }) {
    if (platform !== 'linux' || !Object.hasOwn(syscalls, arch)) {
        throw refusal('atomic_exchange_unsupported', ATOMIC_EXCHANGE_REQUIREMENT);
    }
    return { command: perl, args: ['-e', PERL_EXCHANGE, '--', String(syscalls[arch]), left, right] };
}

/**
 * Choose the program and argument array that exchange two existing absolute paths atomically.
 * For a caller that launches it itself; never pass the result through a shell.
 * @param {string} left
 * @param {string} right
 * @param {{mv?: string, perl?: string, platform?: string, arch?: string, syscalls?: Record<string, number>}} [host]
 * @returns {{command: string, args: string[]}}
 * @throws when a path is not absolute, or the host has neither transport.
 */
export function atomicExchangeCommand(left, right, host = {}) {
    assertExchangePaths(left, right);
    const mv = host.mv ?? 'mv';
    if (mvSupportsExchange(mv)) return { command: mv, args: ['--exchange', '--no-copy', '-T', left, right] };
    return perlExchange(left, right, host);
}

/**
 * Exchange two existing absolute paths atomically and report like `spawnSync`. A refusal before
 * launch is a result too (`status: null`, with `error` and `stderr`), so each caller keeps its own
 * error. Durability stays with the caller: nothing here calls fsync.
 * @param {string} left
 * @param {string} right
 * @param {object} [settings] `run` replaces spawnSync, `options` are its options, the rest is the host.
 */
export function exchangePaths(left, right, { run = spawnSync, options = {}, ...host } = {}) {
    let chosen;
    try {
        chosen = atomicExchangeCommand(left, right, host);
    } catch (error) {
        return { status: null, signal: null, stdout: '', stderr: error.message, error };
    }
    return run(chosen.command, chosen.args, { encoding: 'utf8', ...options });
}

/**
 * Report whether this host can exchange two paths atomically. The Perl transport is proven by a
 * real call on paths that cannot exist: ENOENT means the kernel offers renameat2 to this process,
 * anything else (no Perl, ENOSYS, a seccomp refusal) means it does not.
 */
export function supportsAtomicExchange(host = {}) {
    if (mvSupportsExchange(host.mv ?? 'mv')) return true;
    try {
        const { command, args } = perlExchange('/proc/nassaj-absent/left', '/proc/nassaj-absent/right', host);
        const probe = spawnSync(command, args, { encoding: 'utf8', timeout: 5000 });
        return probe.status === 1 && /\berrno 2 /.test(probe.stderr);
    } catch {
        return false;
    }
}
