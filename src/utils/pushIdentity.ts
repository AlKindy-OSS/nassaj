/** Shared across tabs and public/sw.js. Contains no credentials or notification content. */
export type PushIdentity = { binding: string | null; generation: number; suspended: boolean; recoverable?: boolean; stamp?: string };
export type PushTransition = Pick<PushIdentity, 'binding' | 'generation'>;

const blocked: PushIdentity = { binding: null, generation: -1, suspended: true };
const empty: PushIdentity = { binding: null, generation: 0, suspended: false };
const valid = (binding: unknown): binding is string => typeof binding === 'string' && /^[a-f0-9]{64}$/.test(binding);
type Operation = (state: PushIdentity) => PushIdentity | null;

// A second, synchronous fence survives an aborted IndexedDB transaction and
// runs before a 401 redirect can unload this document. It carries no identity.
const stampKey = 'nassaj:push-stamp';
function rotateStamp(): string | undefined {
  try {
    const stamp = crypto.randomUUID();
    localStorage.setItem(stampKey, stamp);
    return stamp;
  } catch {
    try { localStorage.removeItem(stampKey); } catch { /* Live proof still required. */ }
    return undefined;
  }
}

function stampMatches(state: PushIdentity): boolean {
  try {
    const stamp = localStorage.getItem(stampKey);
    return stamp ? state.stamp === stamp : !state.stamp && !state.binding;
  } catch {
    return false;
  }
}

// Serialize compare-and-set across tabs. An unavailable database must never delay sign-out indefinitely.
function transact(change?: Operation): Promise<PushIdentity> {
  return new Promise<PushIdentity>(resolve => {
    let finished = false;
    let transaction: IDBTransaction | undefined;
    const finish = (state = blocked) => {
      finished = true;
      clearTimeout(timer);
      resolve(state);
    };
    const timer = setTimeout(() => {
      finish();
      try { transaction?.abort(); } catch { /* Already committed. */ }
    }, 1000);
    const open = indexedDB.open('nassaj-push-identity', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('device');
    open.onerror = open.onblocked = () => finish();
    open.onsuccess = () => {
      const db = open.result;
      if (finished) return db.close();
      transaction = db.transaction('device', change ? 'readwrite' : 'readonly');
      db.close();
      const store = transaction.objectStore('device');
      const read = store.get('active');
      let result = blocked;
      transaction.onabort = () => finish();
      transaction.oncomplete = () => finish(result);
      read.onsuccess = () => {
        const current: PushIdentity = read.result ?? empty;
        if (!Number.isSafeInteger(current.generation) || current.generation < 0
          || typeof current.suspended !== 'boolean' || (current.binding !== null && !valid(current.binding))) return;
        result = change ? change(current) ?? blocked : current;
        if (change && result !== blocked) store.put(result, 'active');
      };
    };
  }).catch(() => blocked);
}

/** Obtain a generation before requesting registration or verifying the browser subscription. */
export async function getPushIdentity(): Promise<PushIdentity> {
  const state = await transact();
  if (stampMatches(state)) return state;
  return { generation: state.generation, binding: null, suspended: true };
}

/** Ignore an old response if a transition or subscription change happened in another tab. */
export async function setPushBinding(generation: number, binding: string | null): Promise<boolean> {
  if (binding !== null && !valid(binding)) return false;
  const result = await transact(current => {
    if (current.suspended || current.generation !== generation || !stampMatches(current)) return null;
    if (binding && current.binding === binding) return current;
    const stamp = current.stamp ?? rotateStamp();
    return stamp ? { binding, generation: generation + 1, suspended: false, stamp } : null;
  });
  return result !== blocked;
}

async function closeNotifications(): Promise<void> {
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    const notifications = await registration?.getNotifications();
    notifications?.forEach(notification => notification.close());
  } catch { /* Unsupported notification enumeration must not prevent logout. */ }
}

const transitionLock = 'nassaj-push-transition';
const held = new Map<number, () => void>();

// Web Locks are released by the browser when a tab closes, including an interrupted switch.
async function holdTransition(): Promise<(() => void) | null> {
  if (typeof navigator === 'undefined' || !navigator.locks) return null;
  return new Promise<(() => void) | null>(resolve => {
    let expired = false;
    const timer = setTimeout(() => { expired = true; resolve(null); }, 500);
    void navigator.locks.request(transitionLock, { mode: 'shared' }, lock => {
      clearTimeout(timer);
      if (!lock || expired) return resolve(null);
      return new Promise<void>(release => resolve(release));
    }).catch(() => resolve(null));
  }).catch(() => null);
}

/** Clear only an abandoned transition after authenticated boot. Never restore a previous identity. */
export async function recoverPushTransition(generation: number): Promise<boolean> {
  try {
    return await navigator.locks.request(transitionLock, { ifAvailable: true }, async lock => {
      if (!lock) return false;
      const result = await transact(current => {
        if (generation !== current.generation) return null;
        if (current.suspended ? !current.recoverable : stampMatches(current)) return null;
        const stamp = rotateStamp();
        return stamp ? { binding: null, generation: generation + 1, suspended: false, stamp } : null;
      });
      return result !== blocked;
    });
  } catch {
    return false;
  }
}

/** Suspend delivery before changing accounts. Only the caller holds the old binding. */
export async function suspendPushIdentity(): Promise<PushTransition> {
  const stamp = rotateStamp();
  const release = await holdTransition();
  let binding: string | null = null;
  const result = await transact(current => {
    binding = current.binding;
    return { generation: current.generation + 1, binding: null, suspended: true, recoverable: Boolean(release), stamp };
  });
  if (result === blocked) release?.();
  else if (release) held.set(result.generation, release);
  await Promise.race([closeNotifications(), new Promise(resolve => setTimeout(resolve, 500))]);
  return { binding, generation: result.generation };
}

/** Only a confirmed rejection may restore the previous account, never across a newer transition. */
export async function finishPushTransition(ticket: PushTransition, restore: boolean): Promise<boolean> {
  const result = await transact(current => {
    if (!current.suspended || ticket.generation !== current.generation || !stampMatches(current)) return null;
    const binding = restore && valid(ticket.binding) ? ticket.binding : null;
    return { binding, generation: current.generation + 1, suspended: false, stamp: current.stamp };
  });
  held.get(ticket.generation)?.();
  held.delete(ticket.generation);
  return result !== blocked;
}

/** Recheck the worker's click authority at the point where the app handles navigation. */
export async function matchesPushBinding(binding: unknown, generation?: unknown): Promise<boolean> {
  if (!valid(binding)) return false;
  const current = await getPushIdentity();
  return !current.suspended && current.binding === binding
    && (arguments.length < 2 || current.generation === generation);
}
