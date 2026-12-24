// upgrade-path-synthetic-release.mjs — releases the upgrade-path gate makes up in its sandbox remote.
//
// The gate needs releases nobody published: the healthy NEXT release the candidate
// updates to (ADR-204 S0), and releases that cannot start (ADR-283 S0). Both are the
// candidate's tree with package.json's version bumped, committed with git plumbing in
// the bare remote only (no checkout). A broken one also carries one fault in
// server/index.js; everything else is the candidate's real code.

import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

import { git } from './upgrade-path-gate-git.mjs';

/** The release file every broken release changes (its application entry). */
export const FAULT_SOURCE_FILE = 'server/index.js';
/** Written next to the sandbox database by the fault, just before it throws. */
export const FAULT_MARKER_FILE = 'upgrade-gate-fault.json';
/** The sandbox database as the migration fault left it (an online copy). */
export const FAULT_DATABASE_COPY = 'upgrade-gate-fault.sqlite';
/** The table the migration fault adds, as a candidate's migration would. */
export const FAULT_TABLE = 'upgrade_gate_new_release';

/** Code that records the fault durably, then throws. */
function faultCode(name) {
    return `fs.writeFileSync(path.join(path.dirname(process.env.DATABASE_PATH), '${FAULT_MARKER_FILE}'), `
        + `JSON.stringify({ fault: '${name}', pid: process.pid, at: Date.now() }));\n`
        + `throw new Error('UPGRADE_GATE_FAULT_${name.toUpperCase()}');\n`;
}

/**
 * The faults a broken release can carry. `anchor` must match exactly once.
 *   load       every module is evaluated, then the entry throws instead of starting
 *   migration  the migrations run, the release writes to the database, then throws
 */
const FAULTS = Object.freeze({
    load: { anchor: /^startServer\(\);\n/gm, inject: () => faultCode('load') },
    migration: {
        anchor: /^ *await initializeDatabase\(.*\);\n/gm,
        inject: (line) => `${line}getConnection().exec("CREATE TABLE ${FAULT_TABLE} (id INTEGER PRIMARY KEY, note TEXT)");\n`
            + `getConnection().exec("INSERT INTO ${FAULT_TABLE} (note) VALUES ('written by the new release')");\n`
            + `getConnection().prepare('VACUUM INTO ?').run(`
            + `path.join(path.dirname(process.env.DATABASE_PATH), '${FAULT_DATABASE_COPY}'));\n${faultCode('migration')}`,
    },
});

/** Put one fault into the application entry; a moved anchor fails the gate, never skips the fault. */
export function injectFault(source, fault) {
    const { anchor, inject } = FAULTS[fault] ?? {};
    if (!anchor) throw new Error(`upgrade-path gate: unknown fault ${fault}`);
    const found = source.match(anchor)?.length ?? 0;
    if (found !== 1) {
        throw new Error(`upgrade-path gate: the ${fault} fault needs its anchor once in ${FAULT_SOURCE_FILE}, found ${found}`);
    }
    return source.replace(anchor, (line) => inject(line));
}

/**
 * Commit a made-up release in the bare remote: `candidateCommit`'s tree with the
 * version bumped and, when asked, one fault. `parent` defaults to the candidate.
 * package-lock.json keeps the candidate's bytes on purpose: the npm shim needs them.
 */
export function commitSyntheticRelease({ bare, candidateCommit, version, parent = candidateCommit, fault = null }) {
    const manifest = JSON.parse(git(bare, ['show', `${candidateCommit}:package.json`]));
    manifest.version = version;
    const files = { 'package.json': `${JSON.stringify(manifest, null, 2)}\n` };
    if (fault) {
        files[FAULT_SOURCE_FILE] = injectFault(
            git(bare, ['show', `${candidateCommit}:${FAULT_SOURCE_FILE}`], { trim: false }), fault);
    }
    const index = path.join(bare, 'gate-index');
    const env = { GIT_INDEX_FILE: index };
    git(bare, ['read-tree', candidateCommit], { env });
    for (const [file, input] of Object.entries(files)) {
        const mode = git(bare, ['ls-tree', candidateCommit, '--', file]).split(' ')[0];
        const blob = git(bare, ['hash-object', '-w', '--stdin'], { input });
        git(bare, ['update-index', '--cacheinfo', `${mode},${blob},${file}`], { env });
    }
    const tree = git(bare, ['write-tree'], { env });
    rmSync(index, { force: true });
    return git(bare, ['commit-tree', tree, '-p', parent, '-m', `chore(release): synthetic ${version}`]);
}

/** Point main of the bare remote at a commit and tag it as an annotated release. */
export function publishRelease(bare, { commit, tag }) {
    git(bare, ['update-ref', 'refs/heads/main', commit]);
    git(bare, ['tag', '-a', '-f', tag, commit, '-m', `upgrade-path gate ${tag}`]);
}

/** The fault record a broken release left in the data directory, or null before it threw. */
export function readFaultMarker(dataDirectory) {
    try { return JSON.parse(readFileSync(path.join(dataDirectory, FAULT_MARKER_FILE), 'utf8')); } catch { return null; }
}
