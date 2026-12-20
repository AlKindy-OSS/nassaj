import { useId } from 'react';
import { useTranslation } from 'react-i18next';

import type { ReleaseInfo } from '../../../types/sharedTypes';
import { extractReleaseHighlights, selectReleaseNotesLanguage } from '../releaseNotesHighlights';

/** Release notes as plain text: no commit hashes, compare links or "Full Changelog" footer. */
const cleanChangelog = (body: string) => body
  .replace(/\b[0-9a-f]{40}\b/gi, '')
  .replace(/(?:^|\s|-)([0-9a-f]{7,10})\b/gi, '')
  .replace(/\*\*Full Changelog\*\*:.*$/gim, '')
  .replace(/https?:\/\/github\.com\/[^/]+\/[^/]+\/compare\/[^\s)]+/gi, '')
  .replace(/\n\s*\n\s*\n/g, '\n\n')
  .trim();

/**
 * "What's new" before the update starts: the release's highlights in the
 * reader's language, or its cleaned notes when they carry no list, and a link
 * to the full notes. Renders nothing for a release without notes.
 */
export function ReleaseNotesSummary({ releaseInfo }: { releaseInfo: ReleaseInfo | null }) {
  const { t, i18n } = useTranslation('common');
  const titleId = useId();
  const body = releaseInfo?.body ?? '';
  const highlights = body ? extractReleaseHighlights(selectReleaseNotesLanguage(body, i18n.language ?? '')) : [];
  const plainNotes = highlights.length === 0 ? cleanChangelog(body) : '';
  if (highlights.length === 0 && !plainNotes && !releaseInfo?.htmlUrl) return null;
  return (
    <section aria-labelledby={titleId} className="px-6 pb-4">
      <h3 id={titleId} className="text-[13px] font-medium leading-6 text-muted-foreground">{t('versionUpdate.whatsNew')}</h3>
      {highlights.length > 0 && (
        <ul className="list-disc ps-4 text-sm leading-7 text-foreground marker:text-muted-foreground">
          {highlights.map(item => <li key={item.text}>{item.text}</li>)}
        </ul>
      )}
      {plainNotes && (
        <div className="max-h-48 overflow-y-auto whitespace-pre-wrap text-sm leading-6 text-foreground">{plainNotes}</div>
      )}
      {releaseInfo?.htmlUrl && (
        <a
          href={releaseInfo.htmlUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-1 inline-block text-[13px] leading-6 text-primary underline underline-offset-4 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t('versionUpdate.viewFullRelease')}
        </a>
      )}
    </section>
  );
}
