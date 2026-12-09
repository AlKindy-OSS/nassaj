import type { SessionExcerptCardRef } from '../../../shared/session-excerpt.contract';

/** The well-formed `excerptRefs` of a history row, or undefined (absent, empty or malformed). */
export function readExcerptRefs(value: unknown): SessionExcerptCardRef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const refs = value.filter((ref): ref is SessionExcerptCardRef => Boolean(ref)
    && typeof ref === 'object'
    && typeof (ref as SessionExcerptCardRef).sourceSessionId === 'string'
    && (ref as SessionExcerptCardRef).sourceSessionId.length > 0
    && typeof (ref as SessionExcerptCardRef).title === 'string'
    && Number.isFinite((ref as SessionExcerptCardRef).turns)
    && Number.isFinite((ref as SessionExcerptCardRef).omitted))
    .map(({ sourceSessionId, title, turns, omitted }) => ({ sourceSessionId, title, turns, omitted }));
  return refs.length > 0 ? refs : undefined;
}
