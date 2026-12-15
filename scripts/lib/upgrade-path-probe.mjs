#!/usr/bin/env node
// upgrade-path-probe.mjs — one leg of the upgrade-path gate (B-1584).
//
// This file is run by scripts/lib/upgrade-path-gate.mjs as a child process whose
// working directory is ONE installed release tree (the previous tag or the
// candidate), under `node --import tsx`. It imports that tree's OWN modules by
// absolute path, so the code under test is the release's real code, never this
// checkout's. It only imports node builtins itself, so it runs unchanged against
// any tree.
//
// Roles (spec.role):
//   write     — the tree's real durable worker (createSourceUpdateWorker: claim,
//               lease, fence, receipts, effect registry, candidate sealing) runs
//               one job through the tree's real createSourceUpdater, with release
//               discovery by the tree's git-tag discovery. Git runs for real over
//               the node's core.sshCommand (a local transport shim). The candidate
//               build is spawned through the updater's real runner, re-pointed at
//               upgrade-path-candidate-build.mjs, which runs the RESOLVED builder's
//               buildSourceUpdateCandidate with npm and the two builders faked.
//               Only the restart-queue insert is emulated: server/index.js owns
//               that wiring and cannot be imported without booting the server.
//   read      — the tree's real findSourceUpdateActivation resolves the queued
//               safe-restart row (what executeActionRow runs before the restart).
//   bootstrap — the tree's boot-time action read (readBootstrapActivationAction,
//               used by completeBootstrappedSourceUpdate) and validateCandidate,
//               as the replacement process runs them.
//   activate  — (ADR-252 M3) the tree's in-gate generation exchange of the staged
//               candidate, as that tree's activator runs it (spec.names), which
//               writes activation-receipt.json. Source apply, DB snapshot and the
//               restart are not part of the receipt and are not run.
//               spec.carry (ADR-257 S10): the activator carries the live
//               node_modules with the plan its route would pass (the tree's own
//               hash, stat walk and boot id of the live tree); only server and
//               client are exchanged and the receipt records `carried`.
//   boot      — (ADR-252 M3) the tree's post-boot runtime verification against
//               the receipt on the node (a receipt left by another tree's
//               activator), then that tree's rollbackGenerations in a fresh
//               validation, proven by full hashes against receipt.previous.
//               spec.proveFullHash: before the real boot, a stray file is put
//               into the not-yet-exchanged candidate client tree after the boot's
//               validation; the boot client exchange must refuse it BEFORE any
//               rename, which only a full hash can do.
//               ADR-257 S10: the participating names (all three, or server and
//               client after a carry) must be exchanged, and a carried
//               node_modules must still be the `carried` digest, before and
//               after the rollback. A tree from before ADR-257 has neither.
//
// The result is written as JSON to spec.resultFile; the exit code is 0 whenever
// a result was written (the verdict is in the JSON), 2 when the probe crashed.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const OWNER_ID = 1;

/** Import a module of the tree under test by its repository-relative path. */
function importFromTree(treeRoot, relative) {
    return import(pathToFileURL(path.join(treeRoot, relative)).href);
}

/** sha-256 hex of a string or buffer. */
function sha256(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

/** Initialise (and migrate) the sandbox database with the tree's own code. */
async function openDatabase(treeRoot) {
    const connection = await importFromTree(treeRoot, 'server/modules/database/connection.js');
    const { initializeDatabase } = await importFromTree(treeRoot, 'server/modules/database/init-db.js');
    connection.closeConnection();
    await initializeDatabase();
    const db = await importFromTree(treeRoot, 'server/modules/database/index.js');
    return { getConnection: connection.getConnection, ...db };
}

/** Make sure the owner principal the job is bound to exists (foreign keys). */
function ensureOwner(getConnection) {
    const db = getConnection();
    if (db.prepare('SELECT id FROM users WHERE id = ?').get(OWNER_ID)) return;
    const columns = new Set(db.prepare('PRAGMA table_info(users)').all().map((column) => column.name));
    const values = { id: OWNER_ID, username: 'upgrade-gate-owner', password_hash: 'x', role: 'owner' };
    const names = Object.keys(values).filter((name) => columns.has(name));
    db.prepare(`INSERT INTO users (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`)
        .run(...names.map((name) => values[name]));
}

/** Create the durable job the owner's update request creates (state `accepted`). */
function createJob(dbModule, version) {
    const { sourceUpdateJobsDb, hashSourceUpdateIdempotencyKey, sourceUpdateRequestFingerprint } = dbModule;
    const jobId = crypto.randomUUID();
    const strategy = 'git-checkout-v2';
    sourceUpdateJobsDb.createOrReuse({
        id: jobId, ownerId: OWNER_ID, expectedVersion: version, strategy, autoActivate: true,
        idempotencyKeyHash: hashSourceUpdateIdempotencyKey(jobId),
        requestFingerprint: sourceUpdateRequestFingerprint(OWNER_ID, version, strategy, true),
    });
    return jobId;
}

/** The tree's real runner; the candidate builder spawn is re-pointed at the gate's wrapper. */
function commandRunnerFor(runFile, wrapper, record) {
    return (command, args, options = {}) => {
        if (command === process.execPath && args.length === 3 && args[1] === '--plan') {
            record.candidateBuilds += 1;
            record.builder = path.basename(args[0]);
            return runFile(command, [wrapper, ...args], options);
        }
        return runFile(command, args, options);
    };
}

/** Insert the bound safe-restart row as server/index.js queueSourceUpdateRestart does. */
function queueRestartRow(dbModule, state) {
    return async (request) => {
        state.rowId = crypto.randomUUID();
        return dbModule.pendingServerActionsDb.insert({
            id: state.rowId, actionType: 'safe-restart', expectedServerBuildId: request.expectedServerBuildId,
            sourceUpdateJobId: request.sourceUpdateJobId, sourceUpdateTransactionId: request.transactionId,
            activationIdentitySha256: request.activationIdentitySha256, releaseCommit: request.releaseCommit,
        }) === 1;
    };
}

/** The gate control root the tree's maintenance gate uses for this node. */
async function controlRoot(spec) {
    const { createUpdateMaintenanceGate } = await importFromTree(spec.treeRoot, 'server/services/update-maintenance-gate.js');
    return createUpdateMaintenanceGate({ projectPath: spec.nodeRoot }).paths.controlRoot;
}

/** Build the tree's worker exactly as server/index.js wires it for git-checkout-v2. */
async function createWorker(spec, dbModule, record, state) {
    const { createSourceUpdater, runFile } = await importFromTree(spec.treeRoot, 'server/services/source-updater.js');
    const { createSourceUpdateWorker } = await importFromTree(spec.treeRoot, 'server/services/source-update-worker.js');
    const { createGitTagReleaseDiscovery } = await importFromTree(spec.treeRoot, 'server/services/git-tag-release-discovery.js');
    const loadedRuntimeCommit = () => spec.loadedRuntimeCommit;
    const updateSource = createSourceUpdater({
        appRoot: spec.nodeRoot, activeSessionCount: () => 0, env: process.env,
        commandRunner: commandRunnerFor(runFile, spec.candidateBuildWrapper, record),
        queueRestartAction: queueRestartRow(dbModule, state), removeRestartAction: async () => true,
        loadedRuntimeCommit,
    });
    return createSourceUpdateWorker({
        resolveRelease: createGitTagReleaseDiscovery({ appRoot: spec.nodeRoot, env: process.env }),
        receiptRoot: path.join(await controlRoot(spec), 'job-receipts'), loadedRuntimeCommit,
        runUpdate: (job, _release, context) => updateSource(job.expected_version, { jobId: job.id, ...context }),
    });
}

/** Role `write`: one owner job through the tree's real worker and updater. */
async function writeRole(spec) {
    const { getConnection, ...dbModule } = await openDatabase(spec.treeRoot);
    ensureOwner(getConnection);
    const jobId = createJob(dbModule, spec.targetVersion);
    const record = { candidateBuilds: 0, builder: null };
    const state = { rowId: null };
    const worker = await createWorker(spec, dbModule, record, state);
    await worker.processOne();
    const job = dbModule.sourceUpdateJobsDb.getById(jobId);
    if (job?.state !== 'restart_queued') {
        return { ok: false, code: job?.error_code || `upgrade_gate_job_${job?.state ?? 'missing'}`,
            detail: String(job?.error_message || '').slice(0, 400) };
    }
    const effects = getConnection().prepare('SELECT COUNT(*) AS n FROM source_update_effects WHERE job_id = ?')
        .get(jobId)?.n ?? null;
    const actionFile = path.join(await controlRoot(spec), 'candidates', job.transaction_id, 'activation-action.json');
    const actionBytes = fs.readFileSync(actionFile, 'utf8');
    return {
        ok: true, jobId, rowId: state.rowId, transactionId: job.transaction_id, commit: job.release_commit,
        actionKeys: Object.keys(JSON.parse(actionBytes)).sort(), actionSha256: sha256(actionBytes.trim()),
        candidateBuilds: record.candidateBuilds, builder: record.builder, registeredEffects: effects,
    };
}

/** Role `read`: resolve the queued row through the tree's real command-board reader. */
async function readRole(spec) {
    const { pendingServerActionsDb } = await openDatabase(spec.treeRoot);
    const { findSourceUpdateActivation } = await importFromTree(spec.treeRoot, 'server/routes/system.js');
    const row = pendingServerActionsDb.getById(spec.rowId);
    if (!row) return { ok: false, code: 'upgrade_gate_row_missing' };
    const resolved = findSourceUpdateActivation(row, spec.nodeRoot);
    if (!resolved) return { ok: false, code: 'source_update_action_missing' };
    if (resolved.action?.targetCommit !== spec.expectedCommit) return { ok: false, code: 'upgrade_gate_target_mismatch' };
    return { ok: true, actionKeys: Object.keys(resolved.action).filter((key) => key !== 'candidateRoot').sort() };
}

/** Role `bootstrap`: the replacement process's boot-time read, then candidate validation. */
async function bootstrapRole(spec) {
    const activation = await importFromTree(spec.treeRoot, 'scripts/lib/source-update-activation.mjs');
    const { readBootstrapActivationAction, validateCandidate } = activation;
    if (typeof readBootstrapActivationAction !== 'function') return { ok: false, code: 'upgrade_gate_bootstrap_reader_missing' };
    const candidateRoot = path.join(await controlRoot(spec), 'candidates', spec.transactionId);
    const action = readBootstrapActivationAction(candidateRoot, spec.transactionId);
    if (action.targetCommit !== spec.expectedCommit) return { ok: false, code: 'upgrade_gate_target_mismatch' };
    validateCandidate({
        projectRoot: spec.nodeRoot, candidateRoot, transactionId: action.transactionId,
        releaseCommit: action.targetCommit, version: action.version,
        manifestPath: action.manifestPath, manifestSha256: action.manifestSha256,
    });
    return { ok: true, actionKeys: Object.keys(action).sort() };
}

const RECEIPT_FILE = 'activation-receipt.json';
const GENERATIONS = Object.freeze(['nodeModules', 'server', 'client']);
const TAMPER_FILE = '.upgrade-path-gate-tamper';

/** A probe verdict that is not an exception: a bounded code and a short detail. */
function failure(code, detail = code) {
    return { ok: false, code, detail: String(detail).slice(0, 400) };
}

/** The candidate root and the bound action, read with the tree's boot-time reader. */
async function boundAction(spec, activation) {
    const candidateRoot = path.join(await controlRoot(spec), 'candidates', spec.transactionId);
    const action = activation.readBootstrapActivationAction(candidateRoot, spec.transactionId);
    if (action.targetCommit !== spec.expectedCommit) throw new Error('upgrade_gate_target_mismatch');
    return { candidateRoot, options: {
        projectRoot: spec.nodeRoot, candidateRoot, transactionId: action.transactionId,
        releaseCommit: action.targetCommit, version: action.version,
        manifestPath: action.manifestPath, manifestSha256: action.manifestSha256,
    } };
}

/** The shape of the receipt on disk: never its digests, only its keys and states. */
function receiptShape(candidateRoot) {
    const receipt = JSON.parse(fs.readFileSync(path.join(candidateRoot, RECEIPT_FILE), 'utf8'));
    const steps = receipt.steps || {};
    return {
        schemaVersion: receipt.schemaVersion, state: receipt.state, keys: Object.keys(receipt).sort(),
        steps: Object.fromEntries(GENERATIONS.map((name) => [name, steps[name]?.state ?? null])),
        stepKeys: [...new Set(Object.values(steps).flatMap((step) => Object.keys(step || {})))].sort(),
        previousKeys: [...new Set(Object.values(receipt.previous || {}).flatMap((id) => Object.keys(id || {})))].sort(),
    };
}

/**
 * ADR-257 S10: the carry plan a release-mode route passes when conditions 1–7
 * hold, taken from the live node_modules with the tree's own primitives. The
 * plan's decision itself is covered by the tree's dependency-carry tests.
 */
async function carriedPlanOf(spec) {
    const identity = await importFromTree(spec.treeRoot, 'scripts/lib/source-update-tree-identity.mjs');
    if (typeof identity.statTree !== 'function') throw new Error('upgrade_gate_carry_unsupported');
    const directory = path.join(spec.nodeRoot, 'node_modules');
    const metadata = fs.lstatSync(directory, { bigint: true });
    const { sha256: digest, files } = identity.hashTree(directory);
    const walk = identity.statTree(directory);
    return { originTransactionId: 'upgrade-gate-carry-origin', sha256: digest, files, dev: String(metadata.dev),
        ino: String(metadata.ino), fingerprintSha256: walk.sha256, bootId: walk.bootId };
}

/**
 * Role `activate`: the tree's own exchange as its activator runs it in the
 * closed gate. A tree with hashActivationTrees (ADR-252 S1) hashes the
 * candidate before the gate and the live trees right before the exchange, and
 * records a stage mark; an older tree validates and exchanges with full hashes.
 * With spec.carry the plan rides validateCandidate, as on the route.
 */
async function activateRole(spec) {
    const activation = await importFromTree(spec.treeRoot, 'scripts/lib/source-update-activation.mjs');
    const { candidateRoot, options } = await boundAction(spec, activation);
    const names = spec.names;
    if (spec.carry) options.carried = await carriedPlanOf(spec);
    if (typeof activation.hashActivationTrees !== 'function') {
        const validation = activation.validateCandidate(options);
        activation.exchangeGenerations(validation, { names });
        if (names.includes('client')) activation.verifyRuntimeIdentities(validation);
        return { ok: true, path: 'full-hash', receipt: receiptShape(candidateRoot) };
    }
    const scope = { projectRoot: spec.nodeRoot, candidateRoot, ...(spec.carry ? { names } : {}) };
    const before = await activation.hashActivationTrees({ ...scope, sides: ['candidate'] });
    const validation = activation.validateCandidate({ ...options, treeDigests: { candidate: before.candidate } });
    if (spec.carry && validation.carried == null) return failure('upgrade_gate_carry_unsupported');
    const live = await activation.hashActivationTrees({ ...scope, sides: ['live'] });
    activation.exchangeGenerations(validation, { names, liveDigests: live.live, renames: [] });
    if (names.includes('client')) {
        const promoted = await activation.hashActivationTrees({ ...scope, sides: ['live'] });
        activation.verifyRuntimeIdentities(validation, { digests: promoted.live });
    }
    activation.recordActivationStageTimings?.(validation, { exchangedVerifiedAtMs: Date.now() });
    return { ok: true, path: 'adr-252', receipt: receiptShape(candidateRoot) };
}

/** The tree's post-boot verification; before ADR-252 S1, server/index.js ran these three calls. */
async function bootVerify(activation, options, beforeClientExchange) {
    if (typeof activation.verifyBootstrappedRuntime === 'function') {
        return activation.verifyBootstrappedRuntime(options, { beforeClientExchange });
    }
    const validation = activation.validateCandidate(options);
    beforeClientExchange?.(validation);
    activation.exchangeGenerations(validation, { names: ['client'] });
    return { validation, identities: activation.verifyRuntimeIdentities(validation) };
}

/**
 * The boot client exchange must hash the candidate client in full: a stray
 * file put in it after the boot's validation is refused before any rename.
 * A seeded or reused digest would let the rename happen first.
 */
async function proveFullHashAtBoot(activation, options, candidateRoot) {
    if (receiptShape(candidateRoot).state === 'exchanged') return failure('upgrade_gate_full_hash_not_applicable');
    let tamper = null;
    let error = null;
    try {
        await bootVerify(activation, options, (validation) => {
            tamper = path.join(validation.candidates.client, TAMPER_FILE);
            fs.writeFileSync(tamper, 'upgrade-path gate\n', { mode: 0o600 });
        });
    } catch (caught) { error = caught; } finally { if (tamper) fs.rmSync(tamper, { force: true }); }
    const client = receiptShape(candidateRoot).steps.client;
    if (!error) return failure('upgrade_gate_boot_trusted_stale_digest');
    if (!/generation identity mismatch/.test(error.message) || ['forward_intent', 'exchanged'].includes(client)) {
        return failure('upgrade_gate_boot_refused_after_rename', error.message);
    }
    return null;
}

/**
 * Every live tree hashed in full equals the receipt's recorded previous
 * identity; a carried node_modules (ADR-257) equals its `carried` digest.
 */
async function liveEqualsPrevious(spec, validation, candidateRoot) {
    const { hashTree } = await importFromTree(spec.treeRoot, 'scripts/lib/source-update-tree-identity.mjs');
    const receipt = JSON.parse(fs.readFileSync(path.join(candidateRoot, RECEIPT_FILE), 'utf8'));
    return GENERATIONS.every((name) => {
        const expected = name === 'nodeModules' && validation.carried ? validation.carried : receipt.previous?.[name];
        const actual = hashTree(validation.live[name]);
        return actual.sha256 === expected?.sha256 && actual.files === expected.files;
    });
}

/**
 * ADR-257 S10: the identity each name must have after boot. The participating
 * names (`validation.names`; all three on a tree from before ADR-257) are the
 * manifest's; a carried node_modules is the receipt's `carried` digest.
 */
function bootIdentityMismatch(validation, identities) {
    const expected = (name) => (name === 'nodeModules' && validation.carried ? validation.carried
        : validation.manifest.trees[name]);
    return GENERATIONS.some((name) => identities[name]?.sha256 !== expected(name).sha256);
}

/** Role `boot`: the tree's post-boot verify of the receipt on the node, then its rollback. */
async function bootRole(spec) {
    const activation = await importFromTree(spec.treeRoot, 'scripts/lib/source-update-activation.mjs');
    const { candidateRoot, options } = await boundAction(spec, activation);
    const receiptBefore = receiptShape(candidateRoot);
    if (receiptBefore.schemaVersion !== 1) return failure('upgrade_gate_receipt_schema', receiptBefore.schemaVersion);
    const refused = spec.proveFullHash ? await proveFullHashAtBoot(activation, options, candidateRoot) : null;
    if (refused) return refused;
    const { validation, identities } = await bootVerify(activation, options);
    const receiptAfterBoot = receiptShape(candidateRoot);
    const participating = validation.names || GENERATIONS;
    if (receiptAfterBoot.state !== 'exchanged' || participating.some((name) => receiptAfterBoot.steps[name] !== 'exchanged')) {
        return failure('upgrade_gate_boot_not_exchanged', JSON.stringify(receiptAfterBoot.steps));
    }
    if (bootIdentityMismatch(validation, identities)) return failure('upgrade_gate_boot_identity_mismatch');
    // A new process rolls back: a fresh validation, full hashes only.
    const fresh = activation.validateCandidate(options);
    activation.rollbackGenerations(fresh);
    const receiptAfterRollback = receiptShape(candidateRoot);
    if (receiptAfterRollback.state !== 'rolled_back' || !await liveEqualsPrevious(spec, fresh, candidateRoot)) {
        return failure('upgrade_gate_rollback_incomplete', receiptAfterRollback.state);
    }
    return { ok: true, fullHash: spec.proveFullHash ? 'refused_before_rename' : null, carried: Boolean(validation.carried),
        receiptBefore, receiptAfterBoot, receiptAfterRollback };
}

/** A bounded error code for the report: never a path or free text. */
function errorCode(error) {
    const code = typeof error?.code === 'string' && error.code ? error.code : error?.message;
    return typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : 'upgrade_gate_probe_error';
}

const ROLES = Object.freeze({
    write: writeRole, read: readRole, bootstrap: bootstrapRole, activate: activateRole, boot: bootRole,
});

async function main() {
    const spec = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
    let result;
    try {
        if (!Object.hasOwn(ROLES, spec.role)) throw new Error('upgrade_gate_role_invalid');
        result = await ROLES[spec.role](spec);
    } catch (error) {
        result = { ok: false, code: errorCode(error), detail: String(error?.message || error).slice(0, 400) };
    }
    fs.writeFileSync(spec.resultFile, `${JSON.stringify(result)}\n`, { mode: 0o600 });
}

main().then(() => process.exit(0), (error) => {
    process.stderr.write(`upgrade-path-probe: ${error?.stack || error}\n`);
    process.exit(2);
});
