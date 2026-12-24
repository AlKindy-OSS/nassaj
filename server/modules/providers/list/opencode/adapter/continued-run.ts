/** ADR-275 S13b: what both generations share when a Stop hook keeps a turn going in another `run`. */

/** The argv of the next `run` of the same chat: its session, no attachment again. */
export function continuedRunArgs(args: readonly string[], sessionId: string): string[] {
  const files = args.indexOf('--file'); // always last (buildRunArgs, gen2RunArgs)
  const kept = files === -1 ? [...args] : args.slice(0, files);
  return kept.includes('--session') ? kept : [...kept.slice(0, 3), '--session', sessionId, ...kept.slice(3)];
}

/**
 * Event on the turn's process: the pid that now stands for the turn, or null while only a Stop
 * hook runs.
 */
export const TURN_PID_EVENT = 'turn-pid';
