/**
 * codex-live-runs: every Codex turn from the moment it is sent until it is over (B-2114).
 *
 * A turn can be stopped from its first line, while Nassaj still checks the home's hooks and Codex has
 * not started: the stop is recorded first and ends the wait, so whatever fails because of it is a stop,
 * not an error. A new chat has no session id until Codex names its thread; until then a stop finds the
 * run by its tab and message, and a restart still counts it.
 */

import { selectAbortRun } from '../../services/select-abort-run.js';

/**
 * @typedef {{ sessionId: string|null, clientMsgId: string|null, writer: any, status: 'running'|'aborted',
 *   entered: boolean, startedAt: string, abortController: AbortController }} CodexLiveRun
 *   `entered` is true once the turn was handed to Codex
 */

/** The live-run registry of this process (tests build their own). */
export function createCodexLiveRuns() {
  /** @type {Set<CodexLiveRun>} */
  const runs = new Set();
  const running = () => [...runs].filter((run) => run.status === 'running');
  return {
    /** @param {{ sessionId?: unknown, clientMsgId?: unknown }} options @param {any} writer @returns {CodexLiveRun} */
    begin(options, writer) {
      const text = (value) => (typeof value === 'string' && value ? value : null);
      /** @type {CodexLiveRun} */
      const run = { sessionId: text(options.sessionId), clientMsgId: text(options.clientMsgId), writer, status: 'running',
        entered: false, startedAt: new Date().toISOString(), abortController: new AbortController() };
      runs.add(run);
      return run;
    },
    /** @param {CodexLiveRun} run */
    end(run) { runs.delete(run); },
    /**
     * @param {string} sessionId @param {unknown} [rawWs] @param {string|null} [expectedTurnKey]
     * @returns {boolean | { aborted: false, staleTarget: true }}
     */
    abort(sessionId, rawWs = null, expectedTurnKey = null) {
      const { run, stale } = selectAbortRun([...runs], sessionId, rawWs, expectedTurnKey);
      if (stale) return { aborted: false, staleTarget: true };
      if (!run) return false;
      run.status = 'aborted';
      run.abortController.abort();
      return true;
    },
    /** Running turns whose session id is known. */
    active: () => running().flatMap(({ sessionId: id, status, startedAt }) => (id ? [{ id, status, startedAt }] : [])),
    /** Every running turn, a new chat without an id included (drain). */
    count: () => running().length,
    /** Drops stopped turns that never unwound. @param {number} maxAgeMs */
    dropStale(maxAgeMs) {
      for (const run of runs) {
        if (run.status !== 'running' && Date.now() - Date.parse(run.startedAt) > maxAgeMs) runs.delete(run);
      }
    },
  };
}

/**
 * `work`, or an AbortError as soon as `signal` aborts. Work left behind ends by itself; what it still
 * returns goes to `late`.
 * @template T
 * @param {AbortSignal} signal
 * @param {Promise<T>|T} work
 * @param {(value: T) => void} [late]
 * @returns {Promise<T>}
 */
export function untilStopped(signal, work, late = () => {}) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(Object.assign(new Error('Codex run aborted'), { name: 'AbortError' }));
    if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
    Promise.resolve(work).then((value) => { if (signal.aborted) late(value); else resolve(value); }, reject)
      .finally(() => signal.removeEventListener('abort', stop));
  });
}
