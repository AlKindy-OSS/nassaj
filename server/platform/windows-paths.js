/**
 * Comparing paths where one file has many names (T-2255). Windows opens the same file under another letter
 * case, its 8.3 short name (`GIT~1`), a trailing dot or space, a stream (`.env::$DATA`) or a `\\?\`, `\\.\`
 * or network prefix, so an access decision must not compare the text it was given. Elsewhere every
 * function is the plain comparison it replaces.
 */
import fs from 'node:fs';
import path from 'node:path';

/** The real path. On Windows only the native call returns the name on the disk: long, in its own case. */
export function realPathSync(target, platform = process.platform) {
    return platform === 'win32' ? fs.realpathSync.native(target) : fs.realpathSync(target);
}

/** True when `candidate` is `root` or lies below it; Windows compares without letter case. */
export function isPathInside(root, candidate, platform = process.platform) {
    if (platform !== 'win32') return candidate === root || candidate.startsWith(root.endsWith('/') ? root : `${root}/`);
    const relative = path.win32.relative(root, candidate);
    return relative !== '..' && !relative.startsWith('..\\') && !path.win32.isAbsolute(relative);
}

/** True when both texts name the same path; Windows compares without letter case. */
export function isSamePath(first, second, platform = process.platform) {
    return platform === 'win32' ? path.win32.relative(first, second) === '' : first === second;
}

/** The absolute Windows path without the streams and trailing dots and spaces that Windows ignores. */
export function plainWindowsPath(target) {
    const resolved = path.win32.resolve(target);
    const { root } = path.win32.parse(resolved);
    const names = resolved.slice(root.length).split('\\').map((name) => name.replace(/:[\s\S]*$/, '').replace(/[. ]+$/, ''));
    return path.win32.join(root, ...names);
}

/**
 * True when a Windows path uses a spelling that text checks cannot see through: a device or network prefix
 * (which includes `\\localhost\C$`), a stream, or a trailing dot or space. No file of a project needs one.
 */
export function isUnsafeWindowsPath(target, platform = process.platform) {
    if (platform !== 'win32') return false;
    const resolved = path.win32.resolve(target);
    return resolved.startsWith('\\\\') || !isSamePath(plainWindowsPath(resolved), resolved, platform);
}
