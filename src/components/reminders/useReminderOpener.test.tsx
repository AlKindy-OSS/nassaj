// ADR-281 §6: `/?reminder=<id>` opens a new chat with the text as an unsent draft.
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { openReminder } = vi.hoisted(() => ({ openReminder: vi.fn() }));
vi.mock('./remindersApi', async (load) => ({ ...await load<object>(), openReminder }));
const { alertDialog } = vi.hoisted(() => ({ alertDialog: vi.fn(async () => {}) }));
vi.mock('../../shared/dialogs', () => ({ alertDialog }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import type { Project } from '../../types/app';
import { useConversationDraft } from '../chat/drafts/useConversationDraft';
import { draftKeyFor, readDraft, resetDraftMemoryForTests, saveDraft, setDraftBlobStore } from '../chat/drafts/draftStore';

import ReminderProjectBar from './ReminderProjectBar';
import { useReminderOpener } from './useReminderOpener';

const project = (id: string) => ({ projectId: id, displayName: `Project ${id}`, fullPath: `/${id}` }) as Project;
const ALL = [project('a'), project('b'), project('c')];
const onRead = vi.fn();

/** The composer as the chat page binds it. */
function Composer({ draftKey, trigger }: { draftKey: string | null; trigger: number }) {
  const [input, setInput] = useState(() => (draftKey ? readDraft(draftKey).text : ''));
  const [images, setImages] = useState<File[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  useConversationDraft({ draftKey, newSessionTrigger: trigger, input, setInput, images, setImages, files, setFiles, isShellMode: () => false,
    onConsumed: () => {}, onRestored: () => {}, isInFlight: () => false });
  return <><textarea aria-label="composer" value={input} onChange={(e) => setInput(e.target.value)} /><span data-testid="images">{images.length}</span></>;
}

/** The part of the app state the opener drives, as `useProjectsState` keeps it. */
function App({ projects, loading, start }: { projects: Project[]; loading: boolean; start: Project | null }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [selected, setSelected] = useState(start);
  const [trigger, setTrigger] = useState(0);
  // A selected conversation outlives its URL until something replaces it.
  const [sessionId, setSessionId] = useState(() => (location.pathname.startsWith('/session/') ? location.pathname.slice(9) : null));
  const handleNewSession = (next: Project) => { setSelected(next); setSessionId(null); setTrigger((n) => n + 1); navigate('/'); };
  const { chat, switchProject } = useReminderOpener({
    projects, projectsLoaded: !loading, selectedProject: selected, hasSession: Boolean(sessionId),
    newSessionTrigger: trigger, handleNewSession, onRead,
  });
  return (
    <>
      <span data-testid="url">{location.pathname + location.search}</span>
      <span data-testid="project">{selected?.projectId}</span>
      <button onClick={() => navigate('/?reminder=5')}>open 5</button>
      <button onClick={() => { setSessionId('s2'); navigate('/session/s2'); }}>session</button>
      <button onClick={() => handleNewSession(projects[0])}>new chat</button>
      {chat && <ReminderProjectBar projects={projects} projectId={chat.projectId} projectMissing={chat.projectMissing} onSwitch={(id) => { void switchProject(id); }} />}
      <Composer draftKey={draftKeyFor(selected?.projectId, sessionId)} trigger={trigger} />
    </>
  );
}

const reminder = (projectId: string | null, text = 'راجع العقد') => ({ id: 5, text, projectId });
const ui = (url: string, props: Partial<Parameters<typeof App>[0]> = {}) => (
  <MemoryRouter initialEntries={[url]}><App projects={ALL} loading={false} start={null} {...props} /></MemoryRouter>
);
const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 5); }); });
function fillStorage() {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
}
const composer = () => (screen.getByLabelText('composer') as HTMLTextAreaElement).value;
const text = (id: string) => screen.getByTestId(id).textContent;
const press = async (name: string) => { fireEvent.click(screen.getByText(name)); await settle(); };
const pick = async (id: string) => { fireEvent.change(screen.getByRole('combobox'), { target: { value: id } }); await settle(); };

beforeEach(() => { localStorage.clear(); setDraftBlobStore(null); resetDraftMemoryForTests(); openReminder.mockReset(); onRead.mockReset(); alertDialog.mockClear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('opening', () => {
  it('waits for the projects, then opens the reminder project with the text and a clean URL', async () => {
    openReminder.mockResolvedValue(reminder('b'));
    const view = render(ui('/?reminder=5', { loading: true, projects: [] }));
    await settle();
    expect(openReminder).not.toHaveBeenCalled();
    view.rerender(ui('/?reminder=5'));
    await settle();
    expect(openReminder).toHaveBeenCalledTimes(1);
    expect([text('url'), text('project'), composer()]).toEqual(['/', 'b', 'راجع العقد']);
    expect(onRead).toHaveBeenCalledTimes(1);
  });

  it('keeps the text of the chat being left there instead of carrying it over', async () => {
    saveDraft('s1', { text: 'half a message', images: [], files: [] });
    openReminder.mockResolvedValue(reminder('a'));
    render(ui('/session/s1', { start: ALL[0] }));
    await press('open 5');
    expect(composer()).toBe('راجع العقد');
    expect(readDraft('s1').text).toBe('half a message');
  });

  it('adds below an unsent draft already on screen, and only once', async () => {
    saveDraft('new:a', { text: 'my own draft', images: [], files: [] });
    openReminder.mockResolvedValue(reminder('a'));
    render(ui('/', { start: ALL[0] }));
    await press('open 5');
    expect(composer()).toBe('my own draft\n\nراجع العقد');
    await press('open 5');
    expect(composer()).toBe('my own draft\n\nراجع العقد');
  });

  it('opens in the selected project and says so when its own is gone', async () => {
    openReminder.mockResolvedValue(reminder(null));
    render(ui('/', { start: ALL[2] }));
    await press('open 5');
    expect(text('project')).toBe('c');
    expect(screen.getByText('reminders.projectMissing')).toBeTruthy();
  });

  it('an unknown id goes home without a chat', async () => {
    openReminder.mockResolvedValue(null);
    render(ui('/?reminder=5', { start: ALL[0] }));
    await settle();
    expect([text('url'), composer()]).toEqual(['/', '']);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(alertDialog).not.toHaveBeenCalled();
  });

  it('a failed request returns to the chat being left and says so', async () => {
    saveDraft('s1', { text: 'half a message', images: [], files: [] });
    openReminder.mockRejectedValue(new Error('reminders request failed: 429'));
    render(ui('/session/s1', { start: ALL[0] }));
    await press('open 5');
    expect([text('url'), composer()]).toEqual(['/session/s1', 'half a message']);
    expect(alertDialog).toHaveBeenCalledExactlyOnceWith('notificationCenter.error');
    expect(onRead).not.toHaveBeenCalled();
    openReminder.mockResolvedValue(reminder('a'));
    await press('open 5');
    expect(composer()).toBe('راجع العقد');
  });

  it('a failed request on a fresh page drops the parameter', async () => {
    openReminder.mockRejectedValue(new Error('offline'));
    render(ui('/?reminder=5', { start: ALL[0] }));
    await settle();
    expect(text('url')).toBe('/');
    expect(alertDialog).toHaveBeenCalledTimes(1);
  });

  it('a member without projects is told, and the reminder stays unread', async () => {
    render(ui('/?reminder=5', { projects: [] }));
    await settle();
    expect(text('url')).toBe('/');
    expect(alertDialog).toHaveBeenCalledExactlyOnceWith('notificationCenter.error');
    expect(openReminder).not.toHaveBeenCalled();
  });

  it('says so and starts no chat when the text cannot be stored', async () => {
    openReminder.mockResolvedValue(reminder('b'));
    render(ui('/', { start: ALL[0] }));
    fillStorage();
    await press('open 5');
    expect([text('url'), text('project')]).toEqual(['/', 'a']);
    expect(alertDialog).toHaveBeenCalledExactlyOnceWith('reminders.storageFull');
  });

  it('a malformed id asks the server nothing', async () => {
    render(ui('/?reminder=abc', { start: ALL[0] }));
    await settle();
    expect(openReminder).not.toHaveBeenCalled();
    expect(text('url')).toBe('/');
  });
});

describe('the project bar', () => {
  beforeEach(async () => {
    openReminder.mockResolvedValue(reminder('a'));
    render(ui('/?reminder=5'));
    await settle();
  });

  it('moves what is written to the other project and empties the first', async () => {
    fireEvent.change(screen.getByLabelText('composer'), { target: { value: 'راجع العقد اليوم' } });
    await pick('b');
    expect([text('project'), composer(), readDraft('new:a').text]).toEqual(['b', 'راجع العقد اليوم', '']);
    await pick('c');
    expect([text('project'), composer(), readDraft('new:b').text]).toEqual(['c', 'راجع العقد اليوم', '']);
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('c');
  });

  it('stays on the project, with the text on screen, when storage is full', async () => {
    fillStorage();
    await pick('b');
    expect([text('project'), composer()]).toEqual(['a', 'راجع العقد']);
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('a');
    expect(alertDialog).toHaveBeenCalledExactlyOnceWith('reminders.storageFull');
  });

  it.each(['session', 'new chat'])('goes when the member leaves through "%s" and does not come back', async (way) => {
    expect(screen.getByRole('combobox')).toBeTruthy();
    await press(way);
    expect(screen.queryByRole('combobox')).toBeNull();
  });
});
