// upgrade-path-gate.mjs — the previous-release → candidate upgrade-path gate (B-1584).
//
// B-1583 shipped because no gate ran the PREVIOUS release's update code against
// the candidate: v2.3.1.0's writer added `previousRuntimeOid` to
// activation-action.json, its own command-board reader required exactly eight
// keys, and every button update from it failed at the governed safe restart.
//
// This gate builds one disk-backed sandbox and drives the real update code of
// two installed trees (the previous tag and the candidate) across the seam that
// separates them:
//
//   previous-writer                   previous tree's worker + updater stage the
//                                     candidate (see upgrade-path-probe.mjs)
//   previous-reader-before-restart    previous tree resolves the queued
//                                     safe-restart row (the old process executes it)
//   candidate-reader-after-restart    candidate tree resolves the same row
//   candidate-bootstrap-after-restart candidate's boot-time action read and
//                                     validateCandidate (the replacement process)
//   previous-activator                (ADR-252 M3) previous tree exchanges the three
//                                     generations as its in-gate activator does and
//                                     writes activation-receipt.json (old shape)
//   candidate-boot-of-previous-receipt candidate's post-boot verify of that receipt,
//                                     then its rollback, proven by full hashes
//   previous-server-exchanged-writer  previous tree stages the candidate on a second
//                                     node, for:
//   previous-server-exchanged-activator previous tree exchanges nodeModules and server
//                                     only: the `server_exchanged` receipt of
//                                     activators before T-1551
//   candidate-boot-of-server-exchanged candidate boots it: the boot client exchange
//                                     must hash in full (a stray file in the candidate
//                                     client is refused before any rename), then
//                                     exchange, verify and roll back
//   candidate-writer                  candidate tree stages the NEXT update
//   candidate-reader-next-update      candidate tree resolves its own action
//   candidate-bootstrap-next-update   candidate's boot-time read of its own action
//   previous-reader-of-candidate-action (advisory) the previous tree reads the
//                                     candidate writer's action: forward compat
//                                     for a manual downgrade, never blocking
//   candidate-activator               candidate tree exchanges its own staged action;
//                                     its receipt must keep every field of the
//                                     previous activator's receipt and
//                                     schemaVersion 1 (additive, invariant 9)
//   candidate-boot-of-candidate-receipt candidate boots and rolls back its own receipt
//   candidate-carried-writer          (ADR-257 S10) candidate stages the next update on
//                                     a third node, for:
//   candidate-carried-activator       candidate carries the live node_modules and
//                                     exchanges server and client only (`carried`)
//   candidate-boot-of-carried-receipt candidate boots that receipt: the carried tree
//                                     must still be the `carried` digest, then it
//                                     rolls back without moving node_modules
//   candidate-leaves                  (ADR-204 S0) the candidate, installed and
//                                     RUNNING under a sandbox pm2, updates to the
//                                     synthetic next release through the real
//                                     button path: HTTP, owner role, idle
//                                     detection, deferral, worker, activation,
//                                     pm2 restart, N+1 boot, `activated`
//                                     (upgrade-path-candidate-leaves.mjs)
//   return-after-load-failure,        (ADR-283 S0, B-2134) the previous release,
//   stop-after-migration-failure,     installed and running, updates to a release
//   return-with-edited-source         that cannot start; see upgrade-path-return-legs.mjs.
//                                     A leg joins the gate only once it is `enforced`.
//
// The sandbox: a bare "release remote" whose objects are borrowed read-only
// from the source repository (alternates), node clones on branch main whose
// `origin` is a credential-free GitHub SSH URL and whose core.sshCommand is a
// local transport shim (the updater composes a node's own sshCommand, so the
// previous release's code runs unmodified), private HOME/TMPDIR/database per
// leg, and no network or live path. Only the candidate-leaves and return legs run a process
// manager and bind a port: a private pm2 daemon (own PM2_HOME, unique app name)
// on a free loopback port that is never 3001 or 3004, with every health, origin
// and port variable the server and safe-restart.sh read set to that port (their
// defaults point at the live 3004). Nothing outside the sandbox is written; the
// source repository is only read.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statfsSync,
    writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LEAVES_LEG, runCandidateLeavesLeg } from './upgrade-path-candidate-leaves.mjs';
import { NEUTRAL_GIT_ENV, git } from './upgrade-path-gate-git.mjs';
import { RETURN_LEGS, runReturnLeg } from './upgrade-path-return-legs.mjs';
import { commitSyntheticRelease, publishRelease } from './upgrade-path-synthetic-release.mjs';
import { ensurePrivateDirectory, verifyTreeRoot } from './upgrade-path-trees.mjs';

export { git };

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROBE_FILE = path.join(HERE, 'upgrade-path-probe.mjs');
export const CANDIDATE_BUILD_WRAPPER = path.join(HERE, 'upgrade-path-candidate-build.mjs');
export const KNOWN_INCOMPATIBLE_FILE = path.join(HERE, '..', 'release-upgrade-path-known-incompatible.json');
const KNOWN_INCOMPATIBLE_SCHEMA = 'nassaj-upgrade-path-known-incompatible/v1';
const TMPFS_MAGIC = 0x01021994;
const VERSION_PATTERN = /^\d+\.\d+\.\d+\.\d+$/;
const SHA40 = /^[0-9a-f]{40}$/;
const PROBE_TIMEOUT_MS = 5 * 60 * 1000;
// A neutral, non-existent release source: the transport shim serves it locally.
export const GATE_REMOTE = Object.freeze({ host: 'github.com', path: 'nassaj-upgrade-gate/nassaj.git' });
const GATE_REMOTE_URL = `git@${GATE_REMOTE.host}:${GATE_REMOTE.path}`;
/** The NASSAJ_RELEASE_SOURCE a sandbox node is configured with (served by the shim). */
const GATE_RELEASE_SOURCE = `https://${GATE_REMOTE.host}/${GATE_REMOTE.path.replace(/\.git$/, '')}`;

/** The legs, in execution order. `blocking: false` is reported, never fails the gate. */
export const LEGS = Object.freeze([
    { id: 'previous-writer', blocking: true },
    { id: 'previous-reader-before-restart', blocking: true },
    { id: 'candidate-reader-after-restart', blocking: true },
    { id: 'candidate-bootstrap-after-restart', blocking: true },
    { id: 'previous-activator', blocking: true },
    { id: 'candidate-boot-of-previous-receipt', blocking: true },
    { id: 'previous-server-exchanged-writer', blocking: true },
    { id: 'previous-server-exchanged-activator', blocking: true },
    { id: 'candidate-boot-of-server-exchanged', blocking: true },
    { id: 'candidate-writer', blocking: true },
    { id: 'candidate-reader-next-update', blocking: true },
    { id: 'candidate-bootstrap-next-update', blocking: true },
    { id: 'previous-reader-of-candidate-action', blocking: false },
    { id: 'candidate-activator', blocking: true },
    { id: 'candidate-boot-of-candidate-receipt', blocking: true },
    { id: 'candidate-carried-writer', blocking: true },
    { id: 'candidate-carried-activator', blocking: true },
    { id: 'candidate-boot-of-carried-receipt', blocking: true },
    { id: LEAVES_LEG, blocking: true },
    ...RETURN_LEGS.filter((leg) => leg.enforced).map(({ id }) => ({ id, blocking: true })),
]);

/** `--only` value: every in-process leg (no pm2, no port, no build). */
export const RECEIPT_ONLY = 'activation-receipt';
/** `--only` value: every return leg, enforced or not; one leg's id runs that leg alone (ADR-283). */
export const RETURN_ONLY = 'automatic-return';
const RETURN_LEG_IDS = Object.freeze(RETURN_LEGS.map((leg) => leg.id));
/** Every `--only` value that runs return legs. */
export const RETURN_SELECTIONS = Object.freeze([RETURN_ONLY, ...RETURN_LEG_IDS]);
/** Legs that drive a running sandbox node: never skippable, never excusable, reported with a timeline. */
const NODE_LEGS = new Set([LEAVES_LEG, ...RETURN_LEG_IDS]);
/** The generation names each activator leg exchanges. */
const ALL_GENERATIONS = Object.freeze(['nodeModules', 'server', 'client']);
const SERVER_EXCHANGED = Object.freeze(['nodeModules', 'server']);
const CARRIED = Object.freeze(['server', 'client']);

/**
 * Legs a known-incompatible entry may name: a blocking reader, never a writer,
 * and never a leg that drives a running node (ADR-204 S0, ADR-283).
 */
const EXCUSABLE_LEGS = new Set(LEGS.filter((leg) => leg.blocking && !leg.id.endsWith('-writer')
    && !leg.id.endsWith('-activator') && !NODE_LEGS.has(leg.id)).map((leg) => leg.id));

/** Bump the last numeric segment of a four-part version (2.3.1.3 -> 2.3.1.4). */
export function nextVersion(version) {
    if (!VERSION_PATTERN.test(version)) throw new Error(`not a four-part version: ${version}`);
    const parts = version.split('.');
    parts[3] = String(Number(parts[3]) + 1);
    return parts.join('.');
}

/** Refuse a tmpfs parent: the updater's own storage gate refuses it too (ADR-141). */
export function assertDiskBacked(directory) {
    if (Number(statfsSync(directory).type) === TMPFS_MAGIC) {
        throw new Error(`upgrade-path gate: ${directory} is tmpfs; use a disk-backed TMPDIR such as /var/tmp`);
    }
}

/** Create the private sandbox root (0700, realpath, disk-backed). */
export function createSandbox(parent) {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    assertDiskBacked(parent);
    const root = realpathSync(mkdtempSync(path.join(parent, 'upgrade-path-')));
    chmodSync(root, 0o700);
    for (const name of ['home', 'tmp', 'results', 'bin']) mkdirSync(path.join(root, name), { mode: 0o700 });
    // First on PATH: any ssh that bypasses the node's core.sshCommand shim is refused.
    writeFileSync(path.join(root, 'bin', 'ssh'), '#!/bin/sh\necho "upgrade-path gate: network ssh refused" >&2\nexit 255\n',
        { mode: 0o700 });
    // Likewise npm: the candidate build fakes npm in-process, so any real npm call is a leak.
    writeFileSync(path.join(root, 'bin', 'npm'), '#!/bin/sh\necho "upgrade-path gate: npm refused" >&2\nexit 1\n',
        { mode: 0o700 });
    return root;
}

/**
 * The ssh transport shim: serves only the gate's remote path from the local bare
 * repository, so git's real upload-pack protocol runs end to end with no network.
 */
export function sshShimScript(barePath) {
    const quoted = `'${barePath.replace(/'/g, `'\\''`)}'`;
    return `#!/bin/sh
# upgrade-path gate transport shim: never reaches a network.
for last in "$@"; do :; done
case "$last" in
  "git-upload-pack '${GATE_REMOTE.path}'"|"git-upload-pack '/${GATE_REMOTE.path}'") exec git-upload-pack ${quoted} ;;
esac
echo "upgrade-path gate shim refused: $last" >&2
exit 1
`;
}

/** Read the package.json version of a commit in the source repository. */
function versionAt(sourceRepo, commit) {
    return JSON.parse(git(sourceRepo, ['show', `${commit}:package.json`])).version;
}

/**
 * Build the bare release remote, borrowing the source repository's objects
 * read-only, and publish the candidate tag on main.
 */
export function prepareReleaseRemote({ sandbox, sourceRepo, candidateCommit, candidateVersion }) {
    const bare = path.join(sandbox, 'release-remote.git');
    git(sandbox, ['init', '-q', '--bare', bare]);
    const objects = path.resolve(sourceRepo, git(sourceRepo, ['rev-parse', '--git-common-dir']), 'objects');
    writeFileSync(path.join(bare, 'objects', 'info', 'alternates'), `${objects}\n`);
    publishRelease(bare, { commit: candidateCommit, tag: `v${candidateVersion}` });
    return bare;
}

/**
 * Seed the three live generations an installed node serves (git-ignored), each
 * stamped with the running release, so the readers' candidate validation sees
 * the same layout as on a real node. Their content is a stand-in, not a build.
 */
function seedLiveGenerations(node, { commit, version }) {
    for (const [directory, buildId] of [['dist', 'client'], ['dist-server', 'server'], ['node_modules', null]]) {
        const target = path.join(node, directory);
        mkdirSync(target, { recursive: true, mode: 0o700 });
        const provenance = { commit, version, buildId: buildId ? `${buildId}-${commit}` : null };
        writeFileSync(path.join(target, 'BUILD_PROVENANCE.json'), `${JSON.stringify(provenance)}\n`);
    }
}

/**
 * Clone one sandbox node on branch main at `commit`, with the gate remote and
 * shim; `seed: false` leaves the live generations to the caller (a real build).
 */
export function cloneNode({ sandbox, bare, name, commit, seed = true }) {
    const node = path.join(sandbox, name);
    git(sandbox, ['clone', '-q', '--shared', '--no-checkout', bare, node]);
    git(node, ['checkout', '-q', '-B', 'main', commit]);
    if (seed) {
        seedLiveGenerations(node, { commit, version: JSON.parse(readFileSync(path.join(node, 'package.json'), 'utf8')).version });
    }
    const shim = path.join(sandbox, 'ssh-shim.sh');
    if (!existsSync(shim)) writeFileSync(shim, sshShimScript(bare), { mode: 0o700 });
    git(node, ['remote', 'set-url', 'origin', GATE_REMOTE_URL]);
    git(node, ['config', 'core.sshCommand', shim]);
    git(node, ['config', 'ssh.variant', 'simple']);
    return node;
}

/** The allowlisted environment of one probe process (nothing operator-specific leaks). */
export function probeEnvironment({ sandbox, tree, database }) {
    const home = path.join(sandbox, 'home');
    const env = {
        PATH: `${path.join(sandbox, 'bin')}:${process.env.PATH || '/usr/local/bin:/usr/bin:/bin'}`,
        LANG: process.env.LANG || 'C.UTF-8',
        HOME: home, USERPROFILE: home, TMPDIR: path.join(sandbox, 'tmp'),
        CLAUDE_CONFIG_DIR: path.join(home, '.claude'), NASSAJ_HARNESS_DATA_HOME: path.join(sandbox, 'harness'),
        DATABASE_PATH: database, JWT_SECRET: randomBytes(32).toString('hex'),
        TSX_TSCONFIG_PATH: path.join(tree, 'server', 'tsconfig.json'),
        NASSAJ_RELEASE_SOURCE: GATE_RELEASE_SOURCE,
        ...NEUTRAL_GIT_ENV,
    };
    return env;
}

/** Spawn the probe inside `tree` and return its JSON verdict (crash → a failed verdict). */
export function runProbe({ sandbox, tree, database, spec, label, spawn = spawnSync }) {
    const specFile = path.join(sandbox, 'results', `${label}.spec.json`);
    const resultFile = path.join(sandbox, 'results', `${label}.result.json`);
    const full = { ...spec, treeRoot: tree, resultFile, candidateBuildWrapper: CANDIDATE_BUILD_WRAPPER };
    writeFileSync(specFile, `${JSON.stringify(full)}\n`, { mode: 0o600 });
    const run = spawn(process.execPath, ['--import', 'tsx', PROBE_FILE, specFile], {
        cwd: tree, env: probeEnvironment({ sandbox, tree, database }), encoding: 'utf8',
        timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024,
    });
    writeFileSync(path.join(sandbox, 'results', `${label}.log`), `${run.stdout || ''}${run.stderr || ''}`, { mode: 0o600 });
    if (existsSync(resultFile)) return JSON.parse(readFileSync(resultFile, 'utf8'));
    return { ok: false, code: run.signal ? 'upgrade_gate_probe_killed' : 'upgrade_gate_probe_crashed',
        detail: `exit ${run.status ?? run.signal}; log ${label}.log` };
}

/** Skip a leg whose prerequisite failed. */
const skipped = (because) => ({ ok: false, skipped: true, code: 'skipped', detail: `prerequisite ${because} failed` });

/**
 * One update across a node: `writerTree` stages `target` on a node clone at
 * `fromCommit`; the reader legs then run in order against that node and
 * database. A reader runs only when the leg named by its `after` (default: the
 * writer) passed; `extra` adds role fields to its spec.
 * @returns {Record<string, object>} the leg results keyed by leg id
 */
function updateLegs(ctx, { name, fromCommit, writerTree, writerLeg, target, readers }) {
    const node = cloneNode({ sandbox: ctx.sandbox, bare: ctx.bare, name, commit: fromCommit });
    const database = path.join(ctx.sandbox, `data-${name}`, 'db.sqlite');
    mkdirSync(path.dirname(database), { mode: 0o700 });
    const write = ctx.probe({ tree: writerTree, database, label: writerLeg, spec: {
        role: 'write', nodeRoot: node, targetVersion: target.version, loadedRuntimeCommit: fromCommit } });
    const legs = { [writerLeg]: write };
    for (const { leg, tree, role, extra = {}, after = writerLeg } of readers) {
        legs[leg] = legs[after]?.ok ? ctx.probe({ tree, database, label: leg, spec: {
            role, nodeRoot: node, rowId: write.rowId, transactionId: write.transactionId, expectedCommit: target.commit,
            ...extra } })
            : skipped(after);
    }
    return legs;
}

/** An activator leg, then the candidate's boot of the receipt it wrote (ADR-252 M3; carry: ADR-257). */
function receiptLegs(ctx, { activator, activatorTree, names, boot, proveFullHash, carry = false }) {
    return [
        { leg: activator, tree: activatorTree, role: 'activate', extra: carry ? { names, carry } : { names } },
        { leg: boot, tree: ctx.candidateRoot, role: 'boot', after: activator, extra: { proveFullHash } },
    ];
}

/**
 * Forward direction: the previous tree stages the candidate; the old process
 * reads the queued row before the restart, the candidate after it and at boot.
 * Then the old activator exchanges and the candidate boots its receipt; a
 * second node does the same with the `server_exchanged` receipt.
 */
function forwardLegs(ctx) {
    const target = { version: ctx.candidateVersion, commit: ctx.candidateCommit };
    const exchanged = updateLegs(ctx, {
        name: 'node-previous', fromCommit: ctx.previousCommit, writerTree: ctx.previousRoot, writerLeg: 'previous-writer',
        target,
        readers: [
            { leg: 'previous-reader-before-restart', tree: ctx.previousRoot, role: 'read' },
            { leg: 'candidate-reader-after-restart', tree: ctx.candidateRoot, role: 'read' },
            { leg: 'candidate-bootstrap-after-restart', tree: ctx.candidateRoot, role: 'bootstrap' },
            ...receiptLegs(ctx, { activator: 'previous-activator', activatorTree: ctx.previousRoot,
                names: ALL_GENERATIONS, boot: 'candidate-boot-of-previous-receipt', proveFullHash: false }),
        ],
    });
    const serverExchanged = updateLegs(ctx, {
        name: 'node-previous-server-exchanged', fromCommit: ctx.previousCommit, writerTree: ctx.previousRoot,
        writerLeg: 'previous-server-exchanged-writer', target,
        readers: receiptLegs(ctx, { activator: 'previous-server-exchanged-activator', activatorTree: ctx.previousRoot,
            names: SERVER_EXCHANGED, boot: 'candidate-boot-of-server-exchanged', proveFullHash: true }),
    });
    return { ...exchanged, ...serverExchanged };
}

/** Commit and publish the synthetic next release (candidate + version bump) on the gate remote. */
function publishNextRelease(ctx) {
    const version = nextVersion(ctx.candidateVersion);
    const commit = commitSyntheticRelease({ bare: ctx.bare, candidateCommit: ctx.candidateCommit, version });
    publishRelease(ctx.bare, { commit, tag: `v${version}` });
    return { version, commit };
}

/** The candidate-leaves leg against the published next release (ADR-204 S0). */
function candidateLeavesLeg(ctx, next) {
    const run = ctx.candidateLeaves || runCandidateLeavesLeg;
    return run({ sandbox: ctx.sandbox, bare: ctx.bare, cloneNode, candidateRoot: ctx.candidateRoot,
        candidateCommit: ctx.candidateCommit, candidateVersion: ctx.candidateVersion, next,
        releaseSource: GATE_RELEASE_SOURCE, leavesLimits: ctx.leavesLimits });
}

/**
 * Next-update direction: the candidate, once installed, stages a synthetic next
 * release and must read its own action; the previous tree's reading is reported
 * for forward compatibility only. Then the candidate, installed and running,
 * must actually leave itself for that release through the button path.
 */
async function nextUpdateLegs(ctx) {
    const next = publishNextRelease(ctx);
    const legs = updateLegs(ctx, {
        name: 'node-candidate', fromCommit: ctx.candidateCommit, writerTree: ctx.candidateRoot, writerLeg: 'candidate-writer',
        target: next,
        readers: [
            { leg: 'candidate-reader-next-update', tree: ctx.candidateRoot, role: 'read' },
            { leg: 'candidate-bootstrap-next-update', tree: ctx.candidateRoot, role: 'bootstrap' },
            { leg: 'previous-reader-of-candidate-action', tree: ctx.previousRoot, role: 'read' },
            ...receiptLegs(ctx, { activator: 'candidate-activator', activatorTree: ctx.candidateRoot,
                names: ALL_GENERATIONS, boot: 'candidate-boot-of-candidate-receipt', proveFullHash: false }),
        ],
    });
    const carried = updateLegs(ctx, {
        name: 'node-candidate-carried', fromCommit: ctx.candidateCommit, writerTree: ctx.candidateRoot,
        writerLeg: 'candidate-carried-writer', target: next,
        readers: receiptLegs(ctx, { activator: 'candidate-carried-activator', activatorTree: ctx.candidateRoot,
            names: CARRIED, boot: 'candidate-boot-of-carried-receipt', proveFullHash: false, carry: true }),
    });
    if (ctx.only === RECEIPT_ONLY) return { ...legs, ...carried };
    return { ...legs, ...carried, [LEAVES_LEG]: await candidateLeavesLeg(ctx, next),
        ...await returnLegs(ctx, RETURN_LEGS.filter((leg) => leg.enforced)) };
}

/** Run the given return legs one after the other, each in its own sub-sandbox (ADR-283). */
async function returnLegs(ctx, selected) {
    const run = ctx.returnLeg || runReturnLeg;
    const previousVersion = versionAt(ctx.sourceRepo, ctx.previousCommit);
    const brokenVersion = nextVersion(ctx.candidateVersion);
    const legs = {};
    for (const leg of selected) {
        legs[leg.id] = await run(leg, { ...ctx, prepareReleaseRemote, cloneNode, previousVersion, brokenVersion,
            repairedVersion: nextVersion(brokenVersion), releaseSource: GATE_RELEASE_SOURCE });
    }
    return legs;
}

/**
 * Invariant 9 (ADR-252 M3): the candidate's receipt stays schemaVersion 1 and
 * keeps every field the previous activator's receipt has (additive only).
 * A failure replaces the candidate-activator result.
 */
export function checkReceiptAdditive(legs) {
    const candidate = legs['candidate-activator'];
    if (!candidate?.ok) return legs;
    const previous = legs['previous-activator'];
    const receipt = candidate.receipt;
    const missing = previous?.ok ? (previous.receipt?.keys || []).filter((key) => !receipt?.keys?.includes(key)) : [];
    if (receipt?.schemaVersion === 1 && missing.length === 0) return legs;
    const detail = receipt?.schemaVersion !== 1 ? `receipt schemaVersion ${receipt?.schemaVersion}`
        : `receipt drops ${missing.join(', ')}`;
    return { ...legs, 'candidate-activator': { ok: false, code: 'upgrade_gate_receipt_not_additive', detail } };
}

/**
 * Validate the gate inputs before any sandbox work: both trees installed and
 * PROVEN to be their declared commits (clean checkout at HEAD, or a marked and
 * re-hashed archive tree), the candidate's version and the ancestry.
 */
function resolveInputs(options) {
    const { sourceRepo, previousTag, previousRoot } = options;
    const previousCommit = git(sourceRepo, ['rev-parse', '--verify', `${previousTag}^{commit}`]);
    if (!SHA40.test(previousCommit)) throw new Error(`upgrade-path gate: ${previousTag} is not a commit`);
    assertInstalledTree('previous', previousRoot, sourceRepo, previousCommit);
    const candidate = resolveCandidate(options);
    git(sourceRepo, ['merge-base', '--is-ancestor', previousCommit, candidate.candidateCommit]);
    return { previousCommit, ...candidate };
}

/** Require an installed tree that is proven to be `commit`. */
function assertInstalledTree(label, root, sourceRepo, commit) {
    if (!existsSync(path.join(root, 'node_modules', 'tsx'))) {
        throw new Error(`upgrade-path gate: the ${label} tree ${root} is not installed (npm ci --include=dev)`);
    }
    verifyTreeRoot({ root, sourceRepo, commit });
}

/** The candidate commit, its installed tree and its version. */
function resolveCandidate(options) {
    const { sourceRepo, candidateRoot, candidateCommit } = options;
    if (!SHA40.test(candidateCommit || '')) {
        throw new Error('upgrade-path gate: the candidate commit must be a full 40-hex commit id');
    }
    assertInstalledTree('candidate', candidateRoot, sourceRepo, candidateCommit);
    const candidateVersion = options.candidateVersion || versionAt(sourceRepo, candidateCommit);
    if (versionAt(sourceRepo, candidateCommit) !== candidateVersion) {
        throw new Error(`upgrade-path gate: ${candidateCommit} is not version ${candidateVersion}`);
    }
    return { candidateCommit, candidateVersion };
}

/** Create the sandbox and its release remote, run `body(ctx)`, and settle the sandbox. */
async function inSandbox(options, inputs, legIds, body) {
    ensurePrivateDirectory(options.workParent);
    const sandbox = createSandbox(options.workParent);
    let legs = null;
    try {
        const ctx = { ...options, ...inputs, sandbox };
        ctx.bare = prepareReleaseRemote({ sandbox, sourceRepo: options.sourceRepo, ...inputs });
        ctx.probe = ({ tree, database, label, spec }) => runProbe({ sandbox, tree, database, spec, label,
            spawn: options.spawn });
        legs = await body(ctx);
    } catch (error) {
        error.message = `${error.message} (sandbox kept: ${sandbox})`;
        throw error;
    }
    const kept = Boolean(options.keep || legIds.some((id) => !legs[id]?.ok));
    if (!kept) rmSync(sandbox, { recursive: true, force: true });
    return { sandbox, kept, legs };
}

/**
 * Run every leg and return the raw report (no verdict). The sandbox is removed
 * only when every leg passed and `keep` is unset; a failed leg or a thrown error
 * keeps it (its logs are the evidence) and names its path.
 * @returns {{sandbox:string, kept:boolean, previousTag:string, previousCommit:string,
 *   candidateCommit:string, candidateVersion:string, legs:Record<string, object>}}
 */
export async function runUpgradePathLegs(options) {
    const inputs = resolveInputs(options);
    const ids = LEGS.map((leg) => leg.id).filter((id) => options.only !== RECEIPT_ONLY || !NODE_LEGS.has(id));
    const run = await inSandbox(options, inputs, ids,
        async (ctx) => checkReceiptAdditive({ ...forwardLegs(ctx), ...await nextUpdateLegs(ctx) }));
    return { ...run, ...(options.only === RECEIPT_ONLY ? { only: ids } : {}), previousTag: options.previousTag, ...inputs };
}

/**
 * Run ONLY the candidate-leaves leg (no previous release involved): whether an
 * installed candidate can leave itself through the button path. Used to prove a
 * single tree, e.g. that v2.3.1.0 and v2.3.1.1 cannot (B-1583).
 * @returns {Promise<object>} a report whose `only` names the one leg
 */
export async function runCandidateLeavesOnly(options) {
    const inputs = resolveCandidate(options);
    const run = await inSandbox(options, inputs, [LEAVES_LEG], async (ctx) => ({
        [LEAVES_LEG]: await candidateLeavesLeg(ctx, publishNextRelease(ctx)),
    }));
    return { ...run, only: [LEAVES_LEG], previousTag: null, previousCommit: null, ...inputs };
}

/**
 * Run ONLY the return legs (`only` = RETURN_ONLY, or one leg's id), enforced or
 * not: each is blocking in its own report, so an unmet leg exits 1 (ADR-283).
 */
export async function runReturnLegsOnly(options) {
    const inputs = resolveInputs(options);
    const selected = RETURN_LEGS.filter((leg) => options.only === RETURN_ONLY || options.only === leg.id);
    const ids = selected.map((leg) => leg.id);
    const run = await inSandbox(options, inputs, ids, (ctx) => returnLegs(ctx, selected));
    return { ...run, only: ids, previousTag: options.previousTag, ...inputs };
}

/** Load and validate the recorded known-incompatible baselines. */
export function loadKnownIncompatible(file = KNOWN_INCOMPATIBLE_FILE) {
    const policy = JSON.parse(readFileSync(file, 'utf8'));
    if (policy?.schema !== KNOWN_INCOMPATIBLE_SCHEMA || !Array.isArray(policy.entries)) {
        throw new Error('upgrade-path gate: invalid known-incompatible policy file');
    }
    for (const entry of policy.entries) {
        if (!/^v\d+\.\d+\.\d+\.\d+$/.test(entry.baseline || '') || !SHA40.test(entry.baselineCommit || '')
            || !EXCUSABLE_LEGS.has(entry.leg) || !/^[a-z][a-z0-9_]{0,63}$/.test(entry.code || '')
            || typeof entry.bug !== 'string' || typeof entry.reason !== 'string') {
            throw new Error('upgrade-path gate: invalid known-incompatible entry');
        }
    }
    return policy.entries;
}

/**
 * Decide the gate. A blocking failure is excused only when it EXACTLY matches a
 * recorded known-incompatible entry (baseline tag, baseline commit, leg, code)
 * AND the owner acknowledged that baseline for this run. Anything else fails.
 * @returns {{verdict:'pass'|'known-incompatible-acknowledged'|'fail', failures:object[],
 *   excused:object[], unacknowledged:object[], advisories:object[], staleEntries:object[]}}
 */
export function decideUpgradePath(report, { knownIncompatible = [], acknowledged = [] } = {}) {
    const matches = (leg, result) => EXCUSABLE_LEGS.has(leg) && knownIncompatible.find((entry) => report.previousTag
        && entry.baseline === report.previousTag && entry.baselineCommit === report.previousCommit
        && entry.leg === leg && entry.code === result.code);
    const failures = [];
    const excused = [];
    const unacknowledged = [];
    const advisories = [];
    for (const { id, blocking } of reportLegs(report)) {
        const result = report.legs[id];
        if (result?.ok) continue;
        const finding = { leg: id, code: result?.code ?? 'missing', detail: result?.detail ?? null };
        if (!blocking) { advisories.push(finding); continue; }
        // A skipped reader is covered by its failed writer; a node leg is never
        // skippable, so a "skipped" result for it is a failure (ADR-204 S0).
        if (result?.skipped && !NODE_LEGS.has(id)) continue;
        const entry = matches(id, result || {});
        if (!entry) failures.push(finding);
        else if (acknowledged.includes(report.previousTag)) excused.push({ ...finding, bug: entry.bug });
        else unacknowledged.push({ ...finding, bug: entry.bug });
    }
    const staleEntries = knownIncompatible.filter((entry) => entry.baseline === report.previousTag
        && report.legs[entry.leg]?.ok);
    const verdict = failures.length || unacknowledged.length ? 'fail'
        : excused.length ? 'known-incompatible-acknowledged' : 'pass';
    return { verdict, failures, excused, unacknowledged, advisories, staleEntries };
}

/** The legs a report covers: the gate's, or those of an `--only` run (a return leg even before it is enforced). */
function reportLegs(report) {
    if (!report.only) return LEGS;
    const waiting = RETURN_LEGS.filter((leg) => !leg.enforced).map(({ id }) => ({ id, blocking: true }));
    return [...LEGS, ...waiting].filter((leg) => report.only.includes(leg.id));
}

/** The receipt facts of an activator or boot leg (ADR-252 M3). */
function receiptFacts(result) {
    if (result.receipt) return `receipt=${result.receipt.state} schemaVersion=${result.receipt.schemaVersion} path=${result.path}`;
    if (!result.receiptAfterBoot) return null;
    return `receipt ${result.receiptBefore.state}->${result.receiptAfterBoot.state}->${result.receiptAfterRollback.state}`
        + (result.fullHash ? ` fullHash=${result.fullHash}` : '');
}

/** The facts printed after one leg's state. */
function legFacts(result) {
    const seconds = (ms) => (Number.isFinite(ms) ? `${Math.round(ms / 1000)}s` : '?');
    return [result.actionKeys ? `keys=${result.actionKeys.length}` : null, receiptFacts(result),
        Number.isSafeInteger(result.registeredEffects) ? `effects=${result.registeredEffects}` : null,
        result.candidateBuilds ? `builder=${result.builder}` : null,
        result.timings ? `${result.from}->${result.to} update=${seconds(result.timings.updateMs)} `
            + `${result.timings.returnMs ? `settled=${seconds(result.timings.returnMs)} ` : ''}`
            + `${result.timings.offeredMs ? `offered=${seconds(result.timings.offeredMs)} ` : ''}`
            + `total=${seconds(result.timings.totalMs)}` : null].filter(Boolean).join(' ');
}

/** Human-readable report lines for the release log. */
export function formatUpgradePathReport(report, decision) {
    const target = `${report.candidateVersion} (${report.candidateCommit.slice(0, 12)})`;
    const lines = [report.only ? `upgrade-path gate (${report.only.join(', ')} only): ${target}`
        : `upgrade-path gate: ${report.previousTag} (${report.previousCommit.slice(0, 12)}) -> ${target}`];
    for (const { id, blocking } of reportLegs(report)) {
        const result = report.legs[id] || {};
        const state = result.ok ? 'ok' : result.skipped ? 'skipped' : `FAIL ${result.code}`;
        const facts = legFacts(result);
        lines.push(`  ${blocking ? '' : '(advisory) '}${id}: ${state}${facts ? ` ${facts}` : ''}`);
        if (NODE_LEGS.has(id) && !result.ok && result.detail) lines.push(`    detail: ${result.detail}`);
        if (NODE_LEGS.has(id) && result.timeline?.length) {
            lines.push(`    timeline: ${result.timeline.map((step) => `${step.at}s ${step.state}`).join(' > ')}`);
        }
    }
    for (const item of decision.excused) {
        lines.push(`  KNOWN-INCOMPATIBLE (owner acknowledged): ${item.leg} ${item.code} — ${item.bug}`);
    }
    for (const item of decision.unacknowledged) {
        lines.push(`  KNOWN-INCOMPATIBLE baseline ${report.previousTag}: ${item.leg} ${item.code} — ${item.bug}; `
            + `requires --acknowledge-upgrade-incompatible ${report.previousTag}`);
    }
    const waiting = report.only ? [] : RETURN_LEGS.filter((leg) => !leg.enforced).map((leg) => leg.id);
    if (waiting.length) lines.push(`  note: not enforced yet (B-2134), not run: ${waiting.join(', ')}`);
    for (const entry of decision.staleEntries) lines.push(`  note: known-incompatible entry ${entry.leg} now passes`);
    lines.push(`  verdict: ${decision.verdict}${report.kept ? `; sandbox kept: ${report.sandbox}` : ''}`);
    return lines;
}
