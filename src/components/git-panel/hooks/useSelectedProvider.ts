import { useResolvedNewWorkHarness } from '../../../stores/harnessAvailabilityStore';

/**
 * The harness the git panel uses for commit messages: the member's choice
 * resolved against the owner's harness switch (ADR-258 D7). Re-resolves when
 * another tab changes the choice or the owner changes the switch.
 */
export function useSelectedProvider(): string {
  return useResolvedNewWorkHarness();
}
