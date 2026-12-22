const MARKER = ';base64,';

/** Split without a regex capture over a multi-megabyte payload (V8 can exhaust its stack).
 * Callers retain their own MIME, size and canonical encoding checks.
 */
export function splitImageDataUrl(value: unknown) {
  if (typeof value !== 'string' || !value.startsWith('data:')) return null;
  const separator = value.indexOf(';', 5);
  if (separator <= 5 || !value.startsWith(MARKER, separator)) return null;
  const base64Data = value.slice(separator + MARKER.length);
  if (!base64Data || /[\r\n\u2028\u2029]/u.test(base64Data)) return null;
  return { mimeType: value.slice(5, separator), base64Data };
}

/** Check the base64 alphabet and trailing padding without a repeated capture. */
export function hasBase64Alphabet(body: string): boolean {
  const end = body.length - (body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0);
  return end > 0 && !/[^a-zA-Z0-9+/]/u.test(body.slice(0, end));
}
