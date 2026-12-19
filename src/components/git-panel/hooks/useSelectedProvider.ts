import { useResolvedNewWorkHarness } from '../../../stores/harnessAvailabilityStore';

/**
 * The harness the git panel uses for commit messages: the server default for
 * new work, resolved against the owner's harness switch (ADR-258 D7, T-2236).
 * Re-resolves when the owner changes the default or the switch.
 */
export function useSelectedProvider(): string {
  return useResolvedNewWorkHarness();
}
