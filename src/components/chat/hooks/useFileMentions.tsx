import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, KeyboardEvent, ReactNode, RefObject, SetStateAction } from 'react';

import { personMentionMatches } from '../../../../shared/mention-code';
import { api, authenticatedFetch } from '../../../utils/api';
import { OPEN_MENTION_PATTERN } from '../../internal-session-chat/mentionToken';
import { escapeRegExp } from '../utils/chatFormatting';
import type { Project } from '../../../types/app';

interface ProjectFileNode {
  name: string;
  type: 'file' | 'directory';
  path?: string;
  children?: ProjectFileNode[];
}

export interface MentionableFile {
  name: string;
  path: string;
  relativePath?: string;
}

/** A person offered by the `@` list (ADR-239 §1): a session participant or project member. */
export interface MentionablePerson {
  userId: number;
  username: string;
}

/**
 * Where people come from. `enabled` is false in shell mode, for a `/steer`
 * draft and without the `chatMentions` capability (M9): files only then.
 */
export interface MentionPeopleScope {
  enabled: boolean;
  sessionId?: string | null;
  projectId?: string | null;
}

interface UseFileMentionsOptions {
  selectedProject: Project | null;
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
  textareaRef: RefObject<HTMLTextAreaElement>;
  people?: MentionPeopleScope;
}

const MAX_PEOPLE = 4;
const MAX_FILES = 8;
const PEOPLE_DEBOUNCE_MS = 120;
const NO_PEOPLE: MentionablePerson[] = [];
// A picked person in the mirror layer: tint + underline only, no padding or
// border, so every glyph keeps the textarea's exact position.
const PERSON_MENTION_CLASS =
  'rounded-sm bg-primary/15 text-transparent underline decoration-primary decoration-2 underline-offset-4';

/**
 * Splits a draft into the mirror layer's runs: each `@token` that is a picked
 * person (same tokenization as the sent bubble, ChatMentionText) becomes a
 * marked span; the rest goes through `renderPlain`. No `dir`/`bdi` here, unlike
 * the bubble: the mirror must reorder exactly like the textarea under it.
 */
function renderPickedPeople(text: string, picked: ReadonlySet<string>, renderPlain: (chunk: string, key: string) => ReactNode) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const { index, token } of personMentionMatches(text)) {
    if (!picked.has(token)) continue;
    if (index > last) parts.push(renderPlain(text.slice(last, index), `t${last}`));
    const end = index + token.length + 1;
    parts.push(
      <span key={`person-${index}`} data-mention="person" className={PERSON_MENTION_CLASS}>
        {text.slice(index, end)}
      </span>,
    );
    last = end;
  }
  if (last < text.length) parts.push(renderPlain(text.slice(last), `t${last}`));
  return parts;
}

const flattenFileTree = (files: ProjectFileNode[], basePath = ''): MentionableFile[] => {
  let flattened: MentionableFile[] = [];

  files.forEach((file) => {
    const fullPath = basePath ? `${basePath}/${file.name}` : file.name;
    if (file.type === 'directory' && file.children) {
      flattened = flattened.concat(flattenFileTree(file.children, fullPath));
      return;
    }

    if (file.type === 'file') {
      flattened.push({
        name: file.name,
        path: fullPath,
        relativePath: file.path,
      });
    }
  });

  return flattened;
};

/**
 * Mentionable files of one project from the lean `?partial=1` listing (B-1669):
 * always 200, so a large repository yields a bounded list, never a 413.
 * Resolves null on a non-ok answer or an aborted request.
 */
async function loadMentionableFiles(projectId: string, signal: AbortSignal): Promise<MentionableFile[] | null> {
  try {
    const response = await api.getFiles(projectId, { signal, partial: true });
    if (!response.ok) {
      return null;
    }
    return flattenFileTree((await response.json()) as ProjectFileNode[]);
  } catch (error) {
    // Ignore aborts from rapid project switches; we only care about the latest request.
    if ((error as { name?: string })?.name !== 'AbortError') {
      console.error('Error fetching files:', error);
    }
    return null;
  }
}

/** The suggestion endpoint for the scope, or null when it has neither a session nor a project. */
function mentionableUrl(scope: MentionPeopleScope, query: string): string | null {
  const q = encodeURIComponent(query);
  if (scope.sessionId) return `/api/sessions/${encodeURIComponent(scope.sessionId)}/mentionable?q=${q}`;
  if (scope.projectId) return `/api/projects/${encodeURIComponent(scope.projectId)}/mentionable?q=${q}`;
  return null;
}

/** Valid `{ userId, username }` rows of a suggestion answer; [] on any refusal. */
async function loadMentionablePeople(url: string, signal: AbortSignal): Promise<MentionablePerson[]> {
  try {
    const response = await authenticatedFetch(url, { signal });
    if (!response.ok) return [];
    const payload = (await response.json()) as { items?: unknown };
    return (Array.isArray(payload?.items) ? payload.items : []).filter((item): item is MentionablePerson =>
      Number.isInteger((item as MentionablePerson)?.userId) && typeof (item as MentionablePerson)?.username === 'string');
  } catch {
    return [];
  }
}

/**
 * People for the open `@query` (debounced); empty while disabled, with no open
 * token, or until the answer for THIS query arrived (M-2: never the previous
 * query's list).
 */
function useMentionablePeople(scope: MentionPeopleScope | undefined, query: string | null): MentionablePerson[] {
  const [fetched, setFetched] = useState<{ url: string; people: MentionablePerson[] } | null>(null);
  const url = scope?.enabled && query !== null ? mentionableUrl(scope, query) : null;
  useEffect(() => {
    if (!url) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void loadMentionablePeople(url, controller.signal).then((list) => {
        if (!controller.signal.aborted) setFetched({ url, people: list.slice(0, MAX_PEOPLE) });
      });
    }, PEOPLE_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [url]);
  return url && fetched?.url === url ? fetched.people : NO_PEOPLE;
}

/**
 * M-2: keeps the option the user arrowed to when the people list changes
 * under it: a file keeps its file (its index shifts by the people count), a
 * person keeps that person or nothing.
 */
export function remapMentionSelection(index: number, before: MentionablePerson[], after: MentionablePerson[]): number {
  if (index < 0) return -1;
  if (index >= before.length) return index - before.length + after.length;
  const userId = before[index].userId;
  return after.findIndex((person) => person.userId === userId);
}

/**
 * M8: the person highlighted by default — only for a query of at least one
 * character that prefix-matches a username (case-insensitive); else none, so
 * an empty-query Enter still picks the first file as before.
 */
export function preselectedPersonIndex(people: MentionablePerson[], query: string | null): number {
  if (!query) return -1;
  const prefix = query.toLocaleLowerCase();
  return people.findIndex((person) => person.username.toLocaleLowerCase().startsWith(prefix));
}

export function useFileMentions({ selectedProject, input, setInput, textareaRef, people: peopleScope }: UseFileMentionsOptions) {
  const [fileList, setFileList] = useState<MentionableFile[]>([]);
  const [fileMentions, setFileMentions] = useState<string[]>([]);
  // Usernames picked from the list in this draft; forgotten when the draft is emptied (sent or cleared).
  const [pickedPeople, setPickedPeople] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (!input) setPickedPeople((previous) => (previous.size === 0 ? previous : new Set()));
  }, [input]);
  const [filteredFiles, setFilteredFiles] = useState<MentionableFile[]>([]);
  const [showFileDropdown, setShowFileDropdown] = useState(false);
  const [selectedFileIndex, setSelectedFileIndex] = useState(-1);
  const [cursorPosition, setCursorPosition] = useState(0);
  const [atSymbolPosition, setAtSymbolPosition] = useState(-1);
  // File list is keyed by DB projectId; the backend resolves it to the path.
  const projectId = selectedProject?.projectId ?? null;
  // B-1669: the list loads on the first '@' typed for a project, not on open.
  const [requestedProjectId, setRequestedProjectId] = useState<string | null>(null);

  useEffect(() => {
    setFileList([]);
    setFilteredFiles([]);
    if (!projectId || requestedProjectId !== projectId) {
      return undefined;
    }
    const abortController = new AbortController();
    void loadMentionableFiles(projectId, abortController.signal).then((files) => {
      if (files && !abortController.signal.aborted) setFileList(files);
    });
    return () => {
      abortController.abort();
    };
  }, [projectId, requestedProjectId]);

  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const filteredPeople = useMentionablePeople(peopleScope, showFileDropdown ? mentionQuery : null);
  // M-2: an arrow press makes the selection the user's; arriving people then never replace it.
  const userNavigatedRef = useRef(false);
  const shownPeopleRef = useRef<MentionablePerson[]>(NO_PEOPLE);

  useEffect(() => {
    // ADR-239 §1: the shared ADR-238 rule (`mail@host` opens nothing).
    const open = OPEN_MENTION_PATTERN.exec(input.slice(0, cursorPosition));
    if (!open) {
      setShowFileDropdown(false);
      setAtSymbolPosition(-1);
      setMentionQuery(null);
      return;
    }
    const query = open[1];
    setRequestedProjectId(projectId);
    setAtSymbolPosition(open.index);
    setMentionQuery(query);
    setShowFileDropdown(true);
    setSelectedFileIndex(-1);
    userNavigatedRef.current = false;
    const needle = query.toLowerCase();
    setFilteredFiles(fileList
      .filter((file) => file.name.toLowerCase().includes(needle) || file.path.toLowerCase().includes(needle))
      .slice(0, MAX_FILES));
  }, [input, cursorPosition, fileList, projectId]);

  // M8: re-derive the default highlight when the people for the query arrive,
  // unless the user already moved it (M-2: then keep the option they chose).
  useEffect(() => {
    const before = shownPeopleRef.current;
    shownPeopleRef.current = filteredPeople;
    if (userNavigatedRef.current) {
      setSelectedFileIndex((index) => remapMentionSelection(index, before, filteredPeople));
      return;
    }
    setSelectedFileIndex(preselectedPersonIndex(filteredPeople, mentionQuery));
  }, [filteredPeople, mentionQuery]);

  const activeFileMentions = useMemo(() => {
    if (!input || fileMentions.length === 0) {
      return [];
    }
    return fileMentions.filter((path) => input.includes(path));
  }, [fileMentions, input]);

  const sortedFileMentions = useMemo(() => {
    if (activeFileMentions.length === 0) {
      return [];
    }
    const uniqueMentions = Array.from(new Set(activeFileMentions));
    return uniqueMentions.sort((mentionA, mentionB) => mentionB.length - mentionA.length);
  }, [activeFileMentions]);

  const fileMentionRegex = useMemo(() => {
    if (sortedFileMentions.length === 0) {
      return null;
    }
    const pattern = sortedFileMentions.map(escapeRegExp).join('|');
    return new RegExp(`(${pattern})`, 'g');
  }, [sortedFileMentions]);

  const fileMentionSet = useMemo(() => new Set(sortedFileMentions), [sortedFileMentions]);

  const renderFileMentions = useCallback(
    (text: string, keyPrefix: string): ReactNode => {
      if (!fileMentionRegex) {
        return <span key={keyPrefix}>{text}</span>;
      }
      return text.split(fileMentionRegex).map((part, index) =>
        fileMentionSet.has(part) ? (
          <span
            key={`${keyPrefix}-mention-${index}`}
            className="-ml-0.5 rounded-md bg-blue-200/70 box-decoration-clone px-0.5 text-transparent dark:bg-blue-300/40"
          >
            {part}
          </span>
        ) : (
          <span key={`${keyPrefix}-text-${index}`}>{part}</span>
        ),
      );
    },
    [fileMentionRegex, fileMentionSet],
  );

  const renderInputWithMentions = useCallback(
    (text: string): ReactNode => {
      if (!text) {
        return '';
      }
      if (!fileMentionRegex && pickedPeople.size === 0) {
        return text;
      }
      return renderPickedPeople(text, pickedPeople, renderFileMentions);
    },
    [fileMentionRegex, pickedPeople, renderFileMentions],
  );

  /** Replaces the open `@query` with `text` and a space, then restores focus and the caret. */
  const insertMention = useCallback(
    (text: string) => {
      const textBeforeAt = input.slice(0, atSymbolPosition);
      const textAfterAtQuery = input.slice(atSymbolPosition);
      const spaceIndex = textAfterAtQuery.indexOf(' ');
      const textAfterQuery = spaceIndex !== -1 ? textAfterAtQuery.slice(spaceIndex) : '';
      const newCursorPosition = textBeforeAt.length + text.length + 1;
      if (textareaRef.current && !textareaRef.current.matches(':focus')) {
        textareaRef.current.focus();
      }
      setInput(`${textBeforeAt}${text} ${textAfterQuery}`);
      setCursorPosition(newCursorPosition);
      setShowFileDropdown(false);
      setAtSymbolPosition(-1);
      requestAnimationFrame(() => {
        if (!textareaRef.current) return;
        textareaRef.current.setSelectionRange(newCursorPosition, newCursorPosition);
        if (!textareaRef.current.matches(':focus')) textareaRef.current.focus();
      });
    },
    [input, atSymbolPosition, textareaRef, setInput],
  );

  /** A file inserts its bare path (no `@` left), as before. */
  const selectFile = useCallback(
    (file: MentionableFile) => {
      insertMention(file.path);
      setFileMentions((previousMentions) =>
        previousMentions.includes(file.path) ? previousMentions : [...previousMentions, file.path],
      );
    },
    [insertMention],
  );

  /** A person inserts `@username ` (the `@` stays; the server resolves it at send). */
  const selectPerson = useCallback(
    (person: MentionablePerson) => {
      insertMention(`@${person.username}`);
      setPickedPeople((previous) => (previous.has(person.username) ? previous : new Set(previous).add(person.username)));
    },
    [insertMention],
  );

  /** Picks the option at `index` over people then files. */
  const pickMention = useCallback(
    (index: number) => {
      if (index < filteredPeople.length) selectPerson(filteredPeople[index]);
      else selectFile(filteredFiles[index - filteredPeople.length]);
    },
    [filteredPeople, filteredFiles, selectPerson, selectFile],
  );

  const handleFileMentionsKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
      const total = filteredPeople.length + filteredFiles.length;
      if (!showFileDropdown || total === 0) {
        return false;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        userNavigatedRef.current = true;
        setSelectedFileIndex((index) => (index < 0 && step < 0 ? total - 1 : (index + step + total) % total));
        return true;
      }
      if (event.key === 'Tab' || event.key === 'Enter') {
        // M8: with nothing highlighted Enter picks the first FILE; people need an arrow or a prefix.
        if (selectedFileIndex < 0 && filteredFiles.length === 0) return false;
        event.preventDefault();
        pickMention(selectedFileIndex >= 0 ? selectedFileIndex : filteredPeople.length);
        return true;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setShowFileDropdown(false);
        return true;
      }
      return false;
    },
    [showFileDropdown, filteredPeople.length, filteredFiles.length, selectedFileIndex, pickMention],
  );

  return {
    showFileDropdown,
    filteredFiles,
    filteredPeople,
    /** Index over people then files (-1: none). */
    selectedMentionIndex: selectedFileIndex,
    /** The highlighted file's index within `filteredFiles` (-1 when a person or nothing is highlighted). */
    selectedFileIndex: selectedFileIndex >= filteredPeople.length ? selectedFileIndex - filteredPeople.length : -1,
    renderInputWithMentions,
    selectFile,
    selectPerson,
    setCursorPosition,
    handleFileMentionsKeyDown,
  };
}
