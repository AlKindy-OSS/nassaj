/**
 * secret-change-signal (T-1801 M2-2): an in-process "a stored secret changed"
 * signal. Writers of secrets (vendor-key files, stored credentials) call
 * `signalSecretsChanged()`; the model-redaction known-value service subscribes
 * and refreshes its set. No payload: a listener re-reads its sources, so no
 * secret ever travels through here. Listener errors never reach the writer.
 * Pure: no imports, so any layer can call it without an import cycle.
 */
const listeners = new Set();

/** Subscribes `listener`; returns the unsubscribe function. */
export function onSecretsChanged(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Tells every subscriber that some stored secret changed. Never throws. */
export function signalSecretsChanged() {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // A failing listener must not break the secret write that triggered it.
    }
  }
}
