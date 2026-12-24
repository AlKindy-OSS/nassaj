/** ADR-281 — composition of reminders: the routes, the timer and the live frame, over seams server/index.js supplies. */

import { createRemindersDispatcher, type RemindersDispatcherDependencies } from './reminders.dispatcher.js';
import { createRemindersRouter, type RemindersRouterOptions } from './reminders.routes.js';

type ReminderSocket = { readyState: number; send: (frame: string) => void };

export type RemindersRuntimeInput = Pick<RemindersRouterOptions, 'writeLimiter' | 'readLimiter'>
  & Pick<RemindersDispatcherDependencies, 'push' | 'now'> & {
    /** Every authenticated socket of the member, whatever its path. */
    socketsOfUser: (userId: number) => Iterable<ReminderSocket>;
    /** True only for a `/ws` chat client: a frame on a shell socket would be written into a terminal. */
    isChatSocket: (socket: ReminderSocket) => boolean;
  };

const OPEN = 1;
const CHANGED_FRAME = JSON.stringify({ type: 'reminders.changed' });

/** Builds the router and the timer; nothing runs until `start()`. */
export function createRemindersRuntime({ socketsOfUser, isChatSocket, push, now, ...limiters }: RemindersRuntimeInput) {
  const publishChanged = (userId: number): void => {
    for (const socket of socketsOfUser(userId)) {
      if (!isChatSocket(socket) || socket.readyState !== OPEN) continue;
      try {
        socket.send(CHANGED_FRAME);
      } catch {
        /* a dead socket is removed by its own close handler */
      }
    }
  };
  const { start, stop, tick } = createRemindersDispatcher({ publishChanged, push, now });
  return { router: createRemindersRouter({ ...limiters, publishChanged }), start, stop, tick };
}
