/**
 * B-1327: every per-run writer view is a Proxy over a shared WebSocketWriter.
 * Reading `WRITER_TARGET` through such a Proxy returns the object it wraps, so
 * code that must reason about the underlying transport writer (identity,
 * user ownership) can see through any stack of wrappers. A registered symbol
 * keeps the key identical across ESM/TS module boundaries.
 */
export const WRITER_TARGET = Symbol.for('nassaj.writer.target');

/** Upper bound on wrapper depth; a cycle can never loop forever. */
const MAX_WRITER_WRAP_DEPTH = 32;

/**
 * Returns the innermost writer behind any number of writer Proxies. A plain
 * writer (or a non-object) is returned unchanged.
 * @param {unknown} writer
 * @returns {unknown}
 */
export function unwrapWriter(writer) {
  let current = writer;
  for (let depth = 0; depth < MAX_WRITER_WRAP_DEPTH; depth += 1) {
    if (!current || typeof current !== 'object') return current;
    const inner = current[WRITER_TARGET];
    if (!inner || inner === current) return current;
    current = inner;
  }
  return current;
}

/**
 * Only a provider's verified workspace creation frame may bind a fresh writer.
 * @param {{setSessionId?(id: string): void}} writer
 * @param {string} source
 * @param {string} provider
 * @param {(id: string) => void} [onCreated]
 */
export function freshFrameGuard(writer, source, provider, onCreated) {
  let bound = null;
  return (frame) => {
    if (!frame || typeof frame !== 'object') return true;
    // WebSocketWriter routes explicit ids before consulting its own binding.
    if (frame.sessionId === source || frame.newSessionId === source) return false;
    if (frame.kind !== 'session_created') return true;
    const id = frame.sessionId ?? frame.newSessionId;
    if (frame.provider !== provider || typeof id !== 'string' || !id.trim()) return false;
    if (frame.newSessionId && frame.newSessionId !== id) return false;
    if (bound) return bound === id;
    bound = id;
    writer.setSessionId?.(id);
    onCreated?.(id);
    return true;
  };
}
