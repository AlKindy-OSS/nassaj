/**
 * T-2093 (ADR-TURN-SCOPED-CONTROL): which live run a stop targets. A named id picks that session's
 * run unless it carries another turn's key (`stale`). An empty id picks a run on `rawWs` only: the
 * one `expectedTurnKey` started (`stale` when the socket's runs all carry other keys), or without a
 * key the newest (legacy race rule). A run recorded without a clientMsgId is never stale.
 *
 * @template {{ sessionId: string|null, clientMsgId?: string|null, writer?: { ws?: unknown } }} Run
 * @param {Run[]} live
 * @param {string} sessionId
 * @param {unknown} rawWs
 * @param {string|null} expectedTurnKey
 * @returns {{ run: Run|null, stale: boolean }}
 */
export function selectAbortRun(live, sessionId, rawWs, expectedTurnKey) {
  const otherTurn = (run) => Boolean(expectedTurnKey && run.clientMsgId && run.clientMsgId !== expectedTurnKey);
  if (sessionId) {
    const run = live.find((entry) => entry.sessionId === sessionId) ?? null;
    return run && otherTurn(run) ? { run: null, stale: true } : { run, stale: false };
  }
  const onSocket = rawWs ? live.filter((entry) => entry.writer?.ws === rawWs) : [];
  if (!expectedTurnKey) return { run: onSocket.at(-1) ?? null, stale: false };
  const match = onSocket.find((entry) => entry.clientMsgId === expectedTurnKey) ?? null;
  return { run: match, stale: !match && onSocket.some(otherTurn) };
}
