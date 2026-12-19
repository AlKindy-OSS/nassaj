/**
 * useHarnessSetupChoice — the onboarding owner's local choice of enabled agents
 * and the default one, and its single save (T-2237).
 *
 * Nothing is written until `save()`: it sends the whole choice in one
 * `PUT /api/harness-availability` with `confirmDefault`, so the node records
 * that the default was chosen and the post-update prompt never shows here.
 */
import { useCallback, useState } from 'react';

import type { BodyAxisId } from '../../../shared/harness-availability.contract';
import { useHarnessAvailability, type HarnessSaveFailure } from '../settings/hooks/useHarnessAvailability';

import {
  disabledOf,
  offRefusalOf,
  withDefaultHarness,
  withHarnessToggled,
  type HarnessChoice,
} from './harnessChoice';

/** The owner's choice so far, the edits, and the one save. */
export function useHarnessSetupChoice() {
  const { snapshot, saving, save: saveAvailability } = useHarnessAvailability();
  const [edited, setEdited] = useState<HarnessChoice | null>(null);
  // Until the owner edits, the choice follows the server's current answer.
  const choice: HarnessChoice = edited ?? { enabled: snapshot.enabled, defaultHarness: snapshot.default };

  const toggle = (id: BodyAxisId, on: boolean) => setEdited(withHarnessToggled(choice, id, on));
  const chooseDefault = (id: BodyAxisId) => setEdited(withDefaultHarness(choice, id));
  const { enabled, defaultHarness } = choice;

  const save = useCallback(async (): Promise<HarnessSaveFailure | null> => {
    if (defaultHarness === null) return 'default_disabled';
    return saveAvailability({ disabled: disabledOf(enabled), defaultHarness, confirmDefault: true });
  }, [enabled, defaultHarness, saveAvailability]);

  return {
    choice,
    saving,
    /** True before the first server answer (live or cached) exists. */
    awaitingFirstAnswer: snapshot.source === 'initial' && snapshot.error === null,
    toggle,
    chooseDefault,
    offRefusalOf: (id: BodyAxisId) => offRefusalOf(choice, id),
    save,
  };
}

export type HarnessSetupChoice = ReturnType<typeof useHarnessSetupChoice>;
