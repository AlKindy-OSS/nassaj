import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  EXCERPT_MAX_SOURCES,
  type SessionExcerptPreviewItem,
  type SessionExcerptPreviewResult,
} from '../../../shared/session-excerpt.contract';

import { detectSessionCandidates } from './detectSessionCandidates';

/** One chip: the server's preview item, and whether this send will carry it. */
export type ExcerptChipItem = SessionExcerptPreviewItem & {
  attachable: boolean;
  /** Why a source is not attached: the server's status/code, or `limit` past the cap. */
  reason?: string;
};

export type UseSessionExcerptPreviewArgs = {
  input: string;
  /** The conversation being written in; null for a new one. */
  sessionId: string | null;
  /** Project of a new conversation (the server uses the session's own path otherwise). */
  projectPath: string | null;
  /** The chat socket; the reply is unicast to it and read here, not via `latestMessage`. */
  ws: WebSocket | null;
  sendMessage: (message: unknown) => unknown;
  debounceMs?: number;
};

const RESULT_TYPE = 'session-excerpt-preview-result';
let requestCounter = 0;

function readResult(raw: unknown): SessionExcerptPreviewResult | null {
  // Cheap filter first: every chat frame crosses this listener.
  if (typeof raw !== 'string' || !raw.includes(RESULT_TYPE)) return null;
  try {
    const parsed = JSON.parse(raw) as SessionExcerptPreviewResult;
    return parsed?.type === RESULT_TYPE ? parsed : null;
  } catch {
    return null;
  }
}

/** Marks what one send would carry: `will_attach` items the user kept, up to the cap. */
function toChips(items: SessionExcerptPreviewItem[], removed: ReadonlySet<string>): ExcerptChipItem[] {
  let attached = 0;
  return items.filter((item) => !removed.has(item.sourceSessionId)).map((item) => {
    if (item.status !== 'will_attach') return { ...item, attachable: false, reason: item.code ?? item.status };
    if (attached >= EXCERPT_MAX_SOURCES) return { ...item, attachable: false, reason: 'limit' };
    attached += 1;
    return { ...item, attachable: true };
  });
}

/**
 * ADR-249 §1: debounced, read-only preview of the sessions pasted in the
 * composer. Only the latest request's reply is applied. `includeIds` is the
 * exact `options.excerptInclude` of the next send (empty = attach nothing).
 */
export function useSessionExcerptPreview({
  input, sessionId, projectPath, ws, sendMessage, debounceMs = 350,
}: UseSessionExcerptPreviewArgs) {
  const [items, setItems] = useState<SessionExcerptPreviewItem[]>([]);
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  const latestRequestRef = useRef<string | null>(null);
  const candidates = useMemo(() => detectSessionCandidates(input, sessionId), [input, sessionId]);
  const candidateKey = candidates.join(' ');
  const inputRef = useRef(input);
  inputRef.current = input;

  useEffect(() => {
    latestRequestRef.current = null;
    if (!candidateKey) {
      setItems([]);
      setRemoved(new Set());
      return undefined;
    }
    const timer = setTimeout(() => {
      requestCounter += 1;
      const requestId = `excerpt-${Date.now().toString(36)}-${requestCounter}`;
      latestRequestRef.current = requestId;
      sendMessage({
        type: 'session-excerpt-preview',
        requestId,
        sessionId,
        command: inputRef.current,
        ...(!sessionId && projectPath ? { projectPath } : {}),
      });
    }, debounceMs);
    return () => clearTimeout(timer);
    // `ws` too: a reply to a request sent on a socket that has since been replaced never arrives.
  }, [candidateKey, sessionId, projectPath, debounceMs, sendMessage, ws]);

  useEffect(() => {
    if (!ws) return undefined;
    const onMessage = (event: MessageEvent) => {
      const result = readResult(event.data);
      if (!result || result.requestId !== latestRequestRef.current) return;
      setItems(Array.isArray(result.items) ? result.items : []);
    };
    ws.addEventListener('message', onMessage);
    return () => ws.removeEventListener('message', onMessage);
  }, [ws]);

  const remove = useCallback((id: string) => {
    setRemoved((previous) => new Set(previous).add(id));
  }, []);

  // A reply that still names an id the text no longer holds is not shown.
  const chips = useMemo(() => {
    const present = new Set(candidates);
    return toChips(items.filter((item) => present.has(item.sourceSessionId)), removed);
  }, [candidates, items, removed]);
  const includeIds = useMemo(
    () => chips.filter((chip) => chip.attachable).map((chip) => chip.sourceSessionId),
    [chips],
  );

  return { items: chips, remove, includeIds };
}
