import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import MainContentTabSwitcher from './MainContentTabSwitcher';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(cleanup);

// T-2207: project tools moved to the sidebar row; the header keeps chat/shell only.
it('renders only the chat and shell icon tabs, named for assistive tech', () => {
  render(<MainContentTabSwitcher activeTab="chat" setActiveTab={vi.fn()} />);
  expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label')))
    .toEqual(['tabs.chat', 'tabs.shell']);
  expect(screen.queryByText('tabs.chat')).toBeNull();
});

it('switches the active tab on click', () => {
  const setActiveTab = vi.fn();
  render(<MainContentTabSwitcher activeTab="chat" setActiveTab={setActiveTab} />);
  fireEvent.click(screen.getByRole('button', { name: 'tabs.shell' }));
  expect(setActiveTab).toHaveBeenLastCalledWith('shell');
});
