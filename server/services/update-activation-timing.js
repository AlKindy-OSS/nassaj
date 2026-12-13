/**
 * ADR-252 S0 (T-2193): the terminal metrics receipt of an activated git job.
 *
 * Until now a successful job's only metrics receipt was written at
 * restart_queued, before its gate ever closed, so its `downtimeMs` was the
 * previous job's. After the replacement process opens the gate, this writes one
 * `activated`/`done` receipt with this job's own window and the per-stage
 * wall-clock table. It is a separate receipt: the `runtime_verifying` completion
 * receipt, whose `runtimeIdentities` are recovery evidence, is never touched.
 */
import { mergeStageMarks, stageDurationMap } from '../../scripts/lib/update-stage-timing.mjs';

import { durableReceiptFile, gateMetricsForTransaction, summarizeUpdateMetrics } from './source-update-worker.js';

/** Marks the worker recorded on the job's restart_queued metrics receipt. */
function workerMarks(receipts) {
    for (const row of [...receipts].reverse()) {
        if (row?.phase !== 'restart_queued' || row.kind !== 'done') continue;
        try {
            const facts = JSON.parse(row.facts_json);
            if (facts && Object.hasOwn(facts, 'downtimeMs')) return facts.stageTimings;
        } catch { /* an unreadable row carries no marks */ }
    }
    return null;
}

/**
 * Append the activated metrics receipt. Measurement only: any failure returns
 * null and the activation proceeds exactly as before.
 * @param {object} options
 * @param {object} options.jobs sourceUpdateJobsDb (listReceipts, appendActivationReceipt)
 * @param {{jobId: string, transactionId: string, activationIdentitySha256: string}} options.identity
 * @param {Record<string, number>} options.activationMarks marks from the activation receipt
 * @param {Record<string, number>} options.postBootMarks marks taken by the replacement process
 * @param {{transactionId?: string|null, metrics?: object|null}|null} options.gateStatus gate public status
 * @param {string|null} [options.receiptRoot] durable receipt mirror directory
 * @returns {object|null} the facts written
 */
export function recordActivatedStageTimings({
    jobs, identity, activationMarks, postBootMarks, gateStatus, receiptRoot = null,
}) {
    try {
        const receipts = jobs.listReceipts(identity.jobId) || [];
        const stageTimings = mergeStageMarks(workerMarks(receipts), activationMarks, postBootMarks);
        const facts = {
            ...summarizeUpdateMetrics({
                receipts, gate: gateMetricsForTransaction(gateStatus, identity.transactionId), state: 'activated',
            }),
            stageTimings,
            stageDurationsMs: stageDurationMap(stageTimings),
        };
        const stored = jobs.appendActivationReceipt(identity, 'activated', 'done', facts);
        if (receiptRoot) {
            durableReceiptFile(receiptRoot, {
                schemaVersion: 2, jobId: identity.jobId, sequence: stored.sequence,
                workerFence: stored.workerFence, phase: 'activated', kind: 'done',
                factsJson: stored.factsJson, factsSha256: stored.factsSha256,
            });
        }
        return facts;
    } catch {
        return null;
    }
}
