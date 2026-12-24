// ADR-281 §5: the frozen client contract — endpoints, uniform 404, link and push parsing.
import { afterEach, describe, expect, it, vi } from 'vitest';

const { authenticatedFetch } = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../utils/api', () => ({ authenticatedFetch }));

import {
  claimReminderToasts, fetchReminders, markAllRemindersRead, openReminder, pushNavigationPath, reminderHref, reminderIdFromSearch,
} from './remindersApi';

const response = (payload: unknown, status = 200) => ({ ok: status < 400, status, json: async () => payload });
const reminder = { id: 7, text: 'راجع العقد', dueAt: '2026-12-24T06:00:00Z', firedAt: '2026-12-24T06:00:03Z', readAt: null, toastPending: true, projectId: 'a' };

afterEach(() => authenticatedFetch.mockReset());

describe('reminders endpoints', () => {
  it('reads the list and refuses a malformed one', async () => {
    authenticatedFetch.mockResolvedValueOnce(response({ items: [reminder], unreadCount: 1, timeZone: 'Asia/Riyadh' }));
    expect(await fetchReminders()).toEqual({ items: [reminder], unreadCount: 1 });
    expect(authenticatedFetch).toHaveBeenCalledWith('/api/reminders');
    authenticatedFetch.mockResolvedValueOnce(response({ items: 'x', unreadCount: 1 }));
    await expect(fetchReminders()).rejects.toThrow('malformed');
  });

  it('claims, opens and marks all with POST', async () => {
    authenticatedFetch.mockResolvedValueOnce(response({ items: [reminder] }));
    expect(await claimReminderToasts()).toEqual([reminder]);
    authenticatedFetch.mockResolvedValueOnce(response({ reminder, unreadCount: 0 }));
    expect(await openReminder(7)).toEqual(reminder);
    authenticatedFetch.mockResolvedValueOnce(response({ unreadCount: 0 }));
    await markAllRemindersRead();
    expect(authenticatedFetch.mock.calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
      'POST /api/reminders/claim-toasts', 'POST /api/reminders/7/read', 'POST /api/reminders/read-all',
    ]);
  });

  it('an unknown reminder is null; any other failure throws', async () => {
    authenticatedFetch.mockResolvedValueOnce(response({ error: 'Not found' }, 404));
    expect(await openReminder(9)).toBeNull();
    authenticatedFetch.mockResolvedValueOnce(response({}, 500));
    await expect(openReminder(9)).rejects.toThrow('500');
  });
});

describe('reminder links', () => {
  it('reads only a positive safe integer from the URL', () => {
    expect(reminderIdFromSearch('')).toBeUndefined();
    expect(reminderIdFromSearch(reminderHref(12).slice(1))).toBe(12);
    for (const bad of ['0', '-3', '1.5', 'x', '', '99999999999999999999']) expect(reminderIdFromSearch(`?reminder=${bad}`)).toBeNull();
  });

  it('builds the page of a push click itself', () => {
    expect(pushNavigationPath({ sessionId: 's 1', reminderId: 3 })).toBe('/session/s%201');
    expect(pushNavigationPath({ sessionId: null, reminderId: 3 })).toBe('/?reminder=3');
    for (const reminderId of [0, -1, 1.5, '3', null, undefined]) expect(pushNavigationPath({ sessionId: null, reminderId })).toBe('/');
  });
});
