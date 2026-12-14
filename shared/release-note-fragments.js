// release-note-fragments.js — release notes and "What's new" items as one fragment per
// feature (T-2213, ADR-256). Each feature commit adds `docs/releases/next/<ID>.md`
// (ID = the task or bug id, e.g. T-2213 or B-1980):
//
//   ## notes          one or more lines for docs/releases/<version>.md (required)
//   - <line>
//   ## ar             "What's new" items for users, Arabic (optional, with en)
//   - <item>
//   ## en             the same items in English
//   - <item>
//
// A bullet may continue on indented lines. The release builds the notes file and the
// "What's new" entry from the fragments present at the released commit; the client
// reads the same fragments at build time. Plain JS with no imports: the client, the
// release gate and the orchestrator all use it.

export const FRAGMENT_DIR = 'docs/releases/next';
const FRAGMENT_NAME = /(?:^|\/)([TB]-\d+)\.md$/;
const SECTIONS = new Set(['notes', 'ar', 'en']);

/**
 * The ID a fragment path names (`docs/releases/next/T-2213.md` -> 'T-2213'), or null
 * for any other file (a README, a misnamed file).
 * @param {string} file
 * @returns {string|null}
 */
export function fragmentId(file) {
    const match = FRAGMENT_NAME.exec(file);
    return match ? match[1] : null;
}

/** Bullets of one section: `- text`, indented lines continue the previous bullet. */
function pushLine(items, line) {
    const bullet = /^[-*]\s+(.*)$/.exec(line);
    if (bullet) items.push(bullet[1].trim());
    else if (/^\s+\S/.test(line) && items.length) items[items.length - 1] = `${items[items.length - 1]} ${line.trim()}`;
    else if (line.trim()) throw new Error(`fragment: a line outside a bullet: ${line.trim()}`);
}

/**
 * Parse a fragment. Throws when it has no notes line, an unknown section, or
 * What's-new items in one language only.
 * @param {string} text
 * @returns {{notes:string[], ar:string[], en:string[]}}
 */
export function parseFragment(text) {
    const parsed = { notes: [], ar: [], en: [] };
    let section = null;
    for (const line of String(text).split(/\r?\n/)) {
        const heading = /^##\s+(\S+)\s*$/.exec(line);
        if (heading) {
            if (!SECTIONS.has(heading[1])) throw new Error(`fragment: unknown section '${heading[1]}' (notes, ar, en)`);
            section = heading[1];
        } else if (section) pushLine(parsed[section], line);
        else if (line.trim()) throw new Error('fragment: text before the first section');
    }
    if (!parsed.notes.length) throw new Error('fragment: no notes line (## notes)');
    if (Boolean(parsed.ar.length) !== Boolean(parsed.en.length)) {
        throw new Error('fragment: "What\'s new" items need both ar and en, or neither');
    }
    return parsed;
}

/** Fragment ids in a stable order: kind, then number (B-2 < T-1 < T-10). */
function byId(left, right) {
    const [a, b] = [left.id, right.id].map(id => [id[0], Number(id.slice(2))]);
    return a[0] === b[0] ? a[1] - b[1] : a[0].localeCompare(b[0]);
}

/**
 * Parse `{ path: text }` into fragments sorted by id; non-fragment paths are skipped.
 * @param {Record<string,string>} files
 * @returns {{id:string, notes:string[], ar:string[], en:string[]}[]}
 */
export function parseFragmentFiles(files) {
    const fragments = [];
    for (const [file, text] of Object.entries(files)) {
        const id = fragmentId(file);
        if (!id) continue;
        try {
            fragments.push({ id, ...parseFragment(text) });
        } catch (error) {
            throw new Error(`${file}: ${error.message}`);
        }
    }
    return fragments.sort(byId);
}

/**
 * The "What's new" entry of a set of fragments: every item, in id order.
 * @returns {{ar:string[], en:string[]}}
 */
export function combineWhatsNew(fragments) {
    const sorted = [...fragments].sort(byId);
    return { ar: sorted.flatMap(fragment => fragment.ar), en: sorted.flatMap(fragment => fragment.en) };
}

/**
 * docs/releases/<version>.md built from the fragments: a title, the date, what users
 * see (the What's-new items, ar then en) and the details (every notes line).
 * @param {{version:string, date:string, fragments:object[]}} input
 * @returns {string}
 */
export function renderReleaseNotes({ version, date, fragments }) {
    const sorted = [...fragments].sort(byId);
    const whatsNew = combineWhatsNew(sorted);
    const list = items => items.map(item => `- ${item}`).join('\n');
    const parts = [`# نسّاج ${version} / Nassaj ${version}`, `Date / التاريخ: ${date}`];
    if (whatsNew.ar.length) parts.push('## ما يراه المستخدم / What users see', list(whatsNew.ar), list(whatsNew.en));
    parts.push('## التفاصيل / Details', list(sorted.flatMap(fragment => fragment.notes)));
    return `${parts.join('\n\n')}\n`;
}
