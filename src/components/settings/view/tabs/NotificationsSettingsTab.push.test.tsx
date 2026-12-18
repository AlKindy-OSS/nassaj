import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import NotificationsSettingsTab from './NotificationsSettingsTab';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(cleanup);

it('offers a read-only retry, without enabling or disabling push on uncertain status', () => {
  const onRetryPush = vi.fn();
  const onEnablePush = vi.fn();
  const onDisablePush = vi.fn();
  render(<NotificationsSettingsTab
    notificationPreferences={{
      channels: { inApp: true, sound: true, webPush: true },
      events: { actionRequired: true, stop: false, error: true },
    }}
    onNotificationPreferencesChange={vi.fn()}
    pushPermission="granted"
    isPushSubscribed={false}
    isPushLoading={false}
    pushError="statusFailed"
    onRetryPush={onRetryPush}
    onDisablePush={onDisablePush}
    onEnablePush={onEnablePush}
  />);
  expect(screen.getByRole('alert').textContent).toBe('notifications.webPush.statusFailed');
  fireEvent.click(screen.getByRole('button', { name: 'notifications.webPush.retry' }));
  expect(onRetryPush).toHaveBeenCalledTimes(1);
  expect(onEnablePush).not.toHaveBeenCalled();
  expect(onDisablePush).not.toHaveBeenCalled();
});
