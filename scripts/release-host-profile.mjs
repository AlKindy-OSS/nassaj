#!/usr/bin/env node
/**
 * Maintainer helper (ADR-265 D2): `--suggest` prints a draft HOST_LAYOUTS entry for this host from
 * `ld.so --list`. Output is for human review only; nothing at runtime reads it. Libraries that are
 * only dlopen()ed (Debian's libresolv, libutil, librt) never appear here and must be added by review.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

import { observedHostKey, releaseHostProfile } from './lib/release-host-profile.mjs';

const LOADERS = Object.freeze({ x86_64: '/lib64/ld-linux-x86-64.so.2', aarch64: '/lib/ld-linux-aarch64.so.1' });
const TOOLS = Object.freeze(['/usr/bin/env', '/usr/bin/tar', '/usr/bin/gzip']);

/** Library paths the dynamic loader resolves for one executable, without running its code. */
function loadedLibraries(loader, executable) {
    const output = execFileSync(loader, ['--list', executable], { encoding: 'utf8', timeout: 10_000,
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
    return [...output.matchAll(/(?:=>\s+)?(\/\S+)\s+\(0x/g)].map(match => match[1]);
}

/** The release Node if the profile trusts it; otherwise the reason, so the draft still prints. */
function releaseNode() {
    try { return { path: releaseHostProfile().node }; } catch (error) { return { error: error.message }; }
}

function suggest() {
    const loader = LOADERS[os.machine()];
    if (!loader) throw Error(`no known dynamic loader for ${os.machine()}`);
    const node = releaseNode(), shell = fs.realpathSync('/bin/sh');
    const executables = [...TOOLS, shell, ...(node.path ? [node.path] : [])];
    const libraries = [...new Set(executables.flatMap(file => loadedLibraries(loader, file)))].sort();
    const entries = [...TOOLS.map(file => ({ namespacePath: file, hostPath: file })), { namespacePath: '/bin/sh', hostPath: shell },
        ...libraries.map(file => ({ namespacePath: file, hostPath: file }))];
    const libc = libraries.find(file => file.endsWith('/libc.so.6'));
    return { key: observedHostKey(), libraryDirectory: libc ? libc.replace(/\/libc\.so\.6$/, '') : null,
        shell: '/bin/sh', pythonCandidate: '/usr/bin/python3', node, os: entries,
        note: 'Draft only. Add dlopen()ed libraries by review (e.g. libresolv, libutil, librt) and prove it with a namespace build.' };
}

if (process.argv.length !== 3 || process.argv[2] !== '--suggest') {
    process.stderr.write('usage: release-host-profile.mjs --suggest\n');
    process.exit(2);
}
process.stdout.write(`${JSON.stringify(suggest(), null, 2)}\n`);
