/**
 * ADR-265 D1/A1.1: the verified release Node for release tooling (release.mjs, release-preflight, the
 * green worker, release-remote and green auto-start). Each orchestrating process resolves it once from
 * the host profile, in the initial user namespace, and passes it explicitly: phases run it by absolute
 * path, never `node` from PATH. Release tooling only; dual-use modules never import this file.
 */
import fs from 'node:fs';
import path from 'node:path';

import { verifiedReleaseNode } from './release-host-profile.mjs';
import { testRunIsTraced } from './test-report-guard.mjs';

/** Names a suite or npm script resolves from PATH; none may be shadowed ahead of the release Node. */
const NODE_TOOLS = Object.freeze(['node', 'npm', 'npx']);

/**
 * The release Node `{ path, sha256 }` for this orchestrating process. Refuses
 * (`release_orchestrator_node`) when this process itself runs another Node, so a run started with
 * fedora's PATH Node 22 stops before any phase. Refuses (`release_node_untraced`) a release Node on
 * which a test file that exits early still counts as passed (B-2178): the gates would trust its green.
 * @param {{verify?:Function, execPath?:string, realpath?:Function, version?:string}} [seams] test seams
 */
export function orchestratorReleaseNode({ verify = verifiedReleaseNode, execPath = process.execPath,
    realpath = fs.realpathSync, version = process.versions.node } = {}) {
    const node = verify();
    const running = realpath(execPath);
    if (running !== node.path) {
        throw new Error(`release_orchestrator_node: this process runs ${running}, not the release Node ${node.path}; `
            + `start it as ${node.path} <script>`);
    }
    if (!testRunIsTraced(version)) {
        throw new Error(`release_node_untraced: the release Node ${node.path} is ${version}; it cannot tell that a test `
            + 'file exited before its tests had finished. Update the release Node to 24.16 or later');
    }
    return node;
}

/**
 * The release Node path a phase context carries. A context without one is refused, so no phase can
 * fall back to `node` from PATH.
 * @param {{releaseNode?:{path?:string}}} ctx phase context
 */
export function releaseNodePath(ctx) {
    const file = ctx?.releaseNode?.path;
    if (typeof file !== 'string' || !path.isAbsolute(file)) {
        throw new Error('release_node_missing: the release context carries no verified release Node');
    }
    return file;
}

/** An earlier PATH entry that provides node, npm or npx before `directory` (or `directory` absent). */
function shadowed(entries, directory, exists) {
    const at = entries.indexOf(directory);
    if (at < 0) return true;
    return entries.slice(0, at).some(entry => NODE_TOOLS.some(name => exists(path.join(entry, name))));
}

/**
 * `env` with the release Node's directory ahead of every PATH entry that provides node, npm or npx
 * (ADR-265 S7: the suite PATH puts the profile Node directory first). When nothing shadows it, PATH
 * is returned unchanged: on Debian `/usr/bin` already wins, and reordering it would move unrelated
 * tools (gh, git) the release runs.
 * @param {NodeJS.ProcessEnv} env base environment
 * @param {string} nodePath verified release Node
 * @param {(file:string)=>boolean} [exists] test seam
 */
export function releaseNodeEnv(env, nodePath, exists = fs.existsSync) {
    if (typeof nodePath !== 'string' || !path.isAbsolute(nodePath)) throw new Error('release_node_missing: no release Node path');
    const directory = path.dirname(nodePath);
    const entries = (env.PATH ?? '').split(':').filter(Boolean);
    if (!shadowed(entries, directory, exists)) return { ...env };
    return { ...env, PATH: [directory, ...entries.filter(entry => entry !== directory)].join(':') };
}
