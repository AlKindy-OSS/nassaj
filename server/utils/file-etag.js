/**
 * Cheap change detection for the raw project-file endpoint
 * (GET /api/projects/:projectId/files/content).
 *
 * The live file preview polls the endpoint with `If-None-Match`; an unchanged
 * file answers 304 with no body, so polling costs a stat, not a transfer.
 *
 * The ETag is weak (`W/"<size>-<mtime ms>"`) and comes from the descriptor the
 * route already opened and guarded, so it describes the bytes being served.
 * Callers must apply it only after every auth, visibility, path and secret
 * guard has passed, and never to a project secret file (those stay no-store).
 */

/**
 * Builds the weak ETag for a file stat.
 * @param {{ size: number, mtimeMs: number }} stat size in bytes and mtime in ms
 * @returns {string} e.g. `W/"42-1700000000123"`
 */
export function buildFileEtag({ size, mtimeMs }) {
  return `W/"${size}-${Math.floor(mtimeMs)}"`;
}

/** Strips the weak indicator so two tags compare by their opaque value (RFC 9110 weak comparison). */
function opaqueTag(tag) {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}

/**
 * Whether an `If-None-Match` header value matches `etag` (weak comparison).
 * Accepts `*` and comma-separated lists; an empty header or etag never matches.
 * @param {unknown} header the raw request header value
 * @param {string} etag the current representation's ETag
 * @returns {boolean}
 */
export function ifNoneMatchSatisfied(header, etag) {
  if (typeof header !== 'string' || !etag) return false;
  const value = header.trim();
  if (!value) return false;
  if (value === '*') return true;
  const current = opaqueTag(etag);
  return value.split(',').some((candidate) => {
    const tag = candidate.trim();
    return tag !== '' && opaqueTag(tag) === current;
  });
}

/**
 * Sets `ETag` and `Cache-Control: no-cache` on the response from the guarded
 * descriptor and reports whether the request's `If-None-Match` is satisfied.
 * A buffered guard (`guard.content`) is sized by that buffer, the bytes served.
 * The caller sends the 304 and closes the descriptor when this returns true.
 * @param {{ headers?: Record<string, unknown> }} req the request
 * @param {{ setHeader: (name: string, value: string) => unknown }} res the response
 * @param {{ handle: { stat: () => Promise<{ size: number, mtimeMs: number }> }, content?: Buffer }} guard
 * @returns {Promise<boolean>} true when the client's copy is current
 */
export async function applyFileEtag(req, res, guard) {
  const st = await guard.handle.stat();
  const size = guard.content ? guard.content.length : st.size;
  const etag = buildFileEtag({ size, mtimeMs: st.mtimeMs });
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'no-cache');
  return ifNoneMatchSatisfied(req.headers?.['if-none-match'], etag);
}
