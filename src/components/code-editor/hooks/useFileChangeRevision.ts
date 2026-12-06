import { useEffect, useRef, useState } from 'react';

import { api } from '../../../utils/api';

/** How often an open, visible file is checked for changes on disk. */
export const FILE_CHANGE_POLL_MS = 3000;

/**
 * Result of one change check: the file's current ETag, "not modified", a
 * definitive "this server cannot tell" (stop watching), or a transient failure
 * such as a deleted file or a network error (keep the last view, try again).
 */
type Probe =
  | { kind: 'etag'; etag: string }
  | { kind: 'unchanged' }
  | { kind: 'unsupported' }
  | { kind: 'unavailable' };

type FileTarget = { projectId: string; filePath: string; sessionId: string | null };

/** Sends one conditional request and never reads the body. */
async function probeFile(target: FileTarget, etag: string | null, signal: AbortSignal): Promise<Probe> {
  const response: Response = await api.readFileBlob(target.projectId, target.filePath, {
    signal,
    sessionId: target.sessionId,
    ...(etag ? { headers: { 'If-None-Match': etag } } : {}),
  });
  // A changed file answers with its whole body; only the headers are needed.
  void response.body?.cancel().catch(() => undefined);
  if (response.status === 304) return { kind: 'unchanged' };
  const next = response.ok ? response.headers.get('etag') : null;
  if (next) return { kind: 'etag', etag: next };
  // OK without an ETag is an older server; other 4xx (secret, forbidden) will
  // not change by asking again. 404 and 5xx may recover.
  const permanent = response.ok || (response.status >= 400 && response.status < 500 && response.status !== 404);
  return { kind: permanent ? 'unsupported' : 'unavailable' };
}

type WatchOptions = {
  target: FileTarget;
  etagRef: { current: string | null };
  onChange: () => void;
};

/** Polls while the page is visible, one request at a time; returns a stop function. */
function watchFile({ target, etagRef, onChange }: WatchOptions): () => void {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight = false;
  const isVisible = () => document.visibilityState === 'visible';

  const schedule = () => {
    clearTimeout(timer);
    if (!controller.signal.aborted && isVisible()) timer = setTimeout(() => void check(), FILE_CHANGE_POLL_MS);
  };
  const check = async () => {
    if (inFlight || controller.signal.aborted || !isVisible()) return;
    inFlight = true;
    const probe = await probeFile(target, etagRef.current, controller.signal)
      .catch((): Probe => ({ kind: 'unavailable' }));
    inFlight = false;
    if (controller.signal.aborted) return;
    if (probe.kind === 'unsupported') return;
    if (probe.kind === 'etag') {
      const previous = etagRef.current;
      etagRef.current = probe.etag;
      if (previous && previous !== probe.etag) onChange();
    }
    schedule();
  };
  const onVisibility = () => {
    clearTimeout(timer);
    if (isVisible()) void check();
  };

  document.addEventListener('visibilitychange', onVisibility);
  if (etagRef.current) schedule();
  else void check();
  return () => {
    controller.abort();
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}

type UseFileChangeRevisionArgs = {
  projectId?: string;
  filePath: string;
  sessionId?: string | null;
  enabled: boolean;
  /**
   * Latest ETag the caller has seen (e.g. from its own read). Without one, the
   * first check only learns the current ETag.
   */
  knownEtag?: string | null;
};

/**
 * Watches an open file for changes on disk with conditional requests and
 * returns a revision number that grows by one each time its ETag changes.
 * Checks run every few seconds while the page is visible, at once when it
 * becomes visible again, and stop for good on servers that send no ETag.
 */
export function useFileChangeRevision({
  projectId,
  filePath,
  sessionId = null,
  enabled,
  knownEtag = null,
}: UseFileChangeRevisionArgs): number {
  const [revision, setRevision] = useState(0);
  const etagRef = useRef<string | null>(knownEtag);
  const knownEtagRef = useRef(knownEtag);
  knownEtagRef.current = knownEtag;

  useEffect(() => {
    if (knownEtag) etagRef.current = knownEtag;
  }, [knownEtag]);

  useEffect(() => {
    if (!enabled || !projectId) return undefined;
    etagRef.current = knownEtagRef.current;
    return watchFile({
      target: { projectId, filePath, sessionId },
      etagRef,
      onChange: () => setRevision((value) => value + 1),
    });
  }, [enabled, projectId, filePath, sessionId]);

  return revision;
}
