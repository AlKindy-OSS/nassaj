import { useEffect, useRef, useState } from 'react';

import { api } from '../../../utils/api';
import { OFFICE_PREVIEW_MAX_BYTES, type OfficeFormat } from '../utils/officeDocument';
import type { OfficePreviewResult } from '../utils/office/parseOfficeFile';
import { PreviewTooLargeError, readResponseBounded } from '../utils/office/readBounded';

import { useFileChangeRevision } from './useFileChangeRevision';

export type OfficePreviewState =
  | { status: 'loading' }
  | { status: 'ready'; result: OfficePreviewResult }
  | { status: 'tooLarge' }
  /** The server wants explicit confirmation for a secrets file (HTTP 428). */
  | { status: 'secret' }
  | { status: 'error' };

type UseOfficePreviewArgs = {
  projectId?: string;
  filePath: string;
  format: OfficeFormat;
  /** B-1689: chat session whose overlay copy to preview, when opened from chat. */
  sessionId?: string | null;
};

class SecretFileError extends Error {}

type OfficeBytes = { bytes: Uint8Array; etag: string | null };

/** Fetches the raw bytes, stopping the download once it passes the size cap. */
async function fetchOfficeBytes(
  projectId: string,
  filePath: string,
  sessionId: string | null,
  signal: AbortSignal,
): Promise<OfficeBytes> {
  // No confirmSecret here: a secrets file stays closed (fail closed) and the
  // user is told why instead of seeing a generic failure.
  const response: Response = await api.readFileBlob(projectId, filePath, { signal, sessionId });
  if (response.status === 428) throw new SecretFileError();
  if (!response.ok) throw new Error(`Request failed with status ${response.status}`);
  const etag = response.headers.get('etag');
  return { bytes: await readResponseBounded(response, OFFICE_PREVIEW_MAX_BYTES), etag };
}

/** Maps a failed first load to the state shown instead of the preview. */
function failureState(error: unknown): OfficePreviewState {
  if (error instanceof PreviewTooLargeError) return { status: 'tooLarge' };
  if (error instanceof SecretFileError) return { status: 'secret' };
  return { status: 'error' };
}

/**
 * Loads and parses an office file for read-only preview. Parsers are loaded on
 * demand so none ship in the main bundle; closing or switching the file aborts
 * both the download and the parse. Theme changes do not re-run this: the caller
 * derives themed output from the result. When the server reports the file's
 * ETag, a change on disk reloads it in the background: the old result stays on
 * screen until the new one is parsed, and a failed reload keeps it.
 */
export function useOfficePreview({ projectId, filePath, format, sessionId = null }: UseOfficePreviewArgs): OfficePreviewState {
  const [state, setState] = useState<OfficePreviewState>({ status: 'loading' });
  const [shown, setShown] = useState<{ key: string; etag: string | null } | null>(null);
  const fileKey = [projectId ?? '', sessionId ?? '', filePath, format].join('\0');
  const live = state.status === 'ready' && shown?.key === fileKey && Boolean(shown.etag);
  const revision = useFileChangeRevision({
    projectId, filePath, sessionId, enabled: live, knownEtag: live ? shown?.etag : null,
  });
  // Which file the on-screen result belongs to; a reload of that file is silent.
  const shownKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!projectId) {
      setState({ status: 'error' });
      return undefined;
    }
    const background = shownKeyRef.current === fileKey;
    const controller = new AbortController();
    if (!background) {
      shownKeyRef.current = null;
      setState({ status: 'loading' });
    }

    const load = async () => {
      try {
        const { bytes, etag } = await fetchOfficeBytes(projectId, filePath, sessionId, controller.signal);
        const { parseOfficeFile } = await import('../utils/office/parseOfficeFile');
        const result = await parseOfficeFile(format, bytes, controller.signal);
        if (controller.signal.aborted) return;
        shownKeyRef.current = fileKey;
        setShown({ key: fileKey, etag });
        setState({ status: 'ready', result });
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        const failure = failureState(error);
        // Only the error class is logged; details may quote file content.
        if (background || failure.status === 'error') {
          console.error('Office preview failed:', error instanceof Error ? error.name : 'unknown error');
        }
        if (!background) setState(failure);
      }
    };

    void load();
    return () => controller.abort();
  }, [projectId, filePath, format, sessionId, fileKey, revision]);

  return state;
}
