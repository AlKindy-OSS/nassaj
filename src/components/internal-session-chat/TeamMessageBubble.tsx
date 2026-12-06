import { useTranslation } from 'react-i18next';
import { LockKeyhole, Users } from 'lucide-react';

import { resolveTextDirection } from '../../utils/textDirection';

import type { InternalMessage } from './internalSessionChatApi';
import { parseServerTime, serverTimeIso } from './serverTime';
import MentionText from './MentionText';

type Props = { message: InternalMessage };

export { splitMentions } from './mentionToken';

const timeOf = (createdAt: string, locale: string): string | null => {
  const date = new Date(parseServerTime(createdAt));
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
};

/**
 * ADR-187 team message shown inline in the conversation timeline. Same
 * "margin rule" shape as SteerBubble but on --session-internal-accent, with a
 * lock label: it lives only in the team room and never reaches the model.
 */
export default function TeamMessageBubble({ message }: Props) {
  const { t, i18n } = useTranslation('chat');
  const author = message.authorName ?? t('internalChat.unknownAuthor');
  const time = timeOf(message.createdAt, i18n.language);
  // One base direction per message, by majority: a leading Latin @mention must
  // not flip an Arabic message to LTR (same rule as chat rows).
  const dir = resolveTextDirection(message.body) ?? undefined;
  return (
    // ADR-238 §6: the deep-link target — found by id, focusable by script only,
    // and kept clear of the sticky header when scrolled into view.
    <div
      className="scroll-mt-14 rounded-md px-3 sm:px-0"
      data-internal-message="true"
      data-internal-message-id={message.id}
      tabIndex={-1}
    >
      <article
        className="w-full border-s-[3px] border-[color:var(--session-internal-accent)] pb-1.5 ps-3 pt-1.5"
        aria-label={t('internalChat.bubbleAria', { name: author })}
      >
        <div className="mb-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <Users className="size-3.5 shrink-0 text-[color:var(--session-internal-accent)]" aria-hidden="true" />
          <span className="font-semibold text-foreground"><bdi>{author}</bdi></span>
          {time && <span aria-hidden="true">·</span>}
          {time && <time dateTime={serverTimeIso(message.createdAt)}>{time}</time>}
          <span className="ms-auto inline-flex shrink-0 items-center gap-1">
            <LockKeyhole className="size-3" aria-hidden="true" />
            {t('internalChat.inlineLabel')}
          </span>
        </div>
        <div className="whitespace-pre-wrap break-words text-sm text-foreground" dir={dir}>
          {/* Each mention is an isolated LTR run so "@sara" never renders as "sara@" in RTL. */}
          <MentionText text={message.body} />
        </div>
      </article>
    </div>
  );
}
