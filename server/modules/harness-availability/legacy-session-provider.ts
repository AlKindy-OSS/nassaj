/**
 * ADR-258 D7 (T-2231): the label of a session row that stores no provider.
 *
 * This is NOT a default harness for new work. Only the Claude harness existed
 * when such rows were written, so an unstamped row is a Claude session. It is a
 * fact about old data and lives here once; new work resolves its harness through
 * `resolveDefaultHarness()`.
 */
export const LEGACY_UNSTAMPED_SESSION_PROVIDER = 'claude';

/** The provider of a session row, reading an unstamped row as its legacy label. */
export function sessionProviderOrLegacy<T extends string>(provider: T | null | undefined): T | typeof LEGACY_UNSTAMPED_SESSION_PROVIDER {
  return provider ?? LEGACY_UNSTAMPED_SESSION_PROVIDER;
}
