/**
 * What this host can imitate of Windows for ADR-276 S3: the platform name, no `/proc`, no
 * descriptor of a directory, and no symbolic link for an ordinary user (only a junction). Path
 * separators, ACLs and real junctions stay for the CI runner, whose image allows every link.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

const PATCHED = [
    [fs, ['openSync', 'readFileSync', 'readlinkSync', 'readdirSync', 'opendirSync', 'lstatSync', 'statSync', 'createReadStream', 'symlinkSync']],
    [fsp, ['open', 'readFile', 'readlink', 'readdir', 'opendir', 'lstat', 'stat', 'symlink']],
];

function refuseLinuxOnly(name, target, original, rest) {
    const text = String(target);
    if (name.startsWith('symlink')) {
        if (rest[1] === 'junction') return;
        throw Object.assign(new Error(`EPERM: operation not permitted, symlink '${text}' -> '${rest[0]}'`), { code: 'EPERM' });
    }
    if (text === '/proc' || text.startsWith('/proc/')) {
        throw Object.assign(new Error(`ENOENT: simulated Windows has no ${text}`), { code: 'ENOENT' });
    }
    if ((name === 'open' || name === 'openSync') && original(text, { throwIfNoEntry: false })?.isDirectory()) {
        throw Object.assign(new Error(`EISDIR: simulated Windows cannot open the directory ${text}`), { code: 'EISDIR' });
    }
}

/** Run `work` as if on Windows, then put this process back. */
export async function onSimulatedWindows(work) {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const lstatSync = fs.lstatSync.bind(fs);
    const originals = PATCHED.flatMap(([owner, names]) => names.map((name) => [owner, name, owner[name]]));
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    for (const [owner, name, original] of originals) {
        const isPromise = owner === fsp;
        owner[name] = (target, ...rest) => {
            try {
                refuseLinuxOnly(name, target, lstatSync, rest);
            } catch (error) {
                if (isPromise) return Promise.reject(error);
                throw error;
            }
            return original.call(owner, target, ...rest);
        };
    }
    syncBuiltinESMExports();
    try {
        return await work();
    } finally {
        for (const [owner, name, original] of originals) owner[name] = original;
        syncBuiltinESMExports();
        Object.defineProperty(process, 'platform', platform);
    }
}
