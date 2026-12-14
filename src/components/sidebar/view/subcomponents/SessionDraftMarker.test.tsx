/**
 * T-2206 — the sidebar marks a session whose composer holds an unsent draft.
 *
 * Run: NODE_ENV=test npx vitest run src/components/sidebar/view/subcomponents/SessionDraftMarker.test.tsx
 */
import { act, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { deleteDraft, resetDraftMemoryForTests, saveDraft, setDraftBlobStore } from '../../../chat/drafts/draftStore';

import SessionDraftMarker from './SessionDraftMarker';

beforeEach(() => {
  localStorage.clear();
  setDraftBlobStore(null);
  resetDraftMemoryForTests();
});

it('shows a labelled marker only while the session has a draft', () => {
  render(<SessionDraftMarker sessionId="s-1" />);
  expect(screen.queryByRole('img', { name: 'sessions.draftMarker' })).toBeNull();
  act(() => saveDraft('s-1', { text: 'half a thought', images: [], files: [] }));
  expect(screen.getByRole('img', { name: 'sessions.draftMarker' })).toBeTruthy();
  act(() => deleteDraft('s-1'));
  expect(screen.queryByRole('img', { name: 'sessions.draftMarker' })).toBeNull();
});

it('ignores drafts of other conversations', () => {
  saveDraft('s-2', { text: 'elsewhere', images: [], files: [] });
  render(<SessionDraftMarker sessionId="s-1" />);
  expect(screen.queryByRole('img')).toBeNull();
});
