/**
 * M2 (T-2237 follow-up): the one-time default-agent prompt must not jump in
 * ahead of "what's new". It opens only after "what's new" has loaded the
 * account preferences AND the version check has answered and decided there is
 * nothing to show, or after "what's new" is closed.
 *
 * RUNNER: NODE_ENV=test npx vitest run --configLoader runner src/components/app/StartupDialogs.test.tsx
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../harness-choice/DefaultHarnessMigrationPrompt', () => ({
  default: () => <div data-testid="migration-prompt" />,
}));
vi.mock('../version-upgrade/whatsNew/WhatsNewDialog', () => ({
  WhatsNewDialog: ({ onDismiss }: { onDismiss: () => void }) => (
    <button type="button" data-testid="whats-new" onClick={onDismiss}>close</button>
  ),
}));

import StartupDialogs, { type StartupWhatsNew } from './StartupDialogs';

const nothingNew: StartupWhatsNew = { version: null, items: null, dismiss: () => {}, settled: true };
const migration = () => screen.queryByTestId('migration-prompt');
const whatsNewShown = () => screen.queryByTestId('whats-new');

afterEach(cleanup);

describe('startup dialogs: what is new first, the default-agent prompt after', () => {
  it('account preferences not loaded yet: neither dialog', () => {
    render(<StartupDialogs whatsNew={{ ...nothingNew, settled: false }} versionSettled />);
    expect(migration()).toBeNull();
    expect(whatsNewShown()).toBeNull();
  });

  it('version check still running: the prompt waits', () => {
    render(<StartupDialogs whatsNew={nothingNew} versionSettled={false} />);
    expect(migration()).toBeNull();
  });

  it('what is new has items: only it shows; closing it brings the prompt', () => {
    let state: StartupWhatsNew = { version: '2.4.0', items: ['x'], settled: true, dismiss: () => {} };
    const view = render(<StartupDialogs whatsNew={state} versionSettled />);
    state = { ...state, dismiss: () => { state = { ...nothingNew }; } };
    view.rerender(<StartupDialogs whatsNew={state} versionSettled />);
    expect(whatsNewShown()).toBeTruthy();
    expect(migration()).toBeNull();
    fireEvent.click(screen.getByTestId('whats-new'));
    view.rerender(<StartupDialogs whatsNew={state} versionSettled />);
    expect(whatsNewShown()).toBeNull();
    expect(migration()).toBeTruthy();
  });

  it('both loaded and nothing new: the prompt shows', () => {
    render(<StartupDialogs whatsNew={nothingNew} versionSettled />);
    expect(migration()).toBeTruthy();
  });
});
