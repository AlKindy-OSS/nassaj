import { useTranslation } from 'react-i18next';
import { StickyNote } from 'lucide-react';

import { AddresseeIsolate } from './NoteBodyText';

type Props = { addressees: string[] | null };

/**
 * ADR-243 §1 "Before send": the strip above the input telling the writer the
 * draft is a note to these people and will not reach the model. A separate
 * element: the mention overlay inside the input is untouched.
 */
export default function NoteBanner({ addressees }: Props) {
  const { t } = useTranslation('chat');
  if (!addressees || addressees.length === 0) return null;
  const names = addressees.map((name) => `@${name}`).join(' ');
  // Keep the translator's word order; the Latin names sit in their own LTR isolate.
  const [before, after = ''] = t('chatNotes.banner', { to: '\u0000' }).split('\u0000');
  return (
    <div
      role="status"
      data-note-banner
      className="mx-auto mb-2 flex max-w-4xl items-center gap-2 rounded-lg border-s-[3px] border-[color:var(--session-note-rule)] bg-[color:var(--session-note-surface)] px-3 py-1.5 text-sm font-medium text-[color:var(--session-note-accent)]"
    >
      <StickyNote className="size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {before}
        <AddresseeIsolate names={names} />
        {after}
      </span>
    </div>
  );
}
