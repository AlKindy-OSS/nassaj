/**
 * What this host can imitate of Windows for ADR-276 S3: the platform name, no `/proc`, and no
 * descriptor of a directory. Path separators, ACLs and junctions stay for the CI runner.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

const PATCHED = [
    [fs, ['openSync', 'readFileSync', 'readlinkSync', 'readdirSync', 'opendirSync', 'lstatSync', 'statSync', 'createReadStream']],
    [fsp, ['open', 'readFile', 'readlink', 'readdir', 'opendir', 'lstat', 'stat']],
];

function refuseLinuxOnly(name, target, original) {
    const text = String(target);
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
                refuseLinuxOnly(name, target, lstatSync);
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
