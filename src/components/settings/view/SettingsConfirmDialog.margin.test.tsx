/**
 * B-2052: the settings confirm dialog (harness switch-off, vendor keys) keeps the
 * same side margin as the app's shared confirm dialog (the unstar warning): on a
 * 375px screen it must not touch both edges.
 *
 * RUNNER: NODE_ENV=test npx vitest run --configLoader runner <this file>
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { ConfirmDialog } from '../../../shared/view/ui/ConfirmDialog';

import SettingsConfirmDialog from './SettingsConfirmDialog';

afterEach(cleanup);

const widthClasses = (element: HTMLElement) =>
  element.className.split(/\s+/).filter((name) => /^(w-|max-w-)/.test(name)).sort();

describe('SettingsConfirmDialog — side margin (B-2052)', () => {
  it('uses the same width and margin rule as the shared confirm dialog', () => {
    render(
      <ConfirmDialog title="Unpin" message="m" confirmLabel="ok" cancelLabel="no" onConfirm={vi.fn()} onCancel={vi.fn()} />,
    );
    const shared = widthClasses(screen.getByTestId('confirm-dialog'));
    cleanup();

    render(
      <SettingsConfirmDialog alert title="Turn off" confirmLabel="ok" cancelLabel="no" onConfirm={vi.fn()} onCancel={vi.fn()}>
        body
      </SettingsConfirmDialog>,
    );
    expect(widthClasses(screen.getByRole('alertdialog'))).toEqual(shared);
    expect(shared).toContain('w-[calc(100%-2rem)]');
  });
});
