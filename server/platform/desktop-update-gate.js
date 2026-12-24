/**
 * The desktop edition's update gate (ADR-276 D2). One process owns the data directory and the
 * installer replaces files only while the app is closed, so nothing can ever compete with a
 * writer: leases are granted in process, and every update operation refuses by name.
 */
import path from 'node:path';

const WRITER_KIND = /^[a-z][a-z0-9_-]{0,63}$/;
const OPEN = Object.freeze({ state: 'OPEN', phase: null, gateClosed: false, transactionId: null, degraded: null });

async function refuseUpdate() {
    throw new Error('desktop_update_managed');
}

async function acquireWriterLease({ kind } = {}) {
    if (typeof kind !== 'string' || !WRITER_KIND.test(kind)) throw new Error('update_writer_kind_invalid');
    return { kind, commonGitDir: null, release() {} };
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
        readPublicStatus: () => ({ ...OPEN, kind: 'desktop', updatedAt: null, exitPath: null, metrics: null }),
        readFailedUpdate: () => null,
        readRecoveryEvidence: () => ({ ...OPEN, identity: null, oidAdmissionIntentPending: false }),
        paths: Object.freeze({ root: path.resolve(projectPath), commonGitDir: null, controlRoot: null }),
    });
}
