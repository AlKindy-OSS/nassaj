#!/usr/bin/env node
/** Claim a durable update handoff before any server module can admit writes. */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as startupContext from './bootstrap-startup-context.js';
import { applyEnvContent } from './utils/env-file.js';

const OWNERSHIP_SYMBOL = Symbol.for('nassaj.sourceUpdate.bootstrapOwnership.v1');
const MAINTENANCE_POLL_MS = 5_000;
// ADR-283 §3.5: how long a claimed release may load before its migrations begin.
// The same limit as safe-restart.sh's activation ceiling; a healthy start takes seconds.
const START_HANG_MS = 900_000;

/** One structured line on stderr: bootstrap runs before any application logger exists. */
function logBootstrap(event, fields = {}) {
    process.stderr.write(`${JSON.stringify({ component: 'bootstrap', event, ...fields })}\n`);
}

/**
 * B-1954: tell safe-restart this pid is still activating before it listens. Loaded
 * lazily so the pre-import closure stays minimal; a failure is diagnostic only.
 */
async function markBootstrapProgress(step) {
    try { (await import('./services/activation-progress.js')).markActivationProgress(step); } catch { /* diagnostic */ }
}

/** Recovery is attempted, never trusted to succeed: a throw is a closed gate, not an exit. */
async function attemptRecovery(gate) {
    try {
        return await gate.recoverOrDeclareManual({ ownershipContext: null });
    } catch (error) {
        logBootstrap('recovery_failed', { code: String(error?.message || 'unknown').slice(0, 200) });
        return null;
    }
}

/**
 * Serve 503 on every route while the maintenance gate stays closed, and on
 * /health the public degraded reason (never the exit path, م-9), so an outside
 * probe learns WHY. This replaced exiting with `update_bootstrap_recovery_required`,
 * which pm2 turned into a crash-loop with nothing listening (qa-critic C1).
 * A browser opening a page after a failed update gets a readable page (ADR-283 §3.6).
 */
export async function serveMaintenance({ readPublicStatus, readFailedUpdate = null, port = process.env.SERVER_PORT || 3001,
    host = process.env.HOST || '0.0.0.0' }) {
    const { resolveDegraded } = await import('./services/health-degraded.js');
    const { sendFailedUpdatePage } = await import('./services/failed-update-page.js');
    const server = http.createServer((req, res) => {
        if (sendFailedUpdatePage(req, res, readFailedUpdate)) return;
        const health = (req.url || '').split('?')[0] === '/health';
        const { degradedReason, degradedPhase } = resolveDegraded(readPublicStatus);
        const body = health
            ? { status: 'maintenance', degraded: true, degradedReason, degradedPhase }
            : { error: 'maintenance', degradedReason };
        res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store', 'retry-after': '30' });
        res.end(JSON.stringify(body));
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(Number(port), host, () => { server.off('error', reject); resolve(); });
    });
    return {
        address: () => server.address(),
        close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
    };
}

/**
 * Hold the process in maintenance until the gate opens — by a later automatic
 * recovery (the owner died meanwhile) or by `doctor --reopen-gate` — then return
 * to the caller, which ends the process (see endAfterRecovery). MANUAL is never
 * re-recovered here: a return is attempted once per process start (ADR-283 §3.3).
 */
async function holdInMaintenance(gate, options) {
    const pollMs = options.maintenancePollMs ?? MAINTENANCE_POLL_MS;
    const handle = await (options.serveMaintenance || serveMaintenance)({
        readPublicStatus: () => gate.readPublicStatus(), readFailedUpdate: () => gate.readFailedUpdate?.() ?? null,
    });
    logBootstrap('maintenance_serving', { pollMs });
    try {
        for (;;) {
            await new Promise((resolve) => setTimeout(resolve, pollMs));
            let current;
            try { current = gate.readPublicStatus(); } catch { continue; }
            if (!current.gateClosed && !gate.hasPendingOidAdmissionIntent?.()) return;
            if (current.state !== 'MANUAL' && (await attemptRecovery(gate))?.state === 'OPEN') return;
        }
    } finally {
        await handle.close();
        logBootstrap('maintenance_released');
    }
}

/**
 * ADR-283 §3.3: recovery opened the gate, and it may have put another release on
 * disk than the one this process was started from. Importing the application now
 * would run one version's server under the other's bootstrap, so this process
 * ends and the next start loads one release whole. OID pairs and the release
 * layout never move generations here and keep importing in the same process.
 */
function endAfterRecovery(gate, status) {
    if (status.kind === 'oid-pair' || gate.paths?.artifact) return;
    logBootstrap('restart_after_recovery');
    throw new Error('update_recovery_restart_required');
}

/**
 * ADR-283 §3.5: end a claimed release that hangs before its migrations begin; the
 * next start then returns to the previous one. It stops at the migrations mark:
 * killing a slow migration would turn a good update into a manual one (B3). A
 * blocked event loop is not covered.
 */
function startHangTimer() {
    const timer = setTimeout(() => {
        logBootstrap('start_hang', { limitMs: START_HANG_MS });
        process.exit(1);
    }, START_HANG_MS);
    timer.unref();
    return { stop: () => clearTimeout(timer) };
}

/**
 * Claim the handoff, or null when the descriptor on disk is one an earlier update
 * left behind (this handoff's own never landed): the journal then still waits at
 * RESTARTING_HANDOFF. Rethrowing that ended every start the same way, forever;
 * recovery settles it instead. A claim another process already took still throws.
 */
async function claimHandoff(gate, handoff, applicationPath) {
    const { transactionId, epoch, tokenFilePath } = handoff;
    const startedAt = performance.now();
    try {
        const claim = await gate.claimBootstrapOwnership({ transactionId, epoch, tokenFilePath, applicationPath });
        logBootstrap('ownership_claimed', { durationMs: Math.round(performance.now() - startedAt) });
        return claim;
    } catch (error) {
        if (error?.message !== 'update_bootstrap_claim_rejected'
            || gate.readPublicStatus().phase !== 'RESTARTING_HANDOFF') throw error;
        logBootstrap('handoff_not_for_this_update');
        return null;
    }
}

/** Hand the claim to the application (server/index.js), whose migrations mark ends the start timer. */
function publishOwnership(claim, transactionId, hang) {
    globalThis[OWNERSHIP_SYMBOL] = Object.freeze({
        transactionId, artifact: claim.artifact || null,
        ownershipContext: claim.ownershipContext,
        markMigrationsStarted: () => { claim.markMigrationsStarted(); hang.stop(); },
        complete: (patch) => claim.complete(patch),
        release: () => claim.release(),
    });
}

function applicationRoot(moduleFile = fileURLToPath(import.meta.url)) {
    const moduleDirectory = path.dirname(moduleFile);
    return path.basename(path.dirname(moduleDirectory)) === 'dist-server'
        ? path.dirname(path.dirname(moduleDirectory))
        : path.dirname(moduleDirectory);
}

/** Validate the fixed, non-secret handoff descriptor written before restart. */
export function readBootstrapHandoff(gate) {
    const file = path.join(gate.paths.controlRoot, 'bootstrap-handoff.json');
    const metadata = fs.lstatSync(file);
    if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0
        || (typeof process.getuid === 'function' && metadata.uid !== process.getuid())) {
        throw new Error('update_bootstrap_handoff_unsafe');
    }
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value?.schema !== 'nassaj-source-update-bootstrap/v1'
        || !/^[A-Za-z0-9_-]{16,128}$/.test(value.transactionId || '')
        || !/^[A-Za-z0-9_-]{16,128}$/.test(value.epoch || '')
        || path.resolve(value.tokenFilePath || '') !== gate.paths.token) {
        throw new Error('update_bootstrap_handoff_invalid');
    }
    return value;
}

/** Load only environment configuration, without importing application/database modules. */
export function loadBootstrapConfiguration(projectPath, env = process.env) {
    let content;
    try { content = fs.readFileSync(path.join(projectPath, '.env'), 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    applyEnvContent(content, env);
}

/**
 * ADR-276 C1: only the build-time profile selects the desktop edition. In every other build the
 * launcher variable is inert and leaves one log line. Runs before `.env` can supply the variable.
 */
async function beginDesktopLaunch(projectPath) {
    if (startupContext.PROFILE_ID !== 'desktop') {
        if (process.env.NASSAJ_DESKTOP !== undefined) logBootstrap('desktop_variable_ignored');
        return null;
    }
    const launch = await import('./platform/desktop-launch.js');
    return launch.beginDesktopLaunch({ projectPath });
}

/** Dynamic ordering is intentional: gate claim completes before index imports. */
export async function bootstrapServer(options = {}) {
    const projectPath = path.resolve(options.projectPath || applicationRoot());
    const desktop = await beginDesktopLaunch(projectPath);
    const startup = await startupContext.establishStartupAdmission();
    if (startup) {
        // Import the application's exact environment loader once before its first database inspector.
        // The later application import shares this ESM instance and cannot reread a changed .env.
        await import('./load-env.js');
        // The connection performs actual-handle identity and existing-security inspections before app imports.
        const { getConnection } = await import('./modules/database/connection.js');
        getConnection();
        await startupContext.admitSecurityStartup();
        // eslint-disable-next-line import-x/no-unresolved
        return import('./application.js');
    }
    loadBootstrapConfiguration(projectPath);
    await desktop?.activate();
    const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
    const hasReleaseApplication = fs.existsSync(path.join(moduleDirectory, 'application.js'));
    const applicationPath = path.join(moduleDirectory, hasReleaseApplication ? 'application.js' : 'index.js');
    const gateModule = options.gateModule || await import('./services/update-maintenance-gate.js');
    const gate = gateModule.createUpdateMaintenanceGate({ projectPath });
    gate.assertArtifactStartup?.();
    if (gate.hasPendingOidAdmissionIntent?.()) {
        const recovered = await attemptRecovery(gate);
        if (recovered?.state !== 'OPEN') await holdInMaintenance(gate, options);
    }
    const status = gate.readPublicStatus();
    let claim = null;
    let hang = null;
    let pairStartup = null;
    if (status.kind === 'oid-pair' && status.gateClosed) {
        try { pairStartup = gate.inspectOidBootstrapAdmission(applicationPath); }
        catch (error) {
            logBootstrap('oid_pair_grant_refused', { code: String(error.code || error.message).slice(0, 200) });
            await holdInMaintenance(gate, options);
        }
        if (!pairStartup) await holdInMaintenance(gate, options);
        globalThis[Symbol.for('nassaj.oidPair.bootstrapAdmission.v1')] = pairStartup;
    }
    // A MANUAL handoff was already refused once; claiming it again on every pm2
    // restart would only rethrow, so it takes the maintenance path instead.
    let handoff = null;
    if (status.gateClosed && status.phase === 'RESTARTING_HANDOFF' && status.state !== 'MANUAL') {
        // B-1125: a journal can reach RESTARTING_HANDOFF without its descriptor
        // (a crash or write error between the two). Reading it outside recovery
        // exited with ENOENT on every pm2 restart; an unreadable descriptor is
        // now a recovery case, which returns to the previous release (ADR-283).
        try { handoff = readBootstrapHandoff(gate); } catch (error) {
            logBootstrap('handoff_unreadable', { code: String(error?.code || error?.message || 'unknown').slice(0, 200) });
        }
    }
    if (handoff) {
        // B-1954: from here until listen, safe-restart reads this pid's marker as "still activating".
        await markBootstrapProgress('claim_bootstrap_ownership');
        claim = await claimHandoff(gate, handoff, applicationPath);
    }
    if (claim) {
        await markBootstrapProgress('load_application');
        hang = startHangTimer();
        publishOwnership(claim, handoff.transactionId, hang);
    } else if (status.gateClosed && !pairStartup) {
        const recovery = await attemptRecovery(gate);
        if (recovery?.state !== 'OPEN') await holdInMaintenance(gate, options);
        endAfterRecovery(gate, status);
    }
    try {
        // Release candidates retain the compiled application as application.js
        // and install this bootstrap at index.js too, so existing host PM2
        // configs automatically gain the pre-import gate without being edited.
        const loadServer = options.loadServer || (() => hasReleaseApplication
            // Generated by installReleaseBootstrapEntry; absent in the source tree.
            // eslint-disable-next-line import-x/no-unresolved
            ? import('./application.js')
            : import('./index.js'));
        return await loadServer();
    } catch (error) {
        hang?.stop();
        claim?.release();
        delete globalThis[OWNERSHIP_SYMBOL];
        delete globalThis[Symbol.for('nassaj.oidPair.bootstrapAdmission.v1')];
        throw error;
    }
}

/** Recognize direct execution or PM2's actual CommonJS fork container, never an environment flag alone. */
export function isBootstrapProcessEntrypoint(moduleFile = fileURLToPath(import.meta.url)) {
    if (process.argv[1] && path.resolve(process.argv[1]) === moduleFile) return true;
    try {
        if (!process.env.pm_exec_path || !process.argv[1] || !process.mainModule?.filename) return false;
        if (fs.realpathSync(process.env.pm_exec_path) !== fs.realpathSync(moduleFile)) return false;
        const container = fs.realpathSync(process.argv[1]);
        if (fs.realpathSync(process.mainModule.filename) !== container
            || path.basename(container) !== 'ProcessContainerFork.js'
            || path.basename(path.dirname(container)) !== 'lib') return false;
        const packageFile = path.join(path.dirname(path.dirname(container)), 'package.json');
        const metadata = fs.lstatSync(packageFile);
        if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 64 * 1024) return false;
        return JSON.parse(fs.readFileSync(packageFile, 'utf8')).name === 'pm2';
    } catch { return false; }
}

if (isBootstrapProcessEntrypoint()) {
    bootstrapServer().catch(async (error) => {
        // ADR-283 §3.4: exit, not `exitCode`. A half-loaded application leaves handles
        // open, and the process then stayed "online" with no port bound (B-2134).
        try {
            console.error(`[BOOTSTRAP] ${error?.message ?? error}`);
            if (startupContext.PROFILE_ID !== 'desktop') return;
            const { reportDesktopRefusal } = await import('./platform/desktop-launcher-channel.js');
            await reportDesktopRefusal(error);
        } finally { process.exit(1); }
    });
}
