import { splitMentions } from './mentionToken';

/**
 * Plain text with each `@token` as its own isolated LTR run, so a leading
 * mention in an Arabic line reads «@sara», never «sara@». Text only: the
 * body is never parsed as markup.
 */
export default function MentionText({ text }: { text: string }) {
  return (
    <>
      {splitMentions(text).map((part, i) =>
        part.mention ? <bdi key={i} dir="ltr" className="[unicode-bidi:isolate]">{part.text}</bdi> : part.text,
      )}
    </>
  );
}
