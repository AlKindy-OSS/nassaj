import { useCallback, useEffect, useRef, useState } from 'react';

import { getTurnCapabilities, resolveTurnOptions } from '../../../../shared/coordinationDirectives';
import { authenticatedFetch } from '../../../utils/api';
import { getPermissionModesForProvider } from '../utils/permissionModeDisplay';
import { announceScheduledMessagesChanged } from '../../scheduled-messages/scheduledMessagesEvents';

export type ScheduledMessageStatus = 'pending' | 'running' | 'sent' | 'failed' | 'cancelled';

export interface ScheduledMessage {
  id: string;
  sessionId: string;
  content: string;
  options: Record<string, unknown>;
  /** ADR-273: the credential a new-chat schedule was given; absent otherwise. */
  credentialId?: string;
  provider?: string;
  invalidOptions?: boolean;
  scheduledFor: string;
  status: ScheduledMessageStatus;
  attempts: number;
  maxAttempts: number;
  lastErrorCode: string | null;
  sentAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type OptionField = 'coordinationLevel' | 'effort' | 'permissionMode';
type Repair = { field: OptionField; choices: readonly string[] };

/**
 * B-2043 (owner 2026-12-17): a schedule offers exactly the permission modes the
 * composer bar offers for its harness, from the same descriptor.
 */
export function scheduledPermissionModes(provider: string | null | undefined): readonly string[] {
  return getPermissionModesForProvider(provider);
}

/** Test each option independently because the resolver returns only the first error. */
export function scheduledOptionRepairs(message: ScheduledMessage | null): Repair[] {
  if (!message?.provider || message.invalidOptions) return [];
  const { provider, options } = message;
  const capabilities = getTurnCapabilities(provider);
  const repairs: Repair[] = [];
  if (!resolveTurnOptions(provider, { coordinationLevel: options.coordinationLevel }).ok) {
    repairs.push({ field: 'coordinationLevel', choices: capabilities.coordinationLevels });
  }
  if (!resolveTurnOptions(provider, { effort: options.effort }).ok) {
    repairs.push({ field: 'effort', choices: ['auto', ...capabilities.effortValues] });
  }
  const modes = scheduledPermissionModes(provider);
  // An unknown transport cannot prove a stored choice invalid.
  if (modes.length && options.permissionMode !== undefined && !modes.includes(String(options.permissionMode))) {
    repairs.push({ field: 'permissionMode', choices: modes });
  }
  return repairs;
}

/** A missing choice blocks submission. Keep logical keys intact for the server adapter. */
export function correctedScheduleOptions(message: ScheduledMessage, selections: Partial<Record<OptionField, string>>) {
  const options = { ...message.options };
  for (const { field, choices } of scheduledOptionRepairs(message)) {
    const value = selections[field];
    if (!value || !choices.includes(value)) return null;
    if (field === 'effort' && value === 'auto') delete options.effort;
    else options[field] = value;
  }
  return options;
}

interface ScheduledMessagesResponse {
  messages?: ScheduledMessage[];
  message?: ScheduledMessage;
  error?: string;
  messageText?: string;
}

async function readResponse(response: Response): Promise<ScheduledMessagesResponse> {
  return response.json().catch(() => ({})) as Promise<ScheduledMessagesResponse>;
}

function resolveError(response: Response, payload: ScheduledMessagesResponse): string {
  return payload.error || payload.messageText || `HTTP ${response.status}`;
}

/** Session-scoped client for the durable scheduled-message queue. */
export function useScheduledMessages(sessionId: string | null | undefined) {
  const [messages, setMessages] = useState<ScheduledMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<'load' | 'action' | null>(null);
  const refreshSequence = useRef(0);
  const activeSessionId = useRef(sessionId);
  activeSessionId.current = sessionId;

  const refresh = useCallback(async () => {
    const requestedSessionId = sessionId;
    // A mutation started in the previous conversation can finish after the
    // composer has navigated. Never let its closure repopulate this panel with
    // another session's message contents.
    if (requestedSessionId !== activeSessionId.current) return;
    const sequence = ++refreshSequence.current;
    if (!requestedSessionId) {
      setMessages([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    setErrorKind(null);
    try {
      const query = encodeURIComponent(requestedSessionId);
      const responses = await Promise.all([
        authenticatedFetch(`/api/scheduled-messages?sessionId=${query}&status=pending`),
        authenticatedFetch(`/api/scheduled-messages?sessionId=${query}&status=failed`),
      ]);
      const payloads = await Promise.all(responses.map(readResponse));
      const failedIndex = responses.findIndex((response) => !response.ok);
      if (failedIndex >= 0) throw new Error(resolveError(responses[failedIndex], payloads[failedIndex]));
      if (sequence !== refreshSequence.current || requestedSessionId !== activeSessionId.current) return;
      setMessages(
        payloads.flatMap((payload) => payload.messages ?? [])
          .sort((a, b) => Date.parse(a.scheduledFor) - Date.parse(b.scheduledFor)),
      );
    } catch (cause) {
      if (sequence === refreshSequence.current && requestedSessionId === activeSessionId.current) {
        setError(cause instanceof Error ? cause.message : 'request_failed');
        setErrorKind('load');
      }
    } finally {
      if (sequence === refreshSequence.current && requestedSessionId === activeSessionId.current) setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    // Do not display the previous conversation's prompts while the new request
    // is in flight.
    setMessages([]);
    setError(null);
    setErrorKind(null);
    void refresh();
  }, [refresh]);

  const mutate = useCallback(async (
    path: string,
    method: 'POST' | 'PATCH' | 'DELETE',
    body?: Record<string, unknown>,
    id?: string,
  ) => {
    setBusyId(id ?? 'create');
    setError(null);
    setErrorKind(null);
    try {
      const response = await authenticatedFetch(path, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const payload = response.status === 204 ? {} : await readResponse(response);
      if (!response.ok) throw new Error(resolveError(response, payload));
      announceScheduledMessagesChanged();
      await refresh();
      return payload.message ?? null;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'request_failed');
      setErrorKind('action');
      throw cause;
    } finally {
      setBusyId(null);
    }
  }, [refresh]);

  const create = useCallback((content: string, scheduledFor: string, options: Record<string, unknown>, credentialId: string | null = null) => {
    if (!sessionId) return Promise.reject(new Error('session_required'));
    return mutate('/api/scheduled-messages', 'POST', { sessionId, content, scheduledFor, options, ...(credentialId ? { credentialId } : {}) });
  }, [mutate, sessionId]);

  const update = useCallback((id: string, content: string, scheduledFor: string | undefined, options?: ScheduledMessage['options'], credentialId: string | null = null) =>
    mutate(`/api/scheduled-messages/${encodeURIComponent(id)}`, 'PATCH', { content, scheduledFor, options, ...(credentialId ? { credentialId } : {}) }, id), [mutate]);
  const retry = useCallback((id: string) =>
    mutate(`/api/scheduled-messages/${encodeURIComponent(id)}`, 'PATCH', {}, id), [mutate]);
  const cancel = useCallback((id: string) =>
    mutate(`/api/scheduled-messages/${encodeURIComponent(id)}`, 'DELETE', undefined, id), [mutate]);

  return { messages, loading, busyId, error, errorKind, refresh, create, update, retry, cancel };
}
