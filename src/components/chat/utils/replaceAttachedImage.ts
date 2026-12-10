/**
 * Swap `original` for `next` in the composer's attached-image list, keeping its
 * position. Matched by File identity, not name (two pastes can share a name).
 * When `original` is no longer attached (removed meanwhile) the same list is
 * returned, so React skips the update.
 */
export function replaceAttachedImage(list: File[], original: File, next: File): File[] {
  const index = list.indexOf(original);
  if (index === -1) return list;
  const updated = [...list];
  updated[index] = next;
  return updated;
}
