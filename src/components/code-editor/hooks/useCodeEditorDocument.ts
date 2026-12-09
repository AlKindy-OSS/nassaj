import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../../utils/api';
import {
  SECRET_FILE_ADMIN_ONLY,
  SECRET_FILE_DECLINED,
  requestWithSecretConfirmation,
} from '../../../utils/secretFileConfirmation';
import type { CodeEditorFile } from '../types/types';
import { isBinaryFile } from '../utils/binaryFile';
import { getPreviewKind } from '../utils/previewableFile';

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
 * PROJECT_ROOT_FORBIDDEN refusal (B-1917, ADR-244); anything else is a
 * generic failure.
 */
export type CodeEditorLoadError =
  | { kind: 'tooLarge'; maxBytes: number | null }
  | { kind: 'protectedRoot'; reason: 'home' | 'secret' }
  | { kind: 'failed' };

/** `saveError` value for a save refused because the project root is protected. */
export const PROTECTED_ROOT_SAVE_ERROR = 'PROJECT_ROOT_FORBIDDEN';

type ErrorBody = { code?: unknown; maxBytes?: unknown; reason?: unknown; error?: unknown } | null;

const protectedRootReason = (status: number, body: ErrorBody): 'home' | 'secret' | null =>
  (status === 403 && body?.code === 'PROJECT_ROOT_FORBIDDEN' ? (body.reason === 'home' ? 'home' : 'secret') : null);

/** Maps a non-OK read response to the load error shown to the user. */
const loadErrorFromResponse = async (response: Response): Promise<CodeEditorLoadError> => {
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

export const useCodeEditorDocument = ({ file, projectPath }: UseCodeEditorDocumentParams) => {
  const [content, setContent] = useState('');
  // Last content that matches the disk (loaded or successfully saved); the
  // buffer is dirty when it differs from this.
  const [savedContent, setSavedContent] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isBinary, setIsBinary] = useState(false);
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
  const fileDiffNewString = file.diffInfo?.new_string;
  const fileDiffOldString = file.diffInfo?.old_string;

  useEffect(() => {
    const loadFileContent = async () => {
      try {
        setLoading(true);
        setIsBinary(false);
        setSecretAccess('none');
        setLoadError(null);

        // Natively previewable media (image/pdf/audio/video) is rendered by
        // CodeEditorMediaPreview, so there is nothing to read as text here.
        // Clear any buffer left over from a previously opened text file so a
        // stray save can't write stale content over the binary file.
        if (getPreviewKind(file.name)) {
          setContent('');
          setSavedContent('');
          setLoading(false);
          return;
        }

        // Check if file is binary by extension
        if (isBinaryFile(file.name)) {
          setContent('');
          setSavedContent('');
          setIsBinary(true);
          setLoading(false);
          return;
        }

        // Diff payload may already include full old/new snapshots, so avoid disk read.
        if (file.diffInfo && fileDiffNewString !== undefined && fileDiffOldString !== undefined) {
          setContent(fileDiffNewString);
          setSavedContent(fileDiffNewString);
          setLoading(false);
          return;
        }

        if (!fileProjectId) {
          throw new Error('Missing project identifier');
        }

        // B-1593: a project secrets file asks the user before it is opened.
        let readWithConfirmation = false;
        const response = await requestWithSecretConfirmation(
          (confirmSecret) => {
            readWithConfirmation = confirmSecret;
            return api.readFile(fileProjectId, filePath, { confirmSecret, sessionId: fileSessionId });
          },
          { fileName },
        );
        if (response === SECRET_FILE_DECLINED || response === SECRET_FILE_ADMIN_ONLY) {
          setSecretAccess(response === SECRET_FILE_ADMIN_ONLY ? 'adminOnly' : 'declined');
          setContent('');
          setSavedContent('');
          return;
        }
        if (!response.ok) {
          setLoadError(await loadErrorFromResponse(response));
          setContent('');
          setSavedContent('');
          return;
        }

        const data = await response.json();
        setSecretAccess(readWithConfirmation ? 'confirmed' : 'none');
        setContent(data.content);
        setSavedContent(data.content);
      } catch (error) {
        console.error('Error loading file:', error);
        setLoadError({ kind: 'failed' });
        setContent('');
        setSavedContent('');
      } finally {
        setLoading(false);
      }
    };

    loadFileContent();
  }, [file.diffInfo, file.name, fileDiffNewString, fileDiffOldString, fileName, filePath, fileProjectId, fileSessionId]);

  // Live refresh: watch a plainly loaded text file (not a diff snapshot, a
  // secrets file, or a failed load) and reload it while it has no unsaved edits.
  const isDiffSnapshot = Boolean(file.diffInfo) && fileDiffNewString !== undefined && fileDiffOldString !== undefined;
  const revision = useFileChangeRevision({
    projectId: fileProjectId,
    filePath,
    sessionId: fileSessionId,
    enabled: !loading && !loadError && !isBinary && !previewKind && !isDiffSnapshot && secretAccess === 'none',
  });
  const latest = useRef({ content, savedContent, fileProjectId, filePath, fileSessionId });
  latest.current = { content, savedContent, fileProjectId, filePath, fileSessionId };

  useEffect(() => {
    if (revision === 0) return undefined;
    let cancelled = false;
    const { content: current, savedContent: baseline, fileProjectId: projectId, ...target } = latest.current;
    // Unsaved edits are never overwritten; the user's next save wins.
    if (current !== baseline || !projectId) return undefined;
    const reload = async () => {
      const response = await api.readFile(projectId, target.filePath, { sessionId: target.fileSessionId });
      if (!response.ok) return;
      const data = await response.json();
      const now = latest.current;
      // Skip if the user started editing or saved while the reload was in flight.
      if (cancelled || now.content !== baseline || now.savedContent !== baseline) return;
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
    if (loadError) {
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
        (confirmSecret) => api.saveFile(fileProjectId, filePath, content, { confirmSecret, sessionId: fileSessionId }),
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

      setSavedContent(content);
      setSaveSuccess(true);
      setTimeout(() => setSaveSuccess(false), 2000);
      return true;
    } catch (error) {
      const message = getErrorMessage(error);
      console.error('Error saving file:', error);
      setSaveError(message);
      return false;
    } finally {
      setSaving(false);
    }
  }, [content, filePath, fileProjectId, fileSessionId, previewKind, fileName, secretAccess, loadError]);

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
    isDirty: !loading && content !== savedContent,
    secretDeclined: secretAccess === 'declined' || secretAccess === 'adminOnly',
    secretAdminOnly: secretAccess === 'adminOnly',
    loadError,
    previewKind,
    fileProjectId,
    handleSave,
    handleDownload,
  };
};
