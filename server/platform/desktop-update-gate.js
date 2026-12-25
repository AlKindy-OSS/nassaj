/**
 * The desktop edition's update gate (ADR-276 D2, D8). One process owns the data directory and the
 * installer replaces files only while the app is closed, so nothing can ever compete with a
 * writer: leases are granted in process, and every update operation refuses by name.
 *
 * The leases are also the one count of running work. The launcher installs an update only after
 * this gate closed, which it does in the tick that found nothing running.
 */
import path from 'node:path';

const WRITER_KIND = /^[a-z][a-z0-9_-]{0,63}$/;
const OPEN = Object.freeze({ state: 'OPEN', phase: null, gateClosed: false, transactionId: null, degraded: null });
const CLOSED = Object.freeze({ ...OPEN, state: 'DRAINING', gateClosed: true });

/** Kind of every lease held now. The application creates several gates; they share this process. */
const held = new Map();
let closed = false;

const currentState = () => (closed ? CLOSED : OPEN);

async function refuseUpdate() {
    throw new Error('desktop_update_managed');
}

/** Counted before the first await, so a request and the closing of the gate never overlap. */
async function acquireWriterLease({ kind } = {}) {
    if (typeof kind !== 'string' || !WRITER_KIND.test(kind)) throw new Error('update_writer_kind_invalid');
    if (closed) throw new Error('update_maintenance_active');
    const key = Symbol(kind);
    held.set(key, kind);
    return { kind, commonGitDir: null, release() { held.delete(key); } };
}

/**
 * What an update would cut now. `countSessions` adds the work that outlives its request; an open
 * terminal is counted apart, because only the user knows whether it matters.
 */
export function readDesktopActivity({ terminalKinds, countSessions }) {
    const kinds = [...held.values()];
    const terminals = kinds.filter((kind) => terminalKinds.includes(kind)).length;
    return { busy: kinds.length > terminals || countSessions() > 0, terminals };
}

/** Close the gate for good if nothing runs; false leaves it open. Reads and closes in one tick. */
export function closeDesktopGateIfIdle(sources) {
    if (!readDesktopActivity(sources).busy) closed = true;
    return closed;
}

/** Same surface as the server gate, so no caller needs to know which one it holds. */
export function createDesktopUpdateGate({ projectPath }) {
    return Object.freeze({
        acquireWriterLease,
        acquireExclusiveSourceRefLease: refuseUpdate,
        beginUpdate: refuseUpdate,
        claimBootstrapOwnership: refuseUpdate,
        reopenOnPreviousGeneration: refuseUpdate,
        completeSourceRollback: refuseUpdate,
        inspectOidBootstrapAdmission: refuseUpdate,
        recoverOrDeclareManual: async () => ({ state: 'OPEN', recovered: false }),
        hasPendingOidAdmissionIntent: () => false,
        assertArtifactStartup() {},
        readPublicStatus: () => ({ ...currentState(), kind: 'desktop', updatedAt: null, exitPath: null, metrics: null }),
        readFailedUpdate: () => null,
        readRecoveryEvidence: () => ({ ...currentState(), identity: null, oidAdmissionIntentPending: false }),
        paths: Object.freeze({ root: path.resolve(projectPath), commonGitDir: null, controlRoot: null }),
    });
}
