const SQLITE_UTC = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/;

/**
 * T-2142 H1: the one parser for team-room and notification timestamps. They
 * are UTC: ISO with `Z`, or the legacy SQLite 'YYYY-MM-DD HH:MM:SS' that
 * `Date.parse` alone would read as LOCAL time (3 h off in Riyadh). NaN when
 * unparseable.
 */
export function parseServerTime(value: string): number {
  const match = SQLITE_UTC.exec(value);
  return Date.parse(match ? `${match[1]}T${match[2]}Z` : value);
}

/** ISO form of a server timestamp for `<time dateTime>` and relative formatting. */
export function serverTimeIso(value: string): string {
  const ms = parseServerTime(value);
  return Number.isNaN(ms) ? value : new Date(ms).toISOString();
}
