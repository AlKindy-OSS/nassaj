import type { CodeEditorFile } from '../types/types';

/** Compare the document and source comparison, independent of prop object identity. */
export function sameEditorFile(current: CodeEditorFile, next: CodeEditorFile): boolean {
  return current.path === next.path
    && current.name === next.name
    && current.projectId === next.projectId
    && (current.sessionId ?? null) === (next.sessionId ?? null)
    && Boolean(current.diffInfo) === Boolean(next.diffInfo)
    && current.diffInfo?.old_string === next.diffInfo?.old_string
    && current.diffInfo?.new_string === next.diffInfo?.new_string;
}
