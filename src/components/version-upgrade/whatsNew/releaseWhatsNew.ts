/**
 * "What's new" for the running version (T-2213, ADR-256).
 *
 * The curated highlights.ts entry, followed by the "What's new" items of the
 * release-note fragments (docs/releases/next/<ID>.md, one per feature) that were in
 * the tree this client was built from. Those fragments belong to the version in that
 * tree's package.json, so they never show for another version. The release gate
 * (scripts/release-whats-new-gate.mjs, whatsNewAt) merges them the same way, so the
 * dialog shows exactly what the release checked.
 */

import { combineWhatsNew, parseFragmentFiles } from '../../../../shared/release-note-fragments.js';

import { getWhatsNew } from './highlights';

/** Fragment files bundled at build time, keyed by their root-relative path. */
const FRAGMENT_FILES = import.meta.glob('/docs/releases/next/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

/** The version of the tree this client was built from (package.json, `version` only). */
const BUILD_VERSION = Object.values(
  import.meta.glob('/package.json', { import: 'version', eager: true }),
)[0] as string | undefined;

export interface FragmentSource {
  buildVersion: string | undefined;
  fragmentFiles: Record<string, string>;
}

/** The fragments' items for `language`; an invalid fragment yields none (the release gate refuses it). */
function fragmentItems(fragmentFiles: Record<string, string>, language: string): string[] {
  try {
    const entry = combineWhatsNew(parseFragmentFiles(fragmentFiles));
    return language.toLowerCase().startsWith('ar') ? entry.ar : entry.en;
  } catch {
    return [];
  }
}

/** Pure merge: the curated items, then the fragments' items when `version` is the build's. */
export function mergeReleaseWhatsNew(
  version: string | null | undefined,
  language: string,
  source: FragmentSource,
): readonly string[] | null {
  if (!version) return null;
  const curated = getWhatsNew(version, language) ?? [];
  const fragments = version === source.buildVersion ? fragmentItems(source.fragmentFiles, language) : [];
  const items = [...curated, ...fragments];
  return items.length > 0 ? items : null;
}

/** The "What's new" items for `version` in the UI language, or null when there are none. */
export function getReleaseWhatsNew(version: string | null | undefined, language: string): readonly string[] | null {
  return mergeReleaseWhatsNew(version, language, { buildVersion: BUILD_VERSION, fragmentFiles: FRAGMENT_FILES });
}
