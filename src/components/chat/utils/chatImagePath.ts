import { getPreviewKind } from '../../code-editor/utils/previewableFile';

const MAX_PATH_LENGTH = 1024;
// Anything that is not a plain file path: URLs/schemes, query/fragment,
// Windows separators, home shorthand, control characters.
const NOT_A_PLAIN_PATH = /[?#\\\x00-\x1f\x7f]|^~|^[a-z][a-z0-9+.-]*:/i;

const segmentsAreSafe = (segments: string[]): boolean =>
  segments.length > 0 && segments.every((part) => part !== '' && part !== '.' && part !== '..');

const trimTrailingSlashes = (value: string): string => value.replace(/\/+$/, '');

/**
 * Turns a path the model wrote in chat into a project-relative path of an
 * image the editor side panel can open, or null when the text is not such a
 * path (it then stays a copy chip). Accepts an absolute path inside
 * `projectRoot`, a path whose first segment is the project folder name
 * (`TEX/docs/a.jpg` for root `/…/TEX`), and a plain relative path. The server
 * still authorizes the read; this only decides whether to offer "open".
 */
export function resolveChatImagePath(raw: string, projectRoot?: string | null): string | null {
  const value = raw.trim();
  if (!value || value.length > MAX_PATH_LENGTH || NOT_A_PLAIN_PATH.test(value)) return null;
  if (getPreviewKind(value) !== 'image') return null;

  const root = projectRoot ? trimTrailingSlashes(projectRoot) : '';
  let relative: string;
  if (value.startsWith('/')) {
    if (!root || !value.startsWith(`${root}/`)) return null;
    relative = value.slice(root.length + 1);
  } else {
    relative = value.replace(/^(?:\.\/)+/, '');
    const rootName = root.split('/').pop();
    if (rootName && relative.startsWith(`${rootName}/`)) {
      relative = relative.slice(rootName.length + 1);
    }
  }

  const segments = relative.split('/');
  if (!segmentsAreSafe(segments)) return null;
  // A bare extension (".png") is a hidden file at best, never a picture name.
  if (segments[segments.length - 1].startsWith('.')) return null;
  return relative;
}
