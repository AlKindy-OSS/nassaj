/**
 * B-2322 — the stop of a turn at a relay cap. A stop can fail (the harness refuses or never
 * answers the interrupt); the turn would then run on without a cap and with nobody told. It is
 * tried a few times more, each failure is logged, and giving up is logged as an error.
 */

const RETRY_MS = 5000;
const MAX_TRIES = 4;

export type TurnStop = {
  /** The peer row whose cap stops the turn, or null when only the session is known. */
  id: string | null;
  sessionId: string;
  /** One stop of exactly this turn: a later turn of the session must answer `staleTarget`. */
  stop: () => unknown;
};

/** Why a stop did not work, or null when it did or its turn is gone. */
function failureOf(answer: unknown): string | null {
  if (answer === false) return 'no running turn was found';
  if (!answer || typeof answer !== 'object') return null;
  const { aborted, reason, staleTarget } = answer as { aborted?: unknown; reason?: unknown; staleTarget?: unknown };
  return aborted === false && staleTarget !== true ? String(reason ?? 'not aborted') : null;
}

/** Stops the turn now (synchronously the first time), again while that fails. Returns the cancel, for the turn's end. */
export function stopTurn({ id, sessionId, stop }: TurnStop): () => void {
  let over = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = async (n: number): Promise<void> => {
    let failure: string | null;
    try {
      failure = failureOf(await stop());
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (over || failure === null) return;
    const givingUp = n >= MAX_TRIES;
    const line = JSON.stringify({ level: givingUp ? 'error' : 'warn', component: 'peer-relay', id, sessionId, attempt: n, reason: failure,
      msg: givingUp ? 'peer relay turn stop given up: the turn runs on past its cap' : 'peer relay turn stop failed' });
    if (givingUp) { console.error(line); return; }
    console.warn(line);
    timer = setTimeout(() => { void attempt(n + 1); }, RETRY_MS);
    timer.unref?.();
  };
  void attempt(1);
  return () => { over = true; clearTimeout(timer); };
}
