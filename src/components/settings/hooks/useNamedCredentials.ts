import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '../../../utils/api';
import { noteAccountsChanged } from '../../credential-switch/credentialTurns';
import { announceProviderAccountChanged } from '../../provider-auth/providerAccountEvents';

import {
  nameRefusal,
  parseNamedCredentials,
  readRefusal,
  withOwnCredential,
  type NamedCredentialsOverview,
  type OwnCredential,
  type Refusal,
} from './namedCredentials';

/** Where a message belongs: a credential id, one unit's add form, or above the lists. */
type Scope = string;
export const addScope = (unit: string): Scope => `add:${unit}`;
export const SECTION_SCOPE = 'section';

/**
 * `loading`: the server has not said yet whether named credentials are on. `off`: they are
 * not, or an older server has no such route: today's screen stands. `failed`: any other
 * unread answer, which says nothing about the feature and is offered again.
 */
export type NamedCredentialsPhase = 'off' | 'loading' | 'failed' | 'on';

const EMPTY = parseNamedCredentials(null);

type Read = 'read' | 'absent' | 'failed';

/** An older server has no such route: a 404, or the page itself where the app is served for any path. */
const routeAbsent = (response: Response): boolean =>
  response.status === 404 || (response.ok && !response.headers.get('content-type')?.includes('json'));

/** Refusals that mean this page is behind the server: the picture is read again. */
const GONE = new Set(['CREDENTIAL_NOT_FOUND', 'MULTI_CREDENTIALS_OFF']);
const STALE = new Set([...GONE, 'CREDENTIAL_LIMIT_REACHED']);

type Sent = { data: Record<string, unknown> } | { data: null; confirmable: boolean };

/**
 * The caller's named credentials and every change to them (ADR-273 P2). One change at a
 * time; a refusal and a confirmation both name the place they belong to. A key passes
 * through `create`/`setSecret` as an argument and is kept nowhere.
 */
export function useNamedCredentials(active: boolean) {
  const [overview, setOverview] = useState<NamedCredentialsOverview>(EMPTY);
  const [phase, setPhase] = useState<NamedCredentialsPhase>(active ? 'loading' : 'off');
  const [pending, setPending] = useState<Scope | null>(null);
  const [failure, setFailure] = useState<{ scope: Scope; code: string } | null>(null);
  const [notice, setNotice] = useState<{ scope: Scope; key: 'created' | 'keySaved' } | null>(null);
  const readId = useRef(0);
  const busy = useRef(false);

  const accept = useCallback((next: NamedCredentialsOverview) => {
    readId.current += 1; // an older read still in flight must not undo this
    setOverview(next);
    setPhase(next.enabled ? 'on' : 'off');
  }, []);

  const read = useCallback(async (): Promise<Read> => {
    const id = ++readId.current;
    try {
      const response = await api.credentials.overview();
      if (id !== readId.current) return 'read';
      if (routeAbsent(response)) return 'absent';
      if (!response.ok) return 'failed';
      const body = (await response.json()) as { data?: unknown };
      if (id === readId.current) accept(parseNamedCredentials(body.data));
      return 'read';
    } catch {
      return id === readId.current ? 'failed' : 'read';
    }
  }, [accept]);

  const load = useCallback(async () => {
    setPhase('loading');
    const outcome = await read();
    if (outcome === 'absent') accept(EMPTY);
    if (outcome === 'failed') setPhase('failed');
  }, [accept, read]);

  useEffect(() => {
    if (!active) return undefined;
    void load();
    return () => { readId.current += 1; };
  }, [active, load]);

  /** Runs one request; answers its data, or null with the refusal recorded. `name`: the one it carries. */
  const send = useCallback(async (scope: Scope, request: () => Promise<Response>, name: string | null = null): Promise<Sent> => {
    setPending(scope);
    setFailure(null);
    setNotice(null);
    let refusal: Refusal = { code: 'NETWORK', confirmable: false };
    try {
      const response = await request();
      if (response.ok) {
        const answer = (await response.json()) as { data: Record<string, unknown> };
        noteAccountsChanged(); // an open chat offers these accounts
        return answer;
      }
      refusal = await readRefusal(response);
    } catch { /* the request never completed: NETWORK */ }
    setFailure({ scope: GONE.has(refusal.code) ? SECTION_SCOPE : scope, code: nameRefusal(refusal.code, name) });
    if (STALE.has(refusal.code)) void read();
    return { data: null, confirmable: refusal.confirmable };
  }, [read]);

  /** One change at a time: a second click while one is running does nothing. */
  const exclusively = useCallback(async <T,>(work: () => Promise<T>): Promise<T | null> => {
    if (busy.current) return null;
    busy.current = true;
    try {
      return await work();
    } finally {
      busy.current = false;
      setPending(null);
    }
  }, []);

  /** A change that answers with one credential. */
  const changeOwn = useCallback(async (
    scope: Scope, request: () => Promise<Response>, name: string | null = null,
  ): Promise<OwnCredential | null> => {
    const { data } = await send(scope, request, name);
    if (!data) return null;
    const credential = data.credential as OwnCredential;
    setOverview((current) => withOwnCredential(current, credential));
    return credential;
  }, [send]);

  /** A change that answers with the whole picture. */
  const changeAll = useCallback((scope: Scope, request: () => Promise<Response>) => exclusively(async () => {
    const { data } = await send(scope, request);
    if (data) accept(parseNamedCredentials(data));
    return data !== null;
  }), [accept, exclusively, send]);

  const create = useCallback((unit: string, displayName: string, apiKey: string) => exclusively(async () => {
    const created = await changeOwn(addScope(unit), () => api.credentials.create({ unit, displayName }), displayName);
    if (!created) return null;
    const linked = await changeOwn(created.id, () => api.credentials.setSecret(created.id, apiKey));
    if (linked) setNotice({ scope: created.id, key: 'created' });
    await read();
    return { id: created.id, linked: linked !== null };
  }), [changeOwn, exclusively, read]);

  /** Device login writes the subscription. A cancelled login leaves this row available for retry. */
  const createSubscription = useCallback((displayName: string) => exclusively(async () => {
    const created = await changeOwn(addScope('codex'), () => api.credentials.create({
      unit: 'codex', kind: 'subscription', displayName,
    }), displayName);
    if (!created) return null;
    void read();
    return created.id;
  }), [changeOwn, exclusively, read]);

  const setSecret = useCallback((id: string, apiKey: string) => exclusively(async () => {
    const saved = await changeOwn(id, () => api.credentials.setSecret(id, apiKey));
    if (!saved) return false;
    setNotice({ scope: id, key: 'keySaved' });
    await read(); // a default lost for want of a key is usable again
    return true;
  }), [changeOwn, exclusively, read]);

  const rename = useCallback((id: string, displayName: string | null) => exclusively(async () =>
    (await changeOwn(id, () => api.credentials.rename(id, displayName), displayName)) !== null), [changeOwn, exclusively]);

  /** `confirm`: nothing was deleted, and the owner may insist (`confirmed`). */
  const remove = useCallback((id: string, confirmed: boolean) => exclusively(async () => {
    const sent = await send(id, () => api.credentials.remove(id, confirmed));
    if (!sent.data) return sent.confirmable ? 'confirm' as const : 'refused' as const;
    accept(parseNamedCredentials(sent.data));
    return 'removed' as const;
  }), [accept, exclusively, send]);
  const setGrantees = useCallback((id: string, userIds: number[]) =>
    changeAll(id, () => api.credentials.setGrantees(id, userIds)), [changeAll]);
  const respond = useCallback(async (id: string, declined: boolean) => {
    const unit = overview.shared.find((row) => row.id === id)?.requirementUnit;
    const isAnswered = await changeAll(id, () => api.credentials.respond(id, declined));
    if (isAnswered && unit) announceProviderAccountChanged(unit);
    return isAnswered;
  }, [changeAll, overview.shared]);
  const setDefault = useCallback(async (unit: string, id: string) => {
    const isSwitched = await changeAll(id, () => api.credentials.setDefault(unit, id));
    if (isSwitched) announceProviderAccountChanged(unit);
    return isSwitched;
  }, [changeAll]);

  /** The main account is linked by its own section: its row is read again, quietly. */
  const refresh = useCallback(async () => {
    if (active && await read() === 'read') noteAccountsChanged();
  }, [active, read]);

  const clearFailure = useCallback(() => setFailure(null), []);

  return {
    phase, overview, pending, failure, notice,
    reload: load, refresh, clearFailure, create, createSubscription, setSecret, rename, remove, setGrantees, respond, setDefault,
  };
}

export type NamedCredentials = ReturnType<typeof useNamedCredentials>;
