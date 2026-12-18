/**
 * Dependency-free user-identity comparison, kept apart from the display
 * secret masker so launchers can import it without the secret-guard tree.
 */

/** True when both ids are present and name the same user. */
export function isSameUser(left: unknown, right: unknown): boolean {
  return left !== null && left !== undefined && right !== null && right !== undefined && String(left) === String(right);
}
