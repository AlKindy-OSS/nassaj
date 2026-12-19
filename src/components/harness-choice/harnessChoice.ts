/**
 * harnessChoice — pure rules for a local choice of enabled agents and the
 * default one (T-2237), used by onboarding before anything is saved.
 *
 * The invariants are the server's (ADR-258 D9), asked from the shared contract
 * so this screen and the settings section cannot disagree with the PUT:
 * one agent stays enabled, and the default is always an enabled agent.
 */
import {
  OWNER_TOGGLEABLE_HARNESS_IDS,
  validateHarnessAvailabilityUpdate,
  type BodyAxisId,
  type HarnessAvailabilityInvalidReason,
} from '../../../shared/harness-availability.contract';

export type HarnessChoice = Readonly<{
  enabled: readonly BodyAxisId[];
  defaultHarness: BodyAxisId | null;
}>;

/** The `disabled` list the server stores: the closed list minus `enabled`. */
export function disabledOf(enabled: readonly string[]): BodyAxisId[] {
  return OWNER_TOGGLEABLE_HARNESS_IDS.filter((id) => !enabled.includes(id));
}

/** Why `id` cannot be switched off in this choice, or null when it can. */
export function offRefusalOf(choice: HarnessChoice, id: BodyAxisId): HarnessAvailabilityInvalidReason | null {
  if (!choice.enabled.includes(id)) return null;
  const check = validateHarnessAvailabilityUpdate(
    { disabled: [...disabledOf(choice.enabled), id], defaultHarness: null, revision: 0 },
    choice.defaultHarness,
  );
  return check.ok ? null : check.reason;
}

/** The choice after switching `id` on or off; a refused switch-off changes nothing. */
export function withHarnessToggled(choice: HarnessChoice, id: BodyAxisId, on: boolean): HarnessChoice {
  if (on) return { ...choice, enabled: OWNER_TOGGLEABLE_HARNESS_IDS.filter((other) => other === id || choice.enabled.includes(other)) };
  if (offRefusalOf(choice, id)) return choice;
  return { ...choice, enabled: choice.enabled.filter((other) => other !== id) };
}

/** The choice with `id` as the default; only an enabled agent can be the default. */
export function withDefaultHarness(choice: HarnessChoice, id: BodyAxisId): HarnessChoice {
  return choice.enabled.includes(id) ? { ...choice, defaultHarness: id } : choice;
}
