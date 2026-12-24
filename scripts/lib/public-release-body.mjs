// public-release-body.mjs — the public GitHub Release body for one version.
//
// The update consent panel reads this body (releaseNotesHighlights.ts) before a node
// updates, and the "What's new" dialog shows the same entry after it updates. Both
// language sections are emitted under fixed headings so the panel can pick the one
// matching the reader's language. Import-free so the client test can load it.

/** Heading of the Arabic section; releaseNotesHighlights.ts matches it exactly. */
export const ARABIC_HEADING = 'العربية';
/** Heading of the English section; releaseNotesHighlights.ts matches it exactly. */
export const ENGLISH_HEADING = 'English';

const section = (heading, items) => `## ${heading}\n\n${items.map(item => `- ${item}`).join('\n')}\n`;

/**
 * Render the public release body: title line, source link, then Arabic bullets, then English bullets.
 * @param {string} version released version, e.g. 2.3.3.18
 * @param {{ar: readonly string[], en: readonly string[]}} entry WHATS_NEW[version]
 * @param {string} sourceUrl the source of exactly this release
 * @returns {string}
 */
export function formatPublicReleaseBody(version, entry, sourceUrl) {
    return `Nassaj ${version}\n\nSource code / الكود المصدري: ${sourceUrl}\n\n${section(ARABIC_HEADING, entry.ar)}\n${section(ENGLISH_HEADING, entry.en)}`;
}
