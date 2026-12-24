/** Filesystem-only source-update activation primitives. Gate/PM2 remain caller-owned. */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
    existsSync, fsyncSync, lstatSync, openSync, closeSync, readFileSync,
    realpathSync, renameSync, writeFileSync, mkdirSync, unlinkSync, readlinkSync, symlinkSync, chmodSync, rmdirSync,
    readdirSync,
} from 'node:fs';
import path from 'node:path';

import { exchangePaths } from './atomic-exchange-capability.mjs';
import { CARRY_GENERATION_NAMES, parseCarriedPlan, proveCarriedByHash } from './dependency-carry.mjs';
import { assertSourceUpdateAction, isSourceUpdateActionShape } from './source-update-action-schema.mjs';
import { gitlinkPaths, parseTreeEntries, sameEntry } from './source-update-gitlinks.mjs';
import { hashTree, hashTreesInParallel } from './source-update-tree-identity.mjs';
import { classifyGenerationExchange } from './update-generation-reconciliation.mjs';
import { mergeStageMarks, sanitizeStageMarks } from './update-stage-timing.mjs';

const TX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const SHA40 = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;
/** One `cat-file --batch` carries every blob a direction installs (ADR-252 S2). */
const BLOB_BUFFER_BYTES = 512 * 1024 * 1024;

function digest(value) { return createHash('sha256').update(value).digest('hex'); }

function realDirectory(value, label) {
    const resolved = realpathSync(value);
    const metadata = lstatSync(resolved);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(`${label} must be a real directory.`);
    return resolved;
}

function readJsonFile(file, mode = null) {
    const metadata = lstatSync(file);
    if (!metadata.isFile() || metadata.isSymbolicLink() || (mode !== null && (metadata.mode & 0o777) !== mode)
        || (typeof process.getuid === 'function' && metadata.uid !== process.getuid())) {
        throw new Error(`Unsafe activation file: ${path.basename(file)}`);
    }
    return JSON.parse(readFileSync(file, 'utf8'));
}

function durableJson(file, value) {
    const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
    const fd = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, file);
    const directoryFd = openSync(path.dirname(file), 'r');
    try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
}

function provenance(directory) {
    return readJsonFile(path.join(directory, 'BUILD_PROVENANCE.json'));
}

/**
 * The replacement process's read of `activation-action.json` at boot
 * (completeBootstrappedSourceUpdate in server/index.js), exported so the
 * upgrade-path gate (B-1584) runs the candidate's own boot-time check on the
 * action the previous release wrote: owner-only regular file, the shared
 * open-world schema (required keys strict, unknown keys ignored, a newer major
 * refused as `source_update_action_schema_unsupported`), transaction and
 * canonical manifest path.
 * @param {string} candidateRoot `<control root>/candidates/<transactionId>`
 * @param {string} transactionId the transaction the bootstrap ownership names
 * @returns {object} the parsed action
 */
export function readBootstrapActivationAction(candidateRoot, transactionId) {
    const actionFile = path.join(candidateRoot, 'activation-action.json');
    const metadata = lstatSync(actionFile);
    if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0) {
        throw new Error('source_update_activation_action_unsafe');
    }
    const action = JSON.parse(readFileSync(actionFile, 'utf8'));
    assertSourceUpdateAction(action, 'source_update_activation_action_invalid');
    if (action.transactionId !== transactionId
        || action.manifestPath !== path.join(candidateRoot, 'candidate-manifest.json')) {
        throw new Error('source_update_activation_action_invalid');
    }
    return action;
}

const GENERATION_NAMES = Object.freeze(['nodeModules', 'server', 'client']);

/** A non-empty, duplicate-free selection out of `allowed`. */
function assertGenerationNames(names, allowed) {
    if (!Array.isArray(names) || !names.length || new Set(names).size !== names.length
        || names.some((name) => !allowed.includes(name))) throw new Error('Activation generation selection invalid.');
}
const TREE_LAYOUT = Object.freeze({
    candidate: Object.freeze({ client: ['client', 'Client candidate'], server: ['server', 'Server candidate'],
        nodeModules: ['node_modules', 'Dependency candidate'] }),
    live: Object.freeze({ client: ['dist', 'Live client'], server: ['dist-server', 'Live server'],
        nodeModules: ['node_modules', 'Live dependencies'] }),
});

/** The real directories of one side ('candidate' under candidateRoot, 'live' under projectRoot). */
function treePaths(side, root) {
    return Object.fromEntries(['client', 'server', 'nodeModules'].map((name) => {
        const [directory, label] = TREE_LAYOUT[side][name];
        return [name, realDirectory(path.join(root, directory), label)];
    }));
}

/** The directory object a path names now; a rename moves it, a write inside does not. */
function statDirectory(directory) {
    const metadata = lstatSync(directory, { bigint: true });
    return { dev: metadata.dev, ino: metadata.ino };
}

const sameDirectory = (left, right) => Boolean(left && right) && left.dev === right.dev && left.ino === right.ino;
const sameTree = (left, right) => Boolean(left && right) && left.sha256 === right.sha256 && left.files === right.files;
const treeIdentity = (record) => ({ sha256: record.sha256, files: record.files });

/** A full hash bound to the directory object it read (identity taken before the walk). */
function measureTree(directory) {
    const bound = statDirectory(directory);
    return Object.freeze({ ...hashTree(directory), directory, ...bound });
}

/**
 * ADR-252 S1: a digest taken earlier in this phase stands for `directory` only
 * while that path still names the very directory object that was hashed. A
 * rename (an exchange) moves the object away and the digest no longer applies.
 */
function usableDigest(record, directory) {
    if (!record || record.directory !== directory || !SHA256.test(record.sha256 || '')
        || !Number.isSafeInteger(record.files)) return null;
    return sameDirectory(statDirectory(directory), record) ? treeIdentity(record) : null;
}

/**
 * ADR-252 S1 (M1): hash the activation trees at once, each in a worker thread.
 * Every digest is bound to its real path and to the directory object it read;
 * a tree renamed while it was hashed is refused rather than misattributed.
 * The caller decides the phase: digests of LIVE trees are taken inside the
 * closed gate and never carried across `beginUpdate` (H1). `hashFallback` is
 * true when the hash child failed and the trees were hashed on this thread.
 * ADR-257 D2: a `side:name` key in `withStat` also gets the stat fingerprint of
 * that same pass; `startedAtMs` is when the pass began (the racy rule's origin).
 * ADR-257 §1 (S8): `names` limits the pass to those generations (a carried
 * `node_modules` is not read).
 * @param {{projectRoot: string, candidateRoot: string, sides?: Array<'candidate'|'live'>,
 *   hashOptions?: object, withStat?: string[], names?: string[]}} options hashOptions go to
 *   hashTreesInParallel (timeout, logger, test seams)
 * @returns {Promise<{candidate?: object, live?: object, hashFallback: boolean, startedAtMs: number}>}
 *   side -> name -> bound digest
 */
export async function hashActivationTrees({
    projectRoot, candidateRoot, sides = ['candidate', 'live'], hashOptions = {}, withStat = [], names = GENERATION_NAMES,
}) {
    assertGenerationNames(names, GENERATION_NAMES);
    const roots = { candidate: candidateRoot, live: projectRoot };
    const jobs = {};
    const bound = {};
    for (const side of sides) {
        const paths = treePaths(side, roots[side]);
        for (const name of names) {
            jobs[`${side}:${name}`] = paths[name];
            bound[`${side}:${name}`] = { directory: paths[name], ...statDirectory(paths[name]) };
        }
    }
    let hashFallback = false;
    const startedAtMs = Date.now();
    const digests = await hashTreesInParallel(jobs, { ...hashOptions, withStat, onFallback: (reason) => {
        hashFallback = true;
        hashOptions.onFallback?.(reason);
    } });
    const result = Object.fromEntries(sides.map((side) => [side, {}]));
    for (const [key, digest] of Object.entries(digests)) {
        const [side, name] = key.split(':');
        if (!sameDirectory(statDirectory(bound[key].directory), bound[key])) throw new Error(`Activation ${name} tree moved while hashed.`);
        result[side][name] = Object.freeze({ ...digest, ...bound[key] });
    }
    return { ...result, hashFallback, startedAtMs };
}

/** Read and check the candidate manifest against the action identity (no tree is hashed). */
function readCandidateManifest(options) {
    const projectRoot = realDirectory(options.projectRoot, 'Project root');
    const candidateRoot = realDirectory(options.candidateRoot, 'Candidate root');
    if (!TX.test(options.transactionId || '') || path.basename(candidateRoot) !== options.transactionId
        || !SHA40.test(options.releaseCommit || '') || typeof options.version !== 'string') {
        throw new Error('Activation candidate identity is invalid.');
    }
    const manifestPath = path.resolve(options.manifestPath);
    if (manifestPath !== path.join(candidateRoot, 'candidate-manifest.json')) {
        throw new Error('Activation manifest path is not canonical.');
    }
    const manifestBytes = readFileSync(manifestPath);
    if (options.manifestSha256 && digest(manifestBytes) !== options.manifestSha256) {
        throw new Error('Activation manifest digest mismatch.');
    }
    const manifest = readJsonFile(manifestPath, 0o600);
    if (manifest.schemaVersion !== 1 || manifest.txId !== options.transactionId
        || manifest.releaseCommit !== options.releaseCommit || manifest.version !== options.version
        || !SHA256.test(manifest.clientBuildId || '') || !SHA256.test(manifest.serverBuildId || '')
        || manifest.sourceProvenance?.kind !== 'git-worktree'
        || manifest.sourceProvenance?.commit !== options.releaseCommit
        || manifest.sourceProvenance?.clean !== true
        || manifest.artifacts?.client?.commit !== options.releaseCommit
        || manifest.artifacts?.client?.buildId !== manifest.clientBuildId
        || manifest.artifacts?.server?.commit !== options.releaseCommit
        || manifest.artifacts?.server?.buildId !== manifest.serverBuildId
        || manifest.artifacts?.nodeModules?.commit !== options.releaseCommit) {
        throw new Error('Activation manifest identity mismatch.');
    }
    return { projectRoot, candidateRoot, manifestPath, manifest };
}

/**
 * Locate each promoted tree (pending candidate or already-live path), hashing a
 * side only when no usable digest of this phase is supplied. The side a
 * supplied digest names is checked first, so the post-boot pass over the live
 * trees settles each name without reading the old generation.
 */
function locatePromotedTrees(manifest, paths, treeDigests = {}, names = GENERATION_NAMES) {
    const promotedLocation = {};
    const candidateDigests = {};
    for (const name of names) {
        const sides = treeDigests.live?.[name] && !treeDigests.candidate?.[name] ? ['live', 'candidate'] : ['candidate', 'live'];
        for (const side of sides) {
            const directory = paths[side][name];
            const supplied = usableDigest(treeDigests[side]?.[name], directory);
            const record = supplied ? treeDigests[side][name] : measureTree(directory);
            if (side === 'candidate') candidateDigests[name] = record;
            if (sameTree(record, manifest.trees?.[name])) { promotedLocation[name] = directory; break; }
        }
        if (!promotedLocation[name]) throw new Error(`Activation ${name} tree is absent from both pending and live paths.`);
    }
    return { promotedLocation, candidateDigests: Object.freeze(candidateDigests) };
}

const REFUSAL_CODE = /^[a-z0-9_]{1,48}$/;

function requireCarriedPlan(value) {
    const plan = parseCarriedPlan(value);
    if (!plan) throw new Error('Activation carried plan is invalid.');
    return Object.freeze({ ...plan });
}

/**
 * ADR-257 §1 (S8): the carry decision of this transaction, `{carried, carryRefusal}`.
 * A receipt, once written, holds it and always wins (a resumed transaction
 * never decides again); only a transaction with no receipt takes `offered`.
 */
function carryDecision(candidateRoot, transactionId, offered = {}) {
    const file = path.join(candidateRoot, 'activation-receipt.json');
    let source = offered;
    let carried = offered.carried == null ? null : requireCarriedPlan(offered.carried);
    if (existsSync(file)) {
        source = readJsonFile(file, 0o600);
        if (source.schemaVersion !== 1 || source.txId !== transactionId) throw new Error('Activation receipt identity mismatch.');
        carried = Object.hasOwn(source, 'carried') ? requireCarriedPlan(source.carried?.nodeModules) : null;
    }
    const carryRefusal = !carried && REFUSAL_CODE.test(source.carryRefusal || '') ? source.carryRefusal : null;
    return { carried, carryRefusal };
}

/**
 * Verify all content identities before the caller closes the final journal gate.
 * `options.treeDigests` (from `hashActivationTrees`, same phase) replaces the
 * hash of a tree whose directory object is unchanged since it was read. The
 * validation keeps only CANDIDATE digests (ADR-252 H1); live ones never leave.
 * ADR-257 §1 (S8): `options.carried` (a plan from `planDependencyCarry`) or the
 * receipt's own plan leaves `node_modules` out of the participating `names`;
 * `options.carryRefusal` is the bounded reason a plan did not carry.
 */
export function validateCandidate(options) {
    const { projectRoot, candidateRoot, manifestPath, manifest } = readCandidateManifest(options);
    const { carried, carryRefusal } = carryDecision(candidateRoot, manifest.txId, options);
    const names = carried ? CARRY_GENERATION_NAMES : GENERATION_NAMES;
    const candidates = treePaths('candidate', candidateRoot);
    const live = treePaths('live', projectRoot);
    const { promotedLocation, candidateDigests } = locatePromotedTrees(manifest, { candidate: candidates, live },
        options.treeDigests, names);
    const clientProvenance = provenance(promotedLocation.client);
    const serverProvenance = provenance(promotedLocation.server);
    if (clientProvenance.commit !== options.releaseCommit || clientProvenance.version !== options.version
        || clientProvenance.buildId !== manifest.clientBuildId
        || serverProvenance.commit !== options.releaseCommit || serverProvenance.version !== options.version
        || serverProvenance.buildId !== manifest.serverBuildId) {
        throw new Error('Activation build provenance mismatch.');
    }
    return Object.freeze({ projectRoot, candidateRoot, manifestPath, manifest, candidates, live, candidateDigests,
        carried, names, carryRefusal });
}

/**
 * ADR-252 S3 (option B): the cheap identity of what the pre-gate checks read.
 * The branch and commit HEAD names, a digest of the index's stage records
 * (`ls-files -s`: mode, blob id, stage, path; a stat refresh does not change
 * it), the manifest digest, and the directory objects of the candidate root
 * and its three trees. No tree is hashed; two git processes in all.
 * @param {{projectRoot: string, candidateRoot: string, manifestPath: string}} options
 * @returns {Readonly<{commit: string, ref: string, index: string, manifestSha256: string, directories: object}>}
 */
export function readActivationIdentity({ projectRoot, candidateRoot, manifestPath }) {
    const root = realDirectory(projectRoot, 'Project root');
    const candidate = realDirectory(candidateRoot, 'Candidate root');
    const [commit, ref] = git(root, ['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD'], { encoding: 'utf8' }).split('\n');
    const index = digest(git(root, ['ls-files', '-s', '-z'], { encoding: 'buffer' }));
    const directories = { root: statDirectory(candidate) };
    for (const [name, directory] of Object.entries(treePaths('candidate', candidate))) directories[name] = statDirectory(directory);
    return Object.freeze({ commit, ref, index, manifestSha256: digest(readFileSync(manifestPath)), directories });
}

/**
 * ADR-252 S3: refuse when anything `pinned` (read before the plan) changed
 * since. `source_update_tree_changed` names the source tree (HEAD, index);
 * `source_update_candidate_changed` the manifest or a candidate directory.
 * Content inside a candidate tree is not read here: the in-memory digest is
 * bound to the directory object, and the full pre-handoff verify hashes it.
 * @param {ReturnType<typeof readActivationIdentity>} pinned
 * @param {{projectRoot: string, candidateRoot: string, manifestPath: string}} options
 */
export function assertActivationIdentity(pinned, options) {
    const now = readActivationIdentity(options);
    if (now.commit !== pinned.commit || now.ref !== pinned.ref || now.index !== pinned.index) {
        throw new Error('source_update_tree_changed');
    }
    if (now.manifestSha256 !== pinned.manifestSha256
        || Object.keys(pinned.directories).some((name) => !sameDirectory(now.directories[name], pinned.directories[name]))) {
        throw new Error('source_update_candidate_changed');
    }
}

function exchange(left, right) {
    const result = exchangePaths(left, right);
    if (result.status !== 0) throw new Error(`Activation atomic exchange failed: ${(result.stderr || result.stdout || '').trim()}`);
}

function syncExchangeParents(left, right) {
    for (const directory of new Set([path.dirname(left), path.dirname(right)])) {
        const fd = openSync(directory, 'r');
        try { fsyncSync(fd); } finally { closeSync(fd); }
    }
}

function receiptFile(validation) { return path.join(validation.candidateRoot, 'activation-receipt.json'); }

function readReceipt(validation) {
    const file = receiptFile(validation);
    if (!existsSync(file)) return null;
    const receipt = readJsonFile(file, 0o600);
    if (receipt.schemaVersion !== 1 || receipt.txId !== validation.manifest.txId) throw new Error('Activation receipt identity mismatch.');
    return receipt;
}

function persistReceipt(validation, receipt) {
    durableJson(receiptFile(validation), { ...receipt, updatedAt: new Date().toISOString() });
}

/**
 * ADR-252 S1: the tree identities of ONE exchange or rollback call, never
 * persisted and never shared between calls. With `cache`, a digest is taken
 * once per directory object: seeded from this phase's digests (only while the
 * directory object is unchanged), or hashed once here. With `inodeProof`, a
 * rename moves the two digests with the two directories when, and only when,
 * both sides share one st_dev and the (dev, ino) pairs recorded in memory just
 * before the rename are found swapped just after it (H2). Otherwise both sides
 * are forgotten and hashed in full on next use. Without `cache` every read is
 * a full hash (rollback, recovery).
 */
function createTreeLedger(validation, { cache = false, inodeProof = false, seeds = null, identify = statDirectory } = {}) {
    const paths = { live: validation.live, candidate: validation.candidates };
    const memo = { live: {}, candidate: {} };
    if (cache && seeds) {
        for (const name of GENERATION_NAMES) {
            memo.candidate[name] = usableDigest(seeds.candidate?.[name], paths.candidate[name]) || undefined;
            memo.live[name] = usableDigest(seeds.live?.[name], paths.live[name]) || undefined;
        }
    }
    const read = (side, name) => {
        if (!cache) return hashTree(paths[side][name]);
        memo[side][name] ||= hashTree(paths[side][name]);
        return memo[side][name];
    };
    const pair = (name) => ({ live: identify(paths.live[name]), candidate: identify(paths.candidate[name]) });
    return {
        read,
        beforeRename: (name) => (cache && inodeProof ? pair(name) : null),
        afterRename(name, before) {
            const after = before ? pair(name) : null;
            const proven = Boolean(after) && before.live.dev === before.candidate.dev
                && after.live.dev === before.live.dev && after.candidate.dev === before.live.dev
                && sameDirectory(after.live, before.candidate) && sameDirectory(after.candidate, before.live);
            [memo.live[name], memo.candidate[name]] = proven ? [memo.candidate[name], memo.live[name]] : [undefined, undefined];
            return proven ? { name, ...after } : null;
        },
    };
}

function generationPosition(validation, receipt, name, ledger) {
    return classifyGenerationExchange({ previous: receipt.previous[name].sha256,
        target: validation.manifest.trees[name].sha256,
        live: ledger.read('live', name).sha256,
        candidate: ledger.read('candidate', name).sha256 });
}

function assertGenerationPositions(validation, receipt, ledger, compensable = () => false) {
    for (const name of validation.names) {
        if (generationPosition(validation, receipt, name, ledger) === 'manual' && !compensable(name)) {
            throw new Error(`Activation ${name} generation identity mismatch.`);
        }
    }
}

/** A first receipt; the carry plan (or its refusal) is in it before any rename (ADR-257 §1). */
function newReceipt(validation) {
    return { schemaVersion: 1, txId: validation.manifest.txId, state: 'activating', steps: {},
        ...(validation.carried ? { carried: { nodeModules: validation.carried } } : {}),
        ...(validation.carryRefusal ? { carryRefusal: validation.carryRefusal } : {}) };
}

function prepareGenerationReceipt(validation, ledger) {
    const receipt = readReceipt(validation) || newReceipt(validation);
    if (receipt.previous) return receipt;
    const previous = {};
    for (const name of validation.names) {
        // Legacy receipts prove only their recorded steps. Never infer a lost old
        // generation from an already-promoted path without a durable old identity.
        const live = ledger.read('live', name);
        const candidate = ledger.read('candidate', name);
        if (receipt.steps[name]?.previous) previous[name] = receipt.steps[name].previous;
        else if (candidate.sha256 === validation.manifest.trees[name].sha256) previous[name] = treeIdentity(live);
        else throw new Error(`Activation ${name} previous generation identity is unproven.`);
    }
    receipt.previous = previous;
    persistReceipt(validation, receipt);
    return receipt;
}

/**
 * ADR-252 S1, in-process rollback only: a generation THIS process moved in
 * (its rename record, kept in memory, still matches both directory objects)
 * whose content no longer equals the target may be moved back when the
 * candidate path holds exactly the recorded previous tree (full hash). The
 * result is then proven by a full hash of the live tree. After a crash there is
 * no record and the classification stays exactly as before (manual).
 */
function replacedTargetCompensable(validation, receipt, name, renames, identify = statDirectory) {
    const moved = Array.isArray(renames) ? renames.findLast((entry) => entry?.name === name) : null;
    if (!moved || !['forward_intent', 'exchanged'].includes(receipt.steps?.[name]?.state)
        || !sameDirectory(identify(validation.live[name]), moved.live)
        || !sameDirectory(identify(validation.candidates[name]), moved.candidate)) return false;
    return sameTree(hashTree(validation.candidates[name]), receipt.previous[name]);
}

function exchangeOnce(validation, receipt, name, direction, injected, ledger) {
    receipt.steps[name] = { state: `${direction}_intent`, previous: receipt.previous[name] };
    persistReceipt(validation, receipt); // Durable BEFORE the filesystem effect.
    const before = ledger.beforeRename(name);
    (injected.exchange || exchange)(validation.live[name], validation.candidates[name]);
    syncExchangeParents(validation.live[name], validation.candidates[name]);
    injected.afterExchange?.(name); // Models process death before its completion receipt.
    const proof = ledger.afterRename(name, before);
    if (proof && direction === 'forward') injected.renames?.push(proof);
}

function mutateGeneration(validation, receipt, name, direction, injected, ledger) {
    const position = generationPosition(validation, receipt, name, ledger);
    const compensating = direction === 'rollback' && position === 'manual' && injected.compensable?.(name);
    if (position === 'manual' && !compensating) throw new Error(`Activation ${name} generation identity mismatch.`);
    const needed = direction === 'forward' ? 'pending' : 'exchanged';
    if (position === needed || compensating) {
        exchangeOnce(validation, receipt, name, direction, injected, ledger);
        const verified = compensating
            ? sameTree(ledger.read('live', name), receipt.previous[name])
            : generationPosition(validation, receipt, name, ledger) === (direction === 'forward' ? 'exchanged' : 'pending');
        if (!verified) throw new Error(`Activation ${name} verification failed after exchange.`);
    }
    receipt.steps[name] = { state: direction === 'forward' ? 'exchanged' : 'rolled_back', previous: receipt.previous[name] };
    persistReceipt(validation, receipt);
    injected.afterStep?.(name);
}

/**
 * Crash-resumable exchange, with all old identities and per-step intent durable before effects.
 * ADR-252 S1: `injected.liveDigests` (live trees hashed inside the closed gate)
 * and the validation's candidate digests are used only for a transaction with
 * no receipt yet; a resumed one hashes in full. Inside this one call a rename
 * carries the digests by the in-memory inode proof; `injected.renames`
 * collects those proofs for this process's own rollback. The caller still runs
 * one full `verifyRuntimeIdentities` before the handoff.
 * ADR-257 §1 (S8): only the validation's participating names may be selected
 * (a carried `node_modules` is never moved); the default is all of them.
 */
export function exchangeGenerations(validation, injected = {}) {
    const names = injected.names || validation.names;
    assertGenerationNames(names, validation.names);
    const fresh = readReceipt(validation) === null;
    const ledger = createTreeLedger(validation, { cache: true, inodeProof: true, identify: injected.directoryIdentity,
        seeds: fresh ? { candidate: validation.candidateDigests, live: injected.liveDigests } : null });
    const receipt = prepareGenerationReceipt(validation, ledger);
    assertGenerationPositions(validation, receipt, ledger);
    for (const name of names) mutateGeneration(validation, receipt, name, 'forward', injected, ledger);
    receipt.state = names.includes('client') ? 'exchanged' : 'server_exchanged';
    persistReceipt(validation, receipt);
    return receipt;
}

/**
 * Reconcile both physical sides even when the process died before writing the completion receipt.
 * Every identity here is a full hash. `injected.renames` (the same process's
 * forward rename records) additionally lets a generation whose content changed
 * after it was moved in be moved back (see replacedTargetCompensable).
 * ADR-257 §1 (S8): a carried `node_modules` is never moved; once client and
 * server are back, its full hash must still equal the carried digest, or the
 * rollback fails closed (`dependency_carry_changed`, the caller's MANUAL path).
 * ADR-283 §3.3: the server goes back LAST. The process that rolls back runs the
 * target's server tree, so a kill at any earlier step is resumed by the same code
 * at the next start; once the previous server is live, nothing is left to move.
 * Steps are recorded per generation, so installed versions accept this order.
 */
export function rollbackGenerations(validation, injected = {}) {
    if (!readReceipt(validation)) throw new Error('Activation rollback receipt is absent.');
    const ledger = createTreeLedger(validation);
    const receipt = prepareGenerationReceipt(validation, ledger);
    const compensable = (name) => replacedTargetCompensable(validation, receipt, name, injected.renames, injected.directoryIdentity);
    assertGenerationPositions(validation, receipt, ledger, compensable);
    for (const name of ['nodeModules', 'client', 'server'].filter((entry) => validation.names.includes(entry))) {
        mutateGeneration(validation, receipt, name, 'rollback', { ...injected, compensable }, ledger);
    }
    if (validation.carried) proveCarriedByHash({ carried: validation.carried, liveNodeModules: validation.live.nodeModules });
    receipt.state = 'rolled_back';
    persistReceipt(validation, receipt);
    return receipt;
}

/**
 * ADR-252 S0: add wall-clock stage marks to the activation receipt as one
 * additive `stageTimings` field (schemaVersion unchanged). The receipt is the
 * only activation record that survives the restart before the job receipt is
 * written. A mark already recorded is never rewritten. Without a receipt
 * (nothing exchanged yet) nothing is written and false is returned.
 * @param {object} validation from validateCandidate
 * @param {Record<string, number>} marks
 * @returns {boolean} whether the receipt was updated
 */
export function recordActivationStageTimings(validation, marks) {
    const receipt = readReceipt(validation);
    if (!receipt) return false;
    persistReceipt(validation, { ...receipt, stageTimings: mergeStageMarks(receipt.stageTimings, marks) });
    return true;
}

const HANDOFF_MARKS_SCHEMA = 'nassaj-activation-handoff-marks/v1';

function handoffMarksFile(validation) { return path.join(validation.candidateRoot, 'activation-drain-marks.json'); }

/** The sidecar's marks for this transaction; {} when it is absent, unreadable, unsafe or foreign. */
function readHandoffMarks(validation) {
    try {
        const value = readJsonFile(handoffMarksFile(validation), 0o600);
        if (value?.schema !== HANDOFF_MARKS_SCHEMA || value.txId !== validation.manifest.txId) return {};
        return sanitizeStageMarks(value.stageTimings);
    } catch {
        return {};
    }
}

/**
 * ADR-257 L1: marks the outgoing process takes after the handoff (restart
 * trigger, drain) go to the sidecar `activation-drain-marks.json`, never to the
 * activation receipt, which the replacement process and recovery own once the
 * handoff is written. A mark already recorded is never rewritten. Without a
 * receipt nothing is written and false is returned.
 * @param {object} validation from validateCandidate
 * @param {Record<string, number|true>} marks
 * @returns {boolean} whether the sidecar was written
 */
export function recordHandoffStageMarks(validation, marks) {
    if (!readReceipt(validation)) return false;
    durableJson(handoffMarksFile(validation), {
        schema: HANDOFF_MARKS_SCHEMA, txId: validation.manifest.txId,
        stageTimings: mergeStageMarks(readHandoffMarks(validation), marks),
    });
    return true;
}

/** The stage marks of the activation receipt and its post-handoff sidecar, or {} when there are none. */
export function readActivationStageTimings(validation) {
    return mergeStageMarks(readReceipt(validation)?.stageTimings, readHandoffMarks(validation));
}

/** Write the only descriptor bootstrap may consume; it contains no token bytes. */
export function prepareBootstrapDescriptor({ controlRoot, transactionId, epoch, tokenFilePath }) {
    const root = realDirectory(controlRoot, 'Update control root');
    const token = path.resolve(tokenFilePath);
    if (!TX.test(transactionId || '') || !/^[A-Za-z0-9_-]{16,128}$/.test(epoch || '')
        || token !== path.join(root, 'token')) throw new Error('Bootstrap descriptor identity is invalid.');
    const value = { schema: 'nassaj-source-update-bootstrap/v1', transactionId, epoch, tokenFilePath: token };
    const file = path.join(root, 'bootstrap-handoff.json');
    if (existsSync(file)) {
        if (JSON.stringify(readJsonFile(file, 0o600)) !== JSON.stringify(value)) throw new Error('Bootstrap descriptor collision.');
        return file;
    }
    durableJson(file, value);
    return file;
}

/**
 * ADR-257 §1 (S8): the identity of a carried `node_modules`, from the caller's
 * proof (the stat proof before the handoff and after a same-boot restart) or,
 * by default, a full hash (recovery, another boot). It must name exactly the
 * carried tree.
 */
function carriedRuntimeIdentity(validation, proveCarried) {
    const { carried } = validation;
    const prove = proveCarried || ((directory, plan) => proveCarriedByHash({ carried: plan, liveNodeModules: directory }));
    const identity = prove(validation.live.nodeModules, carried, validation.manifest);
    if (identity?.sha256 !== carried.sha256 || identity.files !== carried.files) {
        throw Object.assign(new Error('dependency_carry_changed'), { code: 'dependency_carry_changed' });
    }
    return { sha256: carried.sha256, files: carried.files };
}

/**
 * Confirm that all three promoted runtime paths still match the candidate manifest.
 * `digests` (from `hashActivationTrees` after the last rename) are used only for
 * a directory object that has not moved since it was hashed. A carried
 * `node_modules` is checked by `proveCarried(directory, carried, manifest)`
 * instead (default: full hash against the carried digest).
 */
export function verifyRuntimeIdentities(validation, { digests, proveCarried } = {}) {
    return Object.fromEntries(Object.keys(validation.live).map((name) => {
        if (name === 'nodeModules' && validation.carried) return [name, carriedRuntimeIdentity(validation, proveCarried)];
        // ADR-252 S1: a full hash of this same directory object, taken by the
        // caller right before this call (in workers), stands in for the read.
        const actual = usableDigest(digests?.[name], validation.live[name]) || hashTree(validation.live[name]);
        const expected = validation.manifest.trees[name];
        if (actual.sha256 !== expected.sha256 || actual.files !== expected.files) {
            throw new Error(`Runtime ${name} identity mismatch.`);
        }
        return [name, actual];
    }));
}

/** Whether a boot must still promote the client (an old activator's server_exchanged receipt, M3). */
function clientExchangePending(validation) {
    const receipt = readReceipt(validation);
    return !(receipt?.state === 'exchanged' && validation.names.every((name) => receipt.steps?.[name]?.state === 'exchanged'));
}

/**
 * ADR-252 S1: the replacement process's post-boot check, with ONE full pass
 * over the live trees (worker threads) against the sealed manifest. A receipt
 * whose three generations are already exchanged needs no exchange here; any
 * other receipt (an older activator's `server_exchanged`) takes the boot client
 * exchange with full hashes, exactly as before, and the client tree it moved
 * is hashed again by the verify. This is a new process: nothing from the
 * previous one is trusted but the receipt.
 * @param {object} options validateCandidate options (projectRoot, candidateRoot, identity, manifest)
 * @param {{beforeClientExchange?: (validation: object) => void,
 *   step?: (name: string, fn: () => any) => any}} hooks beforeClientExchange runs after the live
 *   pass, only when this boot exchanges the client (ADR-257 S3′), and must not write into the
 *   live trees (asset preparation copies into its own archive);
 *   `step` names each phase (B-1954 timing and the restart probe's progress marker)
 * ADR-257 D3 (S5): the same pass also takes the stat fingerprint of the live
 * `node_modules`; `nodeModulesPass` (digest, directory object, fingerprint,
 * pass start) feeds the live-generation record and never `identities`.
 * ADR-257 §1 (S8): a receipt that carried `node_modules` is read first; the
 * pass then covers client and server only, `hooks.proveCarried` proves the
 * carried tree (default: full hash), and `nodeModulesPass` is null.
 * @returns {Promise<{validation: object, identities: object, hashFallback: boolean,
 *   nodeModulesPass: object|null, carried: object|null}>} hashFallback is a measurement fact for the
 *   stage marks, never part of `identities`
 */
export async function verifyBootstrappedRuntime(options, hooks = {}) {
    const step = hooks.step || ((_name, fn) => fn());
    const planned = carryDecision(options.candidateRoot, options.transactionId).carried;
    const hashed = await step('hash_live_trees', () => hashActivationTrees({
        projectRoot: options.projectRoot, candidateRoot: options.candidateRoot, sides: ['live'],
        names: planned ? CARRY_GENERATION_NAMES : GENERATION_NAMES, withStat: planned ? [] : ['live:nodeModules'],
    }));
    const validation = step('validate_candidate', () => validateCandidate({ ...options, treeDigests: { live: hashed.live } }));
    // ADR-257 §4 (S3′): assets are prepared only when this boot exchanges the client.
    if (clientExchangePending(validation)) {
        if (hooks.beforeClientExchange) step('prepare_client_assets', () => hooks.beforeClientExchange(validation));
        step('exchange_client', () => exchangeGenerations(validation, { names: ['client'] }));
    }
    const identities = step('verify_runtime_identities', () => verifyRuntimeIdentities(validation,
        { digests: hashed.live, proveCarried: hooks.proveCarried }));
    const nodeModulesPass = hashed.live.nodeModules ? { ...hashed.live.nodeModules, startedAtMs: hashed.startedAtMs } : null;
    return { validation, identities, hashFallback: hashed.hashFallback, carried: validation.carried,
        nodeModulesPass: validation.carried ? null : nodeModulesPass };
}

/** Compare all generation hashes without trusting object ordering or extra fields. */
function sameRuntimeTrees(left, right) {
    return ['client', 'server', 'nodeModules'].every((name) =>
        SHA256.test(left?.[name]?.sha256 || '') && left[name].sha256 === right?.[name]?.sha256
        && Number.isSafeInteger(left[name].files) && left[name].files === right[name].files);
}

/** Read and bind the immutable activation action to the durable job, never executing it. */
function recoveryValidation({ projectRoot, controlRoot, job }) {
    if (!TX.test(job.transaction_id || '')) throw new Error('recovery_transaction_invalid');
    const candidateRoot = path.join(controlRoot, 'candidates', job.transaction_id);
    const action = readJsonFile(path.join(candidateRoot, 'activation-action.json'), 0o600);
    // B-1583: the same shape rule as the command-board reader (shared schema).
    if (!isSourceUpdateActionShape(action)
        || digest(JSON.stringify(action)) !== job.activation_identity_sha256
        || action.transactionId !== job.transaction_id || action.targetCommit !== job.release_commit
        || action.version !== job.expected_version || action.expectedServerBuildId !== job.expected_server_build_id) {
        throw new Error('recovery_action_mismatch');
    }
    const validation = validateCandidate({ projectRoot, candidateRoot, transactionId: action.transactionId,
        releaseCommit: action.targetCommit, version: action.version,
        manifestPath: action.manifestPath, manifestSha256: action.manifestSha256 });
    if (validation.manifest.serverBuildId !== job.expected_server_build_id
        || validation.manifest.clientBuildId !== job.expected_client_build_id) throw new Error('recovery_build_mismatch');
    return { action, validation };
}

/** A completion receipt must bind the job and the exact three verified runtime trees. */
function hasRuntimeCompletionReceipt(job, receipts, identities) {
    return receipts.some((receipt) => {
        if (receipt.job_id !== job.id || receipt.phase !== 'runtime_verifying' || receipt.kind !== 'done'
            || typeof receipt.facts_json !== 'string' || digest(receipt.facts_json) !== receipt.facts_sha256) return false;
        try { return sameRuntimeTrees(JSON.parse(receipt.facts_json).runtimeIdentities, identities); }
        catch { return false; }
    });
}

/**
 * B-1147: prove a stranded Git job's outcome with read-only evidence. OPEN alone
 * proves nothing; missing, contradictory, or unsafe evidence leaves the job fenced.
 * `runtime` must be captured at process startup, never reread from promoted disk.
 */
export function inspectGitRuntimeRecovery({ projectRoot, controlRoot, job, journal, runtime, receipts = [] }) {
    const unresolved = { next: null, code: 'source_update_runtime_evidence_unresolved' };
    if (job.strategy !== 'git-checkout-v2' || job.state !== 'runtime_verifying'
        || journal?.state !== 'OPEN' || journal.gateClosed !== false || journal.degraded
        || (journal.transactionId && journal.transactionId !== job.transaction_id)) return unresolved;
    try {
        const { action, validation } = recoveryValidation({ projectRoot, controlRoot, job });
        if (journal.transactionId === job.transaction_id && journal.phase === 'ACTIVE_VERIFIED') {
            const identities = verifyRuntimeIdentities(validation);
            if (journal.identity?.targetCommit !== action.targetCommit || journal.identity?.originalHead !== action.originalHead
                || journal.identity?.expectedVersion !== action.version || runtime?.commit !== action.targetCommit
                || runtime?.serverBuildId !== validation.manifest.serverBuildId
                || runtime?.clientBuildId !== validation.manifest.clientBuildId
                || !sameRuntimeTrees(journal.runtimeIdentities, identities)
                || !hasRuntimeCompletionReceipt(job, receipts, identities)) return unresolved;
            return { next: 'activated', code: 'source_update_runtime_recovered', runtimeIdentities: identities };
        }
        return inspectGitRollbackRecovery({ job, journal, runtime, action, validation }) || unresolved;
    } catch { return unresolved; }
}

/**
 * A rollback is final only when its receipt, source, loaded process and all previous
 * trees agree. The source must be back at originalHead, the restored trees must be
 * exactly the receipt's previous ones, and the loaded process must run the restored
 * server tree (runtime.commit === its provenance commit). That commit may be the
 * runtime loaded before the update (`previousRuntimeOid`, B-1264, possibly older than
 * originalHead) or originalHead itself (dist-server rebuilt from the source before
 * the update without a restart, then loaded by the restart that recovered).
 */
function inspectGitRollbackRecovery({ journal, runtime, action, validation }) {
    if (journal.databaseState !== 'PRE_CANDIDATE'
        || (journal.recovery && journal.recovery !== 'ROLLED_BACK')) return null;
    const acceptedRuntimeCommits = new Set([action.originalHead, action.previousRuntimeOid].filter(Boolean));
    const receipt = readReceipt(validation);
    if (receipt?.state !== 'rolled_back' || !acceptedRuntimeCommits.has(runtime?.commit)
        || git(validation.projectRoot, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== action.originalHead) return null;
    const identities = Object.fromEntries(Object.entries(validation.live).map(([name, directory]) => [name, hashTree(directory)]));
    // ADR-257 §1 (S8): a carried node_modules never moved; its full hash must be the carried digest.
    const previous = Object.fromEntries(['client', 'server', 'nodeModules'].map((name) => [name,
        name === 'nodeModules' && validation.carried ? validation.carried : receipt.steps?.[name]?.previous]));
    if (!sameRuntimeTrees(previous, identities)) return null;
    const server = provenance(validation.live.server);
    const client = provenance(validation.live.client);
    if (server.commit !== runtime.commit || runtime.serverBuildId !== server.buildId
        || runtime.clientBuildId !== client.buildId || !SHA256.test(server.buildId || '')
        || !SHA256.test(client.buildId || '')) return null;
    return { next: 'rolled_back', code: 'source_update_rollback_recovered', runtimeIdentities: identities };
}

function git(root, args, options = {}) {
    const result = spawnSync('git', args, {
        cwd: root, encoding: options.encoding, input: options.input, maxBuffer: options.maxBuffer || 128 * 1024 * 1024,
    });
    if (result.status !== 0) throw new Error('Source activation Git operation failed.');
    return result.stdout;
}

function tree(root, commit) {
    const raw = git(root, ['ls-tree', '-rz', '--full-tree', commit], { encoding: 'buffer' });
    try {
        return parseTreeEntries(raw.toString('utf8'));
    } catch {
        throw new Error('Source activation tree is invalid.');
    }
}

/** Git's blob id of `content` (SHA-1 object format, the only one the tree parser accepts). */
function blobOid(content) {
    return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

/**
 * One `--stdin-paths` line. Git unquotes a line that starts with `"` (C style),
 * so every path is quoted: a name holding a newline, a quote or a backslash is
 * hashed as itself, never as some other path.
 */
function quotedPath(name) {
    let line = '"';
    for (const byte of Buffer.from(name, 'utf8')) {
        if (byte === 0x22 || byte === 0x5c) line += `\\${String.fromCharCode(byte)}`;
        else if (byte < 0x20 || byte === 0x7f) line += `\\${byte.toString(8).padStart(3, '0')}`;
        else line += String.fromCharCode(byte);
    }
    return Buffer.from(`${line}"\n`, 'latin1');
}

/**
 * ADR-252 S2: the worktree entry of every name, with ONE `git hash-object
 * --no-filters --stdin-paths` for all regular files. A symlink is hashed from
 * its `readlink` content (mode 120000) and a directory or absent path is null,
 * exactly as the former per-path reader did.
 */
function currentEntries(root, names) {
    const entries = new Map();
    const files = [];
    for (const name of names) {
        const file = path.join(root, name);
        let stat;
        try { stat = lstatSync(file); } catch (error) {
            if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') { entries.set(name, null); continue; }
            throw error;
        }
        if (stat.isSymbolicLink()) entries.set(name, { mode: '120000', oid: blobOid(Buffer.from(readlinkSync(file), 'utf8')) });
        else if (stat.isDirectory()) entries.set(name, null);
        else if (!stat.isFile()) throw new Error(`Source activation path is not a file: ${name}`);
        else files.push({ name, mode: stat.mode & 0o111 ? '100755' : '100644' });
    }
    if (!files.length) return entries;
    const oids = git(root, ['hash-object', '--no-filters', '--stdin-paths'], {
        encoding: 'utf8', input: Buffer.concat(files.map(({ name }) => quotedPath(name))),
    }).split('\n').filter(Boolean);
    if (oids.length !== files.length || !oids.every((oid) => SHA40.test(oid))) throw new Error('Source activation Git operation failed.');
    files.forEach(({ name, mode }, index) => entries.set(name, { mode, oid: oids[index] }));
    return entries;
}

/**
 * ADR-252 S2: the whole index from ONE `git ls-files -s -z`. `entry(name)`
 * keeps the former per-path rules: absent is null, more than one record is
 * unmerged, and anything but one stage-0 record of a known mode is invalid.
 */
function readIndex(root) {
    const records = new Map();
    for (const record of git(root, ['ls-files', '-s', '-z'], { encoding: 'utf8' }).split('\0')) {
        const tab = record.indexOf('\t');
        if (tab < 0) continue;
        const name = record.slice(tab + 1);
        records.set(name, [...(records.get(name) || []), record]);
    }
    return {
        entry(name) {
            const exact = records.get(name);
            if (!exact) return null;
            if (exact.length !== 1) throw new Error(`Source activation index is unmerged: ${name}`);
            const match = /^(100644|100755|120000|160000) ([a-f0-9]{40}) 0\t([\s\S]+)$/.exec(exact[0]);
            if (!match || match[3] !== name) throw new Error(`Source activation index is invalid: ${name}`);
            return { mode: match[1], oid: match[2] };
        },
    };
}

/**
 * ADR-252 S2: the content of every blob the write installs, from ONE
 * `git cat-file --batch`, read before the first write so a missing object is
 * a refusal, not a half-applied tree.
 */
function readBlobs(root, oids) {
    const wanted = [...new Set(oids)];
    const blobs = new Map();
    if (!wanted.length) return blobs;
    const raw = git(root, ['cat-file', '--batch'], {
        encoding: 'buffer', input: Buffer.from(`${wanted.join('\n')}\n`), maxBuffer: BLOB_BUFFER_BYTES,
    });
    let offset = 0;
    for (const oid of wanted) {
        const end = raw.indexOf(0x0a, offset);
        const header = /^([a-f0-9]{40}) blob (\d+)$/.exec(end < 0 ? '' : raw.subarray(offset, end).toString('latin1'));
        const size = Number(header?.[2]);
        if (!header || header[1] !== oid || end + 1 + size >= raw.length || raw[end + 1 + size] !== 0x0a) {
            throw new Error('Source activation Git operation failed.');
        }
        blobs.set(oid, raw.subarray(end + 1, end + 1 + size));
        offset = end + 2 + size;
    }
    return blobs;
}

/**
 * The IDENTITY half of the old `assertUnchangedGitlinks` (ADR-156 ب.1, ب.2).
 *
 * "The index no longer matches this direction's `from`" means the write would be
 * wrong, so it stays in both directions without exception. The POLICY half —
 * "this release changes a gitlink at all" — means the state is unsupported, so
 * it moved to the preparation gate and the pre-flight, where it is decided
 * before any write and cannot strand a rollback in MANUAL (B-1054).
 *
 * Gitlinked paths are returned so the caller leaves them untouched: their
 * working directory belongs to the submodule, never to this updater (G1).
 */
function assertGitlinkIndexIdentity(index, from, to) {
    const gitlinks = gitlinkPaths(from, to);
    for (const name of gitlinks) {
        if (!sameEntry(index.entry(name), from.get(name))) {
            throw new Error(`Source activation gitlink index mismatch: ${name}`);
        }
    }
    return gitlinks;
}

function assertSafeParents(root, name) {
    let cursor = path.dirname(path.join(root, name));
    while (cursor !== root) {
        let metadata;
        try { metadata = lstatSync(cursor); } catch (error) {
            if (error?.code === 'ENOENT') { cursor = path.dirname(cursor); continue; }
            throw error;
        }
        if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(`Source activation parent is unsafe: ${name}`);
        cursor = path.dirname(cursor);
    }
}

function removeEmptyParents(root, name) {
    let cursor = path.dirname(path.join(root, name));
    while (cursor !== root) {
        try { rmdirSync(cursor); } catch { return; }
        cursor = path.dirname(cursor);
    }
}

function installEntry(root, name, entry, content) {
    const file = path.join(root, name);
    assertSafeParents(root, name);
    if (!entry) {
        try { unlinkSync(file); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
        removeEmptyParents(root, name);
        return;
    }
    mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.nassaj-update-${process.pid}`;
    if (entry.mode === '120000') {
        symlinkSync(content.toString('utf8'), temporary);
    } else {
        writeFileSync(temporary, content, { flag: 'wx', mode: entry.mode === '100755' ? 0o755 : 0o644 });
        chmodSync(temporary, entry.mode === '100755' ? 0o755 : 0o644);
    }
    renameSync(temporary, file);
}

/**
 * Every ancestor of `name` must be a real directory or absent. The one
 * exception is an ancestor this direction itself removes first (a file that
 * becomes a directory): nothing can exist below a file, so the walk stops.
 */
function assertPlannedParents(root, name, removed) {
    const parts = name.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) {
        const ancestor = parts.slice(0, depth).join('/');
        let metadata;
        try { metadata = lstatSync(path.join(root, ancestor)); } catch (error) {
            if (error?.code === 'ENOENT') return;
            throw error;
        }
        if (metadata.isDirectory() && !metadata.isSymbolicLink()) continue;
        if (!removed.has(ancestor)) throw new Error(`Source activation parent is unsafe: ${name}`);
        return;
    }
}

/**
 * The first file below the directory at `name` that this direction does not
 * remove itself — an untracked or IGNORED file the cleanliness gate never saw,
 * which would make a directory-to-file replacement fail after other writes.
 *
 * An EMPTY directory is an occupant too (B-1128): the write only removes the
 * parents of files it removes, so an empty one survives, and renaming a file
 * over it fails with EISDIR after other paths were already written.
 */
function firstOccupant(root, name, removed) {
    const pending = [name];
    while (pending.length) {
        const directory = pending.pop();
        const entries = readdirSync(path.join(root, directory), { withFileTypes: true });
        if (!entries.length) return directory;
        for (const entry of entries) {
            const child = `${directory}/${entry.name}`;
            if (entry.isDirectory()) pending.push(child);
            else if (!removed.has(child)) return child;
        }
    }
    return null;
}

/**
 * Write-free plan of one direction (qa-critic H1). Every reason the write could
 * stop half way is decided here, before its first byte: worktree and index CAS,
 * a file or symlink where a parent directory must be, and foreign files inside
 * a directory that a file must replace. Ignored files are covered because the
 * checks read the tree on disk, not `git status`.
 *
 * ADR-252 S2 (C1): the per-path CAS of every changed path is complete and runs
 * on the state of NOW at every call, inside the gate too; only the git reads
 * are batched (two `ls-tree`, one `ls-files`, one `hash-object --stdin-paths`).
 * The worktree entries it read are returned for the write that follows at once.
 */
function planDirection(root, fromCommit, toCommit) {
    const from = tree(root, fromCommit); const to = tree(root, toCommit);
    const index = readIndex(root);
    const gitlinks = assertGitlinkIndexIdentity(index, from, to);
    const names = [...new Set([...from.keys(), ...to.keys()])]
        .filter((name) => !gitlinks.has(name) && !sameEntry(from.get(name), to.get(name)));
    const removed = new Set(names.filter((name) => !to.has(name)));
    const currents = currentEntries(root, names);
    for (const name of names) {
        const current = currents.get(name);
        const indexed = index.entry(name);
        if (!sameEntry(current, from.get(name)) && !sameEntry(current, to.get(name))) throw new Error(`Source activation CAS mismatch: ${name}`);
        if (!sameEntry(indexed, from.get(name)) && !sameEntry(indexed, to.get(name))) throw new Error(`Source activation index CAS mismatch: ${name}`);
        // Already in its `to` state: nothing is written at this path, so its
        // surroundings are not a hazard (an idempotent re-apply or resume).
        if (sameEntry(current, to.get(name))) continue;
        assertPlannedParents(root, name, removed);
        if (to.has(name) && !current && existsSync(path.join(root, name)) && firstOccupant(root, name, removed)) {
            throw new Error(`Source activation path is occupied: ${name}`);
        }
    }
    const parents = new Set(names.flatMap((name) => name.split('/').slice(0, -1)
        .map((_part, index, parts) => parts.slice(0, index + 1).join('/'))));
    const removals = names.filter((name) => !to.has(name) || parents.has(name))
        .sort((left, right) => right.split('/').length - left.split('/').length || left.localeCompare(right));
    const installs = names.filter((name) => to.has(name))
        .sort((left, right) => left.split('/').length - right.split('/').length || left.localeCompare(right));
    return { names, from, to, currents, removals, installs };
}

/** Plan the forward direction without writing anything; throws what apply would throw. */
export function planSourceManifest(options) {
    const plan = planDirection(realDirectory(options.projectRoot, 'Project root'), options.originalHead, options.targetCommit);
    return { paths: plan.names.length };
}

/** Plan the rollback direction without writing anything. */
export function planSourceRollback(options) {
    const plan = planDirection(realDirectory(options.projectRoot, 'Project root'), options.targetCommit, options.originalHead);
    return { paths: plan.names.length };
}

/**
 * A written path must read back as its `to` entry: mode from `lstat`, blob id
 * of the bytes on disk (what `hash-object --no-filters` computes), in-process.
 */
function assertWritten(root, name, entry) {
    const file = path.join(root, name);
    const stat = lstatSync(file);
    const actual = stat.isSymbolicLink()
        ? { mode: '120000', oid: blobOid(Buffer.from(readlinkSync(file), 'utf8')) }
        : stat.isFile() && { mode: stat.mode & 0o111 ? '100755' : '100644', oid: blobOid(readFileSync(file)) };
    if (!sameEntry(actual, entry)) throw new Error(`Source activation verification failed: ${name}`);
}

/** Write the worktree paths of a passed plan; `blobs` holds every install's content. */
function writeWorktree(root, plan, blobs, progress) {
    const { to, currents, removals, installs } = plan;
    for (const name of removals) {
        if (!sameEntry(currents.get(name), to.get(name))) installEntry(root, name, null, null);
        progress?.(name, 'worktree-removed');
    }
    for (const name of installs) {
        const entry = to.get(name);
        if (!sameEntry(currents.get(name), entry)) installEntry(root, name, entry, blobs.get(entry.oid));
        assertWritten(root, name, entry);
        progress?.(name, 'worktree-applied');
    }
}

/** The index update, verified against ONE fresh `ls-files` read. */
function writeIndex(root, names, to) {
    const indexPayload = Buffer.from([...names].sort().map((name) => {
        const entry = to.get(name);
        return entry ? `${entry.mode} ${entry.oid}\t${name}\0` : `0 ${'0'.repeat(40)}\t${name}\0`;
    }).join(''));
    git(root, ['update-index', '-z', '--index-info'], { encoding: 'buffer', input: indexPayload });
    const index = readIndex(root);
    for (const name of names) if (!sameEntry(index.entry(name), to.get(name))) throw new Error(`Source activation index verification failed: ${name}`);
}

/**
 * ADR-283 §3.3: refuse, before the first file is written, what `moveBranch`
 * would refuse after the last one (a detached HEAD, a branch at neither side).
 * That refusal used to leave every file moved and the branch behind.
 */
function requireMovableBranch(root, fromCommit, toCommit) {
    const [head, branchRef] = git(root, ['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD'], { encoding: 'utf8' }).split('\n');
    if (!/^refs\/heads\/[A-Za-z0-9._/-]+$/.test(branchRef || '')) throw new Error('Source activation branch is invalid.');
    if (head !== fromCommit && head !== toCommit) throw new Error('Source activation branch CAS mismatch.');
    return branchRef;
}

/**
 * Move the branch with the ref CAS of `update-ref <new> <old>`. Only when that
 * refuses is the head read, to tell an idempotent re-apply from a mismatch.
 */
function moveBranch(root, branchRef, fromCommit, toCommit) {
    const moved = spawnSync('git', ['update-ref', branchRef, toCommit, fromCommit], { cwd: root, encoding: 'utf8' });
    if (moved.status === 0) return branchRef;
    const head = git(root, ['rev-parse', '--verify', `${branchRef}^{commit}`], { encoding: 'utf8' }).trim();
    if (head === toCommit) return branchRef;
    if (head !== fromCommit) throw new Error('Source activation branch CAS mismatch.');
    throw new Error('Source activation Git operation failed.');
}

/**
 * One direction of the source write (forward and rollback alike). ADR-252 S2:
 * the full per-path CAS plan runs first, on current state, inside the caller's
 * gate; every git read is batched, so the git processes do not grow with the
 * number of changed paths.
 */
function applySourceDirection(options, fromCommit, toCommit) {
    const root = realDirectory(options.projectRoot, 'Project root');
    const plan = planDirection(root, fromCommit, toCommit);
    const blobs = readBlobs(root, plan.installs
        .filter((name) => !sameEntry(plan.currents.get(name), plan.to.get(name))).map((name) => plan.to.get(name).oid));
    const branchRef = requireMovableBranch(root, fromCommit, toCommit);
    // The plan passed and the blobs are in memory, so nothing above wrote. A
    // caller that must distinguish a refused write from a partial one
    // (rollback of a pre-write failure is a no-op) learns the boundary here.
    options.beforeWrite?.();
    writeWorktree(root, plan, blobs, options.progress);
    writeIndex(root, plan.names, plan.to);
    options.progress?.(null, 'index-applied');
    return { branchRef: moveBranch(root, branchRef, fromCommit, toCommit), paths: plan.names.length };
}

/** Journal-callback-driven, idempotent manifest-only source activation. */
export function applySourceManifest(options) {
    return applySourceDirection(options, options.originalHead, options.targetCommit);
}

/** Symmetric rollback; any external path mismatch fails before overwrite. */
export function rollbackSourceManifest(options) {
    return applySourceDirection(options, options.targetCommit, options.originalHead);
}
