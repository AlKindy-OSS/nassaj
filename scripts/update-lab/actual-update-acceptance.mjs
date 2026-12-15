/**
 * ADR-257 S0 (T-2215): the verdict of lab scenario S21, the owner's acceptance
 * test for an update whose dependencies are unchanged.
 *
 * A hop passes when its `activated` receipt shows that `node_modules` was
 * carried and its `actual_update`, adjusted for what the lab cannot reproduce,
 * is within 15 s. The lab database initializes faster than the live one and
 * its remote is local, so the adjusted total replaces the lab's
 * `initialize_database` and `resolve_release_identity` steps (read from the
 * lab server's `update-timing` log lines) with the live figures. The scenario
 * passes only on three consecutive passing hops; one failing hop fails it.
 */
import { formatStageTable, stageDurations } from '../lib/update-stage-timing.mjs';

/** Live figures: ADR-257 Evidence (DB init, AlKindy) and the S0 spike median (click-time fetch). */
export const LIVE_FIGURES = Object.freeze({ initializeDatabaseMs: 2_860, remoteMs: 2_627 });
export const ACTUAL_UPDATE_BUDGET_MS = 15_000;
export const REQUIRED_CONSECUTIVE_RUNS = 3;

const LAB_INIT_STEP = 'server-startup:initialize_database';
const LAB_REMOTE_STEP = 'update-worker:resolve_release_identity';
const RESOURCE_REASONS = new Set(['low_memory', 'low_disk', 'resource_busy']);

/**
 * The last completed duration of each `scope:step` in a server log; lines
 * that are not `update-timing` end records (pm2 prefixes allowed) are skipped.
 * @param {string} logText
 * @returns {Map<string, number>}
 */
export function readStepDurations(logText) {
    const steps = new Map();
    for (const line of String(logText).split('\n')) {
        const start = line.indexOf('{');
        if (start < 0) continue;
        let record;
        try { record = JSON.parse(line.slice(start)); } catch { continue; }
        if (record?.component !== 'update-timing' || record.event !== 'end' || record.ok !== true) continue;
        if (Number.isSafeInteger(record.durationMs)) steps.set(`${record.scope}:${record.step}`, record.durationMs);
    }
    return steps;
}

/**
 * `actual_update` with the lab's database init and remote step replaced by the live figures.
 * @returns {number|null} null when the total or a lab step is unknown
 */
export function adjustedActualUpdate(actualUpdateMs, steps, live = LIVE_FIGURES) {
    const labInit = steps.get(LAB_INIT_STEP);
    const labRemote = steps.get(LAB_REMOTE_STEP);
    if (!Number.isSafeInteger(actualUpdateMs) || labInit === undefined || labRemote === undefined) return null;
    return actualUpdateMs - labInit - labRemote + live.initializeDatabaseMs + live.remoteMs;
}

const seconds = (ms) => (ms === null ? '—' : `${(ms / 1000).toFixed(1)} s`);

/**
 * Judge hop 2 (B → C) of one run from its receipts and the lab log.
 * @param {{activatedFacts: object|null, completionFacts: object|null, steps: Map<string, number>,
 *   prestage?: {state?: string, notPrestagedReason?: string|null}|null}} input
 * @returns {{verdict: 'pass'|'fail'|'inconclusive', why: string, rawMs?: number|null, adjustedMs?: number|null,
 *   checks?: Array<{name: string, pass: boolean}>, table?: string}}
 */
export function judgeCarryHop({ activatedFacts, completionFacts, steps, prestage = null }) {
    if (RESOURCE_REASONS.has(prestage?.notPrestagedReason)) {
        return { verdict: 'inconclusive', why: `the prestager refused for resources (${prestage.notPrestagedReason})` };
    }
    if (!activatedFacts?.stageTimings) return { verdict: 'inconclusive', why: 'hop 2 never reached an activated receipt' };
    const rawMs = activatedFacts.stageDurationsMs?.actual_update ?? null;
    const adjustedMs = adjustedActualUpdate(rawMs, steps);
    if (adjustedMs === null) return { verdict: 'inconclusive', why: 'the lab timing lines needed to adjust the total are missing' };
    const checks = [
        { name: 'dependency carry used', pass: completionFacts?.dependencyCarry?.used === true },
        { name: `adjusted actual_update <= ${seconds(ACTUAL_UPDATE_BUDGET_MS)}`, pass: adjustedMs <= ACTUAL_UPDATE_BUDGET_MS },
    ];
    const pass = checks.every((check) => check.pass);
    const table = `${formatStageTable(stageDurations(activatedFacts.stageTimings))}\n`
        + `adjusted actual_update ${seconds(adjustedMs)} (raw ${seconds(rawMs)}; lab DB init and remote step `
        + `replaced by ${LIVE_FIGURES.initializeDatabaseMs} ms and ${LIVE_FIGURES.remoteMs} ms)`;
    const failed = checks.filter((check) => !check.pass).map((check) => check.name).join(', ');
    return { verdict: pass ? 'pass' : 'fail', why: pass ? 'carried and within budget' : `failed: ${failed}`,
        rawMs, adjustedMs, checks, table };
}

/**
 * The scenario verdict over its runs: any failing hop fails it; it passes only
 * after REQUIRED_CONSECUTIVE_RUNS consecutive passing hops.
 * @param {Array<{verdict: string}>} hops
 */
export function judgeRuns(hops) {
    if (hops.some((hop) => hop.verdict === 'fail')) {
        return { verdict: 'fail', why: `${hops.filter((hop) => hop.verdict === 'fail').length} of ${hops.length} runs failed` };
    }
    let streak = 0;
    for (const hop of hops) {
        streak = hop.verdict === 'pass' ? streak + 1 : 0;
        if (streak >= REQUIRED_CONSECUTIVE_RUNS) return { verdict: 'pass', why: `${streak} consecutive runs passed` };
    }
    return { verdict: 'inconclusive', why: `no ${REQUIRED_CONSECUTIVE_RUNS} consecutive passing runs` };
}
