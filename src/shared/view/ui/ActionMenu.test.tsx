import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ActionMenu from './ActionMenu';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ActionMenu', () => {
  it('keeps the danger tone when a destructive item receives focus', () => {
    render(
      <ActionMenu
        label="Account"
        items={[
          { key: 'settings', label: 'Settings', onSelect: vi.fn() },
          { key: 'logout', label: 'Sign out', isDanger: true, onSelect: vi.fn() },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Account' }));

    const menu = screen.getByRole('menu');
    const settings = screen.getByRole('menuitem', { name: 'Settings' });
    const logout = screen.getByRole('menuitem', { name: 'Sign out' });

    expect(menu.className).toContain('bg-popover');
    expect(menu.className).toContain('border-border');
    expect(settings.className).toContain('focus:text-accent-foreground');
    expect(logout.className).toContain('text-danger');
    expect(logout.className).toContain('focus:text-danger');
    expect(logout.className).not.toContain('focus:text-accent-foreground');
  });

  it.each([
    { edge: 'right', menuLeft: 204, shift: '-82px' },
    { edge: 'left', menuLeft: -74, shift: '82px' },
    { edge: 'neither', menuLeft: 60, shift: '0px' },
  ])('stays on a 350px screen when overflowing: $edge', ({ menuLeft, shift }) => {
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(350);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(220);
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockReturnValue(menuLeft);

    render(<ActionMenu label="Row" items={[{ key: 'a', label: 'A', onSelect: vi.fn() }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Row' }));

    expect(screen.getByRole('menu').style.translate).toBe(shift);
  });
});
