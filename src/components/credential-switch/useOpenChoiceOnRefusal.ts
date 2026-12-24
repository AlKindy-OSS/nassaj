import { useEffect, useRef } from 'react';

import type { OutboxEntry } from '../chat/utils/messageOutbox';

import type { CredentialChoiceController } from './useCredentialChoice';

const NARROW_QUERY = '(max-width: 767.98px)';
const isNarrow = () => typeof window.matchMedia === 'function' && window.matchMedia(NARROW_QUERY).matches;

const asksForChoice = ({ credentialChoice }: OutboxEntry): boolean =>
  credentialChoice?.kind === 'unavailable' || credentialChoice?.kind === 'mustChoose';

/**
 * ADR-273: a turn refused because its account stopped working opens the choice, once per message.
 * On a phone the list would cover the notice that explains it, so its button opens it instead.
 */
export function useOpenChoiceOnRefusal(entries: OutboxEntry[], { offered, requestOpen }: Pick<CredentialChoiceController, 'offered' | 'requestOpen'>): void {
  const seen = useRef(new Set<string>());
  useEffect(() => {
    const refused = entries.find(asksForChoice);
    if (!offered || !refused || seen.current.has(refused.id)) return;
    seen.current.add(refused.id);
    if (!isNarrow()) requestOpen();
  }, [entries, offered, requestOpen]);
}
