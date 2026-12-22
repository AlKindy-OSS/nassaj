import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { MaintenanceButton, MaintenanceProvider } from './Maintenance';

let role = 'admin';
const request = vi.fn();
vi.mock('../auth/context/AuthContext', () => ({ useOptionalAuth: () => ({ user: { id: 1, role } }) }));
vi.mock('../../utils/api', () => ({ authenticatedFetch: (...args: unknown[]) => request(...args) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: {language:'ar'} }) }));
afterEach(() => { cleanup(); request.mockReset(); });

function Panel() {
  return <MaintenanceProvider><MaintenanceButton variant="sidebar" /></MaintenanceProvider>;
}
it.each(['owner', 'admin'])('allows %s independently of chat notifications and immediately clears on downgrade', async initial => {
  role = initial;
  request.mockImplementation(async () => Response.json({ unreadCount: 1, items: [
    { id:'1', title:'تنبيه صيانة', detail:'وصف', severity:'warning', status:'open', createdAt:'2026-12-01', read:false }
  ] }));
  const view = render(<Panel />);
  fireEvent.click(await screen.findByRole('button'));
  expect(await screen.findByText('تنبيه صيانة')).toBeTruthy();
  fireEvent.click(screen.getByText('maintenance.markRead'));
  await waitFor(() => expect(request).toHaveBeenCalledWith('/api/maintenance/notifications/read', expect.objectContaining({method:'POST'})));
  role = 'user';
  view.rerender(<Panel />);
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByText('تنبيه صيانة')).toBeNull();
});
