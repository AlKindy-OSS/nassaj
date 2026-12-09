/**
 * ADR-249 §1: the composer's detection hint. It only decides whether a preview
 * is worth asking for; the server re-detects and authorizes on its own. Bare
 * ids are UUIDs only; any other id (OpenCode `ses_…`) counts only inside a
 * `/session/<id>` link, the form the top bar, sidebar and browser URL produce.
 */
const SESSION_UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu;
const SESSION_LINK = /https?:\/\/[^\s/]+(?:\/[^\s?#]*)?\/session\/([A-Za-z0-9%][A-Za-z0-9_.:%-]{0,255})/giu;
const LINK_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/u;
const UUID_ONLY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** The server looks at no more than this many tokens either. */
const MAX_CANDIDATES = 32;

const normalize = (id: string): string => (UUID_ONLY.test(id) ? id.toLowerCase() : id);

function decodeLinkId(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return LINK_ID.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

/** Distinct session ids pasted in `text`, links first; never the current session. */
export function detectSessionCandidates(text: string, currentSessionId: string | null): string[] {
  if (!text) return [];
  const current = currentSessionId ? normalize(currentSessionId) : null;
  const found = new Set<string>();
  const add = (id: string) => {
    const normalized = normalize(id);
    if (normalized !== current && found.size < MAX_CANDIDATES) found.add(normalized);
  };
  for (const match of text.matchAll(SESSION_LINK)) {
    const id = decodeLinkId(match[1]);
    if (id) add(id);
  }
  for (const match of text.matchAll(SESSION_UUID)) add(match[0]);
  return [...found];
}
