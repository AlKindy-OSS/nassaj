#!/usr/bin/env node
/**
 * ADR-252 S0 (T-2193): activation timing lab.
 *
 * Builds a synthetic two-generation layout on disk (a git checkout at release A
 * with live dist/dist-server/node_modules, and a sealed candidate for release B
 * with real copies of the same trees), then runs the activation path with the
 * PRODUCTION functions in production order and prints a per-stage table:
 *
 *   pre-gate      readActivationIdentity → planSourceManifest → hashActivationTrees (candidate)
 *                 → validateCandidate → assertActivationIdentity (ADR-252 S3)
 *   gate closed   assertActivationIdentity → applySourceManifest (full CAS)
 *                 → captureDatabaseSnapshot → hashActivationTrees (live) → exchangeGenerations
 *                 (inode proof) → hashActivationTrees (live) + verifyRuntimeIdentities
 * A hash child that fell back to a main-thread hash is flagged (hashFallback).
 *   post-boot     verifyBootstrappedRuntime (one live pass)
 *
 * Stages that cannot run here are labelled, never hidden: the release fetch is
 * a local `git fetch` (lab-local), adopt/seal is approximated by the candidate
 * tree verification (lab-approx), and the safe-restart script plus process swap
 * are MODELLED from the job 9017cb48 timeline in ADR-252 (no process is
 * restarted). The run asserts click → activated ≤ --budget-ms (30 s) and exits
 * 1 when it does not hold.
 *
 * --cold drops the page cache of every lab file (and the shared git objects)
 * with posix_fadvise(POSIX_FADV_DONTNEED) before the timed run. Node has no
 * binding for it, so the drop runs in `python3 -I` (os.posix_fadvise); no root
 * is needed because DONTNEED only evicts clean, unmapped pages of files the
 * caller can open. Residency before and after is reported from fincore.
 *
 * --deferred (ADR-252 §Measurement 4, S7) runs the same path behind the
 * production auto-activator (createUpdateAutoActivator, real timers, the default
 * 3 s idle debounce) with ONE live session: the job must read as "scheduled" to
 * the dialog's own isScheduledUpdate, nothing may be attempted while the session
 * is live, and once the session ends (noteActivity('ended'), as a provider turn
 * end does) the attempt must come after the debounce, with T0 = its end. The
 * assert is T0 → activated (idle_to_activated) ≤ --budget-ms; click → activated
 * includes the session hold and is reported only. It imports TypeScript
 * modules, so it runs under tsx (see the usage line).
 *
 * --carry (ADR-257 S0, acceptance written first) is a release whose dependencies
 * are unchanged: the same path with a hash counter of full `node_modules`
 * passes, restart and boot MODELLED from the ADR-257 AlKindy timeline, and the
 * client publication (not run here) added at its measured S3′ figure. Each run
 * asserts no full `node_modules` pass (carry used) and an adjusted
 * `actual_update` ≤ --budget-ms (15 s), where the lab's local fetch is replaced
 * by --remote-ms (the S0 spike median of the live click-time fetch).
 * S8: the candidate seals a dependency key and declares `dependency-carry/v1`;
 * the live `node_modules` gets a live-generation record from a real post-boot
 * style pass (setup, untimed), served by an in-memory jobs store; the run then
 * takes the production carry plan, pre-handoff proof and post-boot proof.
 *
 * Usage (TMPDIR must be disk-backed; /tmp and /dev/shm are refused):
 *   TMPDIR=/var/tmp node scripts/update-lab/activation-timing-lab.mjs \
 *     [--from v2.3.3.13] [--to v2.3.3.14] [--runs 1] [--cold] [--budget-ms 30000]
 *     [--db-mb 70] [--source-root <checkout with node_modules, dist, dist-server>] [--keep]
 *   TMPDIR=/var/tmp node scripts/update-lab/activation-timing-lab.mjs --carry [--runs 3] [--remote-ms 2627]
 *   TMPDIR=/var/tmp TSX_TSCONFIG_PATH=server/tsconfig.json node --import tsx \
 *     scripts/update-lab/activation-timing-lab.mjs --deferred [--session-ms 5000]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    applySourceManifest, assertActivationIdentity, exchangeGenerations, hashActivationTrees, planSourceManifest,
    readActivationIdentity, rollbackGenerations, rollbackSourceManifest, validateCandidate, verifyBootstrappedRuntime,
    verifyRuntimeIdentities,
} from '../lib/source-update-activation.mjs';
import { captureDatabaseSnapshot } from '../lib/source-update-database-snapshot.mjs';
import { captureLiveGenerationRecord } from '../lib/live-generation-record.mjs';
import { CARRY_CAPABILITY, CARRY_GENERATION_NAMES } from '../lib/dependency-carry.mjs';
import { hashTree } from '../lib/source-update-tree-identity.mjs';
import { formatStageTable, stageDurations } from '../lib/update-stage-timing.mjs';
import {
    adoptionMayCarry, bootCarryProof, planActivationCarry, preHandoffCarryProof,
} from '../../server/services/dependency-carry-context.js';

const TMPFS_MAGIC = 0x01021994;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VERSION = '9.9.9.1';
// ADR-252 timeline of job 9017cb48 (2.3.3.14, idle node): the parts no lab may run.
const MODELLED = Object.freeze({ restartScriptMs: 1_600, processSwapMs: 2_000, bootInitMs: 2_000 });
// ADR-257 Evidence, AlKindy 2.3.3.18 → 2.3.3.19: handoff + SIGINT + spawn, boot to verify.
// The worker's release lookup (resolve, 0.43 s) is not run here either; it is added like the publication.
// Client publication after S3′ (manifest capacity check), measured 2026-12-15 on this host: the
// publishClientGeneration pair (live dist re-validated, then a 16.6 MB / 343-file candidate copied
// and fsynced) against a 29-generation archive built from this repo's real generations; median of
// 7 runs 802 ms (790–1137). The capacity check alone: 6.5 ms (before S3′: 375 ms warm).
// Boot after S2′: the AlKindy boot to verify (5.98 s) less the Codex identity prewarm, now after
// listen; live `prewarm_codex_identity` steps on this host, 2026-12-14: 891, 899, 908, 923 ms
// (median 904). pruneAuditLog (≤0.9 ms) and auditParticipantOwnership (≤0.2 ms), measured on a
// copy of the real database, stay before listen.
const BOOT_TO_VERIFY_MS = 5_980;
const PREWARM_CODEX_IDENTITY_MS = 904;
const MODELLED_CARRY = Object.freeze({
    restartScriptMs: 900, processSwapMs: 0, bootInitMs: BOOT_TO_VERIFY_MS - PREWARM_CODEX_IDENTITY_MS,
    clientPublicationMs: 802, releaseLookupMs: 430,
});
// ADR-257 S0 spike (2026-12-15, this host): median of 12 no-op click-time fetches against the live remote.
const LIVE_FETCH_MS = 2_627;
/** The builder-sealed key both releases share in the carry variant (dependencies unchanged). */
const LAB_DEPENDENCY_KEY = Object.freeze({ schema: 'nassaj-dependency-key/v1', sha256: sha256Hex('lab-dependency-key') });
/** ADR-257 D2 racy rule: a record needs every change time 2 s older than its pass. */
const RACY_SETTLE_MS = 2_100;
const GENERATIONS = Object.freeze({ client: 'dist', server: 'dist-server', nodeModules: 'node_modules' });
const SOURCES = Object.freeze({
    resolve: 'lab-local git fetch', adopt_seal: 'lab-approx: candidate tree verify',
    activator_wake: 'idle node: immediate tick', idle_wait: 'idle node: none', attempt_start: 'idle node',
    pre_gate: 'plan + candidate hash + validateCandidate (gate script not run)',
    validate: 'in-gate identity re-check (S3)',
    source_apply: 'applySourceManifest', db_snapshot: 'captureDatabaseSnapshot',
    exchange_verify: 'live hash + exchange + live hash + verify', handoff: 'lab: no descriptor',
    restart_trigger: 'lab: immediate', process_swap: 'MODELLED (ADR-252 timeline)', boot_init: 'MODELLED (ADR-252 timeline)',
    runtime_verify: 'verifyBootstrappedRuntime', activate: 'lab: immediate',
    gate_closed_window: 'total', click_to_activated: 'total (asserted)', drain: 'lab: no drain',
    actual_update: 'total: click → activated without waits',
});
/** The rows whose source differs in the carry variant. */
const CARRY_SOURCES = Object.freeze({
    process_swap: 'MODELLED (ADR-257 AlKindy: handoff + SIGINT + spawn)',
    boot_init: 'MODELLED (ADR-257 AlKindy: boot to verify − prewarm, S2′)', click_to_activated: 'total (reported)',
    actual_update: 'raw total; the adjusted total is asserted below',
});
/** The rows whose source differs in the deferred variant. */
const DEFERRED_SOURCES = Object.freeze({
    activator_wake: 'production auto-activator', idle_wait: 'live session, then the idle debounce',
    attempt_start: 'production auto-activator',
    click_to_activated: 'total (includes the session hold; reported)', idle_to_activated: 'T0 → activated (asserted)',
});

function parseArgs(argv) {
    const options = { from: 'v2.3.3.13', to: 'v2.3.3.14', runs: 1, cold: false, budgetMs: 30_000, dbMb: 70,
        sourceRoot: null, keep: false, deferred: false, sessionMs: 5_000, carry: false, remoteMs: LIVE_FETCH_MS };
    for (let index = 0; index < argv.length; index += 1) {
        const flag = argv[index];
        const value = () => { index += 1; if (argv[index] === undefined) throw new Error(`${flag} needs a value`); return argv[index]; };
        if (flag === '--from') options.from = value();
        else if (flag === '--to') options.to = value();
        else if (flag === '--runs') options.runs = Number(value());
        else if (flag === '--budget-ms') options.budgetMs = Number(value());
        else if (flag === '--db-mb') options.dbMb = Number(value());
        else if (flag === '--source-root') options.sourceRoot = value();
        else if (flag === '--session-ms') options.sessionMs = Number(value());
        else if (flag === '--remote-ms') options.remoteMs = Number(value());
        else if (flag === '--deferred') options.deferred = true;
        else if (flag === '--carry') options.carry = true;
        else if (flag === '--cold') options.cold = true;
        else if (flag === '--keep') options.keep = true;
        else throw new Error(`unknown argument: ${flag}`);
    }
    if (![options.runs, options.budgetMs, options.dbMb, options.sessionMs, options.remoteMs]
        .every((number) => Number.isSafeInteger(number) && number > 0)) {
        throw new Error('--runs, --budget-ms, --db-mb, --session-ms and --remote-ms must be positive integers');
    }
    if (options.carry && options.deferred) throw new Error('--carry and --deferred are separate variants');
    if (options.carry && !argv.includes('--budget-ms')) options.budgetMs = 15_000;
    if (options.carry && !argv.includes('--runs')) options.runs = 3;
    return options;
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function sha256Hex(value) { return createHash('sha256').update(value).digest('hex'); }
const sha256 = sha256Hex;

/** The lab writes only below a disk-backed TMPDIR, never on tmpfs, never in a live install. */
function labParent() {
    const parent = path.resolve(process.env.TMPDIR || '/var/tmp');
    if (Number(fs.statfsSync(parent).type) === TMPFS_MAGIC || /^\/(tmp|dev\/shm)(\/|$)/.test(parent)) {
        throw new Error(`TMPDIR ${parent} is tmpfs (RAM); run with TMPDIR=/var/tmp`);
    }
    return parent;
}

/** The checkout whose installed trees seed the layout: the main worktree of this repository. */
function resolveSourceRoot(explicit) {
    const root = explicit ? path.resolve(explicit) : path.dirname(git(REPO_ROOT, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
    for (const directory of Object.values(GENERATIONS)) {
        if (!fs.statSync(path.join(root, directory), { throwIfNoEntry: false })?.isDirectory()) {
            throw new Error(`${root}/${directory} is missing; pass --source-root`);
        }
    }
    if (/^\/home\/[^/]+\/nassaj-online(\/|$)/.test(fs.realpathSync(root))) throw new Error('refusing a live install as source');
    return root;
}

/**
 * Copy one tree into the lab. Absolute symlinks are dropped from the COPY: a
 * development checkout can hold one (e.g. node_modules/node_modules → itself)
 * that a release candidate never has, and the tree identity refuses it.
 */
function copyTree(from, to, { hardlink = false } = {}) {
    execFileSync('cp', [hardlink ? '-al' : '-a', from, to]);
    execFileSync('find', [to, '-type', 'l', '-lname', '/*', '-delete']);
}

function writeProvenance(directory, provenance) {
    const file = path.join(directory, 'BUILD_PROVENANCE.json');
    fs.rmSync(file, { force: true }); // never write through a link into the source checkout
    fs.writeFileSync(file, `${JSON.stringify(provenance)}\n`);
}

function writePrivateJson(file, value) {
    const bytes = `${JSON.stringify(value, null, 2)}\n`;
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    return bytes;
}

/** Live checkout at `from` on branch main, with live generations seeded from the source root. */
function createLiveCheckout(labRoot, sourceRoot, options) {
    const live = path.join(labRoot, 'live');
    git(labRoot, 'clone', '--quiet', '--shared', '--no-checkout', path.dirname(git(REPO_ROOT, 'rev-parse', '--path-format=absolute', '--git-common-dir')), live);
    const originalHead = git(live, 'rev-parse', `${options.from}^{commit}`);
    const targetCommit = git(live, 'rev-parse', `${options.to}^{commit}`);
    git(live, 'checkout', '--quiet', '-B', 'main', originalHead);
    git(live, 'config', 'user.email', 'lab@example.invalid');
    git(live, 'config', 'user.name', 'lab');
    copyTree(path.join(sourceRoot, 'node_modules'), path.join(live, 'node_modules'), { hardlink: true });
    copyTree(path.join(sourceRoot, 'dist'), path.join(live, 'dist'));
    copyTree(path.join(sourceRoot, 'dist-server'), path.join(live, 'dist-server'));
    const previous = { commit: originalHead, version: '9.9.9.0', buildId: sha256('previous') };
    writeProvenance(path.join(live, 'dist'), previous);
    writeProvenance(path.join(live, 'dist-server'), previous);
    return { live, originalHead, targetCommit };
}

/** A sealed candidate: real copies (own inodes, as a prestage build has) plus a generation marker. */
function createCandidate(labRoot, layout, { carry = false } = {}) {
    const transactionId = `update-lab-${randomBytes(6).toString('hex')}`;
    const candidateRoot = path.join(labRoot, 'control', 'candidates', transactionId);
    fs.mkdirSync(candidateRoot, { recursive: true, mode: 0o700 });
    const builds = { client: sha256(`client-${transactionId}`), server: sha256(`server-${transactionId}`) };
    for (const [name, directory] of [['client', 'dist'], ['server', 'dist-server'], ['node_modules', 'node_modules']]) {
        copyTree(path.join(layout.live, directory), path.join(candidateRoot, name));
        fs.writeFileSync(path.join(candidateRoot, name, '.lab-generation'), `${transactionId}\n`);
    }
    writeProvenance(path.join(candidateRoot, 'client'), { commit: layout.targetCommit, version: VERSION, buildId: builds.client });
    writeProvenance(path.join(candidateRoot, 'server'), { commit: layout.targetCommit, version: VERSION, buildId: builds.server,
        ...(carry ? { updateCapabilities: [CARRY_CAPABILITY] } : {}) });
    const trees = { client: hashTree(path.join(candidateRoot, 'client')), server: hashTree(path.join(candidateRoot, 'server')),
        nodeModules: hashTree(path.join(candidateRoot, 'node_modules')) };
    const manifestPath = path.join(candidateRoot, 'candidate-manifest.json');
    const manifestSha256 = sha256(writePrivateJson(manifestPath, {
        schemaVersion: 1, txId: transactionId, releaseCommit: layout.targetCommit, version: VERSION,
        clientBuildId: builds.client, serverBuildId: builds.server,
        sourceProvenance: { kind: 'git-worktree', commit: layout.targetCommit, clean: true },
        artifacts: { client: { commit: layout.targetCommit, buildId: builds.client },
            server: { commit: layout.targetCommit, buildId: builds.server }, nodeModules: { commit: layout.targetCommit } },
        trees, ...(carry ? { dependencyKey: LAB_DEPENDENCY_KEY } : {}),
    }));
    return { transactionId, candidateRoot, manifestPath, manifestSha256, trees };
}

/** A synthetic application database of about `megabytes` MB on the lab disk. */
function createDatabase(labRoot, megabytes) {
    const directory = path.join(labRoot, 'data');
    fs.mkdirSync(directory, { mode: 0o700 });
    const databasePath = path.join(directory, 'auth.db');
    const rows = megabytes * 256; // 4 KiB rows
    execFileSync('/usr/bin/sqlite3', [databasePath,
        `CREATE TABLE lab_rows(id INTEGER PRIMARY KEY, payload BLOB);
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows})
         INSERT INTO lab_rows(payload) SELECT randomblob(4000) FROM n;`]);
    fs.chmodSync(databasePath, 0o600);
    return { databasePath, snapshotRoot: path.join(directory, 'nassaj-update-db-snapshots') };
}

function validationOptions(layout, candidate) {
    return { projectRoot: layout.live, candidateRoot: candidate.candidateRoot, transactionId: candidate.transactionId,
        releaseCommit: layout.targetCommit, version: VERSION, manifestPath: candidate.manifestPath,
        manifestSha256: candidate.manifestSha256 };
}

/** An in-memory jobs store holding one activated origin job and its `activated`/`done` record receipt. */
function labJobsStore(record) {
    const factsJson = JSON.stringify({ liveGenerations: record });
    return {
        listCandidateRetentionReferences: () => [{ id: 'lab-origin-job', state: 'activated', completedAt: '2026-01-01 00:00:00', rowOrder: 1 }],
        listReceipts: () => [{ phase: 'activated', kind: 'done', facts_json: factsJson, facts_sha256: sha256(factsJson) }],
    };
}

/**
 * ADR-257 S8 setup (untimed): the live `node_modules` as an earlier exchange
 * left it — a full pass with its stat fingerprint after the racy margin, the
 * production record capture, and the origin's sealed key.
 */
async function createCarryContext(labRoot, layout) {
    await new Promise((resolve) => { setTimeout(resolve, RACY_SETTLE_MS); });
    const hashed = await hashActivationTrees({ projectRoot: layout.live, candidateRoot: labRoot, sides: ['live'],
        names: ['nodeModules'], withStat: ['live:nodeModules'] });
    const { record, refused } = await captureLiveGenerationRecord({ directory: path.join(layout.live, 'node_modules'),
        pass: { ...hashed.live.nodeModules, startedAtMs: hashed.startedAtMs }, origin: { transactionId: 'lab-origin-tx' },
        manifest: { dependencyKey: LAB_DEPENDENCY_KEY }, controlRoot: path.join(labRoot, 'control') });
    if (!record) throw new Error(`the lab could not record the live node_modules (${refused})`);
    return { jobs: labJobsStore(record), projectRoot: layout.live, env: {} };
}

/** Every path whose page cache a cold run evicts: the lab and the shared git objects. */
function coldPaths(labRoot) {
    return [labRoot, git(REPO_ROOT, 'rev-parse', '--path-format=absolute', '--git-common-dir').concat('/objects')];
}

const FADVISE = `
import os, sys
dropped = 0
for top in sys.argv[1:]:
    for base, dirs, files in os.walk(top):
        for name in files:
            p = os.path.join(base, name)
            try:
                fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW)
            except OSError:
                continue
            try:
                os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
                dropped += 1
            finally:
                os.close(fd)
print(dropped)
`;

/** Resident share (in pages) of a sample file set, from fincore (util-linux); null when unavailable. */
function residency(files) {
    const result = spawnSync('fincore', ['--bytes', '--noheadings', '--raw', '--output', 'PAGES,SIZE', ...files], { encoding: 'utf8' });
    if (result.status !== 0) return null;
    let resident = 0;
    let pages = 0;
    for (const line of result.stdout.trim().split('\n')) {
        const [cached, size] = line.split(/\s+/).map(Number);
        resident += cached; pages += Math.ceil(size / 4096);
    }
    return pages > 0 ? resident / pages : null;
}

function sampleFiles(layout, candidate) {
    const pick = (directory) => fs.readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile()).slice(0, 400).map((entry) => path.join(entry.parentPath, entry.name));
    return [...pick(path.join(layout.live, 'node_modules')), ...pick(path.join(candidate.candidateRoot, 'node_modules'))];
}

function dropPageCache(labRoot, samples) {
    const before = residency(samples);
    const result = spawnSync('python3', ['-I', '-c', FADVISE, ...coldPaths(labRoot)], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`posix_fadvise drop failed: ${result.stderr.trim()}`);
    return { files: Number(result.stdout.trim()), residentBefore: before, residentAfter: residency(samples) };
}

/** Count one full `node_modules` pass for each digest set that holds one (ADR-257 S0). */
function countNodeModulesPasses(counter, ...digestSets) {
    for (const digests of digestSets) if (digests && Object.hasOwn(digests, 'nodeModules')) counter.nodeModulesPasses += 1;
}

/**
 * Click → restart_queued: the release fetch and the (approximated) adopt/seal.
 * With a carry context the adoption takes the production advisory (S8).
 */
function prepareJob(layout, candidate, counter = { nodeModulesPasses: 0 }, carry = null) {
    const marks = { acceptedAtMs: Date.now(), resolveStartedAtMs: Date.now() };
    git(layout.live, 'fetch', '--quiet', 'origin', `refs/tags/${layout.toTag}:refs/tags/${layout.toTag}`);
    marks.resolvedAtMs = Date.now();
    const manifest = JSON.parse(fs.readFileSync(candidate.manifestPath, 'utf8'));
    const skip = carry && adoptionMayCarry({ ...carry, manifest, serverDirectory: path.join(candidate.candidateRoot, 'server') });
    const adopted = {};
    for (const name of skip ? ['client', 'server'] : ['client', 'server', 'nodeModules']) {
        const directory = path.join(candidate.candidateRoot, name === 'nodeModules' ? 'node_modules' : name);
        adopted[name] = hashTree(directory);
        if (adopted[name].sha256 !== candidate.trees[name].sha256) throw new Error(`candidate ${name} drifted`);
    }
    countNodeModulesPasses(counter, adopted);
    marks.sealedAtMs = Date.now();
    marks.restartQueuedAtMs = marks.sealedAtMs;
    marks.activatorFirstTickAtMs = marks.restartQueuedAtMs;
    return marks;
}

/** The timed click → activated path, production functions in production order. */
async function runActivation(layout, candidate, database, { modelled = MODELLED, carry = null } = {}) {
    const counter = { nodeModulesPasses: 0 };
    const marks = prepareJob(layout, candidate, counter, carry);
    return { ...await activateJob(layout, candidate, database, marks, { counter, modelled, carry }), counter };
}

/** ADR-257 S8 before the gate, as prepareGitActivation: the authoritative plan, or nothing without a context. */
function carryPlan(candidate, carry) {
    if (!carry) return { names: undefined, options: {} };
    const plan = planActivationCarry({ ...carry, action: candidate });
    return { names: plan.carry ? CARRY_GENERATION_NAMES : undefined,
        options: plan.carry ? { carried: plan.carried } : { carryRefusal: plan.reason } };
}

/** The governed safe restart onwards: pre-gate, closed gate, modelled restart, post-boot verify. */
async function activateJob(layout, candidate, database, marks, { counter = { nodeModulesPasses: 0 }, modelled = MODELLED, carry = null } = {}) {
    marks.activationRequestedAtMs = Date.now();
    const source = { projectRoot: layout.live, originalHead: layout.originalHead, targetCommit: layout.targetCommit };
    const scope = { projectRoot: layout.live, candidateRoot: candidate.candidateRoot, manifestPath: candidate.manifestPath };
    const pinned = readActivationIdentity(scope);
    planSourceManifest(source);
    const roots = { projectRoot: layout.live, candidateRoot: candidate.candidateRoot };
    const fallback = (hashed) => {
        if (hashed.hashFallback) marks.hashFallback = true;
        countNodeModulesPasses(counter, hashed.candidate, hashed.live);
        return hashed;
    };
    const plan = carryPlan(candidate, carry);
    const candidateTrees = fallback(await hashActivationTrees({ ...roots, sides: ['candidate'], names: plan.names }));
    const validation = validateCandidate({ ...validationOptions(layout, candidate), treeDigests: { candidate: candidateTrees.candidate },
        ...plan.options });
    assertActivationIdentity(pinned, scope);
    marks.gateClosedAtMs = Date.now();
    assertActivationIdentity(pinned, scope);
    marks.validatedAtMs = Date.now();
    applySourceManifest(source);
    marks.sourceAppliedAtMs = Date.now();
    captureDatabaseSnapshot({ ...database, transactionId: candidate.transactionId, targetCommit: layout.targetCommit });
    marks.dbSnapshotAtMs = Date.now();
    const liveTrees = fallback(await hashActivationTrees({ ...roots, sides: ['live'], names: validation.names }));
    exchangeGenerations(validation, { names: [...validation.names], liveDigests: liveTrees.live, renames: [] });
    const promoted = fallback(await hashActivationTrees({ ...roots, sides: ['live'], names: validation.names }));
    verifyRuntimeIdentities(validation, { digests: promoted.live,
        proveCarried: validation.carried ? preHandoffCarryProof(carry) : undefined });
    marks.exchangedVerifiedAtMs = Date.now();
    marks.handoffAtMs = Date.now();
    marks.restartTriggeredAtMs = marks.handoffAtMs;
    marks.processUpAtMs = marks.restartTriggeredAtMs + modelled.restartScriptMs + modelled.processSwapMs;
    const bootStart = Date.now();
    const booted = await verifyBootstrappedRuntime(validationOptions(layout, candidate),
        carry ? { proveCarried: bootCarryProof(carry).prove } : {});
    if (booted.hashFallback) marks.hashFallback = true;
    // A full post-boot node_modules pass is exactly one that produced its pass record.
    countNodeModulesPasses(counter, booted.nodeModulesPass ? { nodeModules: booted.nodeModulesPass } : null);
    const verifyMs = Date.now() - bootStart;
    // The modelled restart has no wall clock of its own: shift the post-boot marks past it.
    marks.bootVerifyStartedAtMs = marks.processUpAtMs + modelled.bootInitMs;
    marks.runtimeVerifiedAtMs = marks.bootVerifyStartedAtMs + verifyMs;
    marks.gateOpenedAtMs = marks.runtimeVerifiedAtMs;
    marks.activatedAtMs = marks.runtimeVerifiedAtMs;
    return { marks, validation };
}

/** Return the layout to release A so the next run starts from the same state. */
function resetLayout(layout, candidate, database, validation) {
    rollbackGenerations(validation);
    rollbackSourceManifest({ projectRoot: layout.live, originalHead: layout.originalHead, targetCommit: layout.targetCommit });
    fs.rmSync(path.join(candidate.candidateRoot, 'activation-receipt.json'), { force: true });
    fs.rmSync(path.join(database.snapshotRoot, candidate.transactionId), { recursive: true, force: true });
}

function report(run, marks, cold, budgetMs, deferred = null) {
    const sources = deferred ? { ...SOURCES, ...DEFERRED_SOURCES } : SOURCES;
    const rows = stageDurations(marks).filter((row) => deferred || row.stage !== 'idle_to_activated')
        .map((row) => ({ ...row, source: sources[row.stage] }));
    const asserted = deferred ? 'idle_to_activated' : 'click_to_activated';
    const total = rows.find((row) => row.stage === asserted).ms;
    console.log(`\n# run ${run}${deferred ? ' (deferred: one live session)' : ''}${cold ? ' (cold page cache)' : ' (warm page cache)'}`);
    if (cold) console.log(`# fadvise DONTNEED: ${cold.files} files; sample residency ${fmtShare(cold.residentBefore)} → ${fmtShare(cold.residentAfter)}`);
    console.log(formatStageTable(rows));
    if (marks.hashFallback) console.log('# WARNING hashFallback: a hash child failed; trees were hashed on the main thread');
    const checks = deferred ? deferred.checks : [];
    for (const check of checks) console.log(`# check ${check.name}: ${check.pass ? 'PASS' : 'FAIL'} (${check.detail})`);
    const pass = total !== null && total <= budgetMs && checks.every((check) => check.pass);
    console.log(`# assert ${asserted} ${(total / 1000).toFixed(1)} s <= ${(budgetMs / 1000).toFixed(1)} s: ${pass ? 'PASS' : 'FAIL'}`);
    console.log(`RESULT ${JSON.stringify({ run, cold: Boolean(cold), deferred: Boolean(deferred), asserted, totalMs: total,
        budgetMs, pass, hashFallback: marks.hashFallback === true,
        stages: Object.fromEntries(rows.map((row) => [row.stage, row.ms])) })}`);
    return pass;
}

/**
 * ADR-257 S0 --carry verdict: the adjusted total replaces the lab's local fetch
 * (the resolve row) by the live fetch, and adds the live release lookup and
 * client publication that the lab does not run.
 */
function carryChecks(marks, counter, options, validation) {
    const rows = Object.fromEntries(stageDurations(marks).map((row) => [row.stage, row.ms]));
    const raw = rows.actual_update;
    const adjusted = raw === null ? null
        : raw - (rows.resolve ?? 0) + options.remoteMs + MODELLED_CARRY.releaseLookupMs + MODELLED_CARRY.clientPublicationMs;
    return { raw, adjusted, checks: [
        { name: 'the production plan carried node_modules', pass: Boolean(validation?.carried),
            detail: validation?.carried ? `carried from ${validation.carried.originTransactionId}`
                : `refused: ${validation?.carryRefusal ?? 'no plan'}` },
        { name: 'no full node_modules pass (carry used)', pass: counter.nodeModulesPasses === 0,
            detail: `${counter.nodeModulesPasses} full node_modules passes` },
        { name: 'adjusted actual_update within budget', pass: adjusted !== null && adjusted <= options.budgetMs,
            detail: `${fmtSeconds(adjusted)} <= ${fmtSeconds(options.budgetMs)}` },
    ] };
}

function reportCarry(run, marks, counter, options, validation) {
    const rows = stageDurations(marks).filter((row) => row.stage !== 'idle_to_activated')
        .map((row) => ({ ...row, source: { ...SOURCES, ...CARRY_SOURCES }[row.stage] }));
    const { raw, adjusted, checks } = carryChecks(marks, counter, options, validation);
    console.log(`\n# run ${run} (carry: dependencies unchanged)`);
    console.log(formatStageTable(rows));
    console.log(`# actual_update raw ${fmtSeconds(raw)}; adjusted ${fmtSeconds(adjusted)} (resolve → live fetch `
        + `${options.remoteMs} ms, + release lookup ${MODELLED_CARRY.releaseLookupMs} ms, `
        + `+ client publication ${MODELLED_CARRY.clientPublicationMs} ms)`);
    for (const check of checks) console.log(`# check ${check.name}: ${check.pass ? 'PASS' : 'FAIL'} (${check.detail})`);
    const pass = checks.every((check) => check.pass);
    console.log(`# assert carry run ${run}: ${pass ? 'PASS' : 'FAIL'}`);
    console.log(`RESULT ${JSON.stringify({ run, carry: true, rawMs: raw, adjustedMs: adjusted, budgetMs: options.budgetMs,
        nodeModulesPasses: counter.nodeModulesPasses, pass, stages: Object.fromEntries(rows.map((row) => [row.stage, row.ms])) })}`);
    return pass;
}

const fmtSeconds = (ms) => (ms === null ? '—' : `${(ms / 1000).toFixed(1)} s`);
const fmtShare = (value) => (value === null ? 'n/a' : `${(value * 100).toFixed(0)}%`);

/** The modules the deferred variant runs: production activator and the dialog's own reading. */
async function deferredModules() {
    try {
        const { createUpdateAutoActivator } = await import('../../server/services/update-auto-activator.js');
        const client = await import('../../src/components/version-upgrade/updateJobClient.ts');
        return { createUpdateAutoActivator, isScheduledUpdate: client.isScheduledUpdate,
            normalizeUpdateJob: client.normalizeUpdateJob };
    } catch (error) {
        throw new Error(`--deferred imports TypeScript modules; run under node --import tsx (${error.code || error.message})`);
    }
}

/** Poll `predicate` every 50 ms until it holds; throw after `timeoutMs`. */
async function until(predicate, timeoutMs, what) {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
}

/** A sqlite-style UTC timestamp a second in the past (the job's restart_queued time). */
const sqliteTime = (ms) => new Date(ms - 1_000).toISOString().replace('T', ' ').slice(0, 19);

/**
 * The deferred variant: the production auto-activator holds the job while one
 * session is live, then runs the activation once the session ends and the idle
 * debounce has passed. Returns the marks plus the checks the report prints.
 */
async function runDeferred(layout, candidate, database, options) {
    const modules = await deferredModules();
    const marks = prepareJob(layout, candidate);
    const state = { sessions: 1, attemptsWhileLive: 0, done: null, sessionEndedAtMs: null };
    const job = { id: `lab-job-${candidate.transactionId}`, owner_id: 1, state: 'restart_queued', auto_activate: 1,
        expected_version: VERSION, activation_identity_sha256: null, updated_at: sqliteTime(marks.restartQueuedAtMs) };
    const activator = modules.createUpdateAutoActivator({
        jobs: { listAutoActivatable: () => (state.done ? [] : [job]), listReceipts: () => [] },
        listQueuedRestarts: () => (state.done ? [] : [{ id: 'lab-row', sourceUpdateJobId: job.id, status: 'pending' }]),
        countSessions: () => state.sessions, getUser: () => ({ id: 1, role: 'owner' }),
        executeAsOwner: async ({ idleAtMs, stageMarks }) => {
            if (state.sessions > 0) { state.attemptsWhileLive += 1; return { status: 409, body: { status: 'deferred' } }; }
            const { activatorFirstTickAtMs: _labTick, ...queued } = marks;
            state.done = await activateJob(layout, candidate, database,
                { ...queued, ...stageMarks, ...(idleAtMs ? { idleAtMs } : {}) });
            return { status: 200, body: { status: 'ok' } };
        },
    });
    activator.start();
    try {
        await until(() => activator.statusFor(job.id)?.state === 'waiting_sessions', 10_000, 'the session wait');
        const snapshot = modules.normalizeUpdateJob({ id: job.id, state: 'restart_queued', autoActivate: true,
            autoActivation: activator.statusFor(job.id) });
        const scheduled = modules.isScheduledUpdate(snapshot);
        await new Promise((resolve) => { setTimeout(resolve, options.sessionMs); });
        const heldWhileLive = state.done === null;
        state.sessions = 0;
        state.sessionEndedAtMs = Date.now();
        activator.noteActivity('ended');
        await until(() => state.done !== null, 180_000, 'the activation');
        return { ...state.done, deferred: { checks: deferredChecks(state, { scheduled, heldWhileLive }) } };
    } finally { activator.stop(); }
}

/** The deferred variant's checks besides the T0 → activated budget. */
function deferredChecks(state, { scheduled, heldWhileLive }) {
    const idleAt = state.done.marks.idleAtMs;
    const debounce = Number.isSafeInteger(idleAt) ? idleAt - state.sessionEndedAtMs : null;
    return [
        { name: 'job reads as scheduled while the session is live', pass: scheduled, detail: `isScheduledUpdate=${scheduled}` },
        { name: 'no attempt while the session is live (the executor never ran)',
            pass: heldWhileLive && state.attemptsWhileLive === 0, detail: `attempts while live ${state.attemptsWhileLive}` },
        { name: 'attempt only after the idle debounce', pass: debounce !== null && debounce >= 3_000,
            detail: `session end → T0 ${debounce} ms` },
    ];
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const sourceRoot = resolveSourceRoot(options.sourceRoot);
    const labRoot = fs.mkdtempSync(path.join(labParent(), 'nassaj-activation-lab-'));
    console.log(`# lab ${labRoot} · ${options.from} → ${options.to} · source trees from ${sourceRoot}`);
    let allPass = true;
    try {
        const layout = { ...createLiveCheckout(labRoot, sourceRoot, options), toTag: options.to.replace(/^refs\/tags\//, '') };
        const candidate = createCandidate(labRoot, layout, { carry: options.carry });
        const database = createDatabase(labRoot, options.dbMb);
        const samples = sampleFiles(layout, candidate);
        const carry = options.carry ? await createCarryContext(labRoot, layout) : null;
        for (let run = 1; run <= options.runs; run += 1) {
            const cold = options.cold ? dropPageCache(labRoot, samples) : null;
            const { marks, validation, counter, deferred = null } = options.deferred
                ? await runDeferred(layout, candidate, database, options)
                : await runActivation(layout, candidate, database, carry ? { modelled: MODELLED_CARRY, carry } : {});
            const pass = options.carry ? reportCarry(run, marks, counter, options, validation)
                : report(run, marks, cold, options.budgetMs, deferred);
            allPass = pass && allPass;
            if (run < options.runs) resetLayout(layout, candidate, database, validation);
        }
    } finally {
        if (options.keep) console.log(`# kept ${labRoot}`);
        else fs.rmSync(labRoot, { recursive: true, force: true });
    }
    process.exitCode = allPass ? 0 : 1;
}

await main();
