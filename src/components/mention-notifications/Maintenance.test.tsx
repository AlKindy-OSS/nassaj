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

const event = (id: string, detail: string, minutes: number, read = false) => ({
  id, detail, read, title: 'يتوفر تحديث للوكيل', kind: 'harness_monitor_available',
  severity: 'info', status: 'info', createdAt: new Date(Date.UTC(2026, 11, 22, 15, minutes)).toISOString(),
});

async function openInbox(items: ReturnType<typeof event>[]) {
  role = 'owner';
  request.mockImplementation(async () => Response.json({ unreadCount: items.filter(item => !item.read).length, items }));
  render(<Panel />);
  fireEvent.click(await screen.findByRole('button'));
  await screen.findAllByRole('listitem');
}

it('condenses nearby updates, preserves per-item reads and filters before grouping', async () => {
  await openInbox([event('a', 'Codex', 30), event('b', 'Claude', 29, true), event('c', 'OpenCode', 28),
    event('d', 'Older', 24), { ...event('e', 'Warning', 23), severity: 'warning' }]);
  expect(screen.getAllByRole('listitem')).toHaveLength(3);
  fireEvent.click(screen.getByText('maintenance.unread'));
  expect(screen.queryByText('Claude')).toBeNull();
  fireEvent.click(screen.getByText('maintenance.agentUpdates'));
  fireEvent.click(screen.getAllByText('maintenance.markRead')[0]);
  expect(request).toHaveBeenCalledWith('/api/maintenance/notifications/read', expect.objectContaining({ body: JSON.stringify({ids:['a']}) }));
});

it('groups routine maintenance but keeps incidents and outstanding actions visible', async () => {
  const items = ['update_leftovers_pruned', 'system_restart_triggered', 'update_auto_activate_attempt',
    'update_consent_recorded', 'update_deferral_awaiting_confirmation'].map((kind, i) => ({
      ...event(String(i), 'نسّاج', 30 - i, i === 1), title:kind, kind,
    }));
  await openInbox(items);
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
  expect(screen.getByText('update_deferral_awaiting_confirmation')).toBeTruthy();
  fireEvent.click(screen.getByText('maintenance.markGroup'));
  expect(request).toHaveBeenCalledWith('/api/maintenance/notifications/read', expect.objectContaining({ body: JSON.stringify({ids:['0','2','3']}) }));
});

it('keeps read-all scoped to all unread items while filtering open incidents', async () => {
  await openInbox([event('a', 'Codex', 30), event('b', 'Claude', 29, true),
    { ...event('c', 'OpenCode', 28), severity: 'critical', status: 'open' }]);
  fireEvent.click(screen.getByText('maintenance.open'));
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
  fireEvent.click(screen.getByText('maintenance.markAll'));
  expect(request).toHaveBeenCalledWith('/api/maintenance/notifications/read', expect.objectContaining({ body: JSON.stringify({ids:['a','c']}) }));
});
