/**
 * approval-listener-watch — ends a prompt nobody is left to answer, for Claude's own prompts
 * (claude-sdk.js, B-SEC-APPROVAL-WEDGE) and for a harness question shown as Claude's card
 * (parity-permissions.js, ADR-275 S12).
 *
 * A tab that closes must not wedge a run until the hard ceiling. But a transient socket drop must
 * not end the prompt either. Incident 2026-12-12 (session a8508e27): a mobile tab's socket closed
 * with 1006 two seconds after an AskUserQuestion was asked, and the instant cancel returned
 * "cancelled by the runtime" to the model; the tab came back and the re-asked prompt was answered.
 * A pending prompt survives a reconnect (get-pending-permissions replay), so only a run that stays
 * without a listener past the grace window loses it. Drain still cancels every prompt at once.
 */
export const APPROVAL_LISTENER_LOSS_GRACE_MS =
  parseInt(process.env.CLAUDE_APPROVAL_LISTENER_GRACE_MS, 10) || 10 * 60 * 1000;

/** True when the run still has a listener: a live primary socket or a live mirror. */
function hasLiveListener(writer, sessionKey) {
  if (writer.isPrimarySocketAlive?.() === true) {
    return true;
  }
  try {
    return sessionKey ? writer.hasLiveMirror?.(sessionKey) === true : false;
  } catch {
    return false;
  }
}

/** Removes a `close` listener from a socket, whichever EventEmitter API it has. */
function offSocketClose(rawWs, listener) {
  try {
    if (typeof rawWs.off === 'function') {
      rawWs.off('close', listener);
    } else if (typeof rawWs.removeListener === 'function') {
      rawWs.removeListener('close', listener);
    }
  } catch {
    /* detaching must never break the permission path */
  }
}

/** How many times one grace window looks for a listener. */
const CHECKS_PER_GRACE = 10;

/**
 * Calls `onAbandoned` once the run has had no listener for `graceMs`.
 *
 * Listens for `close` on the raw socket the writer is bound to. While that socket is dead (from
 * the start, too) it keeps looking at the run's CURRENT listeners: the writer's live socket, which
 * a reconnecting tab may have swapped in, plus the read-only mirrors, which is where a returning
 * OpenCode tab listens. A live listener restarts the window; a live writer socket ends the count
 * and is watched instead.
 *
 * Returns a detach function (call it once the prompt settles so neither the listener nor the
 * timer outlives it), or null when the writer exposes no EventEmitter surface (SSE writers,
 * test doubles): the hard timeout ceiling remains the backstop then.
 */
export function watchListenerLoss(writer, sessionKey, onAbandoned, graceMs = APPROVAL_LISTENER_LOSS_GRACE_MS) {
  let watchedWs = writer && typeof writer === 'object' ? writer.ws : null;
  if (!watchedWs || typeof watchedWs.once !== 'function') {
    return null;
  }
  let timer = null;
  let silentSince = null;

  const stop = () => {
    clearInterval(timer);
    timer = null;
    silentSince = null;
  };

  const follow = (rawWs) => {
    if (!rawWs || typeof rawWs.once !== 'function') return;
    offSocketClose(watchedWs, count);
    watchedWs = rawWs;
    watchedWs.once('close', count);
  };

  const check = () => {
    if (writer.isPrimarySocketAlive?.() === true) {
      stop();
      follow(writer.ws);
    } else if (hasLiveListener(writer, sessionKey)) {
      silentSince = null;
    } else if (silentSince === null) {
      silentSince = Date.now();
    } else if (Date.now() - silentSince >= graceMs) {
      stop();
      onAbandoned();
    }
  };

  function count() {
    if (timer) return;
    timer = setInterval(check, Math.max(1, Math.ceil(graceMs / CHECKS_PER_GRACE)));
    timer.unref?.();
    check();
  }

  watchedWs.once('close', count);
  if (writer.isPrimarySocketAlive?.() === false) count();
  return () => {
    stop();
    offSocketClose(watchedWs, count);
  };
}
