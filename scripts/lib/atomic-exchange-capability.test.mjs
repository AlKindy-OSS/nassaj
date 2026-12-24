import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
    ATOMIC_EXCHANGE_REQUIREMENT, atomicExchangeCommand, exchangePaths, supportsAtomicExchange,
} from './atomic-exchange-capability.mjs';
import { exchangeDirectories } from '../server-build-atomic.mjs';
import { assertExchangeSupport, promoteWithExchange } from '../client-build-atomic.mjs';

const root = path.resolve(import.meta.dirname, '../..');

/** A scratch directory plus an `mv` that behaves like coreutils 9.4: --no-copy (since 9.2), but no --exchange (9.5). */
function scratch(t) {
    const directory = fs.mkdtempSync(path.join('/var/tmp', 'atomic-exchange-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const bin = path.join(directory, 'bin');
    fs.mkdirSync(bin);
    const mv = path.join(bin, 'mv');
    fs.writeFileSync(mv, `#!/bin/sh
printf '%s\\n' "$1" >> '${directory}/mv-calls'
if [ "$1" = --help ]; then echo 'Usage: mv [OPTION]... SOURCE DEST'; echo '      --no-copy'; echo '  -T, --no-target-directory'; exit 0; fi
echo "mv: unrecognized option '$1'" >&2
exit 1
`, { mode: 0o755 });
    return { directory, bin, mv };
}

/** Make bare `mv` resolve to the coreutils 9.4 stand-in for one test. */
function useOldMv(t, bin) {
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous}`;
    t.after(() => { process.env.PATH = previous; });
}

function tree(directory, value) {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'value'), value);
    return fs.statSync(directory).ino;
}

const valueOf = (directory) => fs.readFileSync(path.join(directory, 'value'), 'utf8');

test('an mv without --exchange still swaps two directories by identity, through Perl', (t) => {
    const { directory, bin } = scratch(t);
    useOldMv(t, bin);
    const left = path.join(directory, 'left'), right = path.join(directory, 'right');
    const inodes = [tree(left, 'L'), tree(right, 'R')];
    assert.equal(supportsAtomicExchange(), true);
    assert.equal(atomicExchangeCommand(left, right).command, '/usr/bin/perl');
    const result = exchangePaths(left, right);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual([fs.statSync(right).ino, fs.statSync(left).ino], inodes);
    assert.deepEqual([valueOf(left), valueOf(right)], ['R', 'L']);
    assert.deepEqual(new Set(fs.readFileSync(path.join(directory, 'mv-calls'), 'utf8').trim().split('\n')),
        new Set(['--help']), 'the old mv is only probed, never asked to move');
});

test('the fallback swaps two regular files', (t) => {
    const { directory, mv } = scratch(t);
    const left = path.join(directory, 'left'), right = path.join(directory, 'right');
    fs.writeFileSync(left, 'L'); fs.writeFileSync(right, 'R');
    assert.equal(exchangePaths(left, right, { mv }).status, 0);
    assert.deepEqual([fs.readFileSync(left, 'utf8'), fs.readFileSync(right, 'utf8')], ['R', 'L']);
});

test('an mv that supports the exchange is used as before', (t) => {
    const { directory, mv } = scratch(t);
    fs.writeFileSync(mv, "#!/bin/sh\necho '--exchange --no-copy'\n", { mode: 0o755 });
    const left = path.join(directory, 'left'), right = path.join(directory, 'right');
    assert.deepEqual(atomicExchangeCommand(left, right, { mv }),
        { command: mv, args: ['--exchange', '--no-copy', '-T', left, right] });
});

test('a missing target fails and leaves the other side untouched', (t) => {
    const { directory, mv } = scratch(t);
    const left = path.join(directory, 'left'), absent = path.join(directory, 'absent');
    const inode = tree(left, 'L');
    for (const pair of [[left, absent], [absent, left]]) {
        const result = exchangePaths(...pair, { mv });
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /renameat2 exchange failed: errno 2 /);
    }
    assert.equal(fs.statSync(left).ino, inode);
    assert.equal(valueOf(left), 'L');
    assert.equal(fs.existsSync(absent), false);
});

test('a cross-filesystem exchange fails with no copy', (t) => {
    const { directory, mv } = scratch(t);
    if (!fs.existsSync('/dev/shm') || fs.statSync('/dev/shm').dev === fs.statSync(directory).dev) {
        t.skip('no second filesystem on this host');
        return;
    }
    const other = fs.mkdtempSync('/dev/shm/atomic-exchange-');
    t.after(() => fs.rmSync(other, { recursive: true, force: true }));
    const left = path.join(directory, 'left'), right = path.join(other, 'right');
    const inodes = [tree(left, 'L'), tree(right, 'R')];
    const result = exchangePaths(left, right, { mv });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /errno 18 /);
    assert.deepEqual([fs.statSync(left).ino, fs.statSync(right).ino], inodes);
    assert.deepEqual([valueOf(left), valueOf(right)], ['L', 'R']);
});

test('hostile path characters stay literal', (t) => {
    const { directory, mv } = scratch(t);
    const names = ["a b'c\"d", '$(touch pwned)`touch pwned`', '-e; touch pwned |', 'سطر\nجديد', '%s\\n@ARGV$!'];
    for (const [index, name] of names.entries()) {
        const left = path.join(directory, String(index), name), right = path.join(directory, String(index), 'right');
        tree(left, 'L'); tree(right, 'R');
        const result = exchangePaths(left, right, { mv, options: { cwd: directory } });
        assert.equal(result.status, 0, `${name}: ${result.stderr}`);
        assert.deepEqual([valueOf(left), valueOf(right)], ['R', 'L']);
    }
    assert.equal(fs.existsSync(path.join(directory, 'pwned')), false);
});

test('relative, empty, NUL and identical paths are refused before anything runs', (t) => {
    const { directory, mv } = scratch(t);
    const good = path.join(directory, 'good');
    const run = () => assert.fail('nothing may run');
    for (const pair of [['left', good], [good, './right'], ['', good], [good, `${good}\0x`], [undefined, good], [good, `${good}/`]]) {
        assert.throws(() => atomicExchangeCommand(...pair, { mv }), { code: 'atomic_exchange_path_invalid' });
        const result = exchangePaths(...pair, { mv, run });
        assert.equal(result.status, null);
        assert.equal(result.error.code, 'atomic_exchange_path_invalid');
        assert.equal(typeof (result.stderr || result.stdout).trim(), 'string');
    }
});

test('the syscall number follows the architecture and every other one is refused', (t) => {
    const { directory, mv } = scratch(t);
    const left = path.join(directory, 'left'), right = path.join(directory, 'right');
    const number = (arch) => atomicExchangeCommand(left, right, { mv, arch, platform: 'linux' }).args.at(-3);
    assert.equal(number('x64'), '316');
    assert.equal(number('arm64'), '276');
    const run = () => assert.fail('nothing may run');
    for (const target of [{ arch: 'arm' }, { arch: 'ia32' }, { arch: 'riscv64' }, { arch: 'constructor' }, { platform: 'darwin' }]) {
        assert.throws(() => atomicExchangeCommand(left, right, { mv, ...target }), { code: 'atomic_exchange_unsupported' });
        assert.equal(supportsAtomicExchange({ mv, ...target }), false);
        const result = exchangePaths(left, right, { mv, run, ...target });
        assert.equal(result.status, null);
        assert.equal(result.stderr, ATOMIC_EXCHANGE_REQUIREMENT);
    }
});

test('the probe reports an absent or blocked syscall as unsupported', (t) => {
    const { directory, mv } = scratch(t);
    // A syscall number the kernel does not have answers ENOSYS, as seccomp or an old kernel would.
    assert.equal(supportsAtomicExchange({ mv, syscalls: { [process.arch]: 9999 } }), false);
    assert.equal(supportsAtomicExchange({ mv, perl: path.join(directory, 'no-perl') }), false);
    assert.equal(supportsAtomicExchange({ mv }), true);
});

test('both atomic publishers promote on a host with the old mv', (t) => {
    const { directory, bin } = scratch(t);
    useOldMv(t, bin);
    const live = path.join(directory, 'app/dist'), staged = path.join(directory, 'app/staged');
    tree(live, 'old'); tree(staged, 'new');
    assertExchangeSupport(live, path.join(directory, 'app/generations'));
    promoteWithExchange(staged, live);
    assert.deepEqual([valueOf(live), valueOf(staged)], ['new', 'old']);
    exchangeDirectories(live, staged);
    assert.deepEqual([valueOf(live), valueOf(staged)], ['old', 'new']);
    assert.throws(() => exchangeDirectories(live, path.join(directory, 'absent')), /^Error: Atomic server exchange failed: renameat2/);
    assert.throws(() => promoteWithExchange(path.join(directory, 'absent'), live), /^Error: Atomic exchange failed: renameat2/);
});

test('no production script launches mv --exchange outside this helper', () => {
    const listed = spawnSync('git', ['grep', '-lE', "'--exchange', ?'--no-copy'", '--', 'scripts', 'server'],
        { cwd: root, encoding: 'utf8' });
    const production = listed.stdout.trim().split('\n').filter((file) => !/\.test\.|\/fixtures\//.test(file));
    assert.deepEqual(production, ['scripts/lib/update-generation-reconciliation.mjs']);
});
