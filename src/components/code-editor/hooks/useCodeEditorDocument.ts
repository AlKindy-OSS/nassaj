import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { api } from '../../../utils/api';
import {
  SECRET_FILE_ADMIN_ONLY,
  SECRET_FILE_DECLINED,
  requestWithSecretConfirmation,
} from '../../../utils/secretFileConfirmation';
import type { CodeEditorFile } from '../types/types';
import { isBinaryFile } from '../utils/binaryFile';
import { getPreviewKind, isMissingFileResponse } from '../utils/previewableFile';

import { useFileChangeRevision } from './useFileChangeRevision';

type UseCodeEditorDocumentParams = {
  file: CodeEditorFile;
  projectPath?: string;
};

const getErrorMessage = (error: unknown) => {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
};

/**
 * B-1644: why the text could not be loaded. `tooLarge` is the read route's
 * 413 `file_too_large` refusal; `protectedRoot` is the 403
 * PROJECT_ROOT_FORBIDDEN refusal (B-1917, ADR-244). Only a file-specific
 * 404 can offer a separate read-only project preview (T-2245).
 */
export type CodeEditorLoadError =
  | { kind: 'tooLarge'; maxBytes: number | null }
  | { kind: 'protectedRoot'; reason: 'home' | 'secret' }
  | { kind: 'fileNotFound' }
  | { kind: 'failed' };

/** `saveError` value for a save refused because the project root is protected. */
export const PROTECTED_ROOT_SAVE_ERROR = 'PROJECT_ROOT_FORBIDDEN';

type ErrorBody = { code?: unknown; maxBytes?: unknown; reason?: unknown; error?: unknown } | null;

const protectedRootReason = (status: number, body: ErrorBody): 'home' | 'secret' | null =>
  (status === 403 && body?.code === 'PROJECT_ROOT_FORBIDDEN' ? (body.reason === 'home' ? 'home' : 'secret') : null);

/** Maps a non-OK read response to the load error shown to the user. */
const loadErrorFromResponse = async (response: Response): Promise<CodeEditorLoadError> => {
  if (await isMissingFileResponse(response)) return { kind: 'fileNotFound' };
  if (response.status !== 413 && response.status !== 403) {
    return { kind: 'failed' };
  }
  const body = await response.json().catch(() => null) as ErrorBody;
  const reason = protectedRootReason(response.status, body);
  if (reason) {
    return { kind: 'protectedRoot', reason };
  }
  if (response.status !== 413 || body?.code !== 'file_too_large') {
    return { kind: 'failed' };
  }
  return { kind: 'tooLarge', maxBytes: typeof body.maxBytes === 'number' ? body.maxBytes : null };
};

type DocumentTarget = {
  fileProjectId?: string;
  fileSessionId: string | null;
  fileName: string;
  filePath: string;
  snapshot?: string;
};

type LoadedDocument = {
  content: string;
  secretAccess?: 'confirmed' | 'declined' | 'adminOnly';
  error?: CodeEditorLoadError;
};

/** A response without a string is not a successfully loaded empty file. */
async function readDocument(target: DocumentTarget): Promise<LoadedDocument> {
  const { fileName, fileProjectId, filePath, fileSessionId, snapshot } = target;
  if (getPreviewKind(fileName) || isBinaryFile(fileName)) return { content: '' };
  if (snapshot !== undefined) return { content: snapshot };
  if (!fileProjectId) throw new Error('Missing project identifier');

  let confirmed = false;
  const response = await requestWithSecretConfirmation(
    (confirmSecret) => {
      confirmed = confirmSecret;
      return api.readFile(fileProjectId, filePath, { confirmSecret, sessionId: fileSessionId });
    },
    { fileName },
  );
  if (response === SECRET_FILE_DECLINED || response === SECRET_FILE_ADMIN_ONLY) {
    return { content: '', secretAccess: response === SECRET_FILE_ADMIN_ONLY ? 'adminOnly' : 'declined' };
  }
  if (!response.ok) return { content: '', error: await loadErrorFromResponse(response) };
  const data = await response.json();
  if (typeof data?.content !== 'string') return { content: '', error: { kind: 'failed' } };
  return confirmed ? { content: data.content, secretAccess: 'confirmed' } : { content: data.content };
}

/** Tracks the current document and allows writes only for its settled, editable buffer. */
export const useCodeEditorDocument = ({ file, projectPath }: UseCodeEditorDocumentParams) => {
  const [content, setContent] = useState('');
  // Last content that matches the disk (loaded or successfully saved); the
  // buffer is dirty when it differs from this.
  const [savedContent, setSavedContent] = useState('');
  const [settled, setSettled] = useState<DocumentTarget | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const isBinary = !getPreviewKind(file.name) && isBinaryFile(file.name);
  // B-1593: whether this buffer came from a secrets file the user confirmed
  // opening ('confirmed'), declined to open ('declined'), was refused because
  // only administrators may open it ('adminOnly', B-1825), or neither.
  const [secretAccess, setSecretAccess] = useState<'none' | 'confirmed' | 'declined' | 'adminOnly'>('none');
  // B-1644: set when the text could not be loaded; the buffer is then empty and
  // must never be saved, or Ctrl+S would overwrite the real file.
  const [loadError, setLoadError] = useState<CodeEditorLoadError | null>(null);
  // Some binaries (images, PDFs, audio, video) can be rendered natively, so the
  // editor shows an inline preview instead of the generic binary placeholder.
  const previewKind = getPreviewKind(file.name);
  // `fileProjectId` is the DB primary key passed down from the editor sidebar;
  // the fallback to `projectPath` preserves older callers that didn't yet
  // propagate the identifier.
  const fileProjectId = file.projectId ?? projectPath;
  const filePath = file.path;
  // B-1689: read and save the chat session's overlay copy when opened from chat.
  const fileSessionId = file.sessionId ?? null;
  const fileName = file.name;
  const snapshot = typeof file.diffInfo?.old_string === 'string' && typeof file.diffInfo.new_string === 'string'
    ? file.diffInfo.new_string : undefined;
  // New object even on A → B → A. The first render of each target must
  // already be read-only before the passive load effect starts.
  const target = useMemo(() => ({
    fileProjectId, fileSessionId, fileName, filePath, snapshot,
  }), [fileProjectId, fileSessionId, fileName, filePath, snapshot]);
  const loading = settled !== target;
  const active = useRef<DocumentTarget | null>(null);
  useLayoutEffect(() => {
    active.current = target;
    return () => { active.current = null; };
  }, [target]);

  useEffect(() => {
    let cancelled = false;
    setSaving(false);
    setSaveError(null);
    setSaveSuccess(false);
    const finish = (doc: LoadedDocument) => {
      if (cancelled || active.current !== target) return;
      setContent(doc.content);
      setSavedContent(doc.content);
      setLoadError(doc.error ?? null);
      setSecretAccess(doc.secretAccess ?? 'none');
      setSettled(target);
    };
    readDocument(target).then(finish, () => finish({ content: '', error: { kind: 'failed' } }));
    return () => { cancelled = true; };
  }, [target]);

  // Live refresh: watch a plainly loaded text file (not a diff snapshot, a
  // secrets file, or a failed load) and reload it while it has no unsaved edits.
  const isDiffSnapshot = snapshot !== undefined;
  const revision = useFileChangeRevision({
    projectId: fileProjectId,
    filePath,
    sessionId: fileSessionId,
    enabled: !loading && !loadError && !isBinary && !previewKind && !isDiffSnapshot && secretAccess === 'none',
  });
  const latest = useRef({ content, savedContent, target, loading });
  latest.current = { content, savedContent, target, loading };

  useEffect(() => {
    if (revision === 0) return undefined;
    let cancelled = false;
    const { content: current, savedContent: baseline, target: source, loading: pending } = latest.current;
    const projectId = source.fileProjectId;
    // Unsaved edits are never overwritten; the user's next save wins.
    if (pending || current !== baseline || !projectId) return undefined;
    const reload = async () => {
      const response = await api.readFile(projectId, source.filePath, { sessionId: source.fileSessionId });
      if (!response.ok) return;
      const data = await response.json();
      const now = latest.current;
      // Skip if the user started editing or saved while the reload was in flight.
      if (cancelled || active.current !== source || typeof data?.content !== 'string') return;
      if (now.content !== baseline || now.savedContent !== baseline) return;
      setContent(data.content);
      setSavedContent(data.content);
    };
    // A failed reload keeps the current view; the next change tries again.
    reload().catch(() => undefined);
    return () => { cancelled = true; };
  }, [revision]);

  /** Resolves true only when the content reached the disk (or there was nothing to write). */
  const handleSave = useCallback(async (): Promise<boolean> => {
    // Preview-only and binary files have no editable text buffer; never write
    // them back (e.g. via Cmd/Ctrl+S) or we'd corrupt the file on disk.
    // A secrets file the user declined (or may not) open has no real buffer either.
    if (previewKind || isBinaryFile(fileName) || secretAccess === 'declined' || secretAccess === 'adminOnly') {
      return true;
    }
    // B-1644: nothing was loaded, so there is nothing that may be written back.
    // Chat Edit payloads are replacements, including deletions ('').
    // No snapshot may ever stand in for the complete text from the read API.
    if (target.snapshot !== undefined || loading || loadError || active.current !== target) {
      return false;
    }

    setSaving(true);
    setSaveError(null);

    try {
      if (!fileProjectId) {
        throw new Error('Missing project identifier');
      }

      // B-1593: a secrets file opened with confirmation saves with the flag;
      // any other 428 asks the user before writing.
      const response = await requestWithSecretConfirmation(
        (confirmSecret) => {
          if (active.current !== target) throw new Error('Document changed before save');
          return api.saveFile(fileProjectId, filePath, content, { confirmSecret, sessionId: fileSessionId });
        },
        { fileName, alreadyConfirmed: secretAccess === 'confirmed' },
      );
      if (response === SECRET_FILE_DECLINED || response === SECRET_FILE_ADMIN_ONLY) {
        return false;
      }

      if (!response.ok) {
        const contentType = response.headers.get('content-type');
        if (contentType?.includes('application/json')) {
          const errorData = await response.json() as ErrorBody;
          if (protectedRootReason(response.status, errorData)) {
            throw new Error(PROTECTED_ROOT_SAVE_ERROR);
          }
          throw new Error((typeof errorData?.error === 'string' && errorData.error) || `Save failed: ${response.status}`);
        }

        const textError = await response.text();
        console.error('Non-JSON error response:', textError);
        throw new Error(`Save failed: ${response.status} ${response.statusText}`);
      }

      await response.json();

      if (active.current !== target) return false;
      setSavedContent(content);
      setSaveSuccess(true);
      setTimeout(() => { if (active.current === target) setSaveSuccess(false); }, 2000);
      return true;
    } catch (error) {
      if (active.current !== target) return false;
      const message = getErrorMessage(error);
      console.error('Error saving file:', error);
      setSaveError(message);
      return false;
    } finally {
      if (active.current === target) setSaving(false);
    }
  }, [target, loading, content, filePath, fileProjectId, fileSessionId, previewKind, fileName, secretAccess, loadError]);

  const handleDownload = useCallback(() => {
    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');

    anchor.href = url;
    anchor.download = file.name;

    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);

    URL.revokeObjectURL(url);
  }, [content, file.name]);

  return {
    content,
    setContent,
    loading,
    saving,
    saveSuccess,
    saveError,
    isBinary,
    isSnapshot: isDiffSnapshot,
    isDirty: !isDiffSnapshot && !loading && content !== savedContent,
    secretDeclined: secretAccess === 'declined' || secretAccess === 'adminOnly',
    secretAdminOnly: secretAccess === 'adminOnly',
    loadError,
    previewKind,
    fileProjectId,
    handleSave,
    handleDownload,
  };
};
