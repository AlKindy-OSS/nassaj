// ADR-281 §9: a click on a reminder's system notification hands the page the reminder id.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

import { expect, it } from 'vitest';

const source = readFileSync(path.resolve(__dirname, '../../../public/sw.js'), 'utf8');
const binding = 'a'.repeat(64);
const identity = { binding, generation: 1, suspended: false };

/** Holds the one record the worker reads; answers on the next tick, as IndexedDB does. */
const indexedDB = {
  open: () => {
    const request: { result?: unknown; onsuccess?: () => void } = {};
    request.result = {
      close: () => {},
      transaction: () => {
        const transaction: { oncomplete?: () => void; objectStore: () => unknown } = { objectStore: () => ({ get: () => ({ result: identity }) }) };
        setTimeout(() => transaction.oncomplete?.());
        return transaction;
      },
    };
    setTimeout(() => request.onsuccess?.());
    return request;
  },
};

async function clickNotification(data: object): Promise<Record<string, unknown>> {
  const listeners = new Map<string, (event: unknown) => void>();
  const sent: Record<string, unknown>[] = [];
  const client = {
    url: 'https://local.test/', focus: async () => {},
    postMessage: (message: { type: string }, ports?: MessagePort[]) => {
      if (message.type === 'notification:verify') ports![0].postMessage(identity); else sent.push(message);
    },
  };
  runInNewContext(source, {
    URL, MessageChannel, setTimeout, clearTimeout, indexedDB,
    self: {
      location: { origin: 'https://local.test' }, clients: { matchAll: async () => [client] },
      addEventListener: (name: string, handler: (event: unknown) => void) => listeners.set(name, handler),
    },
  });
  await new Promise((resolve) => {
    listeners.get('notificationclick')!({ notification: { close: () => {}, data: { ...identity, ...data } }, waitUntil: resolve });
  });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  return sent[0];
}

it('sends the reminder id with the navigation message, and null for other notifications', async () => {
  expect(await clickNotification({ code: 'reminder.due', reminderId: 12, sessionId: null }))
    .toMatchObject({ type: 'notification:navigate', reminderId: 12, sessionId: null });
  expect(await clickNotification({ sessionId: 's1' })).toMatchObject({ reminderId: null, sessionId: 's1' });
});
