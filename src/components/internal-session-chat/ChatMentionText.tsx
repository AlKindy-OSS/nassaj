import type { ReactNode } from 'react';

import { personMentionMatches } from '../../../shared/mention-code';

/** First strong letter of the name is Arabic/Hebrew-script → rtl, else ltr (explicit; never `dir=auto`). */
const RTL_FIRST = /^[^\p{L}]*[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}]/u;
const tokenDir = (token: string): 'rtl' | 'ltr' => (RTL_FIRST.test(token) ? 'rtl' : 'ltr');

/**
 * ADR-239 §1: a main-chat user bubble's plain text with each person `@token`
 * outside code as its own isolated run (T-9: ltr for a Latin name, rtl for an
 * Arabic one, so `@سارة` is not flipped) (the server's notification rule,
 * shared verbatim, so the highlight is a superset of who is notified). Text
 * only: the body is never parsed as markup.
 */
export default function ChatMentionText({ text }: { text: string }) {
  const matches = personMentionMatches(text);
  if (matches.length === 0) return <>{text}</>;
  const parts: ReactNode[] = [];
  let last = 0;
  for (const { index, token } of matches) {
    if (index > last) parts.push(text.slice(last, index));
    const end = index + token.length + 1;
    parts.push(
      <bdi key={index} dir={tokenDir(token)} className="font-medium [unicode-bidi:isolate]">
        {text.slice(index, end)}
      </bdi>,
    );
    last = end;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}
