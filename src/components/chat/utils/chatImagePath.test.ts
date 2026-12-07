/**
 * RUNNER: vitest — a chat path to an image resolves to a project-relative path
 * the editor side panel can open, or null when it must stay a copy chip.
 */
import { describe, expect, it } from 'vitest';

import { resolveChatImagePath } from './chatImagePath';

const ROOT = '/srv/projects/TEX';

describe('resolveChatImagePath', () => {
  it('drops a leading segment equal to the project folder name', () => {
    expect(resolveChatImagePath(
      'TEX/docs/trips/sample-trip/gallery/cover-photo-1500.jpg', ROOT,
    )).toBe('docs/trips/sample-trip/gallery/cover-photo-1500.jpg');
  });

  it('makes an absolute path inside the project root relative', () => {
    expect(resolveChatImagePath(`${ROOT}/assets/logo.PNG`, ROOT)).toBe('assets/logo.PNG');
    expect(resolveChatImagePath(`${ROOT}/a.webp`, `${ROOT}/`)).toBe('a.webp');
  });

  it('keeps a plain project-relative path', () => {
    expect(resolveChatImagePath('public/hero.webp', ROOT)).toBe('public/hero.webp');
    expect(resolveChatImagePath('./img/x.svg', ROOT)).toBe('img/x.svg');
    expect(resolveChatImagePath('  shot.jpeg  ', ROOT)).toBe('shot.jpeg');
  });

  it.each([
    'src/app.ts',
    'notes.pdf',
    'npm run build',
    'https://example.com/a.png',
    'data:image/png;base64,AAAA',
    '/etc/secret.png',
    '/srv/projects/TEXT/a.png',
    'docs/../../outside.png',
    '~/a.png',
    'C:\\a\\b.png',
    'a.png?x=1',
    'line\nbreak.png',
    '.png',
    'TEX',
  ])('rejects %j', (raw) => {
    expect(resolveChatImagePath(raw, ROOT)).toBeNull();
  });

  it('accepts a relative path without a known root but never an absolute one', () => {
    expect(resolveChatImagePath('img/a.png', null)).toBe('img/a.png');
    expect(resolveChatImagePath('/abs/a.png', undefined)).toBeNull();
  });
});
