/**
 * ADR-257 §1 (S8): the process facts a `node_modules` carry is decided and
 * proven against: switch, update mode, kernel boot id, and the live-generation
 * record of the most recent activated job (SQLite, never the receipt file).
 * The route (plan, pre-handoff proof), the updater (advisory adoption) and the
 * boot sequence (post-boot proof, record restatement) all read them here.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
    planDependencyCarry, proveCarriedAtBoot, proveCarriedByStat, restateCarriedRecord,
} from '../../scripts/lib/dependency-carry.mjs';
import { appendLiveGenerationRecord, readLiveGenerationRecord } from '../../scripts/lib/live-generation-record.mjs';
import { readBootId } from '../../scripts/lib/source-update-tree-identity.mjs';
import { resolveHostUpdateMode } from './local-preview-server-control.js';

/**
 * Read the facts now. An invalid update mode is reported as such (it never carries).
 * @param {{jobs: object, projectRoot: string, env?: Record<string, string|undefined>}} options
 * @returns {{env: object, updateMode: string, bootId: string|null, liveRecord: object|null, liveNodeModules: string}}
 */
export function readCarryContext({ jobs, projectRoot, env = process.env }) {
    let updateMode;
    try { updateMode = resolveHostUpdateMode(env); } catch { updateMode = 'invalid'; }
    const bootId = readBootId();
    return { env, updateMode, bootId, liveRecord: readLiveGenerationRecord({ jobs, bootId }),
        liveNodeModules: path.join(projectRoot, 'node_modules') };
}

/** The sealed manifest the action names, only when its bytes still have the action's digest. */
function readSealedManifest(manifestPath, manifestSha256) {
    try {
        const bytes = fs.readFileSync(manifestPath);
        return createHash('sha256').update(bytes).digest('hex') === manifestSha256 ? JSON.parse(bytes.toString('utf8')) : null;
    } catch { return null; }
}

/**
 * The authoritative plan before the gate (conditions 1–7). Never throws.
 * @param {{jobs: object, projectRoot: string, action: {candidateRoot: string, manifestPath: string,
 *   manifestSha256: string}, env?: object}} options
 * @returns {{carry: true, carried: object}|{carry: false, reason: string}}
 */
export function planActivationCarry({ jobs, projectRoot, action, env }) {
    try {
        const manifest = readSealedManifest(action.manifestPath, action.manifestSha256);
        if (!manifest) return { carry: false, reason: 'manifest_unreadable' };
        return planDependencyCarry({ ...readCarryContext({ jobs, projectRoot, env }), manifest,
            candidateServer: path.join(action.candidateRoot, 'server') });
    } catch {
        return { carry: false, reason: 'carry_check_failed' };
    }
}

/**
 * Adoption (advisory, conditions 1–6, no stat walk): whether the prestaged
 * candidate's `node_modules` may be left unhashed. A wrong "yes" costs nothing:
 * the plan before the gate hashes it whenever it does not carry.
 * @param {{jobs: object, projectRoot: string, manifest: object, serverDirectory: string, env?: object}} options
 * @returns {boolean}
 */
export function adoptionMayCarry({ jobs, projectRoot, manifest, serverDirectory, env }) {
    try {
        return planDependencyCarry({ ...readCarryContext({ jobs, projectRoot, env }), manifest,
            candidateServer: serverDirectory, statWalk: false }).carry === true;
    } catch { return false; }
}

/**
 * The pre-handoff proof hook for `verifyRuntimeIdentities` (condition 7 again, by stat).
 * @param {{jobs: object, projectRoot: string}} options
 * @returns {(directory: string, carried: object, manifest: object) => {sha256: string, files: number}}
 */
export function preHandoffCarryProof({ jobs, projectRoot }) {
    return (directory, carried, manifest) => {
        const context = readCarryContext({ jobs, projectRoot });
        return proveCarriedByStat({ carried, manifest, liveNodeModules: directory, liveRecord: context.liveRecord,
            bootId: context.bootId });
    };
}

/**
 * The post-boot proof of a carried tree and, once the activation completed,
 * the restatement of its record under the new job (same boot only; another
 * boot leaves no record, so the next update exchanges).
 * @param {{jobs: object, projectRoot: string, env?: object}} options
 * @returns {{prove: Function, fact: () => object|null, restate: (options: object) => object|null}}
 */
export function bootCarryProof({ jobs, projectRoot, env = process.env }) {
    let proven = null;
    return {
        prove(directory, carried, manifest) {
            const context = readCarryContext({ jobs, projectRoot, env });
            const { identity, proof } = proveCarriedAtBoot({ ...context, carried, manifest, liveNodeModules: directory });
            proven = { proof, record: proof === 'stat' ? context.liveRecord.record : null };
            return identity;
        },
        fact: () => (proven ? { used: true, proof: proven.proof } : null),
        restate({ identity, mirror }) {
            if (!proven?.record) return null;
            const record = restateCarriedRecord(proven.record);
            appendLiveGenerationRecord({ jobs, identity, record, mirror });
            return record;
        },
    };
}
