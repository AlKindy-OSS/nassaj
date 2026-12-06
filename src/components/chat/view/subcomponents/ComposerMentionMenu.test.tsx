// ADR-239 §1: one listbox with two labelled groups; an empty group is not rendered.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'ar' } }) }));

import ComposerMentionMenu from './ComposerMentionMenu';

afterEach(cleanup);

const people = [{ userId: 4, username: 'Sara' }];
const files = [{ name: 'a.ts', path: 'src/a.ts' }, { name: 'b.ts', path: 'src/b.ts' }];

describe('ComposerMentionMenu', () => {
  it('renders people then files as two named groups of one listbox', () => {
    render(<ComposerMentionMenu people={people} files={files} selectedIndex={1} onSelectPerson={vi.fn()} onSelectFile={vi.fn()} />);
    const listbox = screen.getByRole('listbox');
    const groups = within(listbox).getAllByRole('group');
    expect(groups.map((group) => group.getAttribute('aria-label'))).toEqual(['mentions.people', 'mentions.files']);
    expect(within(groups[0]).getByRole('option').textContent).toContain('@Sara');
    const options = within(listbox).getAllByRole('option');
    expect(options.map((option) => option.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
  });

  it('omits an empty group and reports the picked item', () => {
    const onSelectFile = vi.fn();
    render(<ComposerMentionMenu people={[]} files={files} selectedIndex={-1} onSelectPerson={vi.fn()} onSelectFile={onSelectFile} />);
    expect(screen.getAllByRole('group')).toHaveLength(1);
    fireEvent.click(screen.getAllByRole('option')[1]);
    expect(onSelectFile).toHaveBeenCalledWith(files[1]);
  });
});
