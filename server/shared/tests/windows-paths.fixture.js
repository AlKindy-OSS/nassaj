/**
 * T-2255: a Windows disk for tests that run on Linux. `path`, `fs` and `process.platform` answer as on
 * Windows for the listed files and their folders: names match in any case and by their 8.3 short name,
 * and only the native real path returns the name that is on the disk.
 */
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const PATH_MEMBERS = ['resolve', 'join', 'dirname', 'basename', 'relative', 'isAbsolute', 'normalize', 'parse'];

function diskOf(files, shortNames, mapped) {
  const entries = new Map();
  for (const file of files) {
    for (let entry = file; !entries.has(entry.toLowerCase()); entry = path.win32.dirname(entry)) entries.set(entry.toLowerCase(), entry);
  }
  return (target) => {
    // The native real path of a mapped drive is its network path (`net use Z: \\localhost\C$`).
    const share = mapped[String(target).slice(0, 2).toUpperCase()];
    if (share) return share + String(target).slice(2);
    const longNames = String(target).split('\\').map((name) => shortNames[name.toUpperCase()] ?? name).join('\\');
    const entry = entries.get(longNames.toLowerCase());
    if (!entry) throw Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' });
    return entry;
  };
}

/** Until the test ends, this process sees a Windows disk with `files` and the `mapped` network drives. */
export function simulateWindows(t, { files, shortNames = {}, mapped = {}, home = 'C:\\Users\\me' }) {
  const onDisk = diskOf([home, ...files], shortNames, mapped);
  const asTyped = (target) => { onDisk(target); return target; };
  // The native call first: a mocked `realpathSync` hands its members on to the original.
  t.mock.method(fs.realpathSync, 'native', onDisk);
  t.mock.method(fs, 'realpathSync', asTyped);
  t.mock.method(fs, 'lstatSync', asTyped);
  t.mock.method(fsPromises, 'realpath', async (target) => onDisk(target));
  t.mock.method(os, 'homedir', () => home);
  t.mock.method(os, 'userInfo', () => ({ homedir: home }));
  for (const name of PATH_MEMBERS) t.mock.method(path, name, path.win32[name]);
  const { sep, delimiter } = path;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.assign(path, { sep: path.win32.sep, delimiter: path.win32.delimiter });
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    Object.assign(path, { sep, delimiter });
    Object.defineProperty(process, 'platform', platform);
    syncBuiltinESMExports();
  });
}
