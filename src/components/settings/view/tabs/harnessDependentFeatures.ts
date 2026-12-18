import type { BodyAxisId } from '../../../../../shared/harness-availability.contract';

/**
 * Product features that stop with a harness (D11), keyed over the whole closed
 * list; an entry may be empty. Keys live under `harnessAvailability.dependents`.
 */
export const HARNESS_DEPENDENT_FEATURES: Readonly<Partial<Record<BodyAxisId, readonly string[]>>> = Object.freeze({
  claude: ['engineRuns'],
  opencode: ['glmCarrier', 'carrierModels'],
  codex: [],
  antigravity: [],
  dsh: [],
});
