import { useTranslation } from 'react-i18next';
import { StickyNote } from 'lucide-react';

import { resolveTextDirection } from '../../utils/textDirection';
import { parseServerTime, serverTimeIso } from '../internal-session-chat/serverTime';

import { leadingHandles } from './leadingHandles';
import NoteBodyText, { AddresseeIsolate } from './NoteBodyText';
import type { ChatNote } from './notesApi';

type Props = { note: ChatNote };

const timeOf = (createdAt: string, locale: string): string | null => {
  const date = new Date(parseServerTime(createdAt));
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
};

/** "@ayat @sara" from the server's addressees, else from the body's leading handles. */
const addresseeLabel = (note: ChatNote): string => {
  const names = note.addressees.length > 0 ? note.addressees.map((a) => a.username) : leadingHandles(note.body);
  return names.map((name) => `@${name}`).join(' ');
};

/**
 * ADR-243 §5 — a person note inline in the conversation. Same margin-rule
 * structure as TeamMessageBubble, on its own --session-note-accent with a
 * tinted surface, and labelled as a note that never reaches the model.
 */
export default function NoteBubble({ note }: Props) {
  const { t, i18n } = useTranslation('chat');
  const author = note.author?.username ?? t('internalChat.unknownAuthor');
  const time = timeOf(note.createdAt, i18n.language);
  // One base direction by majority: a leading Latin @name must not flip an Arabic note to LTR.
  const dir = resolveTextDirection(note.body) ?? undefined;
  return (
    <div className="px-3 sm:px-0" data-session-note={note.id}>
      <article
        className="w-full rounded-e-md border-s-[3px] border-[color:var(--session-note-rule)] bg-[color:var(--session-note-surface)] pb-2 pe-3 ps-3 pt-1.5 text-[color:var(--session-note-accent)]"
        aria-label={t('chatNotes.bubbleAria', { name: author, to: addresseeLabel(note) })}
      >
        <div className="mb-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px]">
          <StickyNote className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="font-semibold" data-note-label>
            {t('chatNotes.bubbleLabel', { to: '\u0000' }).split('\u0000').map((part, index, parts) => (
              <span key={index}>
                {part}
                {index < parts.length - 1 && <AddresseeIsolate names={addresseeLabel(note)} />}
              </span>
            ))}
          </span>
          <span aria-hidden="true">·</span>
          <span><bdi>{author}</bdi></span>
          {time && <span aria-hidden="true">·</span>}
          {time && <time dateTime={serverTimeIso(note.createdAt)}>{time}</time>}
        </div>
        <div className="whitespace-pre-wrap break-words text-sm text-foreground" dir={dir} data-note-body>
          <NoteBodyText text={note.body} />
        </div>
      </article>
    </div>
  );
}
