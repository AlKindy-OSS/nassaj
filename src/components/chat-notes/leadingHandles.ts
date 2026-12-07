/**
 * ADR-243 §1 — the composer side of the leading-address rule. The syntax comes
 * from the shared classifier (same code as the server guard); whether a name is
 * an account that can read the session is the server's call. The strip shows
 * only when every leading handle is in the existing `@` list (ADR-239 §1).
 */
import { leadingPersonHandles } from '../../../shared/person-note-address';

/** Every leading `@handle` of `draft`, in order; [] when it is not person-addressed. */
export function leadingHandles(draft: string): string[] {
  const { handles, tooMany } = leadingPersonHandles(draft);
  return tooMany ? [] : handles;
}

/**
 * The addressees when every leading handle is in `mentionable` (lower-cased
 * usernames); null otherwise. A null draft goes to the model channel and the
 * server guard answers for it.
 */
export function noteAddressees(draft: string, mentionable: ReadonlySet<string>): string[] | null {
  const handles = leadingHandles(draft);
  if (handles.length === 0) return null;
  return handles.every((handle) => mentionable.has(handle.toLowerCase())) ? handles : null;
}
