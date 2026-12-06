/**
 * marker-text (T-1801 M6, ADR-236 §6, qa I5): builds a redaction marker at run time, so no repository
 * file has to hold the literal `«redacted:<rule>»` text that the write guard refuses to write. Tests
 * and tooling that need a marker use this; the detector keeps its own `modelMarker` template.
 */
const OPEN = String.fromCharCode(0xab);
const CLOSE = String.fromCharCode(0xbb);

/**
 * The marker for `rule`, plain or with the hook's per-output index.
 * @param {string} rule
 * @param {number} [index]
 * @returns {string}
 */
export function markerText(rule, index) {
  return `${OPEN}redacted:${rule}${Number.isInteger(index) ? `#${index}` : ''}${CLOSE}`;
}
