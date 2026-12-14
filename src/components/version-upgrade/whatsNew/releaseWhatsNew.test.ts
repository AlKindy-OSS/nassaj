/**
 * T-2213 (ADR-256): "What's new" for the running version is the curated highlights.ts
 * entry followed by the items of the release-note fragments the client was built with,
 * and fragments count only for that build's version.
 */
import { describe, expect, it } from 'vitest';

import { WHATS_NEW } from './highlights';
import { mergeReleaseWhatsNew } from './releaseWhatsNew';

const FRAGMENT = '## notes\n\n- n\n\n## ar\n\n- زر جديد.\n\n## en\n\n- A new button.\n';
const FILES = { '/docs/releases/next/T-1.md': FRAGMENT, '/docs/releases/next/README.md': '# how to' };

describe('mergeReleaseWhatsNew', () => {
  it('shows the fragments for the build version, by language', () => {
    const source = { buildVersion: '9.9.9.9', fragmentFiles: FILES };
    expect(mergeReleaseWhatsNew('9.9.9.9', 'ar', source)).toEqual(['زر جديد.']);
    expect(mergeReleaseWhatsNew('9.9.9.9', 'en-US', source)).toEqual(['A new button.']);
  });

  it('puts the curated entry first, then the fragment items', () => {
    const version = '2.3.3.18';
    const merged = mergeReleaseWhatsNew(version, 'en', { buildVersion: version, fragmentFiles: FILES });
    expect(merged).toEqual([...WHATS_NEW[version].en, 'A new button.']);
  });

  it('never shows fragments for another version, and nothing for an unknown one', () => {
    const source = { buildVersion: '9.9.9.9', fragmentFiles: FILES };
    expect(mergeReleaseWhatsNew('2.3.3.18', 'en', source)).toEqual([...WHATS_NEW['2.3.3.18'].en]);
    expect(mergeReleaseWhatsNew('9.9.9.8', 'en', source)).toBeNull();
    expect(mergeReleaseWhatsNew(null, 'en', source)).toBeNull();
  });

  it('an invalid fragment never breaks the client (the release gate fails closed instead)', () => {
    const source = { buildVersion: '9.9.9.9', fragmentFiles: { '/docs/releases/next/T-2.md': '## bogus\n- x\n' } };
    expect(mergeReleaseWhatsNew('9.9.9.9', 'en', source)).toBeNull();
  });
});
