import type { ReactNode } from 'react';

import ChatMentionText from '../internal-session-chat/ChatMentionText';

import { leadingHandles } from './leadingHandles';

const ISOLATE = 'font-medium [unicode-bidi:isolate]';
const SEPARATORS = /^[\s,:;،؛]*/u;

/**
 * A note body: each leading `@name` (the shared ADR-243 rule, so the glued
 * «@ayatالصور» splits at the Arabic letter) is its own ltr isolate and reads
 * «@ayat» in an Arabic line; the rest goes through the main-chat
 * ChatMentionText rule. Text only: the body is never parsed as markup.
 */
export default function NoteBodyText({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let at = text.length - text.trimStart().length;
  if (at > 0) parts.push(text.slice(0, at));
  for (const name of leadingHandles(text)) {
    const token = `@${name}`;
    if (!text.startsWith(token, at)) break;
    parts.push(<bdi key={`lead-${at}`} dir="ltr" className={ISOLATE}>{token}</bdi>);
    at += token.length;
    const separator = SEPARATORS.exec(text.slice(at))?.[0] ?? '';
    if (separator) parts.push(separator);
    at += separator.length;
  }
  parts.push(<ChatMentionText key="rest" text={text.slice(at)} />);
  return <>{parts}</>;
}

/** «@ayat @sara» as one ltr isolate, for labels. */
export function AddresseeIsolate({ names }: { names: string }) {
  return <bdi dir="ltr" className={ISOLATE}>{names}</bdi>;
}
