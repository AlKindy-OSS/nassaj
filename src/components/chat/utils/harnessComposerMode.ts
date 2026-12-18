import { isHarnessSwitchedOff } from '../../../stores/harnessAvailabilityStore';

/** What the composer area shows for the open conversation (ADR-258 D6). */
export type HarnessComposerMode = 'composer' | 'composer-with-notice' | 'notice';

/**
 * An existing conversation whose harness the owner turned off is read-only:
 * the composer is replaced by a notice. While a turn still runs, the composer
 * stays (stop, steer and permission answers keep working, A4) with the notice.
 */
export function harnessComposerMode(input: {
  sessionProvider: string | null | undefined;
  enabled: readonly string[];
  runActive: boolean;
}): HarnessComposerMode {
  if (!isHarnessSwitchedOff(input.sessionProvider, input.enabled)) return 'composer';
  return input.runActive ? 'composer-with-notice' : 'notice';
}
