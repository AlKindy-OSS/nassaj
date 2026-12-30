// ADR-281 / T-2275: a reminder that opens over the composer's shell mode is chat text, never a command.
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (load) => ({ ...await load<object>(), useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../auth/context/AuthContext', async (load) => ({ ...await load<object>(), useOptionalAuth: () => ({ user: { role: 'owner' } }) }));
vi.mock('../../hooks/useRawExecConfig', () => ({ useRawExecConfig: () => ({ canUseRaw: true, loading: false }) }));

import { isComposerShellModeActive, resetComposerInsertForTests } from '../../stores/composerInsertStore';
import { placeDraft, readDraft, resetDraftMemoryForTests, setDraftBlobStore, transferDraft } from '../chat/drafts/draftStore';
import { useConversationDraft } from '../chat/drafts/useConversationDraft';
import { useComposerShellMode } from '../chat/hooks/useComposerShellMode';
import { consumeOneShotRequest, resetOneShotRunsForTests } from '../shell/oneShot/oneShotRunsStore';

const sentAsChat = vi.fn();

/** The textarea with its shell mode, as ChatComposer binds them. */
function Box({ input, setInput }: { input: string; setInput: (text: string) => void }) {
  const shell = useComposerShellMode({ input, onClearInput: () => setInput('') });
  return (
    <>
      <button onClick={shell.toggle}>shell</button>
      <textarea
        aria-label="composer"
        data-shell={shell.active}
        value={input}
        onChange={(event) => setInput(event.target.value)}
        onKeyDown={shell.active ? shell.handleKeyDown : () => sentAsChat(input)}
      />
    </>
  );
}

function Composer({ draftKey }: { draftKey: string }) {
  const [input, setInput] = useState(() => readDraft(draftKey).text);
  const [images, setImages] = useState<File[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  useConversationDraft({ draftKey, newSessionTrigger: 0, input, setInput, images, setImages, files, setFiles, isShellMode: isComposerShellModeActive,
    onConsumed: () => {}, onRestored: () => {}, isInFlight: () => false });
  return <Box input={input} setInput={setInput} />;
}

const box = () => screen.getByLabelText('composer') as HTMLTextAreaElement;
const shellOn = () => { fireEvent.click(screen.getByText('shell')); expect(box().dataset.shell).toBe('true'); };
const text = (value: string) => ({ text: value, images: [], files: [] });

async function expectChatDraft(key: string, value: string) {
  expect([box().value, box().dataset.shell]).toEqual([value, 'false']);
  await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
  expect(consumeOneShotRequest()).toBeNull();
  expect(sentAsChat).toHaveBeenCalledWith(value);
  expect(readDraft(key).text).toBe(value);
}

beforeEach(() => {
  localStorage.clear(); setDraftBlobStore(null); resetDraftMemoryForTests();
  resetComposerInsertForTests(); resetOneShotRunsForTests(); sentAsChat.mockReset();
});
afterEach(cleanup);

it.each(['', 'ls -la'])('leaves shell mode when it lands in the chat on screen (command typed: "%s")', async (command) => {
  render(<Composer draftKey="new:a" />);
  shellOn();
  if (command) fireEvent.change(box(), { target: { value: command } });
  await act(() => placeDraft('new:a', text('rm the old contract')).then(() => undefined));
  await expectChatDraft('new:a', 'rm the old contract');
});

it('leaves shell mode when it lands in another chat that opens next', async () => {
  const view = render(<Composer draftKey="s1" />);
  shellOn();
  await act(() => placeDraft('new:a', text('review')).then(() => undefined));
  view.rerender(<Composer draftKey="new:a" />);
  await expectChatDraft('new:a', 'review');
});

it('leaves shell mode when the project switch moves the draft', async () => {
  const view = render(<Composer draftKey="new:a" />);
  await act(() => placeDraft('new:a', text('review')).then(() => undefined));
  shellOn();
  await act(() => transferDraft('new:a', 'new:b').then(() => undefined));
  view.rerender(<Composer draftKey="new:b" />);
  await expectChatDraft('new:b', 'review');
});
