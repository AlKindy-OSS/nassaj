// upgrade-path-return-legs.mjs — an updated release that cannot start (ADR-283 S0, B-2134).
//
// Each leg installs the PREVIOUS published release as a running sandbox node (its own
// builders, installer and pm2 app, exactly as the candidate-leaves leg installs the
// candidate), then presses the real update button for a made-up release: the candidate's
// tree plus one fault (upgrade-path-synthetic-release.mjs). So the previous release's
// code performs the exchange and the candidate's code has to deal with the failed start,
// as on a node installed today. After the click nothing touches the node.
//
//   return-after-load-failure     (L1) the release throws while loading. The previous
//                                 version must serve again by itself: same login, same
//                                 data, gate OPEN, job rolled_back, Restart row harmless.
//                                 Then a good newer release is published and activates.
//   stop-after-migration-failure  (L2) it throws after its migrations ran. The gate must
//                                 be MANUAL, the sandbox database exactly as the failed
//                                 release left it, and browsers must get a readable page.
//   return-with-edited-source     (L3) L1, but a file the release changes is edited after
//                                 the exchange. The previous version serves, degraded; the
//                                 edit survives. After the doctor restores the source, restart
//                                 the sandbox, check settlement and install a good newer release.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import {
    FAILED_JOB_STATES, discoverTarget, driveUpdate, fail, jobObserver, login, onSandboxNode, realSleep, startButtonUpdate,
    waitForHealth,
} from './upgrade-path-candidate-leaves.mjs';
import { git } from './upgrade-path-gate-git.mjs';
import { pm2, pm2App } from './upgrade-path-leaves-node.mjs';
import {
    FAULT_DATABASE_COPY, FAULT_SOURCE_FILE, FAULT_TABLE, commitSyntheticRelease, publishRelease, readFaultMarker,
} from './upgrade-path-synthetic-release.mjs';

/** The legs, in execution order; every return leg blocks the release. */
export const RETURN_LEGS = Object.freeze([
    { id: 'return-after-load-failure', fault: 'load', enforced: true },
    { id: 'stop-after-migration-failure', fault: 'migration', enforced: true },
    { id: 'return-with-edited-source', fault: 'load', enforced: true },
]);

/**
 * Bounds (ms). faultMs covers the builds, the idle wait and the restart; settleMs is
 * how long the node may take after the fault to serve the previous version (or MANUAL);
 * discoveryMs how long until it offers the good release: the sandbox node looks every
 * GATE_DISCOVERY_TTL_MS, so a longer wait means that setting no longer works (T-2286).
 */
export const RETURN_LIMITS = Object.freeze({
    faultMs: 20 * 60 * 1000, settleMs: 5 * 60 * 1000, jobMs: 30 * 1000, discoveryMs: 30 * 1000, pollMs: 100,
});
/** Two installed trees, the update's staged generations and a second update. */
const RETURN_MIN_FREE_BYTES = 8 * 1024 ** 3;
const EDIT = '\n// edited on this node by its owner\n';
const EARLY_ROW = 'upgrade-gate-early';
const LAST_ROW = 'upgrade-gate-just-before-the-click';
/** Dead ends of the update itself: seeing one before the fault means the leg never reached its subject. */
const DEAD_JOB = (job) => FAILED_JOB_STATES.has(job?.state) || job?.autoActivation?.terminal === true;

/** The node's maintenance journal, or null when it cannot be read. */
export function readGateJournal(nodeRoot) {
    try {
        return JSON.parse(readFileSync(path.join(nodeRoot, '.git', 'nassaj-source-update', 'journal.json'), 'utf8'));
    } catch { return null; }
}

/** The commits the node's served generations were built from. */
function servedCommits(nodeRoot) {
    return Object.fromEntries(['dist-server', 'dist'].map((name) => {
        try {
            return [name, JSON.parse(readFileSync(path.join(nodeRoot, name, 'BUILD_PROVENANCE.json'), 'utf8')).commit];
        } catch { return [name, null]; }
    }));
}

/** `state/phase` of a journal, for timelines and details. */
const describeGate = (journal) => (journal ? `${journal.state}/${journal.phase ?? '-'}` : 'unreadable');

/** Store one row through the app (a named credential entry with a dummy value). */
async function writeRow(http, session, name) {
    const reply = await http.request('/api/settings/credentials', { method: 'POST', token: session.token,
        body: { credentialName: name, credentialType: 'upgrade_gate', credentialValue: 'not-a-secret' } });
    if (reply.status !== 200) throw new Error(`could not write the row ${name}: HTTP ${reply.status}`);
}

/** Which of the leg's rows are missing when read back with `token` (all of them on a refused read). */
async function missingRows(http, token) {
    const reply = await http.request('/api/settings/credentials?type=upgrade_gate', { token });
    const names = reply.status === 200 ? (reply.json?.credentials ?? []).map((row) => row.credential_name) : [];
    return [EARLY_ROW, LAST_ROW].filter((name) => !names.includes(name));
}

/**
 * Follow the update until the broken release records its fault. Only reads, apart
 * from `onJournal` (L3's owner edits a file there).
 * @returns {Promise<{fault?: object, failure?: object, timeline: object[]}>}
 */
export async function waitForFault({ readFault, readJournal, observeJob, onJournal, limits = RETURN_LIMITS,
    sleep = realSleep, now = Date.now }) {
    const started = now();
    const timeline = [];
    const note = (state) => {
        if (timeline.at(-1)?.state !== state) timeline.push({ at: Math.round((now() - started) / 1000), state });
    };
    for (let tick = 0; now() - started < limits.faultMs; tick += 1) {
        const journal = readJournal();
        if (journal?.gateClosed) note(describeGate(journal));
        onJournal?.(journal);
        const fault = readFault();
        if (fault) { note(`fault:${fault.fault}`); return { fault, timeline }; }
        if (tick % 10 === 0 && !journal?.gateClosed) {
            const { job } = await observeJob();
            if (job) note(job.state);
            if (DEAD_JOB(job)) {
                return { timeline, failure: fail('return_update_never_restarted',
                    `job ${job.state} ${job.errorCode ?? job.autoActivation?.code ?? ''}`.trim()) };
            }
        }
        await sleep(limits.pollMs);
    }
    return { timeline, failure: fail('return_fault_not_reached', timeline.at(-1)?.state) };
}

/** What the node looks like now, in one line: the evidence of an unmet leg. */
async function nodeEvidence({ http, ctx, layout, env, processName }) {
    const names = { [ctx.candidateCommit]: 'previous', [ctx.broken.commit]: 'failed release' };
    const served = servedCommits(layout.node);
    const app = pm2App(layout, env, processName);
    let answer = 'no answer';
    try { answer = `HTTP ${(await http.request('/health')).status}`; } catch { /* no listener */ }
    return `gate ${describeGate(readGateJournal(layout.node))}; dist-server=${names[served['dist-server']] ?? 'unknown'}; `
        + `/health ${answer}; pm2=${app?.status}/pid ${app?.pid}/${app?.restarts} restart(s)`;
}

/** Wait until the previous version serves from a new process, touching nothing. */
async function waitForReturn(node, fault, limits) {
    const { http, ctx, fromPid } = node;
    const health = await waitForHealth({ http, deadlineMs: limits.settleMs, accept: (body) => body.status === 'ok'
        && body.runtimeVersion === ctx.candidateVersion && body.pid !== fromPid && body.pid !== fault.pid });
    return health ? null : fail('return_previous_version_not_serving',
        `${Math.round(limits.settleMs / 1000)}s after the release threw (pid ${fault.pid}): ${await nodeEvidence(node)}`);
}

/** Poll the update job until it reaches `state`; returns what it is otherwise. */
async function jobProblem(observeJob, state, limits) {
    const deadline = Date.now() + limits.jobMs;
    let job = null;
    while (Date.now() < deadline) {
        job = (await observeJob()).job ?? job;
        if (job?.state === state) return null;
        await realSleep(1000);
    }
    return `job=${job?.state}${job?.errorCode ? `:${job.errorCode}` : ''}, expected ${state}`;
}

/** The checks L1 and L3 share once the previous version serves again. */
async function previousVersionProblems(node, session, oldToken) {
    const { http, owner, ctx, layout } = node;
    const problems = [];
    const { json: health } = await http.request('/health');
    if (health?.serverLoadedOid !== ctx.candidateCommit) problems.push(`serverLoadedOid=${health?.serverLoadedOid}`);
    for (const [name, commit] of Object.entries(servedCommits(layout.node))) {
        if (commit !== ctx.candidateCommit) problems.push(`${name} built from ${commit}`);
    }
    const journal = readGateJournal(layout.node);
    if (journal?.state !== 'OPEN' || journal.gateClosed !== false) problems.push(`gate ${describeGate(journal)}`);
    const withOldLogin = await missingRows(http, oldToken);
    if (withOldLogin.length) problems.push(`the login from before the click cannot read ${withOldLogin.join(', ')}`);
    session.token = await login(http, owner);
    const missing = await missingRows(http, session.token);
    if (missing.length) problems.push(`rows lost: ${missing.join(', ')}`);
    return problems;
}

/** The safe-restart rows still offered on the command board. */
async function restartRows(http, session) {
    const reply = await http.request('/api/system/pending', { token: session.token });
    if (reply.status !== 200) throw new Error(`command board HTTP ${reply.status}`);
    return reply.json.actions.filter((row) => row.actionType === 'safe-restart');
}

/** ADR-283 §3.6: a Restart row left by the failed update may be listed, but pressing it must be refused. */
async function leftoverRestartProblems({ http }, session) {
    const problems = [];
    const { json: before } = await http.request('/health');
    for (const row of await restartRows(http, session)) {
        const reply = await http.request(`/api/system/pending/${encodeURIComponent(row.id)}/execute`,
            { method: 'POST', token: session.token, body: {} });
        if (reply.status !== 409) problems.push(`leftover Restart row answered HTTP ${reply.status} ${reply.json?.status ?? ''}`);
    }
    const { json: after } = await http.request('/health');
    if (after?.pid !== before?.pid) problems.push('the leftover Restart row restarted the node');
    return problems;
}

/**
 * Ask until the node offers the release that was just published; `limits.discoveryMs` is the most it may take.
 * @returns {Promise<{waitedMs?: number, failure?: object}>}
 */
export async function waitForOffer(discover, limits = RETURN_LIMITS, { sleep = realSleep, now = Date.now } = {}) {
    const started = now();
    for (;;) {
        let problem = null;
        try { await discover(); } catch (error) { problem = error.message; }
        const waitedMs = now() - started;
        if (!problem && waitedMs <= limits.discoveryMs) return { waitedMs };
        if (waitedMs > limits.discoveryMs) {
            return { failure: fail('return_good_release_not_offered', `${Math.round(waitedMs / 1000)}s after it was published: ${problem ?? 'offered too late'}`) };
        }
        await sleep(2000);
    }
}

/** Publish a good newer release, wait until the node discovers it, and update to it. */
async function updateToRepaired(node, session, limits) {
    const { http, ctx, layout } = node;
    const { version } = ctx.repaired;
    const commit = commitSyntheticRelease({ bare: ctx.bare, candidateCommit: ctx.failedFrom, version, parent: ctx.broken.commit });
    publishRelease(ctx.bare, { commit, tag: `v${version}` });
    const next = { version, commit };
    const offered = await waitForOffer(() => discoverTarget(http, session.token, next), limits);
    if (offered.failure) return offered.failure;
    node.timings.offeredMs = offered.waitedMs;
    const { json: health } = await http.request('/health');
    const updated = await driveUpdate({ ...node, ctx: { ...ctx, next }, fromPid: health.pid, timings: {} });
    if (!updated.ok) return fail('return_good_update_failed', `${updated.code}: ${updated.detail}`, { timeline: updated.timeline });
    const problems = (await missingRows(http, session.token)).map((name) => `row lost: ${name}`);
    if ((await restartRows(http, session)).length) problems.push('a Restart row is still offered');
    const journal = readGateJournal(layout.node);
    if (journal?.gateClosed !== false) problems.push(`gate ${describeGate(journal)}`);
    return problems.length ? fail('return_good_update_incomplete', problems.join('; ')) : { ok: true, timeline: updated.timeline };
}

/** L1 after the fault. */
async function verifyCleanReturn(node, { session, oldToken, observeJob, limits }) {
    const problems = await previousVersionProblems(node, session, oldToken);
    const { json: health } = await node.http.request('/health');
    if (health?.degraded !== false) problems.push(`degraded=${health?.degraded}:${health?.degradedReason}`);
    const head = git(node.layout.node, ['rev-parse', 'HEAD']);
    if (head !== node.ctx.candidateCommit) problems.push(`source at ${head}`);
    const dirty = git(node.layout.node, ['status', '--porcelain=v1']);
    if (dirty) problems.push(`source not clean: ${dirty.split('\n').slice(0, 3).join(' ')}`);
    const job = await jobProblem(observeJob, 'rolled_back', limits);
    if (job) problems.push(job);
    problems.push(...await leftoverRestartProblems(node, session));
    if (problems.length) return fail('return_incomplete', problems.join('; '));
    return updateToRepaired(node, session, limits);
}

/** L3 after the fault: degraded service, the edit intact, then the documented doctor command. */
async function verifyDegradedReturn(node, { session, oldToken, observeJob, limits }) {
    const { http, layout, env, ctx } = node;
    const problems = await previousVersionProblems(node, session, oldToken);
    const { json: health } = await http.request('/health');
    if (health?.degradedReason !== 'source_state_unreconciled') problems.push(`degradedReason=${health?.degradedReason}`);
    const edited = path.join(layout.node, FAULT_SOURCE_FILE);
    if (!readFileSync(edited, 'utf8').endsWith(EDIT)) problems.push('the owner edit was overwritten');
    // ADR-283 §3.6: the previous release cannot settle until the source is back and it starts again.
    const job = await jobProblem(observeJob, 'runtime_verifying', limits);
    if (job) problems.push(job);
    if (problems.length) return fail('return_incomplete', problems.join('; '));
    // The owner puts the edited file aside, then runs the command the exit path names.
    git(layout.node, ['checkout', '--', FAULT_SOURCE_FILE]);
    const doctor = spawnSync(process.execPath, ['scripts/doctor.mjs', '--reopen-gate', '--complete-source-rollback', '--yes'],
        { cwd: layout.node, env, encoding: 'utf8', timeout: 120_000 });
    const head = git(layout.node, ['rev-parse', 'HEAD']);
    const { json: cleared } = await http.request('/health');
    const recovery = readGateJournal(layout.node)?.recovery;
    if (doctor.status !== 0 || head !== ctx.candidateCommit || cleared?.degraded !== false || recovery !== 'ROLLED_BACK') {
        return fail('return_doctor_did_not_finish', `doctor exit ${doctor.status}; source ${head}; degraded=${cleared?.degraded}; recovery=${recovery}; `
            + (doctor.stdout || doctor.stderr || '').trim().split('\n').slice(-3).join(' '));
    }
    const restarted = pm2(layout, env, ['restart', node.processName]);
    if (restarted.status !== 0) return fail('return_sandbox_restart_failed', 'sandbox restart failed');
    const ready = await waitForHealth({ http, deadlineMs: limits.settleMs, accept: (body) => body.status === 'ok'
        && body.runtimeVersion === ctx.candidateVersion && body.pid !== cleared.pid && body.degraded === false });
    if (!ready) return fail('return_after_doctor_not_serving', await nodeEvidence(node));
    const unsettled = await jobProblem(observeJob, 'rolled_back', limits);
    if (unsettled) return fail('return_after_doctor_unsettled', unsettled);
    return updateToRepaired(node, session, limits);
}

/** A digest of every table definition and row, independent of page layout and of the WAL. */
export function databaseDigest(file, Database) {
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try {
        const hash = createHash('sha256');
        const objects = db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all();
        for (const { type, name, sql } of objects) {
            hash.update(`${type}\0${name}\0${sql}\0`);
            if (type !== 'table') continue;
            const rows = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).raw().all();
            for (const row of rows.map((values) => JSON.stringify(values)).sort()) hash.update(`${row}\n`);
        }
        return hash.digest('hex');
    } finally { db.close(); }
}

/** L2: the sandbox database is still the one the failed release left, with the owner's last row in it. */
function databaseProblems({ ctx, layout }) {
    const Database = createRequire(path.join(ctx.candidateRoot, 'package.json'))('better-sqlite3');
    const copy = path.join(layout.data, FAULT_DATABASE_COPY);
    const problems = [];
    if (databaseDigest(layout.database, Database) !== databaseDigest(copy, Database)) {
        problems.push('the sandbox database changed after the release failed');
    }
    const db = new Database(layout.database, { readonly: true, fileMustExist: true });
    try {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(FAULT_TABLE)) {
            problems.push('the sandbox database was replaced by an older copy');
        }
        const row = db.prepare('SELECT 1 FROM user_credentials WHERE credential_name=?').get(LAST_ROW);
        if (!row) problems.push('the row written just before the click is gone');
    } finally { db.close(); }
    return problems;
}

/** L2: what a browser gets must be a page that names the failed version, not raw JSON. */
export function manualPageProblems({ status, contentType, body, failedVersion }) {
    const problems = [];
    if (status !== 503) problems.push(`HTTP ${status}, expected 503`);
    if (!/^text\/html\b/.test(contentType ?? '')) problems.push(`content-type ${contentType}`);
    if (!/<html[\s>]/i.test(body)) problems.push(`not a page: ${body.slice(0, 80)}`);
    if (!body.includes(failedVersion)) problems.push('the failed version is not named');
    return problems;
}

/** L2 after the fault: MANUAL, the database untouched since, the snapshot kept, a readable page. */
async function verifyManualStop(node, limits) {
    const { http, base, ctx, layout } = node;
    const deadline = Date.now() + limits.settleMs;
    let reply = null;
    while (Date.now() < deadline) {
        try { reply = await http.request('/health'); } catch { reply = null; }
        if (reply && readGateJournal(layout.node)?.state === 'MANUAL') break;
        await realSleep(500);
    }
    const journal = readGateJournal(layout.node);
    if (!reply || journal?.state !== 'MANUAL') return fail('return_manual_not_reached', await nodeEvidence(node));
    const problems = databaseProblems(node);
    const snapshot = path.join(layout.data, 'nassaj-update-db-snapshots', journal.transactionId, 'pre-update.sqlite');
    if (!existsSync(snapshot)) problems.push('the pre-update copy was not kept');
    if (problems.length) return fail('return_manual_data_not_preserved', problems.join('; '));
    const page = await fetch(`${base}/`, { headers: { accept: 'text/html,application/xhtml+xml' }, signal: AbortSignal.timeout(10_000) });
    const unreadable = manualPageProblems({ status: page.status, contentType: page.headers.get('content-type'),
        body: await page.text(), failedVersion: ctx.broken.version });
    return unreadable.length ? fail('return_manual_page_unreadable',
        `gate MANUAL and database intact, but the page: ${unreadable.join('; ')}`) : { ok: true };
}

/** L3's owner: edits the release-changed file once, as soon as the failed release took over. */
function ownerEdit(layout) {
    let done = false;
    return (journal) => {
        if (done || journal?.phase !== 'BOOTSTRAP_CLAIMED') return;
        appendFileSync(path.join(layout.node, FAULT_SOURCE_FILE), EDIT);
        done = true;
    };
}

/** Press the button for the broken release and judge what the node does by itself. */
async function driveFailedUpdate(leg, node) {
    const { http, owner, ctx, layout, timings } = node;
    const limits = ctx.returnLimits ?? RETURN_LIMITS;
    const session = { owner, token: await login(http, owner) };
    await writeRow(http, session, EARLY_ROW);
    const version = await discoverTarget(http, session.token, ctx.broken);
    await writeRow(http, session, LAST_ROW);
    const oldToken = session.token;
    const pressed = Date.now();
    const observeJob = jobObserver(http, await startButtonUpdate(http, session.token, version), session);
    const edit = leg.id === 'return-with-edited-source' ? ownerEdit(layout) : null;
    const { fault, failure, timeline } = await waitForFault({ limits, observeJob, onJournal: edit,
        readFault: () => readFaultMarker(layout.data), readJournal: () => readGateJournal(layout.node) });
    timings.updateMs = Date.now() - pressed;
    if (failure) return { ...failure, timeline };
    await ctx.onFault?.({ ...node, fault });
    if (leg.fault === 'migration') return { timeline, ...await verifyManualStop(node, limits) };
    if (edit && !readFileSync(path.join(layout.node, FAULT_SOURCE_FILE), 'utf8').endsWith(EDIT)) {
        return fail('return_edit_not_made', 'the release failed before the edit', { timeline });
    }
    const settling = Date.now();
    const down = await waitForReturn(node, fault, limits);
    timings.returnMs = Date.now() - settling;
    if (down) return { ...down, timeline };
    const verify = edit ? verifyDegradedReturn : verifyCleanReturn;
    const result = await verify(node, { session, oldToken, observeJob, limits });
    return { ...result, timeline: [...timeline, { at: Math.round((Date.now() - pressed) / 1000), state: 'returned' },
        ...(result.timeline ?? []).map((step) => ({ ...step, state: `next:${step.state}` }))] };
}

/**
 * Run one return leg in its own sub-sandbox (its own release remote, node and pm2).
 * `ctx`: sandbox, sourceRepo, previousRoot/Commit/Version, candidateRoot/Commit,
 * brokenVersion, repairedVersion, prepareReleaseRemote, cloneNode, releaseSource, keep;
 * optional returnLimits and onFault (a test hook, awaited right after the fault).
 * A passed leg removes its sub-sandbox at once, so three legs never pile up on disk.
 * @returns {Promise<object>} the leg result, like runCandidateLeavesLeg
 */
export async function runReturnLeg(leg, ctx) {
    const sandbox = path.join(ctx.sandbox, leg.id);
    mkdirSync(sandbox, { mode: 0o700 });
    const bare = ctx.prepareReleaseRemote({ sandbox, sourceRepo: ctx.sourceRepo,
        candidateCommit: ctx.previousCommit, candidateVersion: ctx.previousVersion });
    const commit = commitSyntheticRelease({ bare, candidateCommit: ctx.candidateCommit, version: ctx.brokenVersion, fault: leg.fault });
    publishRelease(bare, { commit, tag: `v${ctx.brokenVersion}` });
    // From here the INSTALLED release is the previous one (onSandboxNode names it "candidate").
    const result = await onSandboxNode({ sandbox, bare, cloneNode: ctx.cloneNode, releaseSource: ctx.releaseSource, label: leg.id,
        candidateRoot: ctx.previousRoot, candidateCommit: ctx.previousCommit, candidateVersion: ctx.previousVersion,
        installedRoots: [ctx.candidateRoot, ctx.previousRoot], minFreeBytes: RETURN_MIN_FREE_BYTES,
        failedFrom: ctx.candidateCommit, broken: { version: ctx.brokenVersion, commit }, repaired: { version: ctx.repairedVersion },
        returnLimits: ctx.returnLimits, onFault: ctx.onFault }, (node) => driveFailedUpdate(leg, node));
    if (result.ok && !ctx.keep) rmSync(sandbox, { recursive: true, force: true });
    return { ...result, from: ctx.previousVersion, to: ctx.brokenVersion };
}
