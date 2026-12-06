import { useTranslation } from 'react-i18next';

import type { MentionableFile, MentionablePerson } from '../../hooks/useFileMentions';

type Props = {
  people: MentionablePerson[];
  files: MentionableFile[];
  /** Index over people then files; -1 when nothing is highlighted. */
  selectedIndex: number;
  onSelectPerson: (person: MentionablePerson) => void;
  onSelectFile: (file: MentionableFile) => void;
};

const OPTION = 'cursor-pointer touch-manipulation border-b border-border/30 px-4 py-3 last:border-b-0';
const HEADING = 'px-4 pb-1 pt-2 text-[11px] font-semibold text-muted-foreground';
const tone = (selected: boolean) => (selected ? 'bg-primary/8 text-primary' : 'text-foreground hover:bg-accent/50');
/** Keeps the textarea focused: the pick happens on click. */
const keepFocus = (event: { preventDefault(): void; stopPropagation(): void }) => {
  event.preventDefault();
  event.stopPropagation();
};

/**
 * ADR-239 §1: the main composer's `@` popover — one listbox, people (at most 4)
 * above files (at most 8), each a labelled group; an empty group is not shown.
 */
export default function ComposerMentionMenu({ people, files, selectedIndex, onSelectPerson, onSelectFile }: Props) {
  const { t } = useTranslation('chat');
  return (
    <div
      role="listbox"
      aria-label={t('mentions.menuLabel')}
      className="absolute bottom-full end-0 start-0 z-50 mb-2 max-h-56 overflow-y-auto rounded-xl border border-border/50 bg-card/95 shadow-lg backdrop-blur-md"
    >
      {people.length > 0 && (
        <div role="group" aria-label={t('mentions.people')}>
          <div aria-hidden="true" className={HEADING}>{t('mentions.people')}</div>
          {people.map((person, index) => (
            <div key={person.userId} role="option" aria-selected={index === selectedIndex}
              className={`${OPTION} ${tone(index === selectedIndex)}`}
              onMouseDown={keepFocus}
              onClick={(event) => { keepFocus(event); onSelectPerson(person); }}>
              <bdi dir="ltr" className="text-sm font-medium [unicode-bidi:isolate]">@{person.username}</bdi>
            </div>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div role="group" aria-label={t('mentions.files')}>
          {people.length > 0 && <div aria-hidden="true" className={HEADING}>{t('mentions.files')}</div>}
          {files.map((file, index) => {
            const selected = people.length + index === selectedIndex;
            return (
              <div key={file.path} role="option" aria-selected={selected} className={`${OPTION} ${tone(selected)}`}
                onMouseDown={keepFocus}
                onClick={(event) => { keepFocus(event); onSelectFile(file); }}>
                <div className="text-sm font-medium">{file.name}</div>
                <div className="font-mono text-xs text-muted-foreground">{file.path}</div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
