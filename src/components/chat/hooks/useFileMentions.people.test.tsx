// ADR-239 §1 (M7, M8, M9): one `@` popover with people above files. Empty-query
// Enter still picks the first file; a person is preselected only on a prefix
// match of at least one character; a person inserts `@username `.
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { useEffect, useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getFiles, authenticatedFetch } = vi.hoisted(() => ({ getFiles: vi.fn(), authenticatedFetch: vi.fn() }));
vi.mock('../../../utils/api', () => ({ api: { getFiles }, authenticatedFetch }));

import { peopleGroupEnabled } from './peopleGroupEnabled';
import { useFileMentions } from './useFileMentions';

const PEOPLE = [{ userId: 4, username: 'Sara' }, { userId: 7, username: 'osama' }, { userId: 2, username: 'member' }];
const FILES = [{ name: 'a.ts', type: 'file' }, { name: 'sample.md', type: 'file' }];
const json = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload });

type Hook = ReturnType<typeof useFileMentions> & { input: string };
let latest: Hook;
let setDraft: (value: string) => void = () => undefined;

function Harness({ initial, peopleEnabled = true }: { initial: string; peopleEnabled?: boolean }) {
  const [input, setInput] = useState(initial);
  setDraft = setInput;
  const ref = useRef<HTMLTextAreaElement>(null);
  const mentions = useFileMentions({
    selectedProject: { projectId: 'p1' } as never, input, setInput, textareaRef: ref,
    people: { enabled: peopleEnabled, sessionId: 's1', projectId: 'p1' },
  });
  useEffect(() => { mentions.setCursorPosition(input.length); }, [input]); // eslint-disable-line react-hooks/exhaustive-deps
  latest = { ...mentions, input };
  return <textarea ref={ref} value={input} readOnly />;
}

const key = (name: string) => {
  const event = { key: name, preventDefault: vi.fn(), nativeEvent: { isComposing: false } };
  let consumed = false;
  act(() => { consumed = latest.handleFileMentionsKeyDown(event as never); });
  return consumed;
};

beforeEach(() => {
  getFiles.mockResolvedValue(json(FILES));
  authenticatedFetch.mockImplementation(async (url: string) => {
    const q = new URL(url, 'http://x').searchParams.get('q')?.toLowerCase() ?? '';
    return json({ items: PEOPLE.filter((p) => p.username.toLowerCase().includes(q)) });
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('main composer @ popover with people and files', () => {
  it('empty query: people listed above files, nothing preselected, Enter picks the first file', async () => {
    render(<Harness initial="see @" />);
    await waitFor(() => expect(latest.filteredFiles.length).toBe(2));
    await waitFor(() => expect(latest.filteredPeople.map((p) => p.username)).toEqual(['Sara', 'osama', 'member']));
    expect(latest.selectedMentionIndex).toBe(-1);
    expect(key('Enter')).toBe(true);
    expect(latest.input).toBe('see a.ts ');
    expect(authenticatedFetch.mock.calls[0][0]).toBe('/api/sessions/s1/mentionable?q=');
  });

  it('a one-character prefix match preselects the person; Enter inserts @username with the @ kept', async () => {
    render(<Harness initial="hi @s" />);
    await waitFor(() => expect(latest.filteredPeople.map((p) => p.username)).toEqual(['Sara', 'osama']));
    await waitFor(() => expect(latest.selectedMentionIndex).toBe(0));
    expect(key('Enter')).toBe(true);
    expect(latest.input).toBe('hi @Sara ');
  });

  it('a substring that is not a prefix lists the person but Enter still picks the first file', async () => {
    render(<Harness initial="@am" />);
    await waitFor(() => expect(latest.filteredPeople.map((p) => p.username)).toEqual(['osama']));
    await waitFor(() => expect(latest.filteredFiles.map((f) => f.name)).toEqual(['sample.md']));
    expect(latest.selectedMentionIndex).toBe(-1);
    expect(key('Enter')).toBe(true);
    expect(latest.input).toBe('sample.md ');
  });

  it('arrows reach people; ArrowDown from nothing highlights the first person', async () => {
    render(<Harness initial="@" />);
    await waitFor(() => expect(latest.filteredPeople.length).toBe(3));
    key('ArrowDown');
    expect(latest.selectedMentionIndex).toBe(0);
    expect(key('Tab')).toBe(true);
    expect(latest.input).toBe('@Sara ');
  });

  it('people group absent when disabled (shell, steer, no capability): no request, files only', async () => {
    render(<Harness initial="@sa" peopleEnabled={false} />);
    await waitFor(() => expect(latest.filteredFiles.length).toBe(1));
    expect(latest.filteredPeople).toEqual([]);
    expect(authenticatedFetch).not.toHaveBeenCalled();
  });

  it('mail@host is not a mention trigger (shared token rule)', async () => {
    render(<Harness initial="mail@ho" />);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(latest.showFileDropdown).toBe(false);
  });

  it('M-2: an arrow pick made before the people arrive survives their arrival; Enter inserts that file', async () => {
    let release: () => void = () => undefined;
    authenticatedFetch.mockImplementation((url: string) => new Promise((resolve) => {
      release = () => {
        const q = new URL(url, 'http://x').searchParams.get('q')?.toLowerCase() ?? '';
        resolve(json({ items: PEOPLE.filter((p) => p.username.toLowerCase().includes(q)) }));
      };
    }));
    render(<Harness initial="see @s" />);
    await waitFor(() => expect(latest.filteredFiles.map((f) => f.name)).toEqual(['a.ts', 'sample.md']));
    key('ArrowDown');
    key('ArrowDown');
    expect(latest.selectedMentionIndex).toBe(1);
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalled());
    await act(async () => { release(); });
    await waitFor(() => expect(latest.filteredPeople.map((p) => p.username)).toEqual(['Sara', 'osama']));
    expect(key('Enter')).toBe(true);
    expect(latest.input).toBe('see sample.md ');
  });

  it('M-2: the previous query\'s people are never shown for a new query', async () => {
    render(<Harness initial="@s" />);
    await waitFor(() => expect(latest.filteredPeople.map((p) => p.username)).toEqual(['Sara', 'osama']));
    let release: () => void = () => undefined;
    authenticatedFetch.mockImplementation(() => new Promise((resolve) => { release = () => resolve(json({ items: [] })); }));
    act(() => { setDraft('@me'); });
    await waitFor(() => expect(latest.input).toBe('@me'));
    expect(latest.filteredPeople).toEqual([]);
    expect(latest.selectedMentionIndex).toBe(-1);
    await act(async () => { release(); });
  });

  it('a picked person is marked in the composer mirror; an unpicked @word is not', async () => {
    render(<Harness initial="hi @s" />);
    await waitFor(() => expect(latest.selectedMentionIndex).toBe(0));
    expect(key('Enter')).toBe(true);
    act(() => { setDraft(`${latest.input}and @foo and @سارة`); });
    const mirror = render(<div>{latest.renderInputWithMentions(latest.input)}</div>).container;
    const marked = [...mirror.querySelectorAll('[data-mention="person"]')].map((node) => node.textContent);
    expect(marked).toEqual(['@Sara']);
    // Mirror layer: no isolation (bidi must match the textarea), text stays transparent.
    const span = mirror.querySelector('[data-mention="person"]')!;
    expect(span.tagName).toBe('SPAN');
    expect(span.hasAttribute('dir')).toBe(false);
    expect(span.className).toContain('text-transparent');
    expect(mirror.textContent).toBe(latest.input);
  });

  it('T-5: people are offered only with the capability, outside shell mode and for a draft not starting with /', () => {
    expect(peopleGroupEnabled({ capability: true, shellMode: false, draft: 'hi @s' })).toBe(true);
    expect(peopleGroupEnabled({ capability: false, shellMode: false, draft: 'hi @s' })).toBe(false);
    expect(peopleGroupEnabled({ capability: true, shellMode: true, draft: 'hi @s' })).toBe(false);
    for (const draft of ['/steer @s', '/btw @s', '/compact @s', '/']) {
      expect(peopleGroupEnabled({ capability: true, shellMode: false, draft }), draft).toBe(false);
    }
  });
});
