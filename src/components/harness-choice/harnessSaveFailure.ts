import type { HarnessSaveFailure } from '../settings/hooks/useHarnessAvailability';

/** The `settings` i18n key of the plain-language line for a failed save. */
export function harnessSaveFailureKey(failure: HarnessSaveFailure): string {
  return failure === 'last_enabled' || failure === 'default_disabled' || failure === 'malformed'
    ? `harnessAvailability.reasons.${failure}`
    : `harnessAvailability.errors.${failure}`;
}
