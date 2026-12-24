/**
 * Contract: the public GitHub release body the orchestrator generates from the
 * "What's new" entry must turn into the same items in the update dialog.
 */
import { describe, it, expect } from 'vitest';
import { formatPublicReleaseBody } from '../../../scripts/lib/public-release-body.mjs';
import { extractReleaseHighlights, selectReleaseNotesLanguage } from './releaseNotesHighlights';
import { WHATS_NEW } from './whatsNew/highlights';

const ENTRY = WHATS_NEW['2.3.3.18'];
const BODY = formatPublicReleaseBody('2.3.3.18', ENTRY, 'https://github.com/AlKindy-OSS/nassaj/tree/v2.3.3.18');
const texts = (body: string) => extractReleaseHighlights(body, 6).map((item) => item.text);

describe('public release body → update dialog highlights', () => {
  it('keeps the "Nassaj X" title line', () => {
    expect(BODY.startsWith('Nassaj 2.3.3.18\n\n')).toBe(true);
  });

  it('shows the Arabic What\'s new items for an Arabic reader', () => {
    expect(texts(selectReleaseNotesLanguage(BODY, 'ar'))).toEqual([...ENTRY.ar]);
  });

  it('shows the English What\'s new items for an English reader', () => {
    expect(texts(selectReleaseNotesLanguage(BODY, 'en'))).toEqual([...ENTRY.en]);
    expect(texts(selectReleaseNotesLanguage(BODY, 'en-US'))).toEqual([...ENTRY.en]);
  });

  it('leaves a body without language sections untouched', () => {
    const legacy = '## Added\n- A brand new feature item\n';
    expect(selectReleaseNotesLanguage(legacy, 'ar')).toBe(legacy);
    expect(selectReleaseNotesLanguage('Nassaj 1\n\nSanitized public source release.\n', 'en'))
      .toBe('Nassaj 1\n\nSanitized public source release.\n');
  });
});
